import { CompendiumChunkStorageAdapter } from './compendium-chunk-storage-adapter.js'
import { assertActiveGM, getActiveGM, isActiveGM } from '../collection/authority.js'
import { normalizeEvent, normalizeEvents } from '../events/normalized-event.js'
import { SerialTaskQueue } from '../utils/serial-task-queue.js'
import { logger } from '../logger.js'
import { MODULE_ID, SETTINGS } from '../constants.js'

export class CampaignStatsStorageService {
  #adapter
  #getGame
  #queue = new SerialTaskQueue()
  #ownerId = null
  #status = { ready: false, reason: 'notInitialized' }

  constructor({ getGame = () => game, adapter = new CompendiumChunkStorageAdapter({ getGame }) } = {}) {
    this.#adapter = adapter
    this.#getGame = getGame
  }

  get ready() {
    return this.getStatus().ready
  }

  getStatus() {
    const currentGame = this.#getGame()
    const writer = getActiveGM(currentGame)
    if (!isActiveGM(currentGame)) {
      return {
        ready: false,
        reason: !writer ? 'noActiveGM' : currentGame.user.isGM ? 'notActiveGM' : 'gmRequired',
        activeGMId: writer?.id ?? null,
      }
    }
    return {
      ...structuredClone(this.#status),
      ready: this.#status.ready && this.#ownerId === writer.id,
      activeGMId: writer.id,
    }
  }

  initialize() {
    return this.#queue.run(async () => {
      if (!isActiveGM(this.#getGame())) {
        this.#ownerId = null
        this.#status = { ready: false, reason: 'notInitialized' }
        return this.getStatus()
      }
      try {
        await this.#ensureReady()
      } catch (error) {
        logger.error('Storage initialization failed', error)
      }
      return this.getStatus()
    })
  }

  appendEvents(events) {
    return this.#queue.run(async () => {
      assertActiveGM(this.#getGame())
      const normalized = await normalizeEvents(events)
      await this.#ensureReady()
      assertActiveGM(this.#getGame())
      if (!this.#getGame().settings.get(MODULE_ID, SETTINGS.ENABLED)) throw new Error('Statistics collection is disabled')
      if (!this.#getGame().settings.get(MODULE_ID, SETTINGS.COLLECT_FROM_MIDI_QOL)
        && normalized.some(event => event.collector === 'midi-qol')) throw new Error('Midi-QOL statistics collection is disabled')
      const resolved = normalized.some(event => event.data.isUndo) ? await this.#resolveUndo(normalized) : normalized
      return this.#mutate(() => this.#adapter.appendEvents(resolved))
    })
  }

  listEventChunks() {
    return this.#queue.run(async () => {
      await this.#ensureReady()
      assertActiveGM(this.#getGame())
      return this.#adapter.listEventChunks()
    })
  }

  readEvents(options) {
    return this.#queue.run(async () => {
      await this.#ensureReady()
      assertActiveGM(this.#getGame())
      return this.#adapter.readEvents(options)
    })
  }

  clearEvents() {
    return this.#queue.run(async () => {
      await this.#ensureReady()
      assertActiveGM(this.#getGame())
      return this.#mutate(() => this.#adapter.clearEvents())
    })
  }

  async #ensureReady() {
    const currentGame = this.#getGame()
    assertActiveGM(currentGame)
    const ownerId = currentGame.user.id
    if (this.#status.ready && this.#ownerId === ownerId) return
    try {
      const status = await this.#adapter.initialize()
      if (!status.ready) throw new Error('Storage adapter did not become ready')
      assertActiveGM(this.#getGame())
      this.#status = status
      this.#ownerId = ownerId
    } catch (error) {
      this.#ownerId = null
      this.#status = { ready: false, reason: 'initializationFailed', error: error.message }
      throw error
    }
  }

  async #resolveUndo(events) {
    // Resolve on the writer's serial queue, including after reload or GM handoff.
    // Explicit references make aggregation independent of client clock order.
    const history = await this.#adapter.readEvents()
    const known = new Map(history.map(event => [event.id, event]))
    const reversed = new Set(history.flatMap(event => event.data?.isUndo ? event.data.reversesEventIds ?? [] : []))
    const resolved = []
    for (let event of events) {
      if (known.has(event.id)) {
        resolved.push(known.get(event.id))
        continue
      }
      if (event.data.isUndo) {
        const ids = history.filter(previous => !previous.data?.isUndo && !reversed.has(previous.id)
          && previous.type === event.type && previous.data?.applicationId === event.data.applicationId
          && previous.workflowId === event.workflowId && previous.item?.uuid === event.item?.uuid
          && previous.source?.actorUuid === event.source?.actorUuid
          && (previous.target?.tokenUuid ?? previous.target?.actorUuid) === (event.target?.tokenUuid ?? event.target?.actorUuid))
          .map(previous => previous.id)
        event = await normalizeEvent({ ...event, data: { ...event.data, reversesEventIds: ids } })
        for (const id of ids) reversed.add(id)
      }
      history.push(event)
      known.set(event.id, event)
      resolved.push(event)
    }
    return resolved
  }

  async #mutate(operation) {
    try {
      const result = await operation()
      this.#status = await this.#adapter.getStatus()
      return result
    } catch (error) {
      this.#ownerId = null
      this.#status = { ready: false, reason: 'writeFailed', error: error.message }
      throw error
    }
  }
}

export const storageService = new CampaignStatsStorageService()
