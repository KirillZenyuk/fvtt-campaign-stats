import test from 'node:test'
import assert from 'node:assert/strict'
import { CompendiumChunkStorageAdapter } from '../scripts/storage/compendium-chunk-storage-adapter.js'
import { normalizeEvent } from '../scripts/events/normalized-event.js'
import { MODULE_ID, SETTINGS, STORAGE } from '../scripts/constants.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'

function setup(options = {}) {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const client = world.client('gm-a')
  const adapter = new CompendiumChunkStorageAdapter({ getGame: () => client, ...options })
  return { ...memory, world, client, adapter }
}
const event = (id, overrides = {}) => normalizeEvent(rawEvent({ workflowId: `workflow-${id}`, ...overrides }))

test('deduplicates within batches, retries, different dates, and after a fresh adapter starts', async () => {
  const { adapter, client } = setup()
  await adapter.initialize()
  const first = await event(1)
  assert.deepEqual(await adapter.appendEvents([first, first]), { appended: 1, duplicates: 1, chunks: ['2026-11-12-0001'] })
  assert.equal((await adapter.appendEvents([{ ...first, timestamp: '2026-11-13T12:00:00.000Z' }])).duplicates, 1)
  const restarted = new CompendiumChunkStorageAdapter({ getGame: () => client })
  assert.equal((await restarted.initialize()).eventCount, 1)
  assert.equal((await restarted.appendEvents([first])).duplicates, 1)
})

test('concurrent appends serialize and do not lose distinct events or create duplicate chunks', async () => {
  const { adapter } = setup()
  await adapter.initialize()
  const events = await Promise.all(Array.from({ length: 12 }, (_, id) => event(id)))
  await Promise.all(events.map(entry => adapter.appendEvents([entry])))
  const status = await adapter.getStatus()
  assert.equal(status.eventCount, 12)
  assert.equal(status.chunkCount, 1)
})

test('chunks roll over by event count; retries across closed chunks do not duplicate events', async () => {
  const { adapter } = setup({ maxEvents: 2 })
  await adapter.initialize()
  const entries = await Promise.all(Array.from({ length: 5 }, (_, id) => event(id)))
  await adapter.appendEvents(entries)
  assert.deepEqual((await adapter.listEventChunks()).map(chunk => chunk.eventCount), [2, 2, 1])
  assert.equal((await adapter.appendEvents(entries)).duplicates, 5)
  assert.equal((await adapter.readEvents()).length, 5)
})

test('UTF-8 payload size rolls chunks over before the configured byte limit', async () => {
  const { adapter } = setup({ maxBytes: 2400 })
  await adapter.initialize()
  const entries = await Promise.all([1, 2, 3].map(id => event(id, { item: { uuid: 'Item.sword', name: 'Меч'.repeat(20) } })))
  await adapter.appendEvents(entries)
  const chunks = await adapter.listEventChunks()
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every(chunk => chunk.byteSize <= 2400))
  assert.equal((await adapter.getStatus()).eventCount, 3)
})

test('oversized or invalid events reject the entire batch before any write', async () => {
  const { adapter, calls } = setup()
  await adapter.initialize()
  const valid = await event(1)
  await assert.rejects(adapter.appendEvents([valid, { ...valid, id: 'huge', extra: 'x'.repeat(STORAGE.MAX_EVENT_BYTES) }]), /size/)
  await assert.rejects(adapter.appendEvents([valid, { ...valid, timestamp: 'invalid' }]), /timestamp/)
  assert.equal(calls.writes.length, 0)
  assert.equal((await adapter.getStatus()).eventCount, 0)
})

test('current metadata loads without reading any payloads; date queries only load matching chunks', async () => {
  const { adapter, calls, client } = setup()
  await adapter.initialize()
  await adapter.appendEvents([await event(1), await event(2, { timestamp: '2026-11-13T12:00:00.000Z' })])
  calls.loads.length = 0
  const fresh = new CompendiumChunkStorageAdapter({ getGame: () => client })
  await fresh.initialize()
  await fresh.getStatus()
  await fresh.listEventChunks()
  assert.equal(calls.loads.length, 0)
  const selected = await fresh.readEvents({ from: '2026-11-13T00:00:00Z', to: '2026-11-13T23:59:59Z' })
  assert.equal(selected.length, 1)
  assert.equal(calls.loads.length, 1)
  assert.ok(calls.index.at(-1).fields.includes(`flags.${MODULE_ID}.chunk`))
})

