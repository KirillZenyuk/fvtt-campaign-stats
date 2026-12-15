import test from 'node:test'
import assert from 'node:assert/strict'
import { CampaignStatsMaintenanceService } from '../scripts/maintenance/maintenance-service.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { COLLECTION, MODULE_ID, SETTINGS, STORAGE } from '../scripts/constants.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'

async function setup(t, { legacy = null } = {}) {
  const memory = createPack()
  if (legacy) memory.seed({ flags: { [MODULE_ID]: { [STORAGE.FLAGS.PAYLOAD]: {
    kind: STORAGE.KINDS.EVENT_CHUNK, schemaVersion: 1, chunkKey: '2026-11-10', events: [legacy],
  } } } })
  const world = createWorld({ pack: memory.pack })
  const downloads = []
  const dialogs = []
  let confirmation = false
  let failSave = false
  const clients = {}
  for (const id of ['gm-a', 'gm-b', 'player']) {
    const game = world.client(id)
    game.world = { id: '../test:world', title: 'Тестовая кампания' }
    game.modules.set(MODULE_ID, { version: '0.1.test' })
    game.i18n = { localize: key => key }
    const storage = new CampaignStatsStorageService({ getGame: () => game })
    const channel = new CollectionChannel({ getGame: () => game, getHooks: () => world.hooks, storage })
    await channel.start()
    const maintenance = new CampaignStatsMaintenanceService({ getGame: () => game, storage, channel,
      now: () => new Date('2026-11-21T16:05:00Z'),
      saveFile: async (content, type, filename) => {
        if (failSave) throw new Error('Simulated download failure')
        downloads.push({ content, type, filename })
      },
      confirm: async options => { dialogs.push(options); return confirmation },
    })
    clients[id] = { game, storage, channel, maintenance }
    t.after(() => channel.stop())
  }
  return { ...memory, world, clients, gm: clients['gm-a'], downloads, dialogs,
    confirm: value => { confirmation = value }, failSave: value => { failSave = value } }
}

