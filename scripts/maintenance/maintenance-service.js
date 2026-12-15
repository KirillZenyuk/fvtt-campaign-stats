import { EVENT_SCHEMA_VERSION, MODULE_ID, SETTINGS, STORAGE } from '../constants.js'
import { assertActiveGM } from '../collection/authority.js'
import { collectionChannel } from '../collection/collection-channel.js'
import { storageService } from '../storage/storage-service.js'
import { summarizePartyDamage } from '../aggregation/party-damage.js'
import { summarizeCombats } from '../aggregation/combat-summary.js'
import { summarizeActors } from '../aggregation/actor-summary.js'
import { buildGmSummaries } from '../aggregation/gm-summary.js'

export class CampaignStatsMaintenanceService {
  constructor({ getGame = () => game, storage = storageService, channel = collectionChannel,
    saveFile = (data, type, filename) => foundry.utils.saveDataToFile(data, type, filename),
    confirm = options => foundry.applications.api.DialogV2.confirm(options), now = () => new Date(),
  } = {}) {
    Object.assign(this, { getGame, storage, channel, saveFile, confirm, now })
  }

  async exportRawEvents() { return this.#export('events') }
  async exportAggregates() { return this.#export('aggregates') }

  async #export(kind) {
    const currentGame = this.getGame()
    assertActiveGM(currentGame)
    const configuration = Object.fromEntries([SETTINGS.ENABLED, SETTINGS.DEBUG, SETTINGS.COLLECT_FROM_MIDI_QOL,
      SETTINGS.ALLOW_PLAYER_VIEW, SETTINGS.RETENTION_MODE, SETTINGS.MINIMUM_USES_FOR_EFFICIENCY]
      .map(key => [key, currentGame.settings.get(MODULE_ID, key)]))
    const configured = configuration[SETTINGS.MINIMUM_USES_FOR_EFFICIENCY]
    const minimum = Number.isInteger(configured) && configured > 0 ? configured : 3
    configuration[SETTINGS.MINIMUM_USES_FOR_EFFICIENCY] = minimum
    const events = await this.storage.readEvents()
    assertActiveGM(this.getGame())
    const exportedAt = this.now().toISOString()
    const document = {
      format: MODULE_ID, formatVersion: 1, kind, exportedAt, includesPrivateData: true,
      module: { id: MODULE_ID, version: currentGame.modules.get(MODULE_ID)?.version ?? null },
      world: { id: currentGame.world?.id ?? null, title: currentGame.world?.title ?? null },
      schemas: { event: EVENT_SCHEMA_VERSION, storage: this.storage.getStatus().schemaVersion ?? STORAGE.SCHEMA_VERSION },
      versions: this.channel.getStatus().versions, configuration, eventCount: events.length,
    }
    if (kind === 'events') document.events = events // Preserve raw ids, corrections, and legacy fields.
    else {
      const options = { minimumUsesForEfficiency: minimum }
      const combats = summarizeCombats(events, options)
      document.aggregates = { global: summarizePartyDamage(events, options), combats,
        actors: summarizeActors(events, combats, options), gm: buildGmSummaries(events, combats) }
    }
    const worldId = String(currentGame.world?.id ?? 'world').replace(/[^a-z0-9_-]/gi, '_').slice(0, 64) || 'world'
    const filename = `${MODULE_ID}-${worldId}-${kind}-${exportedAt.replace(/[:.]/g, '-')}.json`
    const content = JSON.stringify(document, null, 2)
    assertActiveGM(this.getGame())
    await this.saveFile(content, 'application/json', filename)
    return { filename, kind, eventCount: events.length, formatVersion: 1 }
  }

  async clearEvents() {
    assertActiveGM(this.getGame())
    const confirmed = await this.confirm({
      window: { title: this.getGame().i18n.localize(`${MODULE_ID}.maintenance.clearTitle`) },
      content: `<p>${this.getGame().i18n.localize(`${MODULE_ID}.maintenance.clearConfirmation`)}</p>`,
      yes: { default: false }, no: { default: true }, rejectClose: false, modal: true,
    })
    if (!confirmed) return { cancelled: true }
    assertActiveGM(this.getGame())
    try { return await this.storage.clearEvents() }
    finally { this.channel.notifyStatus() } // Invalidate views even if deletion partially fails.
  }

  async inspect() {
    assertActiveGM(this.getGame())
    const chunks = await this.storage.listEventChunks()
    assertActiveGM(this.getGame())
    const latest = chunks.filter(chunk => chunk.eventCount > 0).sort((a, b) =>
      (b.lastEventAt ?? '').localeCompare(a.lastEventAt ?? '') || b.chunkKey.localeCompare(a.chunkKey))[0]
    const events = latest ? await this.storage.readEvents({ chunkKey: latest.chunkKey }) : []
    assertActiveGM(this.getGame())
    return { observedAt: this.now().toISOString(), ...this.channel.getStatus(), lastEvent: events.at(-1) ?? null }
  }
}

export const maintenanceService = new CampaignStatsMaintenanceService()
