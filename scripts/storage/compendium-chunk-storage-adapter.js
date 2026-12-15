import { MODULE_ID, SETTINGS, STORAGE } from '../constants.js'
import { assertActiveGM } from '../collection/authority.js'
import { jsonByteLength } from '../events/normalized-event.js'
import { SerialTaskQueue } from '../utils/serial-task-queue.js'
import { StorageAdapter } from './storage-adapter.js'

const payloadPath = `flags.${MODULE_ID}.${STORAGE.FLAGS.PAYLOAD}`
const metadataPath = `flags.${MODULE_ID}.${STORAGE.FLAGS.METADATA}`

export class CompendiumChunkStorageAdapter extends StorageAdapter {
  #pack = null
  #ready = false
  #chunks = new Map()
  #knownIds = new Set()
  #queue = new SerialTaskQueue()
  #assertWriter
  #getGame
  #maxEvents
  #maxBytes

  constructor({
    getGame = () => game,
    assertWriter = () => assertActiveGM(getGame()),
    maxEvents = STORAGE.MAX_EVENTS_PER_CHUNK,
    maxBytes = STORAGE.MAX_CHUNK_BYTES,
  } = {}) {
    super()
    if (!Number.isInteger(maxEvents) || maxEvents < 1 || !Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new Error('Chunk limits must be positive')
    }
    this.#getGame = getGame
    this.#assertWriter = assertWriter
    this.#maxEvents = maxEvents
    this.#maxBytes = maxBytes
  }

