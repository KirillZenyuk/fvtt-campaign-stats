import { COMBAT_EVENT_TYPES, D20_MODES, D20_TYPES, EVENT_SCHEMA_VERSION, EVENT_TYPES, PARTICIPANT_GROUPS, SIDES, STORAGE } from '../constants.js'
import { sha256 } from '../utils/sha256.js'

const eventTypes = new Set(Object.values(EVENT_TYPES))
const groups = new Set(Object.values(PARTICIPANT_GROUPS))
const sides = new Set(Object.values(SIDES))
const encoder = new TextEncoder()

export function jsonByteLength(value) {
  return encoder.encode(JSON.stringify(value)).byteLength
}

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${field} must be a plain object`)
  }
  return value
}

function text(value, field, { required = false, maximum = 512 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${field} is required`)
    return null
  }
  if (typeof value !== 'string' || value.length > maximum || !value.trim()) {
    throw new Error(`${field} must be a non-empty string of at most ${maximum} characters`)
  }
  return value
}

function number(value, field, { minimum = 0, maximum = Infinity, integer = false } = {}) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum
    || (integer && !Number.isInteger(value))) {
    throw new Error(`${field} is not a valid number`)
  }
  return value
}

function boolean(value, field) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`)
  return value
}

function participant(value, field) {
  if (value === undefined || value === null) return null
  object(value, field)
  const playerIds = value.playerIds ?? []
  if (!Array.isArray(playerIds) || playerIds.length > 100) throw new Error(`${field}.playerIds is invalid`)
  if (value.side !== undefined && !sides.has(value.side)) throw new Error(`${field}.side is invalid`)
  if (value.group !== undefined && !groups.has(value.group)) throw new Error(`${field}.group is invalid`)
  return {
    actorUuid: text(value.actorUuid, `${field}.actorUuid`, { required: true }),
    baseActorUuid: text(value.baseActorUuid, `${field}.baseActorUuid`),
    tokenUuid: text(value.tokenUuid, `${field}.tokenUuid`),
    name: text(value.name, `${field}.name`, { maximum: 256 }),
    playerIds: [...new Set(playerIds.map(id => text(id, `${field}.playerIds`, { required: true })))].sort(),
    group: value.group ?? PARTICIPANT_GROUPS.OTHER,
    side: value.side ?? SIDES.UNKNOWN,
    linked: boolean(value.linked, `${field}.linked`),
    summonerActorUuid: text(value.summonerActorUuid, `${field}.summonerActorUuid`),
  }
}

function itemReference(value) {
  if (value === undefined || value === null) return null
  object(value, 'item')
  return {
    uuid: text(value.uuid, 'item.uuid', { required: true }),
    name: text(value.name, 'item.name', { maximum: 256 }),
    type: text(value.type, 'item.type'),
    activityId: text(value.activityId, 'item.activityId'),
  }
}

function combatReference(value) {
  if (value === undefined || value === null) return null
  object(value, 'combat')
  return {
    uuid: text(value.uuid, 'combat.uuid', { required: true }),
    name: text(value.name, 'combat.name', { maximum: 256 }),
    round: number(value.round, 'combat.round', { integer: true }),
    turn: number(value.turn, 'combat.turn', { minimum: -1, integer: true }),
  }
}

function eventData(value, type) {
  object(value, 'data')
  const data = {
    amount: number(value.amount, 'data.amount'),
    hpDamage: number(value.hpDamage, 'data.hpDamage'),
    tempHpDamage: number(value.tempHpDamage, 'data.tempHpDamage'),
    nonCriticalMax: number(value.nonCriticalMax, 'data.nonCriticalMax'),
    attackTotal: number(value.attackTotal, 'data.attackTotal', { minimum: -Infinity }),
    d20: number(value.d20, 'data.d20', { minimum: 1, maximum: 20, integer: true }),
    isCritical: boolean(value.isCritical, 'data.isCritical'),
    isFumble: boolean(value.isFumble, 'data.isFumble'),
    hit: boolean(value.hit, 'data.hit'),
    spellLevel: number(value.spellLevel, 'data.spellLevel', { maximum: 9, integer: true }),
    applicationId: text(value.applicationId, 'data.applicationId'),
    isUndo: boolean(value.isUndo, 'data.isUndo'),
  }
  const reversals = value.reversesEventIds ?? []
  if (!Array.isArray(reversals) || reversals.length > 256
    || reversals.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
    throw new Error('data.reversesEventIds must contain at most 256 event ids')
  }
  data.reversesEventIds = [...new Set(reversals)]
  if (data.applicationId !== null && !/^[a-f0-9]{64}$/.test(data.applicationId)) {
    throw new Error('data.applicationId must be a stable event identity')
  }
  if ([EVENT_TYPES.ATTACK, EVENT_TYPES.D20_ROLL].includes(type) && value.d20Mode != null) {
    if (!D20_MODES.includes(value.d20Mode)) throw new Error('data.d20Mode is invalid')
    data.d20Mode = value.d20Mode
  }
  if (type === EVENT_TYPES.D20_ROLL) {
    if (data.d20 === null) throw new Error('d20Roll requires a kept d20 face')
    if (value.d20Type === 'attack' || !D20_TYPES.includes(value.d20Type)) throw new Error('data.d20Type is invalid')
    data.d20Type = value.d20Type
  }
  if (type === EVENT_TYPES.DAMAGE || type === EVENT_TYPES.HEALING) {
    if (data.hpDamage !== null || data.tempHpDamage !== null) {
      data.hpDamage ??= 0
      data.tempHpDamage ??= 0
      const applied = data.hpDamage + data.tempHpDamage
      if (data.amount !== null && Math.abs(applied - data.amount) > 1e-8) {
        throw new Error('data.amount must equal the actual HP and temporary HP loss')
      }
      data.amount = applied
    }
    if (data.amount === null) throw new Error('Damage and healing require an applied amount')
    if (type === EVENT_TYPES.HEALING && data.tempHpDamage > 0) {
      throw new Error('Temporary HP loss cannot be recorded as healing')
    }
  }
  if (data.isUndo && (![EVENT_TYPES.DAMAGE, EVENT_TYPES.HEALING].includes(type)
    || !data.applicationId || data.amount !== 0 || data.hpDamage > 0 || data.tempHpDamage > 0)) {
    throw new Error('Undo requires a damage/healing application id and zero applied amount')
  }
  if (!data.isUndo && data.reversesEventIds.length) throw new Error('Only Undo events may reverse other events')
  return data
}

/**
 * Strip document instances and unknown fields; use semantic identity rather than
 * client time or a random id. occurrenceId distinguishes repeated applications
 * (or individual projectiles) within one workflow, and is shared by reporters.
 */
export async function normalizeEvent(input) {
  object(input, 'event')
  if (input.schemaVersion !== undefined && input.schemaVersion !== EVENT_SCHEMA_VERSION) {
    throw new Error(`Unsupported event schema version: ${input.schemaVersion}`)
  }
  if (!eventTypes.has(input.type)) throw new Error(`Unsupported event type: ${input.type}`)
  const timestamp = input.timestamp ?? new Date().toISOString()
  if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) {
    throw new Error('event.timestamp must be an ISO date string')
  }
  const event = {
    schemaVersion: EVENT_SCHEMA_VERSION,
    type: input.type,
    timestamp: new Date(timestamp).toISOString(),
    collector: text(input.collector ?? 'api', 'collector'),
    workflowId: text(input.workflowId, 'workflowId'),
    messageUuid: text(input.messageUuid, 'messageUuid'),
    occurrenceId: text(input.occurrenceId, 'occurrenceId'),
    source: participant(input.source, 'source'),
    target: participant(input.target, 'target'),
    item: itemReference(input.item),
    combat: combatReference(input.combat),
    data: eventData(input.data ?? {}, input.type),
  }
  if (!event.workflowId && !event.messageUuid && !event.occurrenceId) {
    throw new Error('An event requires workflowId, messageUuid, or a stable occurrenceId')
  }
  if ([EVENT_TYPES.ATTACK, EVENT_TYPES.D20_ROLL, EVENT_TYPES.ITEM_USE].includes(event.type) && !event.source) {
    throw new Error(`${event.type} requires a source actor`)
  }
  if ([EVENT_TYPES.DAMAGE, EVENT_TYPES.HEALING].includes(event.type) && !event.target) {
    throw new Error(`${event.type} requires a target actor`)
  }
  if (event.type === EVENT_TYPES.ITEM_USE && !event.item) throw new Error('itemUse requires an item')
  if (COMBAT_EVENT_TYPES.includes(event.type) && !event.combat) {
    throw new Error(`${event.type} requires a combat reference`)
  }
  if ([EVENT_TYPES.COMBAT_ROUND, EVENT_TYPES.COMBAT_TURN].includes(event.type) && !(event.combat.round > 0)) {
    throw new Error(`${event.type} requires a positive combat round`)
  }
  if (event.type === EVENT_TYPES.COMBAT_TURN && (event.combat.turn === null || event.combat.turn < 0)) {
    throw new Error('combatTurn requires a non-negative turn')
  }
  event.dedupeKey = JSON.stringify([
    event.type,
    event.workflowId ? ['workflow', event.workflowId] : event.messageUuid ? ['message', event.messageUuid] : null,
    event.occurrenceId,
    event.combat?.uuid ?? null,
    event.source?.tokenUuid ?? event.source?.actorUuid ?? null,
    event.item?.uuid ?? null,
    event.item?.activityId ?? null,
    event.target?.tokenUuid ?? event.target?.actorUuid ?? null,
  ])
  event.id = sha256(event.dedupeKey)
  if (jsonByteLength(event) > STORAGE.MAX_EVENT_BYTES) throw new Error('Event exceeds the storage size limit')
  return event
}

export async function normalizeEvents(events) {
  if (!Array.isArray(events)) throw new Error('Expected an array of events')
  return Promise.all(events.map(normalizeEvent))
}
