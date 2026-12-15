import { MODULE_ID } from '../constants.js'
import { sha256 } from '../utils/sha256.js'

const parseRoll = (formula, data) => new Roll(formula, data)
const bounded = range => range?.every(value => Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) ? range : null
const operator = term => term?.constructor?.name === 'OperatorTerm' ? term.operator : null

function combine(left, right, operation) {
  if (!left || !right) return null
  if (operation === '+') return bounded([left[0] + right[0], left[1] + right[1]])
  if (operation === '-') return bounded([left[0] - right[1], left[1] - right[0]])
  let endpoints
  if (operation === '*' && (left[0] === left[1] || right[0] === right[1])) {
    endpoints = [left[0] * right[0], left[0] * right[1], left[1] * right[0], left[1] * right[1]]
  } else if (operation === '/' && right[0] === right[1] && right[0] !== 0) {
    endpoints = [left[0] / right[0], left[1] / right[0]]
  } else return null
  return bounded([Math.min(...endpoints), Math.max(...endpoints)])
}

/** Exact ranges for ordinary dice, +/- groups and constant scaling; never evaluate dice. */
export function simpleRollMaximum(input, createRoll = parseRoll) {
  let remaining = 256
  const range = (roll, depth) => {
    if (!roll || depth > 16) return null
    // Evaluation may replace a group with its rolled total. Reparse its original expression.
    if (roll._evaluated === true) {
      const formula = roll._formula ?? roll.formula
      if (typeof formula !== 'string' || !formula.trim() || formula.length > 8192) return null
      roll = createRoll(formula, roll.data)
      if (roll?._evaluated === true) return null
    }
    const terms = roll?.terms
    if (!Array.isArray(terms) || !terms.length || (remaining -= terms.length) < 0) return null
    let index = 0
    const operand = () => {
      let sign = 1
      while (['+', '-'].includes(operator(terms[index]))) {
        if (operator(terms[index++]) === '-') sign *= -1
      }
      const term = terms[index++]
      const type = term?.constructor?.name
      let value = null
      if (type === 'NumericTerm') value = bounded([term.number, term.number])
      else if (['Die', 'BasicDie'].includes(type) && Number.isSafeInteger(term.number) && term.number >= 0
        && Number.isSafeInteger(term.faces) && term.faces > 0 && Array.isArray(term.modifiers) && !term.modifiers.length) {
        value = bounded([term.number, term.number * term.faces])
      } else if (type === 'ParentheticalTerm') {
        if (typeof term.term === 'string' && term.term.trim()) {
          if (term.term.length > 8192) return null
          value = range(createRoll(term.term, roll.data), depth + 1)
        } else value = range(term.roll, depth + 1)
      }
      return value && (sign > 0 ? value : [-value[1], -value[0]])
    }
    const product = () => {
      let value = operand()
      while (value && ['*', '/'].includes(operator(terms[index]))) {
        const operation = operator(terms[index++])
        value = combine(value, operand(), operation)
      }
      return value
    }
    let value = product()
    while (value && index < terms.length) {
      const operation = operator(terms[index++])
      if (!['+', '-'].includes(operation)) return null
      value = combine(value, product(), operation)
    }
    return value
  }
  try {
    const result = range(input, 0)
    return result && result[1] > 0 ? result[1] : null
  } catch (_error) { return null }
}

export function captureDamageMaximum(rollConfig, createRoll = parseRoll) {
  if (!rollConfig || typeof rollConfig !== 'object') return
  rollConfig.options ??= {}
  delete rollConfig.options[MODULE_ID]
  if (!Array.isArray(rollConfig.parts) || !rollConfig.parts.length) return
  try {
    const maximum = simpleRollMaximum(createRoll(rollConfig.parts.join(' + '), rollConfig.data), createRoll)
    if (maximum !== null) rollConfig.options[MODULE_ID] = { nonCriticalMax: maximum }
  } catch (_error) { /* Statistics must not interrupt roll configuration. */ }
}

export function sealDamageMaximum(rolls) {
  for (const roll of Array.isArray(rolls) ? rolls : []) {
    const metadata = roll.options?.[MODULE_ID]
    if (metadata && typeof roll.formula === 'string') metadata.formulaHash = sha256(roll.formula)
  }
}

