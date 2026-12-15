import { MODULE_ID, MODULE_TITLE } from '../constants.js'
import { canViewStats, getStatsViews } from '../ui/permissions.js'
import { collectionChannel } from '../collection/collection-channel.js'
import { logger } from '../logger.js'
import { assertActiveGM, isActiveGM } from '../collection/authority.js'
import { maintenanceService } from '../maintenance/maintenance-service.js'
import { canSortTable, prepareTable, toggleTableSort } from '../ui/table-sort.js'
import { D20_FILTERS, prepareD20Stats } from '../ui/d20-stats.js'

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api
const actorSummaryFields = { direct: 'summary', summons: 'summonSummary', combined: 'combinedSummary' }

const hpMetrics = [
  ['damageDealt', 'damage.dealt', 'fa-burst', 'gold'],
  ['damageTaken', 'damage.taken', 'fa-shield-halved', 'red'],
  ['healingDone', 'healing.done', 'fa-hand-holding-heart', 'green'],
  ['healingReceived', 'healing.received', 'fa-heart', 'green'],
]
const attackMetrics = [
  ['attacks', 'attacks.rolls', 'fa-dice-d20'],
  ['hitRateLabel', 'attacks.accuracy', 'fa-bullseye'],
  ['hits', 'attacks.hits'],
  ['misses', 'attacks.misses'],
  ['criticals', 'attacks.criticals'],
  ['fumbles', 'attacks.fumbles'],
  ['unknownOutcomes', 'attacks.unknown'],
]
const useMetrics = [
  ['itemUses', 'items.uses', 'fa-hand'],
  ['spellUses', 'items.spellUses', 'fa-wand-sparkles'],
]
const gmMetrics = [
  ['enemyDamage', 'gm.enemyDamage', 'fa-burst', 'gold'],
  ['partyDamageTaken', 'gm.partyDamage', 'fa-shield-halved', 'red'],
  ['partyHealingReceived', 'gm.partyHealing', 'fa-heart', 'green'],
  ['partyOnPartyDamage', 'gm.partyOnPartyDamage', 'fa-people-group'],
]

const tiles = (values, metrics) => metrics.map(([key, label, icon, tone]) => ({
  label: `${MODULE_ID}.${label}`, value: values[key], icon, tone,
}))

function artworkResolver() {
  const resolved = new Map()
  return (uuid, type, icon) => {
    if (!uuid) return { icon }
    if (!resolved.has(uuid)) {
      let document
      try { document = globalThis.fromUuidSync?.(uuid, { strict: false }) }
      catch (_error) { /* Historical or unavailable documents can use the fallback icon. */ }
      resolved.set(uuid, document)
    }
    const document = resolved.get(uuid)
    const visible = document?.documentName === type && document.visible
      && (type !== 'Actor' || document.type === 'character')
    return { icon, image: visible ? document.img : null }
  }
}