test('legacy migration preserves original event bodies and skips unrelated documents', async () => {
  const { adapter, seed, documents, calls } = setup()
  const oldEvent = { id: 'old-id', timestamp: '2026-10-29T12:00:00.000Z', customData: { keep: true } }
  seed({ _id: 'legacy', flags: { [MODULE_ID]: { payload: {
    kind: 'eventChunk', schemaVersion: 1, chunkKey: '2026-10-29', events: [oldEvent],
    createdAt: oldEvent.timestamp, updatedAt: oldEvent.timestamp,
  } } } })
  seed({ _id: 'unrelated', flags: { anotherModule: { keep: true } } })
  const status = await adapter.initialize()
  assert.equal(status.schemaVersion, 2)
  assert.equal(status.eventCount, 1)
  assert.deepEqual(await adapter.readEvents(), [oldEvent])
  assert.equal(calls.writes.length, 1)
  assert.equal(documents.get('legacy').getFlag(MODULE_ID, 'payload').schemaVersion, 2)
  assert.deepEqual(await adapter.clearEvents(), { deletedChunks: 1 })
  assert.ok(documents.has('unrelated'))
})

test('future storage versions are refused without rewriting history or world schema', async () => {
  const { adapter, world, calls, seed } = setup()
  world.values.set(SETTINGS.STORAGE_SCHEMA_VERSION, 999)
  await assert.rejects(adapter.initialize(), /Unsupported storage schema/)
  assert.equal(world.settingWrites.length, 0)
  world.values.set(SETTINGS.STORAGE_SCHEMA_VERSION, 1)
  seed({ flags: { [MODULE_ID]: { payload: { kind: 'eventChunk', schemaVersion: 999 } } } })
  await assert.rejects(adapter.initialize(), /Unsupported storage schema/)
  assert.equal(calls.writes.length, 0)
  assert.equal(world.settingWrites.length, 0)
})

test('partial batch failures can retry safely after reopening the index', async () => {
  const { adapter, failWrites, calls } = setup({ maxEvents: 1 })
  await adapter.initialize()
  const entries = await Promise.all([1, 2, 3].map(id => event(id)))
  failWrites(() => calls.writes.length === 1)
  await assert.rejects(adapter.appendEvents(entries), /Simulated/)
  assert.equal((await adapter.getStatus()).ready, false)
  failWrites(null)
  await adapter.initialize()
  const result = await adapter.appendEvents(entries)
  assert.equal(result.duplicates, 1)
  assert.equal(result.appended, 2)
  assert.equal((await adapter.readEvents()).length, 3)
})

test('losing GM authority while loading a chunk prevents the following write', async () => {
  const { adapter, world, beforeLoad, calls } = setup()
  await adapter.initialize()
  await adapter.appendEvents([await event(1)])
  beforeLoad(() => world.setWriter('gm-b'))
  await assert.rejects(adapter.appendEvents([await event(2)]), /active GM/)
  assert.equal(calls.writes.length, 1)
})

test('returned events and metadata are detached copies; clear resets status and dedupe', async () => {
  const { adapter } = setup()
  await adapter.initialize()
  const first = await event(1)
  await adapter.appendEvents([first])
  const events = await adapter.readEvents()
  events[0].data.amount = 100
  const chunks = await adapter.listEventChunks()
  chunks[0].eventCount = 999
  assert.equal((await adapter.readEvents())[0].data.amount, 7)
  assert.equal((await adapter.getStatus()).eventCount, 1)
  await adapter.clearEvents()
  assert.equal((await adapter.getStatus()).eventCount, 0)
  assert.equal((await adapter.appendEvents([first])).appended, 1)
  await assert.rejects(adapter.readEvents({ from: 'invalid' }), /date range/)
})

test('raw storage initialization, writes, reads, and clear require the active GM', async () => {
  const { world, adapter } = setup()
  await adapter.initialize()
  world.setWriter('gm-b')
  await assert.rejects(adapter.appendEvents([await event(1)]), /active GM/)
  await assert.rejects(adapter.readEvents(), /active GM/)
  await assert.rejects(adapter.clearEvents(), /active GM/)
  await assert.rejects(adapter.initialize(), /active GM/)
})

test('cancelled document updates and deletions do not report successful persistence', async () => {
  const { adapter, documents, pack } = setup()
  await adapter.initialize()
  await adapter.appendEvents([await event(1)])
  const document = documents.values().next().value
  const update = document.update
  document.update = async () => undefined
  await assert.rejects(adapter.appendEvents([await event(2)]), /cancelled/)
  document.update = update
  await adapter.initialize()
  assert.equal((await adapter.getStatus()).eventCount, 1)
  pack.documentClass.deleteDocuments = async () => []
  await assert.rejects(adapter.clearEvents(), /cancelled/)
  assert.equal((await adapter.getStatus()).ready, false)
  assert.equal(documents.size, 1)
})
