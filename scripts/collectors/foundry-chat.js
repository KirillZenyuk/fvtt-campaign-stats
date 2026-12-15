import { COLLECTION, MODULE_ID, SETTINGS } from '../constants.js'
import { getActiveGM, isActiveGM } from '../collection/authority.js'
import { createActorReference } from '../events/actor-reference.js'
import { logger } from '../logger.js'
import { attackDie, naturalD20 } from './attack-die.js'

/** Observe committed native D&D5e cards; never interpret rolled damage as applied HP. */
export function registerFoundryChatCollector(channel, { getGame = () => game, hooks = Hooks } = {}) {
  const getStatus = () => {
    const currentGame = getGame()
    if (!currentGame.settings.get(MODULE_ID, SETTINGS.ENABLED)) return 'disabled'
    if (currentGame.modules.get('midi-qol')?.active) return 'midiPreferred'
    if (!getActiveGM(currentGame)) return 'noActiveGM'
    return isActiveGM(currentGame) ? 'attacksAndItemUses' : 'standby'
  }
  const id = hooks.on('createChatMessage', async message => {
    if (!['attack', 'usage'].includes(message?.type) || !message.uuid
      || message.visible === false || message.isContentVisible === false) return
    const status = getStatus()
    if (status !== 'attacksAndItemUses') {
      if (status === 'noActiveGM') logger.debug('Native chat activity skipped: no active GM', message.uuid)
      return
    }
    try {
      const origin = message.getOriginatingMessage?.() ?? message
      if (message.flags?.['midi-qol'] || origin.flags?.['midi-qol']) return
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
          const die = attackDie(roll)
          if (die?.faces !== 20) continue
          events.push({ ...context, type: 'attack', occurrenceId: `${message.uuid}:attack:${index}`,
            data: {
              attackTotal: roll.total,
              d20: naturalD20(die),
              isCritical: typeof roll.isCritical === 'boolean' ? roll.isCritical : null,
              isFumble: typeof roll.isFumble === 'boolean' ? roll.isFumble : null,
              hit: null,
            },
          })
        }
      }
      for (let offset = 0; offset < events.length; offset += COLLECTION.MAX_BATCH_EVENTS) {
        if (getStatus() !== 'attacksAndItemUses') return
        await channel.submitEvents(events.slice(offset, offset + COLLECTION.MAX_BATCH_EVENTS))
      }
    } catch (error) {
      logger.error('Could not record native D&D5e chat activity', error)
    }
  })
  return { getStatus, stop: () => hooks.off('createChatMessage', id) }
}
