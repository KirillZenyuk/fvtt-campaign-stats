import test from 'node:test'
import assert from 'node:assert/strict'
import { MODULE_ID, SETTINGS, UI } from '../scripts/constants.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'
import { collectionChannel } from '../scripts/collection/collection-channel.js'
import { maintenanceService } from '../scripts/maintenance/maintenance-service.js'

test('module startup connects settings, public API, navigation, and confirmed maintenance', async t => {
  t.mock.method(console, 'info', () => {})
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const currentGame = world.client('gm-a')
  currentGame.modules.set(MODULE_ID, {})
  currentGame.i18n = { lang: 'en', localize: key => key }
  const registeredSettings = new Map()
  currentGame.settings.register = (_namespace, key, config) => registeredSettings.set(key, config)
  class Application {
    rendered = false
    async _prepareContext() { return {} }
    async _onRender() {}
    render() { this.rendered = true; return this }
  }
  class Sidebar extends Application {
    static TABS = { chat: {}, compendium: {} }
  }
  const dialogs = []
  const downloads = []
  let confirmation = false
  globalThis.game = currentGame
  globalThis.Hooks = world.hooks
  globalThis.fromUuidSync = () => null
  globalThis.CONFIG = { ui: {} }
  globalThis.ui = { sidebar: new Sidebar() }
  globalThis.foundry = {
    utils: { saveDataToFile: (content, type, filename) => { downloads.push({ content, type, filename }) } },
    applications: {
      api: {
        ApplicationV2: Application,
        HandlebarsApplicationMixin: Base => class extends Base {},
        DialogV2: { confirm: async config => { dialogs.push(config); return confirmation } },
      },
      sidebar: { AbstractSidebarTab: Application, Sidebar },
    },
  }
  await import('../scripts/main.js')
  await world.hooks.trigger('init')
  await world.hooks.trigger('ready')
  const api = currentGame.modules.get(MODULE_ID).api

  await t.test('startup registers settings and the dedicated sidebar; API is ready', () => {
    assert.equal(registeredSettings.get(SETTINGS.STORAGE_SCHEMA_VERSION).default, 1)
    assert.deepEqual(Object.keys(registeredSettings.get(SETTINGS.RETENTION_MODE).choices), ['forever'])
    assert.deepEqual(Object.keys(Sidebar.TABS), ['chat', UI.SIDEBAR_TAB, 'compendium'])
    assert.ok(CONFIG.ui[UI.SIDEBAR_TAB])
    assert.equal(api.getDiagnostics().storage.ready, true)
    assert.equal(api.getDiagnostics().collectors.midiQol, 'appliedDamageAndHealing')
    assert.equal(api.getDiagnostics().collectors.midiWorkflow, 'attacksAndItemUses')
    assert.equal(api.getDiagnostics().collectors.foundry, 'combatLifecycle')
    assert.equal(api.getDiagnostics().collectors.foundryChat, 'midiPreferred')
  })

  await t.test('sidebar and dashboard actions select the requested scope', async () => {
    const app = api.openDashboard('combat')
    assert.equal(app.currentView, 'combat')
    assert.equal((await app._prepareContext({})).tabs.find(view => view.id === 'combat').isCurrent, true)
    const SidebarTab = CONFIG.ui[UI.SIDEBAR_TAB]
    const sidebar = new SidebarTab()
    SidebarTab.DEFAULT_OPTIONS.actions.openView.call(sidebar, null, { dataset: { view: 'actor' } })
    assert.equal(app.currentView, 'actor')
    app.constructor.DEFAULT_OPTIONS.actions.selectView.call(app, null, { dataset: { view: 'gm' } })
    assert.equal(app.currentView, 'gm')
  })

  await t.test('player permission changes also remove previously opened privileged content', async t => {
    t.mock.method(collectionChannel, 'getActorSummary', async () => ({ actors: [], actor: null }))
    currentGame.user = world.users.get('player')
    assert.throws(() => api.openDashboard(), /disabled/)
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
    assert.throws(() => api.openDashboard('gm'), /not permitted/)
    const app = api.openDashboard('actor')
    assert.equal((await app._prepareContext({})).tabs.length, 3)
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
    assert.equal((await app._prepareContext({})).canViewStats, false)
    await assert.rejects(api.storage.clearEvents(), /active GM/)
    assert.equal(dialogs.length, 0)
    currentGame.user = world.users.get('gm-a')
  })

  await t.test('cancelling or dismissing the GM dialog preserves history; confirmation clears it', async () => {
    await api.events.submit([rawEvent()])
    assert.equal(api.storage.getStatus().eventCount, 1)
    const context = await api.openDashboard('global')._prepareContext({})
    assert.equal(context.damageSummary.damageDealt, 7)
    assert.equal(context.damageSummary.actors.length, 1)
    await api.events.submit([rawEvent({ type: 'healing', target: { actorUuid: 'Actor.hero', group: 'party' }, data: { amount: 4 } })])
    const refreshed = await api.openDashboard('global')._prepareContext({})
    assert.equal(refreshed.damageSummary.healingDone, 4)
    assert.equal(refreshed.damageSummary.healingReceived, 4)
    assert.deepEqual(await api.storage.clearEvents(), { cancelled: true })
    assert.equal(api.storage.getStatus().eventCount, 2)
    confirmation = null
    assert.deepEqual(await api.storage.clearEvents(), { cancelled: true })
    assert.equal(dialogs[0].no.default, true)
    assert.equal(dialogs[0].rejectClose, false)
    confirmation = true
    assert.deepEqual(await api.storage.clearEvents(), { deletedChunks: 1 })
    assert.equal(api.storage.getStatus().eventCount, 0)
  })

  await t.test('completed workflows refresh the Global dashboard with attack and item totals', async () => {
    const actor = { uuid: 'Actor.hero', name: 'Hero', type: 'character', getFlag: () => null, testUserPermission: user => !user.isGM }
    await world.hooks.trigger('midi-qol.RollComplete', {
      itemCardUuid: 'ChatMessage.dashboard-attack', actor,
      item: { uuid: 'Actor.hero.Item.sword', name: 'Sword', type: 'weapon' },
      attackRoll: { total: 25, dice: [{ faces: 20, results: [{ result: 20 }] }] }, isCritical: true,
    })
    const { damageSummary } = await api.openDashboard('global')._prepareContext({})
    assert.equal(damageSummary.attacks, 1)
    assert.equal(damageSummary.criticals, 1)
    assert.equal(damageSummary.itemUses, 1)
    assert.equal(damageSummary.unknownOutcomes, 1)
    assert.equal(damageSummary.favoriteAttack.name, 'Sword')
  })

  await t.test('native chat collection refreshes public views when Midi is unavailable', async () => {
    currentGame.modules.get('midi-qol').active = false
    const actor = { uuid: 'Actor.hero', name: 'Hero', type: 'character', getFlag: () => null, testUserPermission: user => !user.isGM }
    await world.hooks.trigger('createChatMessage', {
      uuid: 'ChatMessage.native-attack', type: 'attack', getAssociatedActor: () => actor,
      rolls: [{ _evaluated: true, total: 24, dice: [{ faces: 20, results: [{ result: 19 }] }], isCritical: true }],
    })
    assert.equal(api.getDiagnostics().collectors.foundryChat, 'attacksAndItemUses')
    const { damageSummary, isChatFallback } = await api.openDashboard('global')._prepareContext({})
    assert.equal(isChatFallback, true)
    assert.equal(damageSummary.attacks, 2) // One existing Midi attack plus the native attack.
    assert.equal(damageSummary.criticals, 2)
    assert.equal(damageSummary.itemUses, 1)
    currentGame.modules.get('midi-qol').active = true
  })

  await t.test('Combat View switches persisted scopes, removes revoked content, and clears stale selections', async () => {
    const combat = { uuid: 'Combat.battle', id: 'battle', name: 'Battle', round: 0, turn: null }
    await world.hooks.trigger('createCombat', combat)
    Object.assign(combat, { round: 1, turn: 0, _stats: { modifiedTime: Date.parse('2026-11-21T09:00:00Z') } })
    await world.hooks.trigger('updateCombat', combat, { round: 1, turn: 0 })
    await api.events.submit([rawEvent(), rawEvent({ workflowId: 'other', combat: { uuid: 'Combat.other', name: 'Other battle', round: 1, turn: 0 }, data: { amount: 3 } })])
    const app = api.openDashboard('combat')
    const context = await app._prepareContext({})
    assert.equal(context.isStatsView, true)
    assert.equal(context.combatOptions.length, 2)
    assert.equal(context.combatDetails.uuid, 'Combat.battle')
    assert.equal(context.combatDetails.roundsObserved, 1)
    assert.equal(context.damageSummary.damageDealt, 7)
    let changed
    app.element = { querySelectorAll: () => [], querySelector: () => ({ addEventListener: (_name, handler) => { changed = handler } }) }
    await app._onRender(context, {})
    changed({ currentTarget: { value: 'Combat.other' } })
    const other = await app._prepareContext({})
    assert.equal(other.combatDetails.uuid, 'Combat.other')
    assert.equal(other.damageSummary.damageDealt, 3)
    assert.equal(other.combatOptions.filter(option => option.selected).length, 1)
    assert.equal((await api.getCombatSummary('Combat.other')).combat.summary.damageDealt, 3)
    assert.equal((await api.openDashboard('global')._prepareContext({})).damageSummary.damageDealt, 10)
    api.openDashboard('combat')
    currentGame.user = world.users.get('player')
    const revoked = await app._prepareContext({})
    assert.equal(revoked.canViewStats, false)
    assert.equal(revoked.combatDetails, null)
    assert.deepEqual(revoked.combatOptions, [])
    currentGame.user = world.users.get('gm-a')
    await api.storage.clearEvents()
    const cleared = await app._prepareContext({})
    assert.equal(cleared.statsAvailable, true)
    assert.equal(cleared.combatDetails, null)
    assert.equal(app.selectedCombatUuid, null)
    assert.deepEqual(cleared.combatOptions, [])
  })

  await t.test('Actor View opens character cards with available artwork, combat links, and historical fallback', async t => {
    const app = api.openDashboard('actor')
    const empty = await app._prepareContext({})
    assert.equal(empty.statsAvailable, true)
    assert.equal(empty.actorDetails, null)
    assert.deepEqual(empty.actorOptions, [])
    const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party' }
    const ally = { actorUuid: 'Actor.ally', name: 'Ally', group: 'party' }
    const artwork = new Map([
      [ally.actorUuid, { documentName: 'Actor', type: 'character', visible: false, img: 'private.webp' }],
      [hero.actorUuid, { documentName: 'Actor', type: 'character', visible: true, img: 'hero.webp' }],
      ['Actor.hero.Item.sword', { documentName: 'Item', visible: true, img: 'sword.webp' }],
    ])
    t.mock.method(globalThis, 'fromUuidSync', uuid => artwork.get(uuid))
    await api.events.submit([
      rawEvent({ source: hero }),
      rawEvent({ workflowId: 'ally', source: ally, data: { amount: 3 } }),
      rawEvent({ workflowId: 'healHero', type: 'healing', source: ally, target: hero, data: { amount: 2 } }),
    ])
    const first = await app._prepareContext({})
    assert.equal(first.isActorView, true)
    assert.equal(first.actorOptions.length, 2)
    assert.equal(first.actorDetails.actorUuid, ally.actorUuid)
    assert.equal(first.actorPortrait.image, null)
    let changed
    app.element = { querySelectorAll: () => [], querySelector: selector => {
      assert.equal(selector, '[name="campaign-stats-actor"]')
      return { addEventListener: (_name, handler) => { changed = handler } }
    } }
    await app._onRender(first, {})
    changed({ currentTarget: { value: hero.actorUuid } })
    const selected = await app._prepareContext({})
    assert.equal(selected.actorOptions.filter(actor => actor.selected).length, 1)
    assert.equal(selected.actorDetails.name, 'Hero')
    assert.equal(selected.actorPortrait.image, 'hero.webp')
    assert.equal(selected.tables.items.rows[0].artwork.image, 'sword.webp')
    assert.equal(selected.hpTiles.find(tile => tile.label.endsWith('.dealt')).value, 7)
    artwork.delete('Actor.hero.Item.sword')
    const historicalItem = (await app._prepareContext({})).tables.items.rows[0]
    assert.equal(historicalItem.name, 'Sword')
    assert.equal(historicalItem.artwork.image, null)
    assert.equal(selected.damageSummary.damageDealt, 7)
    assert.equal(selected.damageSummary.healingDone, 0)
    assert.equal(selected.damageSummary.healingReceived, 2)
    assert.equal(selected.actorCombats.length, 1)
    assert.equal((await api.getActorSummary(hero.actorUuid)).actor.summary.damageDealt, 7)
    app.constructor.DEFAULT_OPTIONS.actions.openCombat.call(app, null, { dataset: { combatUuid: selected.actorCombats[0].uuid } })
    assert.equal(app.currentView, 'combat')
    assert.equal((await app._prepareContext({})).damageSummary.damageDealt, 10)
    api.openDashboard('actor')
    assert.equal((await app._prepareContext({})).actorDetails.actorUuid, hero.actorUuid)
    currentGame.user = world.users.get('player')
    const revoked = await app._prepareContext({})
    assert.equal(revoked.canViewStats, false)
    assert.equal(revoked.actorDetails, null)
    assert.deepEqual(revoked.actorOptions, [])
    currentGame.user = world.users.get('gm-a')
    await api.storage.clearEvents()
    const cleared = await app._prepareContext({})
    assert.equal(cleared.actorDetails, null)
    assert.equal(app.selectedActorUuid, null)
    assert.deepEqual(cleared.actorOptions, [])
  })

  await t.test('Actor and Global d20 filters use the kept face, preserve view state, and include historical attacks', async () => {
    const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party' }
    const ally = { actorUuid: 'Actor.ally', name: 'Ally', group: 'party' }
    await api.events.submit([
      rawEvent({ type: 'attack', source: hero, occurrenceId: 'old-attack', data: { d20: 1 } }),
      rawEvent({ type: 'd20Roll', source: hero, occurrenceId: 'skill', data: { d20: 20, d20Type: 'skill', d20Mode: 'advantage' } }),
      rawEvent({ type: 'd20Roll', source: ally, occurrenceId: 'save', data: { d20: 9, d20Type: 'save', d20Mode: 'normal' } }),
      rawEvent({ type: 'd20Roll', source: ally, occurrenceId: 'ability', data: { d20: 10, d20Type: 'ability', d20Mode: 'disadvantage' } }),
      rawEvent({ type: 'd20Roll', source: ally, occurrenceId: 'tool', data: { d20: 6, d20Type: 'tool', d20Mode: 'disadvantage' } }),
      rawEvent({ type: 'd20Roll', source: ally, occurrenceId: 'death-save', data: { d20: 8, d20Type: 'deathSave', d20Mode: 'advantage' } }),
      rawEvent({ type: 'd20Roll', source: ally, occurrenceId: 'initiative', data: { d20: 12, d20Type: 'initiative', d20Mode: 'advantage' } }),
    ])
    const app = api.openDashboard('actor')
    app.selectedActorUuid = hero.actorUuid
    const handlers = new Map()
    app.element = {
      querySelector: () => null,
      querySelectorAll: selector => selector === '[data-d20-filter]' ? ['type', 'mode'].map(field => ({
        addEventListener: (_name, listener) => handlers.set(field, listener),
      })) : [],
    }
    const change = (field, value) => handlers.get(field)({ currentTarget: { dataset: { d20Filter: field }, value } })
    const actor = await app._prepareContext({})
    assert.deepEqual(actor.d20Stats.metrics.map(metric => metric.value), ['2', '10.5', '1', '1'])
    await app._onRender(actor, {})
    change('type', 'checks')
    change('mode', 'advantage')
    let filtered = (await app._prepareContext({})).d20Stats
    assert.equal(filtered.total, 1)
    assert.equal(filtered.types.find(option => option.value === 'checks')?.selected, true)
    assert.equal(filtered.bars[19].count, 1)
    assert.equal(filtered.referenceHeight, null)

    api.openDashboard('global')
    const global = await app._prepareContext({})
    assert.equal(global.d20Stats.total, 7)
    await app._onRender(global, {})
    change('mode', 'normal')
    filtered = (await app._prepareContext({})).d20Stats
    assert.equal(filtered.bars[8].count, 1)
    assert.equal(filtered.referenceHeight, 5)
    change('type', 'checks')
    change('mode', 'all')
    filtered = (await app._prepareContext({})).d20Stats
    assert.deepEqual(filtered.bars.filter(bar => bar.count).map(bar => bar.face), [6, 10, 20])
    change('mode', 'disadvantage')
    filtered = (await app._prepareContext({})).d20Stats
    assert.deepEqual(filtered.bars.filter(bar => bar.count).map(bar => bar.face), [6, 10])
    assert.equal((await api.openDashboard('combat')._prepareContext({})).d20Stats, null)
    assert.equal((await api.openDashboard('actor')._prepareContext({})).d20Stats.bars[19].count, 1)
    app.d20Filters.clear()
    await api.storage.clearEvents()
  })

  await t.test('GM View selects campaign/combat, hides private content after authority loss, and clears stale scopes', async () => {
    const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party', side: 'ally' }
    const enemy = { actorUuid: 'Actor.secret', name: 'Secret enemy', group: 'other', side: 'enemy' }
    const item = { uuid: 'Item.secret', name: 'Secret ability' }
    await api.events.submit([
      rawEvent({ source: enemy, target: hero, item }),
      rawEvent({ workflowId: 'privateBattle', source: enemy, target: enemy, item,
        combat: { uuid: 'Combat.hidden', name: 'Hidden battle', round: 2, turn: 0 }, data: { amount: 4 } }),
    ])
    const app = api.openDashboard('gm')
    const campaign = await app._prepareContext({})
    assert.equal(campaign.canViewGmStats, true)
    assert.equal(campaign.gmCampaignSelected, true)
    assert.equal(campaign.gmEnemyDamage, 11)
    assert.equal(campaign.gmSummary.partyDamageTaken, 7)
    assert.equal(campaign.gmCombatOptions.length, 2)
    assert.equal(campaign.gmSummary.abilities[0].name, 'Secret ability')
    let changed
    app.element = { querySelectorAll: () => [], querySelector: selector => {
      assert.equal(selector, '[name="campaign-stats-gm"]')
      return { addEventListener: (_name, handler) => { changed = handler } }
    } }
    await app._onRender(campaign, {})
    changed({ currentTarget: { value: 'Combat.hidden' } })
    const selected = await app._prepareContext({})
    assert.equal(selected.gmCombatDetails.name, 'Hidden battle')
    assert.equal(selected.gmCampaignSelected, false)
    assert.equal(selected.gmEnemyDamage, 4)
    assert.equal(selected.gmPressureTiles.find(tile => tile.label.endsWith('.damagePerRound')).value, '0.0')
    world.setWriter('gm-b')
    const standby = await app._prepareContext({})
    assert.equal(standby.canViewGmStats, false)
    assert.equal(standby.gmSummary, null)
    assert.deepEqual(standby.gmCombatOptions, [])
    currentGame.user = world.users.get('player')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
    const player = await app._prepareContext({})
    assert.equal(player.canViewStats, true)
    assert.equal(player.gmSummary, null)
    assert.equal(player.gmCombatDetails, null)
    assert.deepEqual(player.gmBreakdowns, [])
    currentGame.user = world.users.get('gm-a')
    world.setWriter('gm-a')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
    await world.hooks.trigger('userConnected', currentGame.user, true)
    changed({ currentTarget: { value: '' } })
    assert.equal((await app._prepareContext({})).gmCampaignSelected, true)
    assert.equal((await api.getGmSummary()).summary.partyDamageTaken, 7)
    changed({ currentTarget: { value: 'Combat.hidden' } })
    await api.storage.clearEvents()
    const cleared = await app._prepareContext({})
    assert.equal(cleared.gmSummary.partyDamageTaken, 0)
    assert.equal(cleared.gmCombatDetails, null)
    assert.equal(app.selectedGmCombatUuid, null)
    assert.deepEqual(cleared.gmCombatOptions, [])
  })

  await t.test('item ranking context and efficiency thresholds update across Global, Combat, and Actor without new events', async () => {
    const use = rawEvent({ type: 'itemUse', target: null, data: {} })
    const damage = rawEvent({ data: { amount: 18, nonCriticalMax: 12, isCritical: true } })
    await api.events.submit([use, damage])
    world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1)
    registeredSettings.get(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY).onChange()
    const context = await api.openDashboard('global')._prepareContext({})
    assert.equal(context.itemRankings.length, 3)
    assert.equal(context.itemRankings.find(row => row.label.endsWith('.efficiency')).itemValue, '150.0%')
    assert.equal(context.damageSummary.items[0].averageDamageLabel, '18.0')
    const count = api.storage.getStatus().eventCount
    world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 3)
    registeredSettings.get(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY).onChange()
    for (const view of ['global', 'combat', 'actor']) {
      const refreshed = await api.openDashboard(view)._prepareContext({})
      assert.equal(refreshed.damageSummary.minimumUsesForEfficiency, 3)
      assert.equal(refreshed.itemRankings.find(row => row.label.endsWith('.efficiency')).item, null)
      assert.equal(refreshed.damageSummary.items[0].efficiencyLabel, '—')
      assert.equal(refreshed.damageSummary.items[0].damageDealt, 18)
    }
    assert.equal(api.storage.getStatus().eventCount, count)
    await api.storage.clearEvents()
  })

  await t.test('GM tools wire downloads/inspection, block repeated clear clicks, and hide event details after role changes', async t => {
    await api.events.submit([rawEvent({ source: { actorUuid: 'Actor.secret', name: 'Secret NPC', group: 'other', side: 'enemy' },
      target: { actorUuid: 'Actor.hero', group: 'party' }, item: { uuid: 'Item.secret', name: 'Secret ability' } })])
    const app = api.openDashboard('global')
    assert.equal((await app._prepareContext({})).maintenanceDiagnostics, null)
    const actions = app.constructor.DEFAULT_OPTIONS.actions
    actions.toggleMaintenance.call(app)
    const context = await app._prepareContext({})
    assert.equal(context.canMaintain, true)
    assert.equal(context.maintenanceDiagnostics.eventCount, 1)
    assert.ok(Number(context.maintenanceDiagnostics.payloadKiB) > 0)
    assert.ok(context.maintenanceDiagnostics.lastEventJson.includes('Secret ability'))
    assert.ok(context.maintenanceDiagnostics.collectorRows.some(row => row.name === 'midiWorkflow' && row.status === 'attacksAndItemUses'))
    const count = downloads.length
    await actions.exportRaw.call(app)
    await actions.exportAggregates.call(app)
    assert.equal(downloads.length, count + 2)
    assert.equal(JSON.parse(downloads[count].content).kind, 'events')
    assert.equal(JSON.parse(downloads[count + 1].content).aggregates.gm.campaign.partyDamageTaken, 7)
    assert.equal(app.maintenanceNotice.key.endsWith('.downloadStarted'), true)
    assert.equal(app.maintenanceBusy, false)
    let finish
    const dialog = t.mock.method(foundry.applications.api.DialogV2, 'confirm', () => new Promise(resolve => { finish = resolve }))
    const clearing = actions.clearStats.call(app)
    assert.equal(app.maintenanceBusy, true)
    assert.deepEqual(await actions.clearStats.call(app), { busy: true })
    assert.equal(dialog.mock.callCount(), 1)
    finish(false)
    assert.deepEqual(await clearing, { cancelled: true })
    assert.equal(api.storage.getStatus().eventCount, 1)
    assert.equal(app.maintenanceBusy, false)
    dialog.mock.restore()
    api.openDashboard('gm')
    const inspect = maintenanceService.inspect.bind(maintenanceService)
    const changingAuthority = t.mock.method(maintenanceService, 'inspect', async () => {
      const data = await inspect()
      world.setWriter('gm-b')
      return data
    })
    const lostDuringInspection = await app._prepareContext({})
    assert.equal(lostDuringInspection.gmSummary, null)
    assert.equal(lostDuringInspection.maintenanceDiagnostics, null)
    assert.deepEqual(lostDuringInspection.gmCombatOptions, [])
    changingAuthority.mock.restore()
    world.setWriter('gm-a')
    currentGame.user = world.users.get('gm-b')
    const standby = await app._prepareContext({})
    assert.equal(standby.canMaintain, false)
    assert.equal(standby.maintenanceDiagnostics, null)
    currentGame.user = world.users.get('player')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
    const player = await app._prepareContext({})
    assert.equal(player.canMaintain, false)
    assert.equal(player.maintenanceDiagnostics, null)
    assert.equal(player.maintenanceNotice, null)
    currentGame.user = world.users.get('gm-a')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
    api.openDashboard('global')
    await actions.clearStats.call(app)
    const cleared = await app._prepareContext({})
    assert.equal(cleared.maintenanceDiagnostics.eventCount, 0)
    assert.equal(cleared.maintenanceDiagnostics.lastEventJson, null)
    assert.equal(app.maintenanceNotice.key.endsWith('.cleared'), true)
    actions.toggleMaintenance.call(app)
  })

  await t.test('failed dashboard export reports the error, preserves data, unlocks actions, and can retry', async t => {
    t.mock.method(console, 'error', () => {})
    await api.events.submit([rawEvent()])
    const app = api.openDashboard('global')
    const actions = app.constructor.DEFAULT_OPTIONS.actions
    const saving = t.mock.method(foundry.utils, 'saveDataToFile', () => { throw new Error('Simulated save failure') })
    assert.deepEqual(await actions.exportRaw.call(app), { failed: true })
    assert.equal(app.maintenanceBusy, false)
    assert.equal(app.maintenanceNotice.error, true)
    assert.equal(api.storage.getStatus().eventCount, 1)
    await assert.rejects(api.maintenance.exportRawEvents(), /Simulated save failure/)
    saving.mock.restore()
    const before = downloads.length
    await actions.exportRaw.call(app)
    assert.equal(downloads.length, before + 1)
    assert.equal(app.maintenanceNotice.error, undefined)
    actions.toggleMaintenance.call(app)
    const inspecting = t.mock.method(maintenanceService, 'inspect', async () => { throw new Error('Simulated inspection failure') })
    const failedInspection = await app._prepareContext({})
    assert.equal(failedInspection.inspectionFailed, true)
    assert.equal(failedInspection.maintenanceDiagnostics.eventCount, 1)
    assert.equal(failedInspection.maintenanceDiagnostics.lastEventJson, null)
    assert.equal(failedInspection.damageSummary.damageDealt, 7)
    inspecting.mock.restore()
    assert.equal((await app._prepareContext({})).inspectionFailed, false)
    actions.toggleMaintenance.call(app)
    await api.storage.clearEvents()
  })

  await t.test('public table sorts persist through updates and view changes without changing aggregates or storage', async () => {
    const hero = { actorUuid: 'Actor.hero', name: 'Zara', group: 'party' }
    const ally = { actorUuid: 'Actor.ally', name: 'Alden', group: 'party' }
    const heavy = { uuid: 'Item.heavy', name: 'Zeta', type: 'weapon' }
    const light = { uuid: 'Item.light', name: 'Alpha', type: 'spell' }
    const use = (workflowId, source, item) => rawEvent({ workflowId, source, item, type: 'itemUse', target: null, data: {} })
    await api.events.submit([
      use('hero', hero, heavy), rawEvent({ workflowId: 'hero', source: hero, item: heavy, data: { amount: 20 } }),
      rawEvent({ workflowId: 'hero', source: hero, item: heavy, type: 'attack', data: { hit: false } }),
      use('ally', ally, light), rawEvent({ workflowId: 'ally', source: ally, item: light, data: { amount: 5 } }),
      rawEvent({ workflowId: 'ally', source: ally, item: light, type: 'attack', data: { hit: true } }),
    ])
    const app = api.openDashboard('global')
    app.tableSorts.clear()
    const actions = app.constructor.DEFAULT_OPTIONS.actions
    const sort = (table, key) => actions.sortTable.call(app, null, { dataset: { table, sortKey: key } })
    const baseline = await api.getPartyDamageSummary()
    const writes = memory.calls.writes.length
    sort('damage', 'name')
    sort('items', 'damageDealt')
    let context = await app._prepareContext({})
    assert.deepEqual(context.tables.damage.rows.map(row => row.name), ['Alden', 'Zara'])
    assert.equal(context.tables.attacks.rows[0].name, 'Zara')
    assert.equal(context.tables.items.rows[0].name, 'Zeta')
    assert.equal(context.damageSummary.actors[0].name, 'Zara')
    assert.deepEqual(await api.getPartyDamageSummary(), baseline)
    assert.equal(memory.calls.writes.length, writes)
    sort('items', 'name')
    await api.events.submit([use('growth', hero, heavy), rawEvent({ workflowId: 'growth', source: hero, item: heavy, data: { amount: 2 } })])
    context = await app._prepareContext({})
    assert.equal(context.tables.items.rows[0].name, 'Alpha') // Retains name sorting despite a new usage leader.
    assert.equal(context.tables.items.headers.find(header => header.key === 'name').ariaSort, 'ascending')
    api.openDashboard('combat')
    assert.equal((await app._prepareContext({})).tables.items.rows[0].name, 'Zeta')
    sort('items', 'damageDealt')
    sort('items', 'damageDealt')
    assert.equal((await app._prepareContext({})).tables.items.rows[0].name, 'Alpha')
    api.openDashboard('global')
    assert.equal((await app._prepareContext({})).tables.items.headers.find(header => header.key === 'name').ariaSort, 'ascending')
    const before = structuredClone(Array.from(app.tableSorts))
    sort('gmAbilities', 'name')
    sort('__proto__', 'name')
    sort('items', 'constructor')
    assert.deepEqual(Array.from(app.tableSorts), before)
    currentGame.user = world.users.get('player')
    sort('items', 'name')
    assert.deepEqual(Array.from(app.tableSorts), before)
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
    sort('items', 'name')
    assert.equal(app.tableSorts.get('global:items').direction, 'descending')
    currentGame.user = world.users.get('gm-a')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
    await api.storage.clearEvents()
    assert.deepEqual((await app._prepareContext({})).tables.items.rows, [])
  })

  await t.test('Actor history and private GM tables sort independently and reject stale privileged controls', async () => {
    const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party', side: 'ally' }
    const ally = { actorUuid: 'Actor.ally', name: 'Ally', group: 'party', side: 'ally' }
    const enemy = { actorUuid: 'Actor.secret', name: 'Secret foe', group: 'other', side: 'enemy' }
    const old = { uuid: 'Combat.old', name: 'Old battle', round: 1, turn: 0 }
    const recent = { uuid: 'Combat.recent', name: 'Recent battle', round: 1, turn: 0 }
    const report = (workflowId, source, target, amount, combat, item) => rawEvent({ workflowId, source, target, item, combat,
      timestamp: combat === old ? '2026-11-01T12:00:00Z' : '2026-11-03T12:00:00Z', data: { amount } })
    await api.events.submit([
      report('heroOld', hero, enemy, 1, old, null), report('heroRecent', hero, enemy, 2, recent, null),
      report('zulu', enemy, hero, 10, old, { uuid: 'Item.zulu', name: 'Zulu' }),
      report('alpha', enemy, hero, 5, recent, { uuid: 'Item.alpha', name: 'Alpha' }),
      report('allyHit', enemy, ally, 40, recent, null),
    ])
    const app = api.openDashboard('actor')
    app.tableSorts.clear()
    app.selectedActorUuid = hero.actorUuid
    const actions = app.constructor.DEFAULT_OPTIONS.actions
    const sort = (table, key) => actions.sortTable.call(app, null, { dataset: { table, sortKey: key } })
    assert.equal((await app._prepareContext({})).actorCombats[0].uuid, recent.uuid)
    sort('actorCombats', 'date')
    assert.equal((await app._prepareContext({})).actorCombats[0].uuid, old.uuid)
    app.selectedActorUuid = ally.actorUuid
    assert.equal((await app._prepareContext({})).tables.actorCombats.headers.find(header => header.key === 'date').ariaSort, 'ascending')
    app.selectedActorUuid = hero.actorUuid
    actions.openCombat.call(app, null, { dataset: { combatUuid: (await app._prepareContext({})).actorCombats[0].uuid } })
    assert.equal((await app._prepareContext({})).combatDetails.uuid, old.uuid)
    api.openDashboard('gm')
    app.selectedGmCombatUuid = null
    assert.equal((await app._prepareContext({})).tables.gmAbilities.rows[0].name, 'Zulu')
    sort('gmAbilities', 'name')
    sort('gmVictims', 'damageTaken')
    sort('gmSides', 'damageDealt')
    let context = await app._prepareContext({})
    assert.equal(context.tables.gmAbilities.rows[0].name, 'Alpha')
    assert.equal(context.gmSummary.abilities[0].name, 'Zulu')
    assert.equal(context.tables.gmVictims.rows[0].actorUuid, ally.actorUuid)
    assert.equal(context.gmBreakdowns[0].rows[0].id, 'enemy')
    app.selectedGmCombatUuid = old.uuid
    await app._prepareContext({})
    app.selectedGmCombatUuid = null
    assert.equal((await app._prepareContext({})).tables.gmAbilities.rows[0].name, 'Alpha')
    const before = structuredClone(Array.from(app.tableSorts))
    currentGame.user = world.users.get('gm-b')
    sort('gmAbilities', 'name')
    assert.deepEqual(Array.from(app.tableSorts), before)
    context = await app._prepareContext({})
    assert.deepEqual(context.tables.gmAbilities.rows, [])
    currentGame.user = world.users.get('player')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
    sort('gmSides', 'name')
    assert.deepEqual(Array.from(app.tableSorts), before)
    currentGame.user = world.users.get('gm-a')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
    await api.storage.clearEvents()
  })

  await t.test('Actor contribution controls update tables and history, preserve sorting, and export all modes', async () => {
    const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party' }
    const ally = { actorUuid: 'Actor.ally', name: 'Ally', group: 'party' }
    const wolf = { actorUuid: 'Actor.wolf', name: 'Wolf', group: 'summon', summonerActorUuid: hero.actorUuid }
    const ownCombat = { uuid: 'Combat.own', name: 'Own battle', round: 1, turn: 0 }
    const summonCombat = { uuid: 'Combat.summons', name: 'Summon battle', round: 1, turn: 0 }
    await api.events.submit([
      rawEvent({ workflowId: 'own', source: hero, combat: ownCombat, data: { amount: 10 } }),
      rawEvent({ workflowId: 'summoned', source: wolf, combat: summonCombat,
        item: { uuid: 'Actor.wolf.Item.bite', name: 'Bite', type: 'weapon' }, data: { amount: 30 } }),
      rawEvent({ workflowId: 'ally', source: ally, combat: null, data: { amount: 1 } }),
    ])
    const history = await api.storage.readEvents()
    const writes = memory.calls.writes.length
    const app = api.openDashboard('actor')
    app.selectedActorUuid = hero.actorUuid
    app.actorContribution = 'direct'
    app.tableSorts.clear()
    const actions = app.constructor.DEFAULT_OPTIONS.actions
    const mode = contribution => actions.selectContribution.call(app, null, { dataset: { contribution } })
    actions.sortTable.call(app, null, { dataset: { table: 'actorCombats', sortKey: 'damageDealt' } })
    assert.equal((await app._prepareContext({})).actorCombats[0].uuid, ownCombat.uuid)
    mode('summons')
    let context = await app._prepareContext({})
    assert.equal(context.damageSummary.damageDealt, 30)
    assert.equal(context.tables.items.rows[0].name, 'Bite')
    assert.equal(context.actorCombats[0].uuid, summonCombat.uuid)
    assert.equal(context.actorContributionOptions.find(option => option.isCurrent).id, 'summons')
    mode('combined')
    context = await app._prepareContext({})
    assert.equal(context.damageSummary.damageDealt, 40)
    assert.equal(context.tables.items.rows.length, 2)
    assert.equal(context.tables.actorCombats.headers.find(header => header.key === 'damageDealt').ariaSort, 'descending')
    assert.equal(context.scopeNote.endsWith('.combined'), true)
    app.selectedActorUuid = ally.actorUuid
    assert.equal((await app._prepareContext({})).damageSummary.damageDealt, 1)
    api.openDashboard('global')
    mode('direct') // Controls from a different view are ignored.
    assert.equal(app.actorContribution, 'combined')
    api.openDashboard('actor')
    app.selectedActorUuid = hero.actorUuid
    assert.equal((await app._prepareContext({})).damageSummary.damageDealt, 40)
    mode('__proto__')
    assert.equal(app.actorContribution, 'combined')
    currentGame.user = world.users.get('player')
    mode('direct')
    assert.equal(app.actorContribution, 'combined')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
    mode('direct')
    assert.equal(app.actorContribution, 'direct')
    currentGame.user = world.users.get('gm-a')
    world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, false)
    await api.maintenance.exportAggregates()
    const exported = JSON.parse(downloads.at(-1).content).aggregates
    const personal = exported.actors.find(actor => actor.actorUuid === hero.actorUuid)
    assert.deepEqual([personal.summary.damageDealt, personal.summonSummary.damageDealt, personal.combinedSummary.damageDealt], [10, 30, 40])
    assert.equal(exported.global.damageDealt, 11)
    assert.equal(exported.gm.campaign.groups.find(group => group.id === 'summon').damageDealt, 30)
    assert.equal(memory.calls.writes.length, writes)
    assert.deepEqual(await api.storage.readEvents(), history)
    await api.storage.clearEvents()
  })

  await t.test('authority is checked again after the confirmation dialog', async () => {
    await api.events.submit([rawEvent()])
    const before = structuredClone(Array.from(memory.documents, ([id, document]) => [id, document.flags]))
    foundry.applications.api.DialogV2.confirm = async () => { world.setWriter('gm-b'); return true }
    await assert.rejects(api.storage.clearEvents(), /active GM/)
    assert.deepEqual(Array.from(memory.documents, ([id, document]) => [id, document.flags]), before)
  })
})
