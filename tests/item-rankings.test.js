import test from 'node:test'
import assert from 'node:assert/strict'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { SETTINGS } from '../scripts/constants.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'

const spell = { uuid: 'Actor.hero.Item.storm', name: 'Storm', type: 'spell' }
const weapon = { uuid: 'Actor.hero.Item.sword', name: 'Sword', type: 'weapon' }
const use = (workflowId, item = spell) => rawEvent({ workflowId, type: 'itemUse', item, target: null, data: {} })
const damage = (workflowId, amount, nonCriticalMax, overrides = {}) => rawEvent({ workflowId, item: spell,
  data: { amount, nonCriticalMax }, ...overrides })

async function setup(t) {
  const world = createWorld({ pack: createPack().pack })
  const clients = {}
  for (const id of ['gm-a', 'player']) {
    const game = world.client(id)
    const storage = new CampaignStatsStorageService({ getGame: () => game })
    const channel = new CollectionChannel({ getGame: () => game, getHooks: () => world.hooks, storage })
    await channel.start()
    clients[id] = { channel, storage }
    t.after(() => channel.stop())
  }
  return { world, gm: clients['gm-a'], player: clients.player }
}

test('item rankings use weighted known maxima, one use per AoE, all uses for averages, and a measured-use threshold', async t => {
  const { gm, player, world } = await setup(t)
  const reports = [use('cast1'), damage('cast1', 12, 10), damage('cast1', 6, 10, { occurrenceId: 'secondTarget' }),
    use('cast2'), damage('cast2', 0, 20), use('cast3'), damage('cast3', 30, 10, { data: { amount: 30, nonCriticalMax: 10, isCritical: true } }),
    damage('cast3', 5, null, { occurrenceId: 'unknownTarget' }), use('burst', weapon), damage('burst', 30, 10, { item: weapon })]
  await gm.channel.submitEvents(reports)
  await gm.channel.submitEvents(reports)
  const summary = await gm.channel.getPartyDamageSummary()
  const row = summary.items.find(row => row.itemUuid === spell.uuid)
  assert.equal(row.uses, 3)
  assert.equal(row.damageDealt, 53)
  assert.equal(row.averageDamageLabel, '17.7')
  assert.equal(row.damageObservations, 5)
  assert.equal(row.knownMaxObservations, 4)
  assert.equal(row.efficiencyUses, 3)
  assert.equal(row.nonCriticalMax, 50)
  assert.equal(row.efficiencyDamage, 48)
  assert.equal(row.efficiencyLabel, '96.0%')
  assert.equal(summary.rankings.totalDamage.item.itemUuid, spell.uuid)
  assert.equal(summary.rankings.averageDamage.item.itemUuid, weapon.uuid)
  assert.equal(summary.rankings.efficiency.item.itemUuid, spell.uuid)
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1) // No new event or manual cache reset.
  const updated = await gm.channel.getPartyDamageSummary()
  assert.equal(updated.rankings.efficiency.item.itemUuid, weapon.uuid)
  assert.equal(updated.rankings.efficiency.item.efficiencyLabel, '300.0%')
  for (const scoped of [await gm.channel.getCombatSummary('Combat.battle'), await gm.channel.getActorSummary('Actor.hero')]) {
    const data = scoped.combat?.summary ?? scoped.actor.summary
    assert.equal(data.minimumUsesForEfficiency, 1)
    assert.equal(data.rankings.efficiency.item.itemUuid, weapon.uuid)
  }
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const pending = player.channel.getPartyDamageSummary()
  await world.socket.flush()
  const received = await pending
  assert.equal(received.rankings.efficiency.item.efficiencyLabel, '300.0%')
  assert.equal(JSON.stringify(received).includes('useKeys'), false)
})

test('legacy/unmatched damage stays in totals but does not invent averages or qualifying completed uses', async t => {
  const { gm, world } = await setup(t)
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1)
  await gm.channel.submitEvents([damage('legacy', 9, null), use('new'), damage('new', 5, 10)])
  const { items, rankings } = await gm.channel.getPartyDamageSummary()
  assert.equal(items[0].damageDealt, 14)
  assert.equal(items[0].averageDamagePerUse, null)
  assert.equal(items[0].knownMaxObservations, 1)
  assert.equal(items[0].efficiencyDamage, 5)
  assert.equal(items[0].efficiencyLabel, '50.0%')
  assert.equal(rankings.averageDamage.item, null)
  assert.equal(rankings.totalDamage.item.itemUuid, spell.uuid)
})

test('cross-scope Undo removes damage and maxima but retains uses; reapplication restores the sample once', async t => {
  const { gm } = await setup(t)
  const applicationId = 'a'.repeat(64)
  const original = damage('cast3', 8, 10, { data: { amount: 8, nonCriticalMax: 10, applicationId } })
  await gm.channel.submitEvents([use('cast1'), damage('cast1', 8, 10), use('cast2'), damage('cast2', 8, 10), use('cast3'), original])
  assert.equal((await gm.channel.getPartyDamageSummary()).items[0].efficiencyLabel, '80.0%')
  await gm.channel.submitEvents([{ ...original, combat: null, occurrenceId: 'undo', data: { amount: 0, applicationId, isUndo: true } }])
  const reversed = (await gm.channel.getCombatSummary('Combat.battle')).combat.summary.items[0]
  assert.equal(reversed.uses, 3)
  assert.equal(reversed.damageDealt, 16)
  assert.equal(reversed.averageDamageLabel, '5.3')
  assert.equal(reversed.nonCriticalMax, 20)
  assert.equal(reversed.efficiencyUses, 2)
  assert.equal(reversed.efficiencyEligible, false)
  await gm.channel.submitEvents([{ ...original, occurrenceId: 'reapply' }])
  const reapplied = (await gm.channel.getPartyDamageSummary()).items[0]
  assert.equal(reapplied.damageDealt, 24)
  assert.equal(reapplied.uses, 3)
  assert.equal(reapplied.efficiencyLabel, '80.0%')
})

test('misses and non-damaging uses lower damage per use without fabricating maximum-damage measurements', async t => {
  const { gm } = await setup(t)
  await gm.channel.submitEvents([use('hit'), damage('hit', 12, 20), use('miss'), use('noDamage')])
  const summary = await gm.channel.getPartyDamageSummary()
  assert.equal(summary.items[0].averageDamagePerUse, 4)
  assert.equal(summary.items[0].efficiencyUses, 1)
  assert.equal(summary.items[0].efficiencyEligible, false)
  assert.equal(summary.rankings.efficiency.spell, null)
  assert.equal(summary.rankings.averageDamage.spell.averageDamagePerUse, 4)
})
