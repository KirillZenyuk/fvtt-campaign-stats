import { MODULE_ID, SETTINGS, STORAGE } from '../../scripts/constants.js'

export function createHooks() {
  const handlers = new Map()
  let sequence = 0
  return {
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, new Map())
      const id = ++sequence
      handlers.get(name).set(id, handler)
      return id
    },
    off(name, id) { handlers.get(name)?.delete(id) },
    once(name, handler) {
      const id = this.on(name, (...args) => {
        this.off(name, id)
        return handler(...args)
      })
      return id
    },
    callAll(name, ...args) {
      for (const handler of handlers.get(name)?.values() ?? []) handler(...args)
    },
    async trigger(name, ...args) {
      await Promise.all(Array.from(handlers.get(name)?.values() ?? [], handler => handler(...args)))
    },
    count(name) { return handlers.get(name)?.size ?? 0 },
  }
}

export function createSocketBus() {
  const handlers = new Map()
  const pending = new Set()
  return {
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, new Set())
      handlers.get(name).add(handler)
    },
    off(name, handler) { handlers.get(name)?.delete(handler) },
    emit(name, message) {
      for (const handler of handlers.get(name) ?? []) {
        const promise = Promise.resolve().then(() => handler(structuredClone(message)))
        pending.add(promise)
        promise.finally(() => pending.delete(promise))
      }
    },
    async flush() { while (pending.size) await Promise.all(Array.from(pending)) },
  }
}

export function createPack() {
  const documents = new Map()
  const calls = { loads: [], index: [], writes: [], configure: [] }
  let sequence = 0
  let rejectWrite = null
  let beforeLoad = null
  const persist = (kind, id, flags) => {
    if (rejectWrite?.({ kind, id, flags })) throw new Error('Simulated storage failure')
    calls.writes.push({ kind, id })
  }
  function makeDocument(data) {
    const document = {
      id: data._id ?? `document-${++sequence}`,
      name: data.name,
      flags: structuredClone(data.flags ?? {}),
      getFlag(namespace, key) { return this.flags[namespace]?.[key] },
      async update(changes) {
        const flags = structuredClone(this.flags)
        for (const [key, value] of Object.entries(changes)) {
          const [, namespace, flag] = key.split('.')
          flags[namespace] ??= {}
          flags[namespace][flag] = structuredClone(value)
        }
        persist('update', this.id, flags)
        this.flags = flags
        return this
      },
    }
    documents.set(document.id, document)
    return document
  }
  const pack = {
    collection: STORAGE.PACK_ID,
    title: STORAGE.PACK_LABEL,
    documentName: STORAGE.DOCUMENT_NAME,
    locked: false,
    ownership: { PLAYER: 'NONE', TRUSTED: 'NONE', ASSISTANT: 'OWNER', GAMEMASTER: 'OWNER' },
    documentClass: {
      async create(data) {
        persist('create', null, data.flags)
        return makeDocument(data)
      },
      async deleteDocuments(ids) {
        persist('delete', ids.join(','), {})
        const deleted = ids.map(id => documents.get(id)).filter(Boolean)
        for (const id of ids) documents.delete(id)
        return deleted
      },
    },
    async configure(options) {
      calls.configure.push(structuredClone(options))
      Object.assign(this, options)
    },
    async getIndex(options) {
      calls.index.push(options)
      return Array.from(documents.values(), document => ({
        _id: document.id,
        flags: {
          [MODULE_ID]: {
            [STORAGE.FLAGS.PAYLOAD]: {
              kind: document.getFlag(MODULE_ID, STORAGE.FLAGS.PAYLOAD)?.kind,
              schemaVersion: document.getFlag(MODULE_ID, STORAGE.FLAGS.PAYLOAD)?.schemaVersion,
            },
            [STORAGE.FLAGS.METADATA]: structuredClone(document.getFlag(MODULE_ID, STORAGE.FLAGS.METADATA)),
          },
        },
      }))
    },
    async getDocument(id) {
      calls.loads.push(id)
      await beforeLoad?.(id)
      return documents.get(id)
    },
    getDocuments() { throw new Error('Unbounded compendium reads must not be used') },
  }
  return {
    pack, documents, calls,
    seed: data => makeDocument(data),
    failWrites: predicate => { rejectWrite = predicate },
    beforeLoad: callback => { beforeLoad = callback },
  }
}

export function createWorld({ pack = createPack().pack } = {}) {
  const users = [
    { id: 'gm-a', isGM: true, active: true },
    { id: 'gm-b', isGM: true, active: true },
    { id: 'player', isGM: false, active: true, character: { uuid: 'Actor.hero' } },
  ]
  let activeGMId = 'gm-a'
  Object.defineProperty(users, 'activeGM', { get: () => users.find(user => user.id === activeGMId && user.active) ?? null })
  users.get = id => users.find(user => user.id === id)
  const values = new Map([
    [SETTINGS.ENABLED, true],
    [SETTINGS.DEBUG, false],
    [SETTINGS.ALLOW_PLAYER_VIEW, false],
    [SETTINGS.COLLECT_FROM_MIDI_QOL, true],
    [SETTINGS.RETENTION_MODE, 'forever'],
    [SETTINGS.STORAGE_SCHEMA_VERSION, 1],
  ])
  const settingWrites = []
  const settings = {
    get: (_namespace, key) => values.get(key),
    async set(_namespace, key, value) {
      settingWrites.push([key, value])
      values.set(key, value)
    },
  }
  const packs = new Map([[pack.collection, pack]])
  const socket = createSocketBus()
  const hooks = createHooks()
  return {
    users, packs, values, settings, settingWrites, socket, hooks,
    setWriter: id => { activeGMId = id },
    client(id) {
      return {
        user: users.get(id), users, settings, packs, socket,
        version: '14.test', system: { version: '6.test' },
        modules: new Map([['midi-qol', { version: '14.test', active: true }]]),
      }
    },
  }
}

export function rawEvent(overrides = {}) {
  return {
    type: 'damage', timestamp: '2026-11-12T12:00:00.000Z',
    workflowId: 'workflow-1',
    source: { actorUuid: 'Actor.hero', group: 'party', side: 'ally', playerIds: ['player'] },
    target: { actorUuid: 'Scene.scene.Token.enemy.Actor.goblin', tokenUuid: 'Scene.scene.Token.enemy', side: 'enemy' },
    item: { uuid: 'Actor.hero.Item.sword', name: 'Sword', type: 'weapon' },
    combat: { uuid: 'Combat.battle', round: 1, turn: 0 },
    data: { amount: 7, hpDamage: 5, tempHpDamage: 2, nonCriticalMax: 11 },
    ...overrides,
  }
}
