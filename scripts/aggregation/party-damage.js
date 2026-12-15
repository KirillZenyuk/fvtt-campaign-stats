import { D20_MODES, D20_TYPES } from '../constants.js'

export const partyActorUuid = reference => reference?.group === 'party'
  ? reference.baseActorUuid ?? reference.actorUuid ?? null : null

/** Resolve recorded synthetic actor aliases without guessing from names or live ownership. */
export function partyActorAliases(events) {
  const aliases = new Map()
  for (const event of events) {
    if (!['attack', 'd20Roll', 'itemUse', 'damage', 'healing'].includes(event.type)
      || typeof event.timestamp !== 'string' || !Number.isFinite(Date.parse(event.timestamp))) continue
    for (const reference of [event.source, event.target]) {
      const owner = partyActorUuid(reference)
      if (!owner) continue
      for (const alias of new Set([owner, reference.actorUuid, reference.baseActorUuid].filter(Boolean))) {
        aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== owner ? null : owner)
      }
    }
  }
  return aliases
}

export const linkedSummonerUuid = (reference, aliases) => reference?.group === 'summon'
  ? aliases.get(reference.summonerActorUuid) ?? null : null

/** Public party totals contain no enemy identities, abilities, or raw events. */
export function summarizePartyDamage(events, {
  actorUuid = null, minimumUsesForEfficiency = 3, actorUuidForReference = partyActorUuid,
} = {}) {
  const actors = new Map()
  const items = new Map()
  const seen = new Set()
  const rolls = new Set()
  const counters = () => ({ damageDealt: 0, damageTaken: 0, healingDone: 0, healingReceived: 0,
    attacks: 0, hits: 0, misses: 0, unknownOutcomes: 0, criticals: 0, fumbles: 0, itemUses: 0, spellUses: 0 })
  const summary = { ...counters(), eventCount: 0, healingEventCount: 0, d20: {} }
  const countD20 = (type, { d20: face, d20Mode }) => {
    if (!Number.isInteger(face) || face < 1 || face > 20 || !D20_TYPES.includes(type)) return
    const mode = D20_MODES.includes(d20Mode) ? d20Mode : 'unknown'
    const modes = summary.d20[type] ??= {}
    const counts = modes[mode] ??= Array(20).fill(0)
    counts[face - 1]++
  }
  const scopedActorUuid = reference => {
    const uuid = actorUuidForReference(reference)
    return uuid && (!actorUuid || uuid === actorUuid) ? uuid : null
  }
  const reversed = new Set(events.flatMap(event => event.data?.isUndo ? event.data.reversesEventIds ?? [] : []))
  const actorRow = reference => {
    const uuid = scopedActorUuid(reference)
    if (!uuid) return null
    if (!actors.has(uuid)) actors.set(uuid, { actorUuid: uuid, name: reference.name ?? uuid, ...counters() })
    return actors.get(uuid)
  }
  const itemRow = (actor, item) => {
    if (!item?.uuid) return null
    const key = JSON.stringify([actor.actorUuid, item.uuid])
    if (!items.has(key)) items.set(key, { actorUuid: actor.actorUuid, actorName: actor.name,
      itemUuid: item.uuid, name: item.name ?? item.uuid, type: item.type, uses: 0, attacks: 0,
      damageDealt: 0, damageObservations: 0, knownMaxObservations: 0, efficiencyDamage: 0, nonCriticalMax: 0,
      useKeys: new Set(), damageKeys: new Set(), knownKeys: new Set(),
    })
    return items.get(key)
  }
  const useKey = event => event.workflowId || event.messageUuid
    ? JSON.stringify([event.workflowId ?? event.messageUuid, event.source?.tokenUuid ?? event.source?.actorUuid, event.item?.activityId]) : null
  const add = (reference, field, amount = 1) => {
    const row = actorRow(reference)
    if (!row) return false
    row[field] += amount
    summary[field] += amount
    return true
  }
  for (const event of events) {
    if (event.data?.isUndo || reversed.has(event.id) || seen.has(event.id)) continue
    seen.add(event.id)
    if (event.type === 'd20Roll') {
      if (scopedActorUuid(event.source)) countD20(event.data?.d20Type, event.data ?? {})
      continue
    }
    if (event.type === 'itemUse' || event.type === 'attack') {
      const actor = actorRow(event.source)
      if (!actor) continue
      const item = itemRow(actor, event.item)
      if (event.type === 'itemUse') {
        add(event.source, 'itemUses')
        if (event.item?.type === 'spell') add(event.source, 'spellUses')
        if (item) { item.uses++; item.useKeys.add(useKey(event)) }
      } else {
        // Target events share a roll identity: a multi-target crit counts once.
        const key = JSON.stringify([event.workflowId ?? event.messageUuid ?? event.id,
          event.source.tokenUuid ?? event.source.actorUuid, event.item?.uuid,
          event.item?.activityId, event.occurrenceId])
        if (!rolls.has(key)) {
          rolls.add(key)
          countD20('attack', event.data ?? {})
          add(event.source, 'attacks')
          if (event.data?.isCritical === true) add(event.source, 'criticals')
          if (event.data?.isFumble === true) add(event.source, 'fumbles')
          if (item) item.attacks++
        }
        add(event.source, event.data?.hit === true ? 'hits' : event.data?.hit === false ? 'misses' : 'unknownOutcomes')
      }
      continue
    }
    const amount = event.data?.amount
    if (!['damage', 'healing'].includes(event.type) || !Number.isFinite(amount) || amount < 0) continue
    if (event.type === 'damage') {
      const actor = actorRow(event.source)
      const item = actor && itemRow(actor, event.item)
      if (item) {
        item.damageDealt += amount
        item.damageObservations++
        item.damageKeys.add(useKey(event))
        if (Number.isFinite(event.data.nonCriticalMax) && event.data.nonCriticalMax > 0) {
          item.knownMaxObservations++
          item.efficiencyDamage += amount
          item.nonCriticalMax += event.data.nonCriticalMax
          item.knownKeys.add(useKey(event))
        }
      }
    }
    if (amount === 0) continue
    const healing = event.type === 'healing'
    const dealt = add(event.source, healing ? 'healingDone' : 'damageDealt', amount)
    const taken = add(event.target, healing ? 'healingReceived' : 'damageTaken', amount)
    if (dealt || taken) summary[healing ? 'healingEventCount' : 'eventCount']++
  }
  const accuracy = row => ({ ...row, hitRateLabel: row.hits + row.misses ? `${(100 * row.hits / (row.hits + row.misses)).toFixed(1)}%` : '—' })
  const minimum = Number.isInteger(minimumUsesForEfficiency) && minimumUsesForEfficiency > 0 ? minimumUsesForEfficiency : 3
  const byName = (left, right) => left.name.localeCompare(right.name) || left.itemUuid.localeCompare(right.itemUuid) || left.actorUuid.localeCompare(right.actorUuid)
  const rankedItems = Array.from(items.values(), ({ useKeys, damageKeys, knownKeys, ...row }) => {
    const unmatched = Array.from(damageKeys).some(key => key === null || !useKeys.has(key))
    const averageDamagePerUse = row.uses && !unmatched ? row.damageDealt / row.uses : null
    const efficiencyUses = Array.from(knownKeys).filter(key => key !== null && useKeys.has(key)).length
    const efficiency = row.nonCriticalMax > 0 ? row.efficiencyDamage / row.nonCriticalMax : null
    const efficiencyEligible = efficiency !== null && efficiencyUses >= minimum
    return { ...row, averageDamagePerUse, averageDamageLabel: averageDamagePerUse === null ? '—' : averageDamagePerUse.toFixed(1),
      efficiency, efficiencyUses, efficiencyEligible, efficiencyLabel: efficiencyEligible ? `${(100 * efficiency).toFixed(1)}%` : '—' }
  }).sort((left, right) => right.uses - left.uses || byName(left, right))
  const leaders = rows => ({ item: rows[0] ?? null, spell: rows.find(row => row.type === 'spell') ?? null })
  const rankings = {
    totalDamage: leaders(rankedItems.filter(row => row.damageDealt > 0).sort((a, b) => b.damageDealt - a.damageDealt || byName(a, b))),
    averageDamage: leaders(rankedItems.filter(row => row.damageDealt > 0 && row.averageDamagePerUse !== null)
      .sort((a, b) => b.averageDamagePerUse - a.averageDamagePerUse || byName(a, b))),
    efficiency: leaders(rankedItems.filter(row => row.efficiencyEligible).sort((a, b) => b.efficiency - a.efficiency || byName(a, b))),
  }
  return {
    ...accuracy(summary),
    actors: Array.from(actors.values()).sort((left, right) => right.damageDealt - left.damageDealt || left.name.localeCompare(right.name)).map(accuracy),
    items: rankedItems,
    minimumUsesForEfficiency: minimum, rankings,
    favoriteSpell: rankedItems.find(item => item.type === 'spell' && item.uses > 0) ?? null,
    favoriteAttack: rankedItems.filter(item => item.attacks > 0).sort((left, right) => right.attacks - left.attacks)[0] ?? null,
  }
}
