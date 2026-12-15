import test from 'node:test'
import assert from 'node:assert/strict'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { registerFoundryCombatCollector } from '../scripts/collectors/foundry-combat.js'
import { SETTINGS } from '../scripts/constants.js'
import { createHooks, createPack, createWorld, rawEvent } from './helpers/foundry.js'

async function setup(t, { round = 0, turn = null } = {}) {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  let clock = Date.parse('2026-11-21T09:00:00Z')
  const combat = { uuid: 'Combat.battle', id: 'battle', name: 'Battle', round, turn, _stats: { modifiedTime: clock } }
  const clients = {}
  for (const id of ['gm-a', 'gm-b', 'player']) {
    const game = world.client(id)
    game.combats = [combat]
    const storage = new CampaignStatsStorageService({ getGame: () => game })
    const channel = new CollectionChannel({ getGame: () => game, getHooks: () => world.hooks, storage })
    await channel.start()
    const hooks = createHooks()
    const collector = registerFoundryCombatCollector(channel, { getGame: () => game, hooks, now: () => new Date(clock) })
    clients[id] = { game, storage, channel, hooks, collector }
    t.after(() => { collector.stop(); channel.stop() })
  }
  const trigger = async (hook, ...args) => Promise.all(Object.values(clients).map(client => client.hooks.trigger(hook, ...args)))
  const update = async changed => {
    combat.previous = { round: combat.round, turn: combat.turn }
    Object.assign(combat, changed, { _stats: { modifiedTime: clock += 1000 } })
    await trigger('updateCombat', combat, changed, {}, 'gm-b')
  }
  const remove = async () => { clock += 1000; await trigger('deleteCombat', combat, {}, 'gm-b') }
  return { ...memory, world, clients, combat, trigger, update, remove, gm: clients['gm-a'] }
}

test('only the active GM records committed combat changes, independent of Midi, and deletion preserves the summary', async t => {
  const { clients, gm, world, combat, trigger, update, remove } = await setup(t)
  world.values.set(SETTINGS.COLLECT_FROM_MIDI_QOL, false)
  for (const client of Object.values(clients)) client.game.modules.get('midi-qol').active = false
  await trigger('createCombat', combat)
  await trigger('combatStart', combat, { round: 1, turn: 0 }) // A cancellable pre-update hook is not collected.
  assert.equal(gm.storage.getStatus().eventCount, 0)
  await update({ round: 1, turn: 0 })
  await trigger('updateCombat', combat, { round: 1, turn: 0 }) // Repeated notification.
  assert.equal(gm.storage.getStatus().eventCount, 3)
  await update({ active: false }) // Switching the tracked combat is not an end.
  await update({ turn: 1 })
  await update({ round: 2, turn: 0 })
  await gm.channel.submitEvents([rawEvent({ combat: { uuid: combat.uuid, round: 1, turn: 1 } })])
  await remove()
  await trigger('deleteCombat', combat) // Durable identity prevents duplicate end records.
  const events = await gm.storage.readEvents()
  assert.equal(events.length, 8)
  assert.equal(events.filter(event => event.type === 'combatStart').length, 1)
  assert.equal(events.filter(event => event.type === 'combatEnd').length, 1)
  assert.equal(events.filter(event => event.type === 'combatRound').length, 2)
  assert.equal(events.filter(event => event.type === 'combatTurn').length, 3)
  assert.equal(clients['gm-b'].storage.ready, false)
  const { combat: summary } = await gm.channel.getCombatSummary()
  assert.equal(summary.uuid, combat.uuid)
  assert.equal(summary.name, 'Battle')
  assert.equal(summary.status, 'ended')
  assert.equal(summary.roundsObserved, 2)
  assert.equal(summary.turnsObserved, 3)
  assert.equal(summary.durationSeconds, 4)
  assert.equal(summary.summary.damageDealt, 7)
  assert.equal(summary.summary.attacks, 0)
})

test('mid-combat collection, rewinding, and reload do not invent a start or inflate observed positions', async t => {
  const { gm, combat, update } = await setup(t, { round: 4, turn: 0 })
  await update({ turn: 1 })
  await update({ turn: 0 })
  await update({ turn: 1 })
  gm.collector.stop()
  const reloaded = registerFoundryCombatCollector(gm.channel, { getGame: () => gm.game, hooks: gm.hooks })
  t.after(() => reloaded.stop())
  await update({ round: 5, turn: 0 })
  const { combat: summary } = await gm.channel.getCombatSummary(combat.uuid)
  assert.equal(summary.startedAt, null)
  assert.equal(summary.durationSeconds, null)
  assert.equal(summary.roundsObserved, 2)
  assert.equal(summary.turnsObserved, 3)
  assert.equal(summary.status, 'inProgress')
  assert.equal((await gm.storage.readEvents()).filter(event => event.type === 'combatStart').length, 0)
})

test('reset/restart has distinct lifecycle identities and does not claim one continuous duration', async t => {
  const { gm, update, remove } = await setup(t)
  await update({ round: 1, turn: 0 })
  await update({ round: 2, turn: 0 })
  await update({ round: 0, turn: null })
  await update({ round: 1, turn: 0 })
  await update({ round: 0, turn: null })
  const beforeDelete = gm.storage.getStatus().eventCount
  await remove() // An already-reset/unstarted document does not add another end.
  assert.equal(gm.storage.getStatus().eventCount, beforeDelete)
  const events = await gm.storage.readEvents()
  assert.equal(events.filter(event => event.type === 'combatStart').length, 2)
  assert.equal(events.filter(event => event.type === 'combatEnd').length, 2)
  const { combat } = await gm.channel.getCombatSummary()
  assert.equal(combat.status, 'ended')
  assert.equal(combat.durationSeconds, null)
  assert.equal(combat.roundsObserved, 2)
  assert.equal(combat.turnsObserved, 2)
})

