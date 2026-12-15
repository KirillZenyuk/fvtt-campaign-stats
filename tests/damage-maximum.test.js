import test from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_ID } from '../scripts/constants.js'
import { applicationDamageMaximum, captureDamageMaximum, damageApplicationSelector, sealDamageMaximum, simpleRollMaximum } from '../scripts/collectors/damage-maximum.js'

class NumericTerm { constructor(number) { this.number = number } }
class OperatorTerm { constructor(operator) { this.operator = operator } }
class BasicDie { constructor(number, faces, modifiers = []) { Object.assign(this, { number, faces, modifiers }) } }
class ParentheticalTerm { constructor(roll) { this.roll = roll } }
const expression = (...terms) => ({ terms })
const numeric = value => new NumericTerm(value)
const op = operator => new OperatorTerm(operator)
const group = (...terms) => new ParentheticalTerm(expression(...terms))
const roll = (faces, total, changes = {}) => ({ formula: `1d${faces}`, total,
  terms: [new BasicDie(1, faces)], options: { isCritical: false }, ...changes })
const detail = value => [{ type: 'fire', value }]

test('finite simple maxima support signed constants and dice subtraction, while opaque or modified terms stay unknown', () => {
  const simple = (...terms) => simpleRollMaximum({ terms })
  assert.equal(simple(new BasicDie(2, 6), new OperatorTerm('+'), new NumericTerm(3)), 15)
  assert.equal(simple(new BasicDie(2, 6), new OperatorTerm('-'), new BasicDie(1, 4), new OperatorTerm('+'), new NumericTerm(3)), 14)
  assert.equal(simple(new NumericTerm(5)), 5)
  assert.equal(simple(new BasicDie(1, 6), new OperatorTerm('/'), new NumericTerm(2)), 3)
  for (const terms of [[], [new BasicDie(1, 6, ['x'])], [{ number: 10 }], [new BasicDie(1, 'F')],
    [new BasicDie(1, 6), new OperatorTerm('/'), new NumericTerm(0)], [new NumericTerm(0)]]) assert.equal(simple(...terms), null)
})

test('parenthetical ranges, unary signs, precedence, and constant scaling retain attainable extrema', () => {
  assert.equal(simpleRollMaximum(expression(numeric(10), op('-'), group(new BasicDie(1, 6), op('+'), numeric(2)))), 7)
  assert.equal(simpleRollMaximum(expression(numeric(2), op('*'), group(new BasicDie(1, 6), op('+'), numeric(3)))), 18)
  assert.equal(simpleRollMaximum(expression(numeric(20), op('+'), numeric(-2), op('*'), group(new BasicDie(1, 6), op('+'), numeric(3)))), 12)
  assert.equal(simpleRollMaximum(expression(numeric(20), op('+'), new BasicDie(1, 6), op('/'), numeric(-2))), 19.5)
  assert.equal(simpleRollMaximum(expression(numeric(1), op('+'), new BasicDie(1, 6), op('*'), numeric(2))), 13)
  assert.equal(simpleRollMaximum(expression(numeric(12), op('/'), numeric(2), op('*'), numeric(3))), 18)
  assert.equal(simpleRollMaximum(expression(op('-'), group(new BasicDie(1, 6), op('-'), numeric(10)))), 9)
  assert.equal(simpleRollMaximum(expression(numeric(5), op('+'), op('-'), new BasicDie(1, 4))), 4)
})

test('scaled signed groups agree with exhaustive dice outcomes without mutating or evaluating input terms', () => {
  for (let faces = 2; faces <= 6; faces++) for (const factor of [-3, -1, 0, 0.5, 2]) {
    const die = Object.freeze(new BasicDie(1, faces, Object.freeze([])))
    const nested = group(numeric(3), op('-'), die)
    const source = expression(numeric(30), op('+'), numeric(factor), op('*'), nested, op('-'), new BasicDie(1, 4))
    source.evaluate = () => { throw new Error('Dice must not be evaluated') }
    Object.freeze(source.terms)
    Object.freeze(source)
    const outcomes = []
    for (let first = 1; first <= faces; first++) for (let second = 1; second <= 4; second++) outcomes.push(30 + factor * (3 - first) - second)
    assert.equal(simpleRollMaximum(source), Math.max(...outcomes))
    assert.equal(source.terms[4], nested)
  }
})