  initialize() {
    return this.#queue.run(async () => {
      this.#ready = false
      this.#assertWriter()
      const currentGame = this.#getGame()
      const version = currentGame.settings.get(MODULE_ID, SETTINGS.STORAGE_SCHEMA_VERSION) ?? 1
      this.#checkVersion(version)
      this.#pack = currentGame.packs.get(STORAGE.PACK_ID)
      if (!this.#pack) {
        this.#assertWriter()
        this.#pack = await foundry.documents.collections.CompendiumCollection.createCompendium({
          name: STORAGE.PACK_NAME,
          label: STORAGE.PACK_LABEL,
          type: STORAGE.DOCUMENT_NAME,
          package: 'world',
        })
      }
      if (this.#pack.documentName !== STORAGE.DOCUMENT_NAME) {
        throw new Error('Campaign Stats storage pack must contain JournalEntry documents')
      }
      const index = await this.#pack.getIndex({
        fields: [metadataPath, `${payloadPath}.kind`, `${payloadPath}.schemaVersion`],
      })
      const entries = Array.from(index).filter(entry => {
        const flags = entry.flags?.[MODULE_ID]
        return flags?.[STORAGE.FLAGS.METADATA]?.kind === STORAGE.KINDS.EVENT_CHUNK
          || flags?.[STORAGE.FLAGS.PAYLOAD]?.kind === STORAGE.KINDS.EVENT_CHUNK
      })
      // Check all advertised versions before migrating any documents.
      for (const entry of entries) {
        const flags = entry.flags[MODULE_ID]
        this.#checkVersion(flags[STORAGE.FLAGS.PAYLOAD]?.schemaVersion ?? 1)
        this.#checkVersion(flags[STORAGE.FLAGS.METADATA]?.schemaVersion ?? 1)
      }
      // Raw events include enemy details. Players receive filtered summaries later.
      const ownership = { PLAYER: 'NONE', TRUSTED: 'NONE', ASSISTANT: 'OWNER', GAMEMASTER: 'OWNER' }
      if (this.#pack.locked || Object.entries(ownership).some(([role, level]) => this.#pack.ownership[role] !== level)) {
        this.#assertWriter()
        await this.#pack.configure({ locked: false, ownership })
      }
      this.#chunks.clear()
      this.#knownIds.clear()
      for (const entry of entries) {
        let metadata = entry.flags[MODULE_ID][STORAGE.FLAGS.METADATA]
        if (!this.#isCurrentMetadata(metadata)) {
          const document = await this.#getDocument(entry._id)
          const payload = this.#payload(document)
          this.#checkVersion(payload.schemaVersion ?? 1)
          if (!Array.isArray(payload.events) || payload.events.some(event => typeof event.id !== 'string' || !event.id)) {
            throw new Error(`Invalid legacy event chunk: ${entry._id}`)
          }
          // Preserve old event bodies and ids exactly, including existing duplicates.
          const migrated = { ...payload, schemaVersion: STORAGE.SCHEMA_VERSION }
          metadata = this.#metadata(migrated)
          this.#assertWriter()
          const updated = await document.update({ [payloadPath]: migrated, [metadataPath]: metadata })
          if (!updated) throw new Error('Campaign Stats migration was cancelled')
        }
        this.#remember(entry._id, metadata)
      }
      this.#assertWriter()
      if (version !== STORAGE.SCHEMA_VERSION) {
        await currentGame.settings.set(MODULE_ID, SETTINGS.STORAGE_SCHEMA_VERSION, STORAGE.SCHEMA_VERSION)
      }
      this.#assertWriter()
      this.#ready = true
      return this.#status()
    })
  }

  appendEvents(events) {
    return this.#queue.run(async () => {
      this.#assertReady()
      this.#assertWriter()
      if (!Array.isArray(events)) throw new Error('appendEvents expects an array of events')
      const timestamp = new Date().toISOString()
      const prepared = events.map(event => {
        if (!event || typeof event.id !== 'string' || !event.id || !Number.isFinite(Date.parse(event.timestamp))) {
          throw new Error('Storage requires events with a stable id and a valid timestamp')
        }
        const stored = { ...structuredClone(event), storedAt: timestamp, storageSchemaVersion: STORAGE.SCHEMA_VERSION }
        if (jsonByteLength(stored) > STORAGE.MAX_EVENT_BYTES) throw new Error('Event exceeds the storage size limit')
        const empty = this.#newPayload(new Date(event.timestamp).toISOString().slice(0, 10))
        if (jsonByteLength({ ...empty, events: [stored] }) > this.#maxBytes) {
          throw new Error('Event exceeds the chunk size limit')
        }
        return stored
      })
      const seen = new Set()
      const buckets = new Map()
      const result = { appended: 0, duplicates: 0, chunks: [] }
      for (const event of prepared) {
        if (this.#knownIds.has(event.id) || seen.has(event.id)) {
          result.duplicates++
          continue
        }
        seen.add(event.id)
        const bucket = new Date(event.timestamp).toISOString().slice(0, 10)
        if (!buckets.has(bucket)) buckets.set(bucket, [])
        buckets.get(bucket).push(event)
      }
      try {
        for (const [bucket, bucketEvents] of buckets) {
          const candidates = Array.from(this.#chunks.entries())
            .filter(([_id, meta]) => meta.bucket === bucket)
            .sort((left, right) => right[1].chunkKey.localeCompare(left[1].chunkKey))
          const candidate = candidates[0]
          let document = null
          let payload = null
          if (candidate && candidate[1].eventCount < this.#maxEvents && candidate[1].byteSize < this.#maxBytes) {
            document = await this.#getDocument(candidate[0])
            payload = structuredClone(this.#payload(document))
          }
          payload ??= this.#newPayload(bucket)
          let pending = 0
          const flush = async () => {
            if (!pending) return
            await this.#persist(document, payload)
            result.appended += pending
            result.chunks.push(payload.chunkKey)
            pending = 0
          }
          for (const event of bucketEvents) {
            const proposed = { ...payload, events: [...payload.events, event], updatedAt: timestamp }
            if (proposed.events.length > this.#maxEvents || jsonByteLength(proposed) > this.#maxBytes) {
              await flush()
              document = null
              payload = this.#newPayload(bucket)
            }
            payload.events.push(event)
            payload.updatedAt = timestamp
            pending++
          }
          await flush()
        }
      } catch (error) {
        // A rejected/uncertain write needs a fresh server index before retrying.
        this.#ready = false
        throw error
      }
      return result
    })
  }

  listEventChunks() {
    return this.#queue.run(() => {
      this.#assertReady()
      this.#assertWriter()
      return this.#listChunks()
    })
  }

  readEvents({ chunkKey = null, from = null, to = null } = {}) {
    return this.#queue.run(async () => {
      this.#assertReady()
      this.#assertWriter()
      const lower = from === null ? -Infinity : Date.parse(from)
      const upper = to === null ? Infinity : Date.parse(to)
      if (Number.isNaN(lower) || Number.isNaN(upper) || lower > upper) throw new Error('Invalid event date range')
      const events = []
      for (const [id, meta] of this.#chunks) {
        if (chunkKey !== null && meta.chunkKey !== chunkKey) continue
        if (meta.lastEventAt && Date.parse(meta.lastEventAt) < lower) continue
        if (meta.firstEventAt && Date.parse(meta.firstEventAt) > upper) continue
        const document = await this.#getDocument(id)
        this.#assertWriter()
        for (const event of this.#payload(document).events) {
          const time = Date.parse(event.timestamp)
          if ((from !== null || to !== null) && !(time >= lower && time <= upper)) continue
          events.push(structuredClone(event))
        }
      }
      return events.sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp))
        || left.id.localeCompare(right.id))
    })
  }

  clearEvents() {
    return this.#queue.run(async () => {
      this.#assertReady()
      this.#assertWriter()
      const ids = Array.from(this.#chunks.keys())
      try {
        for (let offset = 0; offset < ids.length; offset += 100) {
          this.#assertWriter()
          const batch = ids.slice(offset, offset + 100)
          const deleted = await this.#pack.documentClass.deleteDocuments(batch, { pack: this.#pack.collection })
          if (deleted.length !== batch.length) throw new Error('Campaign Stats chunk deletion was cancelled')
        }
        this.#assertWriter()
        this.#chunks.clear()
        this.#knownIds.clear()
      } catch (error) {
        this.#ready = false
        throw error
      }
      return { deletedChunks: ids.length }
    })
  }

  getStatus() {
    return this.#queue.run(() => structuredClone(this.#status()))
  }

  #assertReady() {
    if (!this.#ready) throw new Error('Campaign Stats storage is not initialized')
  }

  #checkVersion(version) {
    if (!Number.isInteger(version) || version < 1 || version > STORAGE.SCHEMA_VERSION) {
      throw new Error(`Unsupported storage schema version: ${version}`)
    }
  }

  #isCurrentMetadata(meta) {
    return meta?.schemaVersion === STORAGE.SCHEMA_VERSION && typeof meta.chunkKey === 'string'
      && typeof meta.bucket === 'string' && Number.isInteger(meta.eventCount) && meta.eventCount >= 0
      && Number.isFinite(meta.byteSize) && meta.byteSize >= 0 && Array.isArray(meta.eventIds)
      && meta.eventIds.length === meta.eventCount && meta.eventIds.every(id => typeof id === 'string' && id)
  }

  #payload(document) {
    const payload = document.getFlag(MODULE_ID, STORAGE.FLAGS.PAYLOAD)
    if (payload?.kind !== STORAGE.KINDS.EVENT_CHUNK) throw new Error('Invalid Campaign Stats chunk')
    return payload
  }

  async #getDocument(id) {
    const document = await this.#pack.getDocument(id)
    if (!document) throw new Error(`Campaign Stats chunk is missing: ${id}`)
    return document
  }

  #newPayload(bucket) {
    let sequence = 1
    const keys = new Set(Array.from(this.#chunks.values(), meta => meta.chunkKey))
    while (keys.has(`${bucket}-${String(sequence).padStart(4, '0')}`)) sequence++
    const timestamp = new Date().toISOString()
    return {
      kind: STORAGE.KINDS.EVENT_CHUNK,
      schemaVersion: STORAGE.SCHEMA_VERSION,
      chunkKey: `${bucket}-${String(sequence).padStart(4, '0')}`,
      events: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    }
  }

  #metadata(payload) {
    const dates = payload.events.map(event => event.timestamp)
      .filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
      .map(value => new Date(value).toISOString()).sort()
    return {
      kind: STORAGE.KINDS.EVENT_CHUNK,
      schemaVersion: STORAGE.SCHEMA_VERSION,
      chunkKey: payload.chunkKey,
      bucket: /^\d{4}-\d{2}-\d{2}/.exec(payload.chunkKey)?.[0] ?? 'undated',
      eventCount: payload.events.length,
      byteSize: jsonByteLength(payload),
      eventIds: payload.events.map(event => event.id),
      firstEventAt: dates[0] ?? null,
      lastEventAt: dates.at(-1) ?? null,
      createdAt: payload.createdAt,
      updatedAt: payload.updatedAt,
    }
  }

  #remember(id, metadata) {
    this.#chunks.set(id, structuredClone(metadata))
    for (const eventId of metadata.eventIds) this.#knownIds.add(eventId)
  }

  async #persist(document, payload) {
    const metadata = this.#metadata(payload)
    this.#assertWriter()
    if (document) {
      const updated = await document.update({ [payloadPath]: payload, [metadataPath]: metadata })
      if (!updated) throw new Error('Campaign Stats chunk write was cancelled')
    } else {
      document = await this.#pack.documentClass.create({
        name: `Campaign Stats Events ${payload.chunkKey}`,
        ownership: { default: 0 },
        flags: { [MODULE_ID]: { [STORAGE.FLAGS.PAYLOAD]: payload, [STORAGE.FLAGS.METADATA]: metadata } },
      }, { pack: this.#pack.collection })
    }
    if (!document) throw new Error('Campaign Stats chunk write was cancelled')
    this.#remember(document.id, metadata)
  }

  #listChunks() {
    return Array.from(this.#chunks, ([documentId, { eventIds: _ids, ...metadata }]) => ({ documentId, ...metadata }))
      .sort((left, right) => left.chunkKey.localeCompare(right.chunkKey))
  }

  #status() {
    const chunks = this.#listChunks()
    return {
      ready: this.#ready,
      packId: this.#pack?.collection ?? STORAGE.PACK_ID,
      packLabel: this.#pack?.title ?? STORAGE.PACK_LABEL,
      schemaVersion: STORAGE.SCHEMA_VERSION,
      chunkCount: chunks.length,
      eventCount: chunks.reduce((total, chunk) => total + chunk.eventCount, 0),
      payloadBytes: chunks.reduce((total, chunk) => total + chunk.byteSize, 0),
      lastEventAt: chunks.map(chunk => chunk.lastEventAt).filter(Boolean).sort().at(-1) ?? null,
    }
  }
}
