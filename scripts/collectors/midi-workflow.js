import { COLLECTION, MODULE_ID, SETTINGS } from '../constants.js'
import { createActorReference } from '../events/actor-reference.js'
import { logger } from '../logger.js'
import { d20Die, d20Mode, naturalD20 } from './d20-roll.js'

const tokenUuid = token => token?.document?.uuid ?? token?.uuid

/** Completed workflows supply one use, plus the final attack's target outcomes. */
export function registerMidiWorkflowCollector(channel, {
  getGame = () => game, hooks = Hooks,
  getMidiSettings = () => globalThis.MidiQOL?.configSettings?.(),
} = {}) {
  const enabled = () => getGame().modules.get('midi-qol')?.active
    && getGame().settings.get(MODULE_ID, SETTINGS.ENABLED)
    && getGame().settings.get(MODULE_ID, SETTINGS.COLLECT_FROM_MIDI_QOL)
  const id = hooks.on('midi-qol.RollComplete', async workflow => {
    if (!enabled() || workflow?.aborted || workflow?.abort || !workflow?.itemCardUuid
      || !workflow.actor || !workflow.item) return
    try {
      const referenceOptions = { users: getGame().users }
      const source = await createActorReference(workflow.actor, { ...referenceOptions, token: workflow.token })
      const combat = getGame().combat
      const context = {
        collector: 'midi-qol', workflowId: workflow.itemCardUuid, messageUuid: workflow.itemCardUuid,
        timestamp: new Date().toISOString(), source,
        item: { uuid: workflow.item.uuid, name: workflow.item.name, type: workflow.item.type, activityId: workflow.activity?.id ?? null },
        combat: combat?.started ? { uuid: combat.uuid, name: combat.name, round: combat.round, turn: combat.turn } : null,
      }
      const spellLevel = Number.isInteger(workflow.spellLevel) && workflow.spellLevel >= 0 && workflow.spellLevel <= 9
        ? workflow.spellLevel : null
      const events = [{ ...context, type: 'itemUse', occurrenceId: 'use', data: { spellLevel } }]
      const roll = workflow.attackRoll
      if (roll && Number.isFinite(roll.total)) {
        const d20 = naturalD20(d20Die(roll))
        const mode = d20Mode(roll)
        const hitMode = getMidiSettings()?.autoCheckHit
        const knownHits = typeof hitMode === 'string' && hitMode !== 'none'
        const hits = new Set([...(workflow.hitTargets ?? []), ...(workflow.hitTargetsEC ?? [])].map(tokenUuid))
        const targets = Array.from(workflow.targets ?? [])
        for (const token of targets.length ? targets : [null]) {
          const target = token ? await createActorReference(token.actor, { ...referenceOptions, token }) : null
          events.push({
            ...context, type: 'attack', occurrenceId: 'attack', target,
            data: {
              attackTotal: roll.total, d20, d20Mode: mode,
              isCritical: typeof workflow.isCritical === 'boolean' ? workflow.isCritical : null,
              isFumble: typeof workflow.isFumble === 'boolean' ? workflow.isFumble : null,
              hit: target && knownHits ? hits.has(tokenUuid(token)) : null,
            },
          })
        }
      }
      for (let offset = 0; offset < events.length; offset += COLLECTION.MAX_BATCH_EVENTS) {
        if (!enabled() || workflow.aborted || workflow.abort) return
        await channel.submitEvents(events.slice(offset, offset + COLLECTION.MAX_BATCH_EVENTS))
      }
    } catch (error) {
      logger.error('Could not record completed Midi-QOL workflow', error)
    }
  })
  return {
    getStatus: () => !getGame().modules.get('midi-qol')?.active ? 'unavailable' : enabled() ? 'attacksAndItemUses' : 'disabled',
    stop: () => hooks.off('midi-qol.RollComplete', id),
  }
}