test('string parentheticals use the supplied parser and data without trusting an evaluated child total', () => {
  const parent = new ParentheticalTerm(expression(numeric(3)))
  parent.term = '1d6 + @mod'
  const data = { mod: 2 }
  const source = { data, terms: [parent, op('*'), numeric(2)] }
  const parsed = []
  const createRoll = (formula, suppliedData) => {
    parsed.push(formula)
    assert.equal(suppliedData, data)
    return expression(new BasicDie(1, 6), op('+'), numeric(suppliedData.mod))
  }
  assert.equal(simpleRollMaximum(source, createRoll), 16)
  assert.deepEqual(parsed, ['1d6 + @mod'])
  assert.equal(parent.roll.terms[0].number, 3)
})

test('non-critical evaluated rolls are reparsed from original formulas instead of simplified rolled totals', () => {
  const source = roll(6, 10, { _evaluated: true, _formula: '(1d6 + 2) * 2', terms: [numeric(10)] })
  const parse = formula => {
    assert.equal(formula, source._formula)
    return expression(group(new BasicDie(1, 6), op('+'), numeric(2)), op('*'), numeric(2))
  }
  const workflow = { isCritical: false, damageRolls: [source] }
  const application = { damageSelector: 'combinedDamage', rawDamageDetail: detail(10) }
  assert.equal(applicationDamageMaximum(workflow, application, null, undefined, parse), 16)
  assert.equal(source.terms[0].number, 10)
  assert.equal(applicationDamageMaximum(workflow, application, null, undefined, () => { throw new Error('Unsupported parser') }), null)
  assert.equal(simpleRollMaximum(source, () => source), null)
})

test('random factors/divisors, modified dice, opaque math, malformed expressions, and analysis limits stay unknown', () => {
  const die = () => new BasicDie(1, 6)
  for (const terms of [[die(), op('*'), die()], [numeric(10), op('/'), die()], [die(), op('**'), numeric(2)],
    [new BasicDie(1, 6, ['kh1'])], [die(), numeric(1)], [die(), op('+')], [op('*'), die()],
    [{ constructor: { name: 'MathTerm' }, fn: 'max', terms: [die()] }], [numeric(Infinity)],
    [numeric(Number.MAX_SAFE_INTEGER), op('+'), numeric(1)], [new BasicDie(2, Number.MAX_SAFE_INTEGER)]]) {
    assert.equal(simpleRollMaximum(expression(...terms)), null)
  }
  let nested = expression(die())
  for (let index = 0; index < 20; index++) nested = expression(new ParentheticalTerm(nested))
  assert.equal(simpleRollMaximum(nested), null)
  const cyclic = new ParentheticalTerm(null)
  cyclic.roll = expression(cyclic)
  assert.equal(simpleRollMaximum(expression(cyclic)), null)
  assert.equal(simpleRollMaximum(expression(...Array.from({ length: 260 }, () => numeric(1)))), null)
})

test('pre-critical configuration retains a sealed non-critical bound without modifying the live critical roll', () => {
  const config = { parts: ['1d8', '@mod'], data: { mod: 4 }, options: { isCritical: true } }
  captureDamageMaximum(config, (formula, data) => {
    assert.equal(formula, '1d8 + @mod')
    assert.equal(data.mod, 4)
    return { terms: [new BasicDie(1, 8), new OperatorTerm('+'), new NumericTerm(data.mod)] }
  })
  const critical = { formula: '2d8 + 4', total: 18, options: structuredClone(config.options) }
  sealDamageMaximum([critical])
  const workflow = { isCritical: true, damageRolls: [critical] }
  const application = { damageSelector: 'combinedDamage', rawDamageDetail: detail(18) }
  assert.equal(applicationDamageMaximum(workflow, application, null), 12)
  assert.equal(critical.total, 18)
  assert.equal(critical.formula, '2d8 + 4')
  assert.equal(critical.options[MODULE_ID].formulaHash.length, 64)
  assert.equal(JSON.stringify(critical.options[MODULE_ID]).includes('2d8'), false)
  critical.formula = '2d8 + 9'
  assert.equal(applicationDamageMaximum(workflow, application, null), null)
  captureDamageMaximum(config, () => { throw new Error('Unsupported formula') })
  assert.equal(config.options[MODULE_ID], undefined)
  config.options[MODULE_ID] = { nonCriticalMax: 999 }
  config.parts = []
  captureDamageMaximum(config)
  assert.equal(config.options[MODULE_ID], undefined)
})

