import { linkedSummonerUuid, partyActorAliases, partyActorUuid, summarizePartyDamage } from './party-damage.js'

const combatTotals = summary => Object.fromEntries(['damageDealt', 'damageTaken', 'healingDone',
  'healingReceived', 'attacks', 'itemUses'].map(key => [key, summary[key]]))

/** Group historical party references, including deleted actors and undone activity. */
export function summarizeActors(events, combats, summaryOptions = {}) {
  const groups = new Map()
  const seen = new Set()
  const unique = []
  const reversed = new Set(events.flatMap(event => event.data?.isUndo ? event.data.reversesEventIds ?? [] : []))
  const combatMetadata = new Map(combats.map(combat => [combat.uuid, combat]))
  for (const event of events) {
    if (!['attack', 'd20Roll', 'itemUse', 'damage', 'healing'].includes(event.type) || seen.has(event.id)
      || typeof event.timestamp !== 'string' || !Number.isFinite(Date.parse(event.timestamp))) continue
    seen.add(event.id)
    unique.push(event)
    const references = new Map([event.source, event.target].map(reference => [partyActorUuid(reference), reference]))
    references.delete(null)
    for (const [uuid, reference] of references) {
      if (!groups.has(uuid)) groups.set(uuid, { actorUuid: uuid, name: reference.name ?? uuid,
        firstEventAt: event.timestamp, lastEventAt: event.timestamp, records: [] })
      const group = groups.get(uuid)
      if (event.timestamp < group.firstEventAt) group.firstEventAt = event.timestamp
      if (event.timestamp >= group.lastEventAt) {
        group.lastEventAt = event.timestamp
        group.name = reference.name ?? group.name
      }
    }
  }
  const aliases = partyActorAliases(unique)
  const summonOwner = reference => linkedSummonerUuid(reference, aliases)
  for (const event of unique) {
    const owners = new Set([event.source, event.target].flatMap(reference => [partyActorUuid(reference), summonOwner(reference)]))
    owners.delete(null)
    for (const uuid of owners) {
      const group = groups.get(uuid)
      if (!group) continue
      group.firstEventAt = event.timestamp < group.firstEventAt ? event.timestamp : group.firstEventAt
      group.lastEventAt = event.timestamp > group.lastEventAt ? event.timestamp : group.lastEventAt
      group.records.push(event) // An owner/summon interaction belongs to the combined scope once.
    }
  }
  return Array.from(groups.values(), ({ records, ...actor }) => {
    const summarize = (records, actorUuidForReference = partyActorUuid) => {
      const summary = summarizePartyDamage(records.filter(event => !reversed.has(event.id)), {
        ...summaryOptions, actorUuid: actor.actorUuid, actorUuidForReference,
      })
      for (const row of summary.actors) row.name = actor.name
      for (const item of summary.items) item.actorName = actor.name
      return summary
    }
    const combinedOwner = reference => partyActorUuid(reference) ?? summonOwner(reference)
    const byCombat = new Map()
    for (const event of records) {
      if (event.data?.isUndo || !combatMetadata.has(event.combat?.uuid)) continue
      if (!byCombat.has(event.combat.uuid)) byCombat.set(event.combat.uuid, [])
      byCombat.get(event.combat.uuid).push(event)
    }
    return { ...actor, summary: summarize(records), summonSummary: summarize(records, summonOwner),
      combinedSummary: summarize(records, combinedOwner),
      combats: Array.from(byCombat, ([uuid, records]) => {
        const metadata = combatMetadata.get(uuid)
        const totals = summarize(records)
        return { uuid, name: metadata.name, startedAt: metadata.startedAt, lastEventAt: metadata.lastEventAt,
          status: metadata.status, ...combatTotals(totals),
          summonTotals: combatTotals(summarize(records, summonOwner)),
          combinedTotals: combatTotals(summarize(records, combinedOwner)) }
      }).sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt) || a.uuid.localeCompare(b.uuid)),
    }
  }).sort((a, b) => a.name.localeCompare(b.name) || a.actorUuid.localeCompare(b.actorUuid))
}

export function selectActorSummary(actors, uuid) {
  return {
    actors: actors.map(({ actorUuid, name, firstEventAt, lastEventAt }) => ({ actorUuid, name, firstEventAt, lastEventAt })),
    actor: actors.find(actor => actor.actorUuid === uuid) ?? actors[0] ?? null,
  }
}
