import test from 'node:test'
import assert from 'node:assert/strict'
import { COLLECTION, SETTINGS } from '../scripts/constants.js'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { canViewStats, getStatsViews } from '../scripts/ui/permissions.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'

async function setup() {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const clients = {}
  for (const id of ['gm-a', 'gm-b', 'player']) {
    const game = world.client(id)
    const storage = new CampaignStatsStorageService({ getGame: () => game })
    const channel = new CollectionChannel({ getGame: () => game, getHooks: () => world.hooks, storage })
    clients[id] = { game, storage, channel }
    await channel.start()
  }
  return { ...memory, world, clients }
}

test('one GM persists local and forwarded player reports exactly once', async () => {
  const { clients, world, calls } = await setup()
  const gm = clients['gm-a']
  const player = clients.player
  assert.equal(gm.storage.ready, true)
  assert.equal(clients['gm-b'].storage.ready, false)
  assert.equal(player.storage.ready, false)
  assert.equal((await player.channel.submitEvents([rawEvent()])).status, 'forwarded')
  await world.socket.flush()
  assert.equal(gm.storage.getStatus().eventCount, 1)
  const repeated = await gm.channel.submitEvents([rawEvent()])
  assert.equal(repeated.status, 'stored')
  assert.equal(repeated.duplicates, 1)
  assert.equal(calls.writes.length, 1)
  assert.equal(player.channel.getStatus().lastSubmission.status, 'forwarded')
})

test('active GM handoff reopens persisted history and blocks the former writer', async () => {
  const { clients, world } = await setup()
  await clients['gm-a'].channel.submitEvents([rawEvent()])
  world.setWriter('gm-b')
  await world.hooks.trigger('userConnected', world.users.get('gm-a'), false)
  assert.equal(clients['gm-a'].storage.ready, false)
  assert.equal(clients['gm-b'].storage.ready, true)
  assert.equal(clients['gm-b'].storage.getStatus().eventCount, 1)
  await assert.rejects(clients['gm-a'].storage.appendEvents([rawEvent()]), /active GM/)
  await clients.player.channel.submitEvents([rawEvent({ workflowId: 'second-workflow' })])
  await world.socket.flush()
  assert.equal(clients['gm-b'].storage.getStatus().eventCount, 2)
  // Former writer returns with a fresh index, not its previous cached totals.
  world.setWriter('gm-a')
  await world.hooks.trigger('userConnected', world.users.get('gm-a'), true)
  assert.equal(clients['gm-a'].storage.getStatus().eventCount, 2)
})

test('without an active GM events are skipped and never replayed later', async () => {
  const { clients, world } = await setup()
  world.setWriter(null)
  await world.hooks.trigger('userConnected')
  assert.deepEqual(await clients.player.channel.submitEvents([rawEvent()]), { status: 'skipped', reason: 'noActiveGM' })
  world.setWriter('gm-b')
  await world.hooks.trigger('userConnected')
  await world.socket.flush()
  assert.equal(clients['gm-b'].storage.getStatus().eventCount, 0)
  await clients.player.channel.submitEvents([rawEvent({ workflowId: 'new-workflow' })])
  await world.socket.flush()
  assert.equal(clients['gm-b'].storage.getStatus().eventCount, 1)
})

test('disabled collection and disabled Midi-QOL are respected', async () => {
  const { clients, world, calls } = await setup()
  world.values.set(SETTINGS.ENABLED, false)
  assert.deepEqual(await clients.player.channel.submitEvents([rawEvent()]), { status: 'skipped', reason: 'disabled' })
  world.values.set(SETTINGS.ENABLED, true)
  world.values.set(SETTINGS.COLLECT_FROM_MIDI_QOL, false)
  await assert.rejects(clients.player.channel.submitEvents([rawEvent({ collector: 'midi-qol' })]), /Midi-QOL/)
  await world.socket.flush()
  assert.equal(calls.writes.length, 0)
})

test('invalid event batches never partially persist and the channel remains usable', async () => {
  const { clients } = await setup()
  const channel = clients['gm-a'].channel
  await assert.rejects(channel.submitEvents([rawEvent(), rawEvent({ data: { amount: -1 } })]), /valid number/)
  await assert.rejects(channel.submitEvents(Array.from({ length: COLLECTION.MAX_BATCH_EVENTS + 1 }, rawEvent)), /at most/)
  await assert.rejects(channel.submitEvents([rawEvent({ extra: 'x'.repeat(COLLECTION.MAX_MESSAGE_BYTES) })]), /too large/)
  assert.equal(clients['gm-a'].storage.getStatus().eventCount, 0)
  assert.equal((await channel.submitEvents([rawEvent()])).appended, 1)
})

test('players cannot submit combat lifecycle events or access raw maintenance operations', async () => {
  const { clients } = await setup()
  for (const type of ['combatStart', 'combatEnd', 'combatRound', 'combatTurn']) {
    await assert.rejects(clients.player.channel.submitEvents([rawEvent({ type })]), /Only GM/)
  }
  await assert.rejects(clients.player.storage.readEvents(), /active GM/)
  await assert.rejects(clients.player.storage.listEventChunks(), /active GM/)
  await assert.rejects(clients.player.storage.clearEvents(), /active GM/)
})