export class CampaignStatsDashboard extends HandlebarsApplicationMixin(ApplicationV2) {
  static instance = null
  currentView = 'global'
  selectedCombatUuid = null
  selectedActorUuid = null
  actorContribution = 'direct'
  selectedGmCombatUuid = null
  maintenanceOpen = false
  maintenanceBusy = false
  maintenanceNotice = null
  tableSorts = new Map()
  d20Filters = new Map()

  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-dashboard`,
    classes: [MODULE_ID, 'campaign-stats-dashboard'],
    tag: 'section',
    actions: {
      selectContribution: function (_event, button) {
        if (this.currentView !== 'actor' || !canViewStats() || !Object.hasOwn(actorSummaryFields, button.dataset.contribution)) return
        this.actorContribution = button.dataset.contribution
        return this.render({ force: true })
      },
      sortTable: function (_event, button) { return this._sortTable(button.dataset.table, button.dataset.sortKey) },
      toggleMaintenance: function () {
        if (!isActiveGM()) return
        this.maintenanceOpen = !this.maintenanceOpen
        return this.render({ force: true })
      },
      refreshMaintenance: function () { if (isActiveGM()) return this.render({ force: true }) },
      exportRaw: function () { return this._runMaintenance(() => maintenanceService.exportRawEvents()) },
      exportAggregates: function () { return this._runMaintenance(() => maintenanceService.exportAggregates()) },
      clearStats: function () { return this._runMaintenance(() => maintenanceService.clearEvents()) },
      selectView: function (_event, button) {
        return this.constructor.open(button.dataset.view)
      },
      openActor: function (_event, button) {
        if (!canViewStats()) return
        this.selectedActorUuid = button.dataset.actorUuid
        return this.constructor.open('actor')
      },
      openCombat: function (_event, button) {
        this.selectedCombatUuid = button.dataset.combatUuid
        return this.constructor.open('combat')
      },
    },
    window: {
      title: MODULE_TITLE,
      icon: 'fa-solid fa-chart-simple',
      resizable: true,
    },
    position: {
      width: 920,
      height: 680,
    },
  }

  static PARTS = {
    main: {
      template: `modules/${MODULE_ID}/templates/campaign-stats-dashboard.hbs`,
      scrollable: ['', '.campaign-stats-list'],
    },
  }

  static open(view = 'global') {
    if (!canViewStats()) throw new Error('Campaign Stats player viewing is disabled')
    if (!getStatsViews().some(candidate => candidate.id === view)) throw new Error('Campaign Stats view is not permitted')
    CampaignStatsDashboard.instance ??= new CampaignStatsDashboard()
    CampaignStatsDashboard.instance.currentView = view
    return CampaignStatsDashboard.instance.render({ force: true })
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options)
    const view = this.currentView
    const contribution = Object.hasOwn(actorSummaryFields, this.actorContribution) ? this.actorContribution : 'direct'
    let damageSummary = null
    let combatData = null
    let actorData = null
    let gmData = null
    if (canViewStats() && ['global', 'combat', 'actor'].includes(view)) {
      try {
        if (view === 'combat') {
          combatData = await collectionChannel.getCombatSummary(this.selectedCombatUuid)
          this.selectedCombatUuid = combatData?.combat?.uuid ?? null
          damageSummary = combatData?.combat?.summary ?? null
        } else if (view === 'actor') {
          actorData = await collectionChannel.getActorSummary(this.selectedActorUuid)
          this.selectedActorUuid = actorData?.actor?.actorUuid ?? null
          damageSummary = actorData?.actor?.[actorSummaryFields[contribution]] ?? null
        } else damageSummary = await collectionChannel.getPartyDamageSummary()
      } catch (error) {
        logger.error('Could not load party statistics', error)
      }
    }
    if (view === 'gm' && isActiveGM()) {
      try {
        gmData = await collectionChannel.getGmSummary(this.selectedGmCombatUuid)
        this.selectedGmCombatUuid = gmData?.combat?.uuid ?? null
      } catch (error) {
        if (isActiveGM()) logger.error('Could not load GM statistics', error)
      }
    }
    if (!isActiveGM()) gmData = null
    let maintenanceData = null
    let inspectionFailed = false
    if (this.maintenanceOpen && isActiveGM()) {
      maintenanceData = collectionChannel.getStatus()
      try { maintenanceData = await maintenanceService.inspect() }
      catch (error) {
        inspectionFailed = true
        if (isActiveGM()) logger.error('Could not inspect statistics storage', error)
      }
    }
    if (!isActiveGM()) { maintenanceData = null; gmData = null }
    const date = timestamp => timestamp ? new Date(timestamp).toLocaleString(game.i18n.lang) : '—'
    const combat = combatData?.combat
    const artwork = artworkResolver()
    const decorateItem = row => ({ ...row, artwork: artwork(row.itemUuid, 'Item',
      row.type === 'spell' ? 'fa-wand-sparkles' : row.attacks || !row.type ? 'fa-burst' : 'fa-suitcase') })
    const decorateActor = row => ({ ...row, artwork: artwork(row.actorUuid, 'Actor', 'fa-user') })
    const partyRows = view === 'actor' ? [] : damageSummary?.actors.map(decorateActor) ?? []
    const gmEnemyDamage = gmData?.summary.sides.find(row => row.id === 'enemy')?.damageDealt ?? 0
    const gmDamagePerRound = gmData?.summary.partyDamagePerObservedRound?.toFixed(1) ?? '—'
    const table = (id, rows) => prepareTable(id, rows, this.tableSorts.get(`${view}:${id}`), game.i18n.lang)
    const tables = {
      damage: table('damage', partyRows), attacks: table('attacks', partyRows),
      items: table('items', damageSummary?.items.map(decorateItem) ?? []),
      actorCombats: table('actorCombats', actorData?.actor?.combats.map(combat => ({ ...combat,
        ...(contribution === 'summons' ? combat.summonTotals : contribution === 'combined' ? combat.combinedTotals : {}),
        dateLabel: date(combat.startedAt ?? combat.lastEventAt) })) ?? []),
      gmAbilities: table('gmAbilities', gmData?.summary.abilities.map(decorateItem) ?? []),
      gmVictims: table('gmVictims', gmData?.summary.victims ?? []),
    }

    return {
      ...context,
      moduleId: MODULE_ID,
      canViewStats: canViewStats(),
      isChatFallback: !game.modules.get('midi-qol')?.active,
      canMaintain: isActiveGM(), maintenanceOpen: this.maintenanceOpen, maintenanceBusy: this.maintenanceBusy,
      maintenanceNotice: isActiveGM() ? this.maintenanceNotice : null,
      maintenanceDiagnostics: maintenanceData ? { ...maintenanceData,
        eventCount: maintenanceData.storage.eventCount ?? '—', chunkCount: maintenanceData.storage.chunkCount ?? '—',
        payloadKiB: Number.isFinite(maintenanceData.storage.payloadBytes) ? (maintenanceData.storage.payloadBytes / 1024).toFixed(1) : '—',
        lastEventLabel: date(maintenanceData.storage.lastEventAt),
        writerLabel: game.users.get(maintenanceData.activeGMId)?.name ?? maintenanceData.activeGMId ?? '—',
        collectorRows: Object.entries(maintenanceData.collectors).map(([name, status]) => ({ name, status })),
        lastEventJson: maintenanceData.lastEvent ? JSON.stringify(maintenanceData.lastEvent, null, 2) : null,
      } : null,
      inspectionFailed,
      isStatsView: ['global', 'combat', 'actor'].includes(view),
      isGlobalView: view === 'global',
      isCombatView: view === 'combat',
      isActorView: view === 'actor',
      canViewGmStats: view === 'gm' && isActiveGM(),
      gmSummary: gmData?.summary ?? null,
      gmEnemyDamage,
      gmCombatOptions: gmData?.combats.map(combat => ({ ...combat, selected: combat.uuid === gmData.combat?.uuid,
        dateLabel: date(combat.startedAt ?? combat.firstEventAt) })) ?? [],
      gmCampaignSelected: !gmData?.combat,
      gmCombatDetails: gmData?.combat ?? null,
      gmTiles: gmData ? tiles({ ...gmData.summary, enemyDamage: gmEnemyDamage }, gmMetrics) : [],
      gmPressureTiles: gmData?.combat ? tiles({ ...gmData.combat, damagePerRound: gmDamagePerRound }, [
        ['roundsObserved', 'combat.rounds', 'fa-clock-rotate-left'],
        ['damagePerRound', 'gm.damagePerRound', 'fa-gauge-high'],
      ]) : [],
      gmBreakdowns: gmData ? ['sides', 'groups'].map(axis => ({ label: `${MODULE_ID}.gm.${axis}`,
        ...table(axis === 'sides' ? 'gmSides' : 'gmGroups', gmData.summary[axis].map(row => {
          const label = `${MODULE_ID}.gm.${axis}Labels.${row.id}`
          return { ...row, label, name: game.i18n.localize(label) }
        })),
      })) : [],
      statsAvailable: view === 'actor' ? actorData !== null : view === 'combat' ? combatData !== null : damageSummary !== null,
      scopeNote: view === 'actor' ? `${MODULE_ID}.actor.scopes.${contribution}` : `${MODULE_ID}.${view === 'combat' ? 'combat' : 'damage'}.partyOnly`,
      actorOptions: actorData?.actors.map(actor => ({ ...actor, selected: actor.actorUuid === actorData.actor?.actorUuid })) ?? [],
      actorDetails: actorData?.actor ?? null,
      actorPortrait: artwork(actorData?.actor?.actorUuid, 'Actor', 'fa-user'),
      actorContributionOptions: Object.keys(actorSummaryFields).map(id => ({ id, isCurrent: id === contribution,
        label: `${MODULE_ID}.actor.contributions.${id}` })),
      actorCombats: tables.actorCombats.rows,
      combatOptions: combatData?.combats.map(entry => ({ ...entry,
        selected: entry.uuid === combat?.uuid, dateLabel: date(entry.startedAt ?? entry.firstEventAt),
      })) ?? [],
      combatDetails: combat ? { ...combat, startedLabel: date(combat.startedAt), endedLabel: date(combat.endedAt),
        statusLabel: `${MODULE_ID}.combat.status.${combat.status}`,
        durationMinutes: combat.durationSeconds === null ? '—' : (combat.durationSeconds / 60).toFixed(1),
      } : null,
      damageSummary,
      d20Stats: damageSummary && ['actor', 'global'].includes(view)
        ? prepareD20Stats(damageSummary.d20, this.d20Filters.get(view), game.i18n.lang) : null,
      tables,
      hpTiles: damageSummary ? tiles(damageSummary, hpMetrics) : [],
      attackTiles: damageSummary ? tiles(damageSummary, view === 'actor' ? attackMetrics : attackMetrics.slice(0, 2)) : [],
      useTiles: damageSummary ? tiles(damageSummary, useMetrics) : [],
      favorites: damageSummary ? [
        ['favoriteAttack', 'attacks'], ['favoriteSpell', 'uses'],
      ].filter(([key]) => damageSummary[key]).map(([key, metric]) => ({
        ...decorateItem(damageSummary[key]), label: `${MODULE_ID}.items.${key}`, value: damageSummary[key][metric],
      })) : [],
      itemRankings: damageSummary ? Object.entries(damageSummary.rankings).map(([metric, winners]) => ({
        label: `${MODULE_ID}.items.rankings.${metric}`,
        item: winners.item && decorateItem(winners.item), spell: winners.spell && decorateItem(winners.spell),
        itemValue: winners.item ? metric === 'totalDamage' ? winners.item.damageDealt
          : metric === 'averageDamage' ? winners.item.averageDamageLabel : winners.item.efficiencyLabel : '—',
        spellValue: winners.spell ? metric === 'totalDamage' ? winners.spell.damageDealt
          : metric === 'averageDamage' ? winners.spell.averageDamageLabel : winners.spell.efficiencyLabel : '—',
      })) : [],
      tabs: getStatsViews().map(tab => ({ ...tab, isCurrent: tab.id === view })),
    }
  }

  _sortTable(table, key) {
    if (!getStatsViews().some(view => view.id === this.currentView) || !canSortTable(this.currentView, table)
      || (this.currentView === 'gm' && !isActiveGM())) return
    const scope = `${this.currentView}:${table}`
    const state = toggleTableSort(table, this.tableSorts.get(scope), key)
    if (!state) return
    this.tableSorts.set(scope, state)
    return this.render({ force: true })
  }

  async _runMaintenance(action) {
    if (this.maintenanceBusy) return { busy: true }
    try {
      assertActiveGM()
      this.maintenanceBusy = true
      this.maintenanceNotice = null
      this.render({ force: true })
      const result = await action()
      this.maintenanceNotice = { key: `${MODULE_ID}.maintenance.${result.cancelled ? 'cancelled' : result.filename ? 'downloadStarted' : 'cleared'}`,
        filename: result.filename ?? null }
      return result
    } catch (error) {
      logger.error('Campaign Stats maintenance failed', error)
      this.maintenanceNotice = { key: `${MODULE_ID}.maintenance.failed`, error: true }
      return { failed: true }
    } finally {
      this.maintenanceBusy = false
      this.render({ force: true })
    }
  }

  async _onRender(context, options) {
    await super._onRender(context, options)
    for (const image of this.element.querySelectorAll('.campaign-stats-artwork img')) {
      const hide = () => { image.hidden = true }
      image.addEventListener('error', hide, { once: true })
      if (image.complete && !image.naturalWidth) hide()
    }
    const view = this.currentView
    for (const select of this.element.querySelectorAll('[data-d20-filter]')) {
      select.addEventListener('change', event => {
        const { value, dataset } = event.currentTarget
        const field = dataset.d20Filter
        if (!canViewStats() || this.currentView !== view || !['actor', 'global'].includes(view)
          || !Object.hasOwn(D20_FILTERS, field) || !D20_FILTERS[field].includes(value)) return
        this.d20Filters.set(view, { ...this.d20Filters.get(view), [field]: value })
        this.render({ force: true })
      })
    }
    const property = { combat: 'selectedCombatUuid', actor: 'selectedActorUuid', gm: 'selectedGmCombatUuid' }[view]
    if (!property) return
    this.element.querySelector(`[name="campaign-stats-${view}"]`)?.addEventListener('change', event => {
      if (!canViewStats() || this.currentView !== view || (view === 'gm' && !isActiveGM())) return
      this[property] = event.currentTarget.value || null
      this.render({ force: true })
    })
  }
}
