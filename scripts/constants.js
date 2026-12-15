export const MODULE_ID = 'fvtt-campaign-stats'
export const MODULE_TITLE = 'Campaign Stats'

export const SETTINGS = {
  ENABLED: 'enabled',
  DEBUG: 'debug',
  COLLECT_FROM_MIDI_QOL: 'collectFromMidiQol',
  ALLOW_PLAYER_VIEW: 'allowPlayerView',
  RETENTION_MODE: 'retentionMode',
  MINIMUM_USES_FOR_EFFICIENCY: 'minimumUsesForEfficiency',
  STORAGE_SCHEMA_VERSION: 'storageSchemaVersion',
}

export const RETENTION_MODES = {
  FOREVER: 'forever',
}

export const EVENT_SCHEMA_VERSION = 1

export const EVENT_TYPES = Object.freeze({
  ATTACK: 'attack',
  D20_ROLL: 'd20Roll',
  DAMAGE: 'damage',
  HEALING: 'healing',
  ITEM_USE: 'itemUse',
  COMBAT_START: 'combatStart',
  COMBAT_END: 'combatEnd',
  COMBAT_ROUND: 'combatRound',
  COMBAT_TURN: 'combatTurn',
})

export const D20_TYPES = Object.freeze(['attack', 'skill', 'ability', 'tool', 'save', 'deathSave', 'initiative'])
export const D20_MODES = Object.freeze(['normal', 'advantage', 'disadvantage', 'unknown'])

export const COMBAT_EVENT_TYPES = Object.freeze([
  EVENT_TYPES.COMBAT_START, EVENT_TYPES.COMBAT_END, EVENT_TYPES.COMBAT_ROUND, EVENT_TYPES.COMBAT_TURN,
])

export const PARTICIPANT_GROUPS = Object.freeze({
  PARTY: 'party',
  SUMMON: 'summon',
  OTHER: 'other',
})

export const SIDES = Object.freeze({
  ALLY: 'ally',
  ENEMY: 'enemy',
  NEUTRAL: 'neutral',
  UNKNOWN: 'unknown',
})

export const COLLECTION = Object.freeze({
  SOCKET: `module.${MODULE_ID}`,
  PROTOCOL_VERSION: 1,
  MAX_BATCH_EVENTS: 100,
  MAX_MESSAGE_BYTES: 256 * 1024,
  STATUS_HOOK: `${MODULE_ID}.statusUpdated`,
})

export const UI = {
  SIDEBAR_TAB: 'campaignStats',
}

export const STORAGE = {
  SCHEMA_VERSION: 2,
  MAX_EVENTS_PER_CHUNK: 500,
  MAX_CHUNK_BYTES: 256 * 1024,
  MAX_EVENT_BYTES: 32 * 1024,
  PACK_NAME: 'campaign-stats-storage',
  PACK_ID: 'world.campaign-stats-storage',
  PACK_LABEL: 'Campaign Stats Storage',
  DOCUMENT_NAME: 'JournalEntry',
  FLAGS: {
    PAYLOAD: 'payload',
    METADATA: 'chunk',
  },
  KINDS: {
    EVENT_CHUNK: 'eventChunk',
  },
}
