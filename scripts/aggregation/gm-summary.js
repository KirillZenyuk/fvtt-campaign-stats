import { PARTICIPANT_GROUPS, SIDES } from '../constants.js'
import { partyActorUuid } from './party-damage.js'
import { summarizeCombats } from './combat-summary.js'

function activeEvents(events) {
  const reversed = new Set(events.flatMap(event => event.data?.isUndo ? event.data.reversesEventIds ?? [] : []))
  const seen = new Set()
  return events.filter(event => {
    if (event.data?.isUndo || reversed.has(event.id) || seen.has(event.id)) return false
    seen.add(event.id)
    return true
  })
}

/** Private aggregates: disposition and party membership are independent axes. */
export function summarizeGmStats(events, { roundsObserved = null } = {}) {
  const counters = id => ({ id, damageDealt: 0, damageTaken: 0, healingDone: 0, healingReceived: 0 })
  const sides = new Map(Object.values(SIDES).map(id => [id, counters(id)]))
  const groups = new Map([...Object.values(PARTICIPANT_GROUPS), 'unattributed'].map(id => [id, counters(id)]))
  const victims = new Map()
  const abilities = new Map()
  const summary = { partyDamageTaken: 0, partyHealingReceived: 0, partyDamageApplications: 0,
    partyHealingApplications: 0, partyOnPartyDamage: 0 }
  const side = reference => sides.has(reference?.side) ? reference.side : SIDES.UNKNOWN
  const credit = (reference, field, amount) => {
    sides.get(side(reference))[field] += amount
    const group = !reference ? 'unattributed' : groups.has(reference.group) ? reference.group : PARTICIPANT_GROUPS.OTHER
    groups.get(group)[field] += amount
  }
  const ability = event => {
    if (side(event.source) !== SIDES.ENEMY || !event.item?.uuid) return null
    if (!abilities.has(event.item.uuid)) abilities.set(event.item.uuid, {
      itemUuid: event.item.uuid, name: event.item.name ?? event.item.uuid,
      sourceName: event.source.name ?? event.source.actorUuid,
      uses: 0, damageDealt: 0, partyDamage: 0, damageApplications: 0,
    })
    return abilities.get(event.item.uuid)
  }
  for (const event of activeEvents(events)) {
    if (event.type === 'itemUse') {
      const row = ability(event)
      if (row) row.uses++
      continue
    }
    const amount = event.data?.amount
    if (!['damage', 'healing'].includes(event.type) || !Number.isFinite(amount) || amount <= 0) continue
    const healing = event.type === 'healing'
    credit(event.source, healing ? 'healingDone' : 'damageDealt', amount)
    credit(event.target, healing ? 'healingReceived' : 'damageTaken', amount)
    const targetUuid = partyActorUuid(event.target)
    if (!healing) {
      const row = ability(event)
      if (row) {
        row.damageDealt += amount
        row.damageApplications++
        if (targetUuid) row.partyDamage += amount
      }
    }
    if (!targetUuid) continue
    if (!victims.has(targetUuid)) victims.set(targetUuid, { actorUuid: targetUuid, name: event.target.name ?? targetUuid,
      damageTaken: 0, damageApplications: 0, healingReceived: 0, healingApplications: 0 })
    const victim = victims.get(targetUuid)
    victim.name = event.target.name ?? victim.name
    victim[healing ? 'healingReceived' : 'damageTaken'] += amount
    victim[healing ? 'healingApplications' : 'damageApplications']++
    summary[healing ? 'partyHealingReceived' : 'partyDamageTaken'] += amount
    summary[healing ? 'partyHealingApplications' : 'partyDamageApplications']++
    if (!healing && partyActorUuid(event.source)) summary.partyOnPartyDamage += amount
  }
  return { ...summary,
    partyDamagePerObservedRound: roundsObserved > 0 ? summary.partyDamageTaken / roundsObserved : null,
    sides: Array.from(sides.values()), groups: Array.from(groups.values()),
    victims: Array.from(victims.values()).sort((a, b) => b.damageApplications - a.damageApplications
      || b.damageTaken - a.damageTaken || a.name.localeCompare(b.name) || a.actorUuid.localeCompare(b.actorUuid)),
    abilities: Array.from(abilities.values()).filter(row => row.damageDealt > 0).sort((a, b) => b.partyDamage - a.partyDamage
      || b.damageDealt - a.damageDealt || a.name.localeCompare(b.name) || a.itemUuid.localeCompare(b.itemUuid)),
  }
}

export function buildGmSummaries(events, combats = summarizeCombats(events)) {
  const active = activeEvents(events) // Resolve reversals before separating combat scopes.
  const byCombat = new Map()
  for (const event of active) {
    if (!event.combat?.uuid) continue
    if (!byCombat.has(event.combat.uuid)) byCombat.set(event.combat.uuid, [])
    byCombat.get(event.combat.uuid).push(event)
  }
  return {
    campaign: summarizeGmStats(active),
    combats: combats.map(({ summary: _party, ...metadata }) => ({
      ...metadata, summary: summarizeGmStats(byCombat.get(metadata.uuid) ?? [], { roundsObserved: metadata.roundsObserved }),
    })),
  }
}

export function selectGmSummary(data, uuid) {
  const metadata = ({ summary: _summary, ...rest }) => rest
  const selected = data.combats.find(combat => combat.uuid === uuid)
  return { combats: data.combats.map(metadata), combat: selected ? metadata(selected) : null,
    summary: selected?.summary ?? data.campaign }
}