/** Match the selected target application to all its source roll buckets before using a bound. */
export function applicationDamageMaximum(workflow, damageItem, token, midiSettings, createRoll = parseRoll) {
  try { return resolveApplicationMaximum(workflow, damageItem, token, midiSettings, createRoll) }
  catch (_error) { return null }
}

const damageCategories = ['defaultDamage', 'bonusDamage', 'otherDamage']
export function damageApplicationSelector(damageItem) {
  if (!Array.isArray(damageItem?.damages)) return damageItem?.damageSelector ?? 'combinedDamage'
  const categories = damageCategories.filter(category => damageItem.damages.some(detail => detail?.midiCategory === category))
  return `buckets:${categories.join('+') || 'unknown'}`
}

function modernApplicationRolls(workflow, damageItem, token) {
  const raw = damageItem.damages
  if (!raw.length || raw.some(detail => !damageCategories.includes(detail?.midiCategory))) return null
  const buckets = { defaultDamage: workflow.damageRolls ?? [], bonusDamage: workflow.bonusDamageRolls ?? [],
    otherDamage: workflow.otherDamageRolls ?? [] }
  const rolls = []
  for (const category of damageCategories) {
    const details = raw.filter(detail => detail.midiCategory === category)
    if (!details.length) continue
    if (category === 'otherDamage' && workflow.otherDamageMatches?.has(token) === false) return null
    const source = buckets[category]
    if (!source.length || source.some(roll => !Number.isFinite(roll.total))
      || details.some(detail => !Number.isFinite(detail.value))) return null
    if (Math.abs(source.reduce((sum, roll) => sum + roll.total, 0)
      - details.reduce((sum, detail) => sum + detail.value, 0)) > 1e-6) return null
    rolls.push(...source)
  }
  return rolls
}

function resolveApplicationMaximum(workflow, damageItem, token, midiSettings, createRoll) {
  const modern = Array.isArray(damageItem.damages)
  let rolls
  if (modern) rolls = modernApplicationRolls(workflow, damageItem, token)
  else {
    const selector = damageItem.damageSelector
    const other = (workflow.otherDamageMatches?.has(token) ?? true) ? workflow.otherDamageRolls ?? [] : []
    if (selector === 'otherDamage') rolls = other
    else if (selector === 'combinedDamage') {
      if (other.length && typeof midiSettings?.singleConcentrationRoll !== 'boolean') return null
      rolls = [...(workflow.damageRolls ?? []), ...(workflow.bonusDamageRolls ?? []),
        ...(midiSettings?.singleConcentrationRoll ? other : [])]
    } else return null
  }
  const raw = modern ? damageItem.damages : damageItem.rawDamageDetail
  if (!rolls?.length || !Array.isArray(raw) || !raw.length || raw.some(detail => typeof detail.type !== 'string' || !Number.isFinite(detail.value)
    || detail.value < 0 || ['healing', 'temphp', 'vitality', 'maximum', 'midi-none'].includes(detail.type))) return null
  if (rolls.some(roll => !Number.isFinite(roll.total))) return null
  const rolled = rolls.reduce((sum, roll) => sum + roll.total, 0)
  const rawTotal = raw.reduce((sum, detail) => sum + detail.value, 0)
  if (!Number.isFinite(rolled) || !Number.isFinite(rawTotal) || Math.abs(rawTotal - rolled) > 1e-6) return null
  let maximum = 0
  for (const roll of rolls) {
    const metadata = roll.options?.[MODULE_ID]
    let bound = null
    if (metadata) {
      if (typeof roll.formula !== 'string' || metadata.formulaHash !== sha256(roll.formula)) return null
      bound = metadata.nonCriticalMax
    } else if (roll.options?.isCritical === false || roll.isCritical === false
      || (workflow.isCritical === false && roll.options?.isCritical !== true && roll.isCritical !== true)) {
      bound = simpleRollMaximum(roll, createRoll)
    }
    if (!Number.isFinite(bound) || bound <= 0) return null
    maximum += bound
  }
  return Number.isFinite(maximum) && maximum > 0 && maximum <= Number.MAX_SAFE_INTEGER ? maximum : null
}
