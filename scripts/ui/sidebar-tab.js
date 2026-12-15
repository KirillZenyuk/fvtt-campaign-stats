import { MODULE_ID, MODULE_TITLE, SETTINGS, UI } from '../constants.js'
import { logger } from '../logger.js'
import { storageService } from '../storage/storage-service.js'
import { CampaignStatsDashboard } from '../apps/campaign-stats-dashboard.js'
import { canViewStats, getStatsViews } from './permissions.js'

const { AbstractSidebarTab } = foundry.applications.sidebar

export class CampaignStatsSidebarTab extends AbstractSidebarTab {
  static tabName = UI.SIDEBAR_TAB

  static TEMPLATE = `modules/${MODULE_ID}/templates/campaign-stats-sidebar.hbs`

  static DEFAULT_OPTIONS = {
    classes: ['sidebar-tab', MODULE_ID, 'campaign-stats-sidebar'],
    tag: 'section',
    actions: {
      toggleCollection: async function () {
        if (!game.user.isGM) return

        const isEnabled = game.settings.get(MODULE_ID, SETTINGS.ENABLED)
        await game.settings.set(MODULE_ID, SETTINGS.ENABLED, !isEnabled)
        return this.render({ force: true })
      },
      popout: function () {
        if (!canViewStats()) return
        return this.renderPopout()
      },
      openView: function (_event, button) {
        return CampaignStatsDashboard.open(button.dataset.view)
      },
    },
    window: {
      frame: false,
      positioned: false,
      title: MODULE_TITLE,
    },
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options)
    const storageStatus = storageService.getStatus()

    return {
      ...context,
      moduleId: MODULE_ID,
      title: MODULE_TITLE,
      collectionEnabled: game.settings.get(MODULE_ID, SETTINGS.ENABLED),
      canToggleCollection: game.user.isGM,
      canViewStats: canViewStats(),
      isGM: game.user.isGM,
      storageStatus,
      storageMessage: `${MODULE_ID}.storage.${storageStatus.ready ? 'ready' : storageStatus.reason ?? 'notInitialized'}`,
      storageKiB: ((storageStatus.payloadBytes ?? 0) / 1024).toFixed(1),
      views: getStatsViews(),
    }
  }

  async _renderHTML(context, options) {
    const html = await foundry.applications.handlebars.renderTemplate(this.constructor.TEMPLATE, context)
    const template = document.createElement('template')
    template.innerHTML = html.trim()

    return template.content
  }

  _replaceHTML(result, content, options) {
    content.replaceChildren(result)
  }
}

export function registerSidebarTab() {
  const { Sidebar } = foundry.applications.sidebar
  registerTabApplication()
  registerTabDescriptor(Sidebar)

  Hooks.once('ready', () => {
    if (!ui.sidebar) return

    registerTabApplication()
    registerTabDescriptor(ui.sidebar.constructor)
    ui.sidebar.render({ force: true })
  })
}

function registerTabApplication() {
  CONFIG.ui[UI.SIDEBAR_TAB] = CampaignStatsSidebarTab
}

function registerTabDescriptor(SidebarClass) {
  const tabDescriptor = {
    icon: 'fa-solid fa-chart-simple',
    tooltip: `${MODULE_ID}.sidebar.title`,
  }

  if (SidebarClass.TABS[UI.SIDEBAR_TAB]) return

  const tabs = Object.entries(SidebarClass.TABS)
  const orderedTabs = {}
  let wasInserted = false

  for (const [tabName, descriptor] of tabs) {
    if (tabName === 'compendium') {
      orderedTabs[UI.SIDEBAR_TAB] = tabDescriptor
      wasInserted = true
    }

    orderedTabs[tabName] = descriptor
  }

  if (!wasInserted) orderedTabs[UI.SIDEBAR_TAB] = tabDescriptor

  SidebarClass.TABS = orderedTabs
  logger.info('Registered sidebar tab', Object.keys(SidebarClass.TABS))
}
