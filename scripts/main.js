import { COLLECTION, MODULE_ID, UI } from './constants.js'
import { registerSettings } from './settings.js'
import { registerSidebarTab } from './ui/sidebar-tab.js'
import { CampaignStatsDashboard } from './apps/campaign-stats-dashboard.js'
import { storageService } from './storage/storage-service.js'
import { logger } from './logger.js'
import { collectionChannel } from './collection/collection-channel.js'
import { maintenanceService } from './maintenance/maintenance-service.js'
import { normalizeEvent } from './events/normalized-event.js'
import { createActorReference } from './events/actor-reference.js'
import { registerMidiDamageCollector } from './collectors/midi-damage.js'
import { registerMidiWorkflowCollector } from './collectors/midi-workflow.js'
import { registerFoundryCombatCollector } from './collectors/foundry-combat.js'
import { registerFoundryChatCollector } from './collectors/foundry-chat.js'

Hooks.once('init', () => {
  registerSettings()
  registerSidebarTab()
})

Hooks.once('ready', async () => {
  const midiDamage = registerMidiDamageCollector(collectionChannel)
  const midiWorkflow = registerMidiWorkflowCollector(collectionChannel)
  collectionChannel.setCollectorStatus('midiQol', midiDamage.getStatus)
  collectionChannel.setCollectorStatus('midiWorkflow', midiWorkflow.getStatus)
  await collectionChannel.start()
  const combat = registerFoundryCombatCollector(collectionChannel)
  collectionChannel.setCollectorStatus('foundry', combat.getStatus)
  const chat = registerFoundryChatCollector(collectionChannel)
  collectionChannel.setCollectorStatus('foundryChat', chat.getStatus)
  collectionChannel.setCollectorStatus('foundryD20', chat.getD20Status)

  game.modules.get(MODULE_ID).api = {
    openDashboard: view => CampaignStatsDashboard.open(view),
    events: {
      submit: events => collectionChannel.submitEvents(events),
      normalize: event => normalizeEvent(event),
      actorReference: (actor, options) => createActorReference(actor, options),
    },
    getDiagnostics: () => collectionChannel.getStatus(),
    getPartyDamageSummary: () => collectionChannel.getPartyDamageSummary(),
    getCombatSummary: combatUuid => collectionChannel.getCombatSummary(combatUuid),
    getActorSummary: actorUuid => collectionChannel.getActorSummary(actorUuid),
    getGmSummary: combatUuid => collectionChannel.getGmSummary(combatUuid),
    maintenance: {
      exportRawEvents: () => maintenanceService.exportRawEvents(),
      exportAggregates: () => maintenanceService.exportAggregates(),
      inspect: () => maintenanceService.inspect(),
      clearEvents: () => maintenanceService.clearEvents(),
    },
    storage: {
      appendEvents: events => collectionChannel.submitEvents(events),
      clearEvents: () => maintenanceService.clearEvents(),
      getStatus: () => storageService.getStatus(),
      listEventChunks: () => storageService.listEventChunks(),
      readEvents: options => storageService.readEvents(options),
    },
  }

  logger.info('Ready', collectionChannel.getStatus())
})

Hooks.on(COLLECTION.STATUS_HOOK, () => {
  ui[UI.SIDEBAR_TAB]?.render({ force: true })
  if (CampaignStatsDashboard.instance?.rendered) CampaignStatsDashboard.instance.render({ force: true })
})