test('selected roll buckets, target-specific other damage, mixed effects, and unmatched raw totals are checked conservatively', () => {
  const token = {}
  const workflow = { isCritical: false, damageRolls: [roll(6, 5)], bonusDamageRolls: [roll(4, 2)],
    otherDamageRolls: [roll(8, 6)], otherDamageMatches: new Set([token]) }
  const application = { damageSelector: 'combinedDamage', rawDamageDetail: detail(7) }
  assert.equal(applicationDamageMaximum(workflow, application, token, { singleConcentrationRoll: false }), 10)
  assert.equal(applicationDamageMaximum(workflow, { ...application, rawDamageDetail: detail(13) }, token, { singleConcentrationRoll: true }), 18)
  assert.equal(applicationDamageMaximum(workflow, { damageSelector: 'otherDamage', rawDamageDetail: detail(6) }, token), 8)
  assert.equal(applicationDamageMaximum(workflow, application, token), null)
  assert.equal(applicationDamageMaximum(workflow, { ...application, rawDamageDetail: detail(999) }, token, { singleConcentrationRoll: false }), null)
  assert.equal(applicationDamageMaximum(workflow, { ...application, rawDamageDetail: [{ type: 'healing', value: 7 }] }, token, { singleConcentrationRoll: false }), null)
  workflow.otherDamageMatches.clear()
  assert.equal(applicationDamageMaximum(workflow, application, token, { singleConcentrationRoll: true }), 10)
  assert.equal(applicationDamageMaximum({ ...workflow, damageRolls: [roll(6, 5, { options: { isCritical: true } })] }, application, token), null)
  assert.equal(applicationDamageMaximum(workflow, { ...application, rawDamageDetail: [null] }, token), null)
})

test('Midi 14.7 application entries match raw categorized buckets independently of post-save calculated damage', () => {
  const token = {}
  const workflow = { isCritical: false, damageRolls: [roll(6, 4)], bonusDamageRolls: [roll(4, 2)],
    otherDamageRolls: [roll(8, 6)], otherDamageMatches: new Set([token]) }
  const entry = { damages: [{ type: 'force', value: 4, midiCategory: 'defaultDamage' }],
    calculatedDamages: [{ type: 'force', value: 2, midiCategory: 'defaultDamage' }], options: { midi: {} } }
  assert.equal(applicationDamageMaximum(workflow, entry, token), 6)
  assert.equal(damageApplicationSelector(entry), 'buckets:defaultDamage')
  const combined = { damages: [...entry.damages, { type: 'cold', value: 2, midiCategory: 'bonusDamage' },
    { type: 'fire', value: 6, midiCategory: 'otherDamage' }] }
  assert.equal(applicationDamageMaximum(workflow, combined, token), 18)
  assert.equal(damageApplicationSelector(combined), 'buckets:defaultDamage+bonusDamage+otherDamage')
  assert.equal(damageApplicationSelector({ damages: [combined.damages[2]] }), 'buckets:otherDamage')
  const swapped = { damages: [{ ...entry.damages[0], value: 6 }, { ...combined.damages[2], value: 4 }] }
  assert.equal(applicationDamageMaximum(workflow, swapped, token), null) // Grand total alone would match.
  assert.equal(applicationDamageMaximum(workflow, { damages: [{ type: 'force', value: 4 }] }, token), null)
  assert.equal(applicationDamageMaximum(workflow, { damages: [{ ...entry.damages[0], type: 'healing' }] }, token), null)
  workflow.otherDamageMatches.clear()
  assert.equal(applicationDamageMaximum(workflow, combined, token), null)
})
