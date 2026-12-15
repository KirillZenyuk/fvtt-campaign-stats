import { COLLECTION, MODULE_ID, RETENTION_MODES, SETTINGS } from './constants.js'

const SETTING_NAMESPACE = `${MODULE_ID}.settings`

export function registerSettings() {
  game.settings.register(MODULE_ID, SETTINGS.ENABLED, {
    name: `${SETTING_NAMESPACE}.enabled.name`,
    hint: `${SETTING_NAMESPACE}.enabled.hint`,
    scope: 'world',
    config: true,
    restricted: true,
    type: Boolean,
    default: true,
    onChange: () => Hooks.callAll(COLLECTION.STATUS_HOOK),
  })

  game.settings.register(MODULE_ID, SETTINGS.DEBUG, {
    name: `${SETTING_NAMESPACE}.debug.name`,
    hint: `${SETTING_NAMESPACE}.debug.hint`,
    scope: 'world',
    config: true,
    restricted: true,
    type: Boolean,
    default: false,
  })

  game.settings.register(MODULE_ID, SETTINGS.COLLECT_FROM_MIDI_QOL, {
    name: `${SETTING_NAMESPACE}.collectFromMidiQol.name`,
    hint: `${SETTING_NAMESPACE}.collectFromMidiQol.hint`,
    scope: 'world',
    config: true,
    restricted: true,
    type: Boolean,
    default: true,
    onChange: () => Hooks.callAll(COLLECTION.STATUS_HOOK),
  })

  game.settings.register(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW, {
    name: `${SETTING_NAMESPACE}.allowPlayerView.name`,
    hint: `${SETTING_NAMESPACE}.allowPlayerView.hint`,
    scope: 'world',
    config: true,
    restricted: true,
    type: Boolean,
    default: false,
    onChange: () => Hooks.callAll(COLLECTION.STATUS_HOOK),
  })

  game.settings.register(MODULE_ID, SETTINGS.RETENTION_MODE, {
    name: `${SETTING_NAMESPACE}.retentionMode.name`,
    hint: `${SETTING_NAMESPACE}.retentionMode.hint`,
    scope: 'world',
    config: true,
    restricted: true,
    type: String,
    choices: {
      [RETENTION_MODES.FOREVER]: `${SETTING_NAMESPACE}.retentionMode.choices.forever`,
    },
    default: RETENTION_MODES.FOREVER,
    onChange: () => Hooks.callAll(COLLECTION.STATUS_HOOK),
  })

  game.settings.register(MODULE_ID, SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, {
    name: `${SETTING_NAMESPACE}.minimumUsesForEfficiency.name`,
    hint: `${SETTING_NAMESPACE}.minimumUsesForEfficiency.hint`,
    scope: 'world',
    config: true,
    restricted: true,
    type: Number,
    range: {
      min: 1,
      max: 20,
      step: 1,
    },
    default: 3,
    onChange: () => Hooks.callAll(COLLECTION.STATUS_HOOK),
  })

  game.settings.register(MODULE_ID, SETTINGS.STORAGE_SCHEMA_VERSION, {
    scope: 'world',
    config: false,
    restricted: true,
    type: Number,
    default: 1,
  })
}
