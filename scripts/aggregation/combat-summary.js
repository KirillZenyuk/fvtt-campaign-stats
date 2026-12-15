import { COMBAT_EVENT_TYPES } from '../constants.js'
import { linkedSummonerUuid, partyActorAliases, partyActorUuid, summarizePartyDamage } from './party-damage.js'

/** Persisted snapshots keep deleted encounters readable; no live document lookup. */
export function summarizeCombats(events, summaryOptions = {}) {
  const groups = new Map()
  const aliases = partyActorAliases(events)
  const seen = new Set()
  const reversed = new Set(events.flatMap(event => event.data?.isUndo ? event.data.reversesEventIds ?? [] : []))
  for (const event of events) {
    if (!event.combat?.uuid || typeof event.timestamp !== 'string'
      || !Number.isFinite(Date.parse(event.timestamp)) || seen.has(event.id)) continue
    seen.add(event.id)
    if (!groups.has(event.combat.uuid)) groups.set(event.combat.uuid, [])
    groups.get(event.combat.uuid).push(event)
  }
  return Array.from(groups, ([uuid, records]) => {
    records.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id))
    const lifecycle = records.filter(event => COMBAT_EVENT_TYPES.includes(event.type))
    const starts = lifecycle.filter(event => event.type === 'combatStart')
    const ends = lifecycle.filter(event => event.type === 'combatEnd')
    const last = lifecycle.at(-1)
    const rounds = new Set(records.map(event => event.combat.round).filter(round => round > 0))
    const turns = new Set(records.filter(event => event.combat.round > 0 && event.combat.turn !== null && event.combat.turn >= 0)
      .map(event => `${event.combat.round}:${event.combat.turn}`))
    const startedAt = starts[0]?.timestamp ?? null
    const endedAt = last?.type === 'combatEnd' ? last.timestamp : null
    const elapsed = startedAt && endedAt && starts.length === 1 && ends.length === 1
      ? (Date.parse(endedAt) - Date.parse(startedAt)) / 1000 : null
    return {
      uuid, name: records.findLast(event => event.combat.name)?.combat.name ?? uuid,
      hasPartyActivity: records.some(event => [event.source, event.target]
        .some(reference => partyActorUuid(reference) || linkedSummonerUuid(reference, aliases))),
      firstEventAt: records[0].timestamp, lastEventAt: records.at(-1).timestamp,
      startedAt, endedAt, durationSeconds: elapsed !== null && elapsed >= 0 ? elapsed : null,
      status: !last ? 'unknown' : endedAt ? 'ended' : 'inProgress',
      roundsObserved: rounds.size, turnsObserved: turns.size,
      round: last?.combat.round ?? records.at(-1).combat.round,
      turn: last?.combat.turn ?? records.at(-1).combat.turn,
      summary: summarizePartyDamage(records.filter(event => !reversed.has(event.id)), summaryOptions),
    }
  }).sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt) || a.uuid.localeCompare(b.uuid))
}

export function selectCombatSummary(combats, uuid, { publicOnly = false } = {}) {
  const visible = publicOnly ? combats.filter(combat => combat.hasPartyActivity) : combats
  const selected = visible.find(combat => combat.uuid === uuid) ?? visible[0] ?? null
  return {
    combats: visible.map(({ summary: _summary, ...metadata }) => metadata),
    combat: selected,
  }
}