test('stale targets, unsupported protocols, and maintenance socket actions are ignored', async () => {
  const { clients, world, calls } = await setup()
  const base = { type: 'events', protocolVersion: 1, targetGMId: 'gm-a', senderId: 'player', events: [rawEvent()] }
  for (const overrides of [{ targetGMId: 'gm-b' }, { protocolVersion: 999 }, { type: 'clearEvents' }]) {
    world.socket.emit(COLLECTION.SOCKET, { ...base, ...overrides })
    await world.socket.flush()
  }
  assert.equal(calls.writes.length, 0)
  assert.equal(clients['gm-a'].storage.getStatus().eventCount, 0)
})

test('invalid socket observations are rejected without breaking subsequent delivery', async t => {
  t.mock.method(console, 'error', () => {})
  const { clients, world } = await setup()
  const message = { type: 'events', protocolVersion: 1, targetGMId: 'gm-a', senderId: 'missing', events: [rawEvent()] }
  world.socket.emit(COLLECTION.SOCKET, message)
  await world.socket.flush()
  assert.equal(clients['gm-a'].channel.getStatus().lastSubmission.status, 'failed')
  world.socket.emit(COLLECTION.SOCKET, { ...message, senderId: 'player' })
  await world.socket.flush()
  assert.equal(clients['gm-a'].storage.getStatus().eventCount, 1)
})

test('service retries a failed write with fresh metadata and preserves the original event', async () => {
  const { clients, failWrites } = await setup()
  const channel = clients['gm-a'].channel
  failWrites(() => true)
  await assert.rejects(channel.submitEvents([rawEvent()]), /Simulated/)
  assert.equal(clients['gm-a'].storage.getStatus().reason, 'writeFailed')
  failWrites(null)
  assert.equal((await channel.submitEvents([rawEvent()])).appended, 1)
  assert.equal(clients['gm-a'].storage.getStatus().eventCount, 1)
})

test('channel startup and teardown are idempotent and expose environment diagnostics', async () => {
  const { clients, world } = await setup()
  const channel = clients.player.channel
  const previous = world.hooks.count('userConnected')
  await channel.start()
  assert.equal(world.hooks.count('userConnected'), previous)
  assert.deepEqual(channel.getStatus().versions, { foundry: '14.test', system: '6.test', midiQol: '14.test', midiQolActive: true })
  channel.stop()
  channel.stop()
  assert.equal(world.hooks.count('userConnected'), previous - 1)
  await assert.rejects(channel.submitEvents([rawEvent()]), /not started/)
})

test('player access permits party views while GM View stays restricted', async () => {
  const { world, clients } = await setup()
  const playerGame = clients.player.game
  assert.equal(canViewStats(playerGame), false)
  assert.deepEqual(getStatsViews(playerGame), [])
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  assert.deepEqual(getStatsViews(playerGame).map(view => view.id), ['global', 'combat', 'actor'])
  assert.deepEqual(getStatsViews(clients['gm-a'].game).map(view => view.id), ['global', 'combat', 'actor', 'gm'])
})

test('players receive only party aggregates from the active GM and only when viewing is allowed', async () => {
  const { world, clients } = await setup()
  await clients['gm-a'].channel.submitEvents([rawEvent(), rawEvent({ workflowId: 'secret-workflow',
    source: { actorUuid: 'Actor.secret', group: 'other' }, item: { uuid: 'Item.secret', name: 'Secret ability' } })])
  const applicationId = 'a'.repeat(64)
  const healing = rawEvent({ type: 'healing', target: { actorUuid: 'Actor.hero', group: 'party' }, data: { amount: 4, applicationId } })
  await clients['gm-a'].channel.submitEvents([healing])
  assert.equal(await clients.player.channel.getPartyDamageSummary(), null)
  assert.equal(await clients['gm-b'].channel.getPartyDamageSummary(), null)
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const pending = clients.player.channel.getPartyDamageSummary()
  await world.socket.flush()
  const summary = await pending
  assert.equal(summary.damageDealt, 7)
  assert.equal(summary.healingDone, 4)
  assert.equal(summary.healingReceived, 4)
  assert.equal(summary.actors.length, 1)
  assert.equal(JSON.stringify(summary).includes('secret'), false)
  await clients['gm-a'].channel.submitEvents([{ ...healing, occurrenceId: 'undo-heal', data: { amount: 0, applicationId, isUndo: true, reversesEventIds: ['f'.repeat(64)] } }])
  const refresh = clients.player.channel.getPartyDamageSummary()
  await world.socket.flush()
  assert.equal((await refresh).healingDone, 0) // GM resolved the real references, ignoring the supplied one.
  for (const client of Object.values(clients)) client.channel.stop()
})