test('authority handoff continues the same combat without replaying a start', async t => {
  const { gm, clients, world, update, remove } = await setup(t)
  await update({ round: 1, turn: 0 })
  world.setWriter('gm-b')
  await world.hooks.trigger('userConnected', world.users.get('gm-a'), false)
  await update({ turn: 1 })
  await remove()
  assert.equal(gm.collector.getStatus(), 'standby')
  assert.equal(clients['gm-b'].collector.getStatus(), 'combatLifecycle')
  const events = await clients['gm-b'].storage.readEvents()
  assert.equal(events.length, 5)
  assert.equal(events.filter(event => event.type === 'combatStart').length, 1)
  assert.equal((await clients['gm-b'].channel.getCombatSummary()).combat.status, 'ended')
})

test('pausing or losing all GMs skips lifecycle records without fabricating history on return', async t => {
  const { gm, world, update, documents } = await setup(t)
  world.values.set(SETTINGS.ENABLED, false)
  await update({ round: 1, turn: 0 })
  assert.equal(gm.collector.getStatus(), 'disabled')
  world.values.set(SETTINGS.ENABLED, true)
  world.setWriter(null)
  await update({ turn: 1 })
  assert.equal(documents.size, 0)
  world.setWriter('gm-a')
  await update({ turn: 2 })
  const events = await gm.storage.readEvents()
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'combatTurn')
  assert.equal((await gm.channel.getCombatSummary()).combat.startedAt, null)
})

test('scoped totals exclude other combats and respect Undo references recorded outside their original scope', async t => {
  const { gm, clients, world } = await setup(t)
  const applicationId = 'a'.repeat(64)
  const original = rawEvent({ data: { amount: 7, applicationId } })
  await gm.channel.submitEvents([original, rawEvent({ workflowId: 'other', combat: { uuid: 'Combat.other' }, data: { amount: 4 } })])
  assert.equal((await gm.channel.getCombatSummary('Combat.battle')).combat.summary.damageDealt, 7)
  await gm.channel.submitEvents([{ ...original, combat: null, occurrenceId: 'undo', data: { amount: 0, applicationId, isUndo: true } }])
  const first = await gm.channel.getCombatSummary('Combat.battle')
  assert.equal(first.combat.summary.damageDealt, 0)
  assert.equal(first.combat.status, 'unknown')
  assert.equal(first.combat.startedAt, null)
  assert.equal((await gm.channel.getCombatSummary('Combat.other')).combat.summary.damageDealt, 4)
  assert.equal((await gm.channel.getPartyDamageSummary()).damageDealt, 4)
  first.combat.summary.damageDealt = 999
  assert.equal((await gm.channel.getCombatSummary('Combat.battle')).combat.summary.damageDealt, 0)
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const pending = clients.player.channel.getCombatSummary('Combat.battle')
  await world.socket.flush()
  const publicSummary = await pending
  assert.equal(publicSummary.combat.uuid, 'Combat.battle') // Undo does not erase the encounter from the selector.
  assert.equal(publicSummary.combat.summary.damageDealt, 0)
  await assert.rejects(gm.channel.getCombatSummary({ uuid: 'Combat.battle' }), /Invalid combat/)
})

test('remote Combat View permits party summaries, hides enemy-only encounters, and observes viewing permissions', async t => {
  const { gm, world, clients, update } = await setup(t)
  await update({ round: 1, turn: 0 })
  await gm.channel.submitEvents([
    rawEvent(),
    rawEvent({ workflowId: 'another', combat: { uuid: 'Combat.other', name: 'Other battle' }, data: { amount: 3 } }),
    rawEvent({ workflowId: 'secret', source: { actorUuid: 'Actor.secret', group: 'other' }, item: { uuid: 'Item.secret', name: 'Secret ability' }, combat: { uuid: 'Combat.secret', name: 'Secret battle' } }),
  ])
  assert.equal((await gm.channel.getCombatSummary()).combats.length, 3)
  assert.equal(await clients.player.channel.getCombatSummary(), null)
  assert.equal(await clients['gm-b'].channel.getCombatSummary(), null)
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const requests = [clients.player.channel.getCombatSummary('Combat.battle'), clients['gm-b'].channel.getCombatSummary('Combat.secret')]
  await world.socket.flush()
  const [player, secondGm] = await Promise.all(requests)
  assert.equal(player.combat.uuid, 'Combat.battle')
  assert.equal(player.combat.summary.damageDealt, 7)
  assert.equal(player.combats.length, 2)
  assert.equal(JSON.stringify(player).includes('secret'), false)
  assert.equal(JSON.stringify(secondGm).includes('secret'), false)
  assert.equal(JSON.stringify(player).includes('goblin'), false)
  const pending = clients.player.channel.getCombatSummary()
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
  clients.player.channel.stop() // A permission change never yields a cached privileged response.
  await world.socket.flush()
  assert.equal(await pending, null)
})
