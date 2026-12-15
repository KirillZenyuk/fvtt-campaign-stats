import { COLLECTION, MODULE_ID, SETTINGS } from '../constants.js'
import { getActiveGM, isActiveGM } from '../collection/authority.js'
import { createActorReference } from '../events/actor-reference.js'
import { logger } from '../logger.js'
import { d20Die, d20Mode, naturalD20 } from './d20-roll.js'

function standaloneD20Type(message) {
  if (message.type === 'check') {
    if (message.system?.type === 'initiative') return 'initiative'
    if (message.system?.skill) return 'skill'
    if (message.system?.tool) return 'tool'
    return 'ability'
  }
  if (message.type === 'save') return message.system?.type === 'death' ? 'deathSave' : 'save'
  if (message.type === 'base' && message.flags?.core?.initiativeRoll) return 'initiative'
  return null
}

/** Observe committed D&D5e cards on the writer. Midi workflows provide their own attacks and uses. */
export function registerFoundryChatCollector(channel, { getGame = () => game, hooks = Hooks } = {}) {
  const getD20Status = () => {
    const currentGame = getGame()
    if (!currentGame.settings.get(MODULE_ID, SETTINGS.ENABLED)) return 'disabled'
    if (!getActiveGM(currentGame)) return 'noActiveGM'
    return isActiveGM(currentGame) ? 'd20Rolls' : 'standby'
  }
  const getStatus = () => {
    const status = getD20Status()
    if (status === 'disabled') return status
    if (getGame().modules.get('midi-qol')?.active) return 'midiPreferred'
    return status === 'd20Rolls' ? 'attacksAndItemUses' : status
  }
  const id = hooks.on('createChatMessage', async message => {
    if (!message?.uuid || message.visible === false || message.isContentVisible === false) return
    const d20Type = standaloneD20Type(message)
    if (!d20Type && !['attack', 'usage'].includes(message.type)) return
    const getCardStatus = d20Type ? getD20Status : getStatus
    const ready = d20Type ? 'd20Rolls' : 'attacksAndItemUses'
    const status = getCardStatus()
    if (status !== ready) {
      if (status === 'noActiveGM') logger.debug('Native chat activity skipped: no active GM', message.uuid)
      return
    }
    try {
      const origin = message.getOriginatingMessage?.() ?? message
      if (!d20Type && (message.flags?.['midi-qol'] || origin.flags?.['midi-qol'])) return
      const token = message.getAssociatedToken?.()
      const actor = token?.actor ?? message.getAssociatedActor?.() ?? message.speakerActor
      if (!actor) return
      const item = message.getAssociatedItem?.() ?? origin.getAssociatedItem?.()
      if (message.type === 'usage' && !item?.uuid) return
      const currentGame = getGame()
      const combat = currentGame.combat
      const context = {
        collector: 'foundry-chat', messageUuid: message.uuid,
        workflowId: message.type === 'attack' && origin.type === 'usage' && origin.uuid ? origin.uuid : message.uuid,
        timestamp: Number.isFinite(message.timestamp) ? new Date(message.timestamp).toISOString() : new Date().toISOString(),
        combat: combat?.started ? { uuid: combat.uuid, name: combat.name, round: combat.round, turn: combat.turn } : null,
        item: item?.uuid ? { uuid: item.uuid, name: item.name, type: item.type,
          activityId: message.system?.activity?.id ?? origin.system?.activity?.id ?? null } : null,
        source: await createActorReference(actor, { token, users: currentGame.users }),
      }
      const events = []
      if (message.type === 'usage') events.push({ ...context, type: 'itemUse', occurrenceId: 'use' })
      else {
        for (const [index, roll] of Array.from(message.rolls ?? []).entries()) {
          if (roll?._evaluated !== true || !Number.isFinite(roll.total)) continue
          const die = d20Die(roll)
          if (die?.faces !== 20) continue
          const d20 = naturalD20(die)
          const mode = d20Mode(roll)
          if (d20Type) {
            if (d20 !== null) events.push({
              ...context, type: 'd20Roll', occurrenceId: `${message.uuid}:d20:${index}`,
              data: { d20, d20Mode: mode, d20Type },
            })
            continue
          }
          events.push({ ...context, type: 'attack', occurrenceId: `${message.uuid}:attack:${index}`,
            data: {
              attackTotal: roll.total,
              d20, d20Mode: mode,
              isCritical: typeof roll.isCritical === 'boolean' ? roll.isCritical : null,
              isFumble: typeof roll.isFumble === 'boolean' ? roll.isFumble : null,
              hit: null,
            },
          })
        }
      }
      for (let offset = 0; offset < events.length; offset += COLLECTION.MAX_BATCH_EVENTS) {
        if (getCardStatus() !== ready) return
        await channel.submitEvents(events.slice(offset, offset + COLLECTION.MAX_BATCH_EVENTS))
      }
    } catch (error) {
      logger.error('Could not record native D&D5e chat activity', error)
    }
  })
  return { getStatus, getD20Status, stop: () => hooks.off('createChatMessage', id) }
}
