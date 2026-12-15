import { COLLECTION, COMBAT_EVENT_TYPES, MODULE_ID, SETTINGS } from '../constants.js'
import { assertActiveGM, getActiveGM, isActiveGM } from './authority.js'
import { jsonByteLength, normalizeEvents } from '../events/normalized-event.js'
import { storageService } from '../storage/storage-service.js'
import { logger } from '../logger.js'
import { summarizePartyDamage } from '../aggregation/party-damage.js'
import { selectCombatSummary, summarizeCombats } from '../aggregation/combat-summary.js'
import { selectActorSummary, summarizeActors } from '../aggregation/actor-summary.js'
import { buildGmSummaries, selectGmSummary } from '../aggregation/gm-summary.js'

export class CollectionChannel {
  #getGame
  #getHooks
  #storage
  #started = false
  #listener
  #hookIds = []
  #lastSubmission = null
  #collectors = { midiQol: () => 'notImplemented', foundry: () => 'notImplemented' }
  #summaryRequests = new Map()
  #requestSequence = 0
  #summaries = null
  #summaryMinimum = null
  #gmSummaries = null

  constructor({ getGame = () => game, getHooks = () => Hooks, storage = storageService } = {}) {
    this.#getGame = getGame
    this.#getHooks = getHooks
    this.#storage = storage
    this.#listener = message => this.#receive(message).catch(error => {
      this.#lastSubmission = { status: 'failed', reason: error.message }
      logger.error('Incoming statistics events rejected', error)
      this.notifyStatus()
    })
  }

  async start() {
    if (this.#started) return this.getStatus()
    this.#getGame().socket.on(COLLECTION.SOCKET, this.#listener)
    for (const name of ['userConnected', 'updateUser', 'createUser', 'deleteUser']) {
      const id = this.#getHooks().on(name, () => this.refreshAuthority().catch(error => {
        logger.error('Could not refresh the statistics writer', error)
      }))
      this.#hookIds.push([name, id])
    }
    this.#started = true
    await this.refreshAuthority()
    return this.getStatus()
  }

  stop() {
    if (!this.#started) return
    this.#getGame().socket.off(COLLECTION.SOCKET, this.#listener)
    for (const [name, id] of this.#hookIds) this.#getHooks().off(name, id)
    this.#hookIds = []
    for (const request of this.#summaryRequests.values()) request.finish(null)
    this.#started = false
  }

  setCollectorStatus(name, getStatus) {
    this.#collectors[name] = getStatus
  }

  async getPartyDamageSummary() {
    return this.#getSummary('global')
  }

  async getCombatSummary(combatUuid = null) {
    if (combatUuid !== null && (typeof combatUuid !== 'string' || !combatUuid.trim() || combatUuid.length > 512)) {
      throw new Error('Invalid combat UUID')
    }
    return this.#getSummary('combat', combatUuid)
  }

  async getActorSummary(actorUuid = null) {
    if (actorUuid !== null && (typeof actorUuid !== 'string' || !actorUuid.trim() || actorUuid.length > 512)) {
      throw new Error('Invalid actor UUID')
    }
    return this.#getSummary('actor', actorUuid)
  }

  async getGmSummary(combatUuid = null) {
    const currentGame = this.#getGame()
    assertActiveGM(currentGame)
    if (combatUuid !== null && (typeof combatUuid !== 'string' || !combatUuid.trim() || combatUuid.length > 512)) {
      throw new Error('Invalid combat UUID')
    }
    if (!this.#started) return null
    // This cache and entry point never participate in public socket requests.
    this.#gmSummaries ??= this.#storage.readEvents().then(buildGmSummaries)
    try {
      const data = await this.#gmSummaries
      assertActiveGM(currentGame)
      return structuredClone(selectGmSummary(data, combatUuid))
    } catch (error) {
      this.#gmSummaries = null
      throw error
    }
  }

  async #getSummary(scope, selectionUuid = null, publicOnly = false) {
    const currentGame = this.#getGame()
    if (!this.#started || (!currentGame.user.isGM && !currentGame.settings.get(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW))) return null
    if (isActiveGM(currentGame)) {
      const configuredMinimum = currentGame.settings.get(MODULE_ID, SETTINGS.MINIMUM_USES_FOR_EFFICIENCY)
      const minimum = Number.isInteger(configuredMinimum) && configuredMinimum > 0 ? configuredMinimum : 3
      if (minimum !== this.#summaryMinimum) { this.#summaries = null; this.#summaryMinimum = minimum }
      this.#summaries ??= this.#storage.readEvents().then(events => {
        const summaryOptions = { minimumUsesForEfficiency: minimum }
        const combats = summarizeCombats(events, summaryOptions)
        return { party: summarizePartyDamage(events, summaryOptions), combats, actors: summarizeActors(events, combats, summaryOptions) }
      })
      try {
        const summaries = await this.#summaries
        // A summary already awaiting I/O must not outlive writer authority.
        if (!isActiveGM(currentGame)) return null
        let summary = summaries.party
        if (scope === 'combat') summary = selectCombatSummary(summaries.combats, selectionUuid, { publicOnly })
        if (scope === 'actor') summary = selectActorSummary(summaries.actors, selectionUuid)
        return structuredClone(summary)
      } catch (error) {
        this.#summaries = null
        throw error
      }
    }
    // Responses are broadcast: never publish party data while player access is off.
    if (!currentGame.settings.get(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW)) return null
    const writer = getActiveGM(currentGame)
    if (!writer) return null
    const requestId = `${currentGame.user.id}:${++this.#requestSequence}`
    return new Promise(resolve => {
      const finish = summary => {
        clearTimeout(timer)
        this.#summaryRequests.delete(requestId)
        resolve(summary)
      }
      const timer = setTimeout(() => finish(null), 3000)
      this.#summaryRequests.set(requestId, { finish, writerId: writer.id, scope })
      currentGame.socket.emit(COLLECTION.SOCKET, {
        type: 'partyDamageRequest', protocolVersion: COLLECTION.PROTOCOL_VERSION,
        senderId: currentGame.user.id, targetGMId: writer.id, requestId,
        scope, ...(scope === 'actor' ? { actorUuid: selectionUuid } : { combatUuid: selectionUuid }),
      })
    })
  }

  async refreshAuthority() {
    await this.#storage.initialize()
    this.notifyStatus()
    return this.getStatus()
  }

  getStatus() {
    const currentGame = this.#getGame()
    const midi = currentGame.modules.get('midi-qol')
    return {
      started: this.#started,
      enabled: currentGame.settings.get(MODULE_ID, SETTINGS.ENABLED),
      activeGMId: getActiveGM(currentGame)?.id ?? null,
      isWriter: isActiveGM(currentGame),
      storage: this.#storage.getStatus(),
      lastSubmission: structuredClone(this.#lastSubmission),
      collectors: Object.fromEntries(Object.entries(this.#collectors).map(([name, getStatus]) => [name, getStatus()])),
      versions: {
        foundry: currentGame.version ?? currentGame.release?.version ?? null,
        system: currentGame.system.version,
        midiQol: midi?.version ?? null,
        midiQolActive: Boolean(midi?.active),
      },
    }
  }

  async submitEvents(events) {
    const currentGame = this.#getGame()
    if (!this.#started) throw new Error('Campaign Stats collection channel is not started')
    const skipReason = this.#skipReason()
    if (skipReason) return this.#skip(skipReason)
    const normalized = await this.#prepareBatch(events)
    const reasonAfterNormalization = this.#skipReason()
    if (reasonAfterNormalization) return this.#skip(reasonAfterNormalization)
    this.#checkCollectorSetting(normalized)
    this.#checkSender(currentGame.user, normalized)
    const writer = getActiveGM(currentGame)
    if (isActiveGM(currentGame)) {
      try {
        const result = await this.#storage.appendEvents(normalized)
        this.#lastSubmission = { status: 'stored', ...result }
      } catch (error) {
        this.#lastSubmission = { status: 'failed', reason: error.message }
        this.notifyStatus()
        throw error
      }
    } else {
      const message = {
        type: 'events',
        protocolVersion: COLLECTION.PROTOCOL_VERSION,
        targetGMId: writer.id,
        senderId: currentGame.user.id,
        events: normalized,
      }
      if (jsonByteLength(message) > COLLECTION.MAX_MESSAGE_BYTES) throw new Error('Socket event batch is too large')
      currentGame.socket.emit(COLLECTION.SOCKET, message)
      // No delivery guarantee is implied: the GM may disconnect after emit.
      this.#lastSubmission = { status: 'forwarded', submitted: normalized.length, activeGMId: writer.id }
    }
    this.notifyStatus()
    return structuredClone(this.#lastSubmission)
  }

  notifyStatus() {
    this.#summaries = null
    this.#gmSummaries = null
    this.#getHooks().callAll(COLLECTION.STATUS_HOOK, this.getStatus())
    if (this.#started && isActiveGM(this.#getGame())) {
      this.#getGame().socket.emit(COLLECTION.SOCKET, { type: 'statsChanged', protocolVersion: COLLECTION.PROTOCOL_VERSION, senderId: this.#getGame().user.id })
    }
  }

  async #receive(message) {
    const currentGame = this.#getGame()
    if (!this.#started) return
    const fromWriter = Boolean(getActiveGM(currentGame) && message?.senderId === getActiveGM(currentGame).id)
    if (message?.type === 'statsChanged') {
      if (fromWriter && message.protocolVersion === COLLECTION.PROTOCOL_VERSION && !isActiveGM(currentGame)) this.#getHooks().callAll(COLLECTION.STATUS_HOOK)
      return
    }
    if (message?.type === 'partyDamageSummary') {
      const request = this.#summaryRequests.get(message.requestId)
      if (fromWriter && request?.writerId === message.senderId && message.targetUserId === currentGame.user.id
        && (message.scope ?? 'global') === request.scope
        && message.protocolVersion === COLLECTION.PROTOCOL_VERSION
        && (currentGame.user.isGM || currentGame.settings.get(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW))) request.finish(message.summary)
      return
    }
    if (message?.type === 'partyDamageRequest') {
      const sender = currentGame.users.get(message.senderId)
      const scope = message.scope ?? 'global'
      if (!isActiveGM(currentGame) || message.targetGMId !== currentGame.user.id
        || message.protocolVersion !== COLLECTION.PROTOCOL_VERSION || !sender?.active
        || typeof message.requestId !== 'string' || message.requestId.length > 128
        || !currentGame.settings.get(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW)
        || !['global', 'combat', 'actor'].includes(scope)
        || [message.combatUuid, message.actorUuid].some(uuid => uuid != null
          && (typeof uuid !== 'string' || !uuid.trim() || uuid.length > 512))) return
      let summary = null
      try {
        summary = await this.#getSummary(scope, (scope === 'actor' ? message.actorUuid : message.combatUuid) ?? null, true)
      } catch (error) {
        logger.error('Could not prepare party statistics', error)
      }
      // Module sockets broadcast, so even GM requests receive public party data.
      if (isActiveGM(currentGame) && currentGame.settings.get(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW)) {
        currentGame.socket.emit(COLLECTION.SOCKET, {
          type: 'partyDamageSummary', protocolVersion: COLLECTION.PROTOCOL_VERSION,
          senderId: currentGame.user.id, targetUserId: sender.id, requestId: message.requestId, scope, summary,
        })
      }
      return
    }
    if (!this.#started || !isActiveGM(currentGame) || this.#skipReason()) return
    if (!message || message.type !== 'events' || message.protocolVersion !== COLLECTION.PROTOCOL_VERSION
      || message.targetGMId !== currentGame.user.id || message.senderId === currentGame.user.id) return
    if (jsonByteLength(message) > COLLECTION.MAX_MESSAGE_BYTES) throw new Error('Socket event batch is too large')
    const sender = currentGame.users.get(message.senderId)
    if (!sender?.active) throw new Error('Event sender is not an active world user')
    const normalized = await this.#prepareBatch(message.events)
    this.#checkSender(sender, normalized)
    this.#checkCollectorSetting(normalized)
    if (!this.#started || !isActiveGM(currentGame) || this.#skipReason()) return
    const result = await this.#storage.appendEvents(normalized)
    this.#lastSubmission = { status: 'stored', ...result }
    this.notifyStatus()
  }

  async #prepareBatch(events) {
    if (!Array.isArray(events) || events.length > COLLECTION.MAX_BATCH_EVENTS) {
      throw new Error(`A batch must contain at most ${COLLECTION.MAX_BATCH_EVENTS} events`)
    }
    if (jsonByteLength(events) > COLLECTION.MAX_MESSAGE_BYTES) throw new Error('Event batch is too large')
    return normalizeEvents(events)
  }

  #checkSender(sender, events) {
    if (!sender.isGM && events.some(event => COMBAT_EVENT_TYPES.includes(event.type))) {
      throw new Error('Only GM clients may report combat lifecycle events')
    }
  }

  #checkCollectorSetting(events) {
    if (!this.#getGame().settings.get(MODULE_ID, SETTINGS.COLLECT_FROM_MIDI_QOL)
      && events.some(event => event.collector === 'midi-qol')) {
      throw new Error('Midi-QOL statistics collection is disabled')
    }
  }

  #skipReason() {
    if (!this.#getGame().settings.get(MODULE_ID, SETTINGS.ENABLED)) return 'disabled'
    if (!getActiveGM(this.#getGame())) return 'noActiveGM'
    return null
  }

  #skip(reason) {
    this.#lastSubmission = { status: 'skipped', reason }
    logger.debug('Statistics events skipped', reason)
    this.notifyStatus()
    return { ...this.#lastSubmission }
  }
}

export const collectionChannel = new CollectionChannel()