test('raw JSON preserves stored events, Undo references, legacy fields, and export identity without writing history', async t => {
  const legacy = { ...rawEvent({ workflowId: 'legacy', timestamp: '2026-11-10T12:00:00Z' }),
    id: 'b'.repeat(64), dedupeKey: 'legacy-preserved', legacyMarker: { keep: true } }
  const { gm, downloads, world, calls } = await setup(t, { legacy })
  const applicationId = 'a'.repeat(64)
  const original = rawEvent({ data: { amount: 7, applicationId } })
  await gm.channel.submitEvents([original])
  await gm.channel.submitEvents([{ ...original, occurrenceId: 'undo', data: { amount: 0, applicationId, isUndo: true } }])
  const expected = await gm.storage.readEvents()
  const writes = calls.writes.length
  const settingWrites = world.settingWrites.length
  const result = await gm.maintenance.exportRawEvents()
  const saved = downloads[0]
  const data = JSON.parse(saved.content)
  assert.equal(saved.type, 'application/json')
  assert.equal(result.filename, saved.filename)
  assert.equal(/[\\/:*?"<>|]/.test(saved.filename), false)
  assert.equal(data.formatVersion, 1)
  assert.equal(data.kind, 'events')
  assert.equal(data.world.title, 'Тестовая кампания')
  assert.equal(data.module.version, '0.1.test')
  assert.equal(data.schemas.storage, 2)
  assert.equal(data.includesPrivateData, true)
  assert.equal(data.eventCount, expected.length)
  assert.deepEqual(data.events, expected)
  assert.deepEqual(data.events.find(event => event.id === legacy.id), legacy)
  assert.equal(data.events.find(event => event.data.isUndo).data.reversesEventIds.length, 1)
  assert.equal(calls.writes.length, writes)
  assert.equal(world.settingWrites.length, settingWrites)
})

test('aggregate export rebuilds all four views from one raw read, independently of stale UI caches', async t => {
  const { gm, downloads, world } = await setup(t)
  const use = rawEvent({ type: 'itemUse', data: {}, target: null })
  const enemy = { actorUuid: 'Actor.secret', name: 'Secret enemy', group: 'other', side: 'enemy' }
  await gm.channel.submitEvents([use, rawEvent(), rawEvent({ workflowId: 'secret', source: enemy,
    target: { actorUuid: 'Actor.hero', group: 'party' }, item: { uuid: 'Item.secret', name: 'Secret ability' }, data: { amount: 4 } })])
  await gm.channel.getPartyDamageSummary()
  await gm.channel.getGmSummary()
  await gm.storage.appendEvents([{ ...use, workflowId: 'new' }, rawEvent({ workflowId: 'new', data: { amount: 5, nonCriticalMax: 11 } })])
  assert.equal((await gm.channel.getPartyDamageSummary()).damageDealt, 7) // Deliberately stale direct-storage write.
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1)
  const read = gm.storage.readEvents.bind(gm.storage)
  const reads = t.mock.method(gm.storage, 'readEvents', (...args) => read(...args))
  await gm.maintenance.exportAggregates()
  assert.equal(reads.mock.callCount(), 1)
  const data = JSON.parse(downloads[0].content)
  assert.equal(data.kind, 'aggregates')
  assert.equal(data.eventCount, 5)
  assert.equal(data.configuration.minimumUsesForEfficiency, 1)
  assert.equal(data.aggregates.global.damageDealt, 12)
  assert.equal(data.aggregates.global.rankings.efficiency.item.efficiencyEligible, true)
  assert.equal(data.aggregates.combats[0].summary.damageDealt, 12)
  assert.equal(data.aggregates.actors[0].summary.damageDealt, 12)
  assert.equal(data.aggregates.gm.campaign.abilities[0].name, 'Secret ability')
  assert.equal(data.aggregates.gm.campaign.partyDamageTaken, 4)
  assert.equal(data.events, undefined)
})

test('inspection loads only the latest timestamp chunk and returns collector/storage diagnostics and the saved event', async t => {
  const { gm, calls } = await setup(t)
  gm.channel.setCollectorStatus('midiQol', () => 'appliedDamageAndHealing')
  await gm.channel.submitEvents([
    rawEvent({ workflowId: 'middle', timestamp: '2026-11-12T12:00:00Z' }),
    rawEvent({ workflowId: 'latest', timestamp: '2026-11-22T12:00:00Z' }),
    rawEvent({ workflowId: 'storedLaterButOlder', timestamp: '2026-11-11T12:00:00Z' }),
  ])
  const before = calls.loads.length
  const inspect = await gm.maintenance.inspect()
  assert.equal(calls.loads.length - before, 1)
  assert.equal(inspect.lastEvent.workflowId, 'latest')
  assert.equal(inspect.storage.eventCount, 3)
  assert.equal(inspect.storage.chunkCount, 3)
  assert.ok(inspect.storage.payloadBytes > 0)
  assert.equal(inspect.collectors.midiQol, 'appliedDamageAndHealing')
  assert.equal(inspect.versions.foundry, '14.test')
  assert.equal(inspect.activeGMId, 'gm-a')
  inspect.lastEvent.data.amount = 999
  assert.equal((await gm.maintenance.inspect()).lastEvent.data.amount, 7)
})

test('only the active GM can export, inspect, or request reset; maintenance has no socket route', async t => {
  const { gm, clients, world, downloads, dialogs, calls } = await setup(t)
  await gm.channel.submitEvents([rawEvent()])
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const reads = calls.loads.length
  for (const id of ['player', 'gm-b']) for (const method of ['exportRawEvents', 'exportAggregates', 'inspect', 'clearEvents']) {
    await assert.rejects(clients[id].maintenance[method](), /active GM/)
  }
  assert.equal(calls.loads.length, reads)
  assert.equal(dialogs.length, 0)
  assert.equal(downloads.length, 0)
  for (const type of ['exportRawEvents', 'exportAggregates', 'inspect', 'clearEvents']) world.socket.emit(COLLECTION.SOCKET, {
    type, protocolVersion: 1, senderId: 'gm-b', targetGMId: 'gm-a',
  })
  await world.socket.flush()
  assert.equal(downloads.length, 0)
  assert.equal(gm.storage.getStatus().eventCount, 1)
  world.values.set(SETTINGS.ENABLED, false)
  await gm.maintenance.exportRawEvents() // Collection can stay paused during maintenance.
  assert.equal(JSON.parse(downloads[0].content).configuration.enabled, false)
})

test('authority loss during export or reset confirmation prevents downloads and deletion; the new GM can export', async t => {
  const { gm, clients, world, beforeLoad, downloads, calls } = await setup(t)
  await gm.channel.submitEvents([rawEvent()])
  beforeLoad(() => world.setWriter('gm-b'))
  await assert.rejects(gm.maintenance.exportRawEvents(), /active GM/)
  assert.equal(downloads.length, 0)
  beforeLoad(null)
  world.setWriter('gm-a')
  gm.maintenance.confirm = async () => { world.setWriter('gm-b'); return true }
  const writes = calls.writes.length
  await assert.rejects(gm.maintenance.clearEvents(), /active GM/)
  assert.equal(calls.writes.length, writes)
  await clients['gm-b'].maintenance.exportAggregates()
  assert.equal(downloads.length, 1)
  assert.equal(JSON.parse(downloads[0].content).eventCount, 1)
})

test('download failure preserves history and can retry; cancelled/failed reset invalidates only when attempted', async t => {
  const { gm, downloads, failSave, failWrites, confirm } = await setup(t)
  await gm.channel.submitEvents([rawEvent()])
  failSave(true)
  await assert.rejects(gm.maintenance.exportRawEvents(), /download failure/)
  assert.equal(gm.storage.getStatus().eventCount, 1)
  failSave(false)
  await gm.maintenance.exportRawEvents()
  assert.equal(downloads.length, 1)
  const notify = t.mock.method(gm.channel, 'notifyStatus')
  assert.deepEqual(await gm.maintenance.clearEvents(), { cancelled: true })
  assert.equal(notify.mock.callCount(), 0)
  confirm(true)
  failWrites(({ kind }) => kind === 'delete')
  await assert.rejects(gm.maintenance.clearEvents(), /Simulated storage failure/)
  assert.equal(notify.mock.callCount(), 1)
  failWrites(null)
  await gm.maintenance.clearEvents()
  const inspect = await gm.maintenance.inspect()
  assert.equal(inspect.lastEvent, null)
  assert.equal(inspect.storage.eventCount, 0)
})
