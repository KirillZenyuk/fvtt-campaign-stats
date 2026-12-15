import { MODULE_ID, SETTINGS } from '../constants.js'
import { createActorReference } from '../events/actor-reference.js'
import { logger } from '../logger.js'
import { normalizeEvent } from '../events/normalized-event.js'
import { sha256 } from '../utils/sha256.js'
import { applicationDamageMaximum, captureDamageMaximum, damageApplicationSelector, sealDamageMaximum } from './damage-maximum.js'

function midiUsageCard(messages, reference) {
  const id = typeof reference === 'string' ? reference.replace(/^ChatMessage\./, '') : reference?.id ?? reference?._id
  const message = reference?.getAssociatedActor ? reference : id && messages?.get(id)
  const card = message?.getOriginatingMessage?.() ?? message
  if (card?.type === 'usage' && (card.flags?.['midi-qol']?.messageType === 'attack'
    || card.system?.midi?.state?.workflowClass)) return card
  return null
}

/** Record applied HP changes from Midi workflows and their chat cards. */
export function registerMidiDamageCollector(channel, {
  getGame = () => game, hooks = Hooks, createOperationId = () => foundry.utils.randomID(16),
  getMidiSettings = () => globalThis.MidiQOL?.configSettings?.(),
  createRoll = (formula, data) => new Roll(formula, data),
  resolveUuid = uuid => fromUuidSync(uuid, { strict: false }),
} = {}) {
  const pending = new WeakMap()
  const enabled = () => getGame().modules.get('midi-qol')?.active
    && getGame().settings.get(MODULE_ID, SETTINGS.ENABLED)
    && getGame().settings.get(MODULE_ID, SETTINGS.COLLECT_FROM_MIDI_QOL)
  const hp = actor => {
    const current = actor?.system?.attributes?.hp
    return current && Number.isFinite(current.value) && Number.isFinite(current.temp ?? 0)
      ? { value: Math.max(0, Math.min(current.value, Number.isFinite(current.max) ? current.max : Infinity)), temp: Math.max(0, current.temp ?? 0) } : null
  }
  const combatReference = () => {
    const combat = getGame().combat
    return combat?.started ? { uuid: combat.uuid, name: combat.name, round: combat.round, turn: combat.turn } : null
  }
  const ids = []
  const listen = (name, callback) => ids.push([name, hooks.on(name, callback)])
  listen('dnd5e.postBuildDamageRollConfig', (_config, rollConfig) => {
    if (enabled()) captureDamageMaximum(rollConfig, createRoll)
  })
  listen('dnd5e.postDamageRollConfiguration', rolls => {
    if (enabled()) sealDamageMaximum(rolls)
  })
  listen('midi-qol.preTargetDamageApplication', async (token, { workflow, damageItem }) => {
    if (!enabled() || !damageItem || !workflow?.itemCardUuid) return
    try {
      const applicationOptions = damageItem.options ?? damageItem.calcDamageOptions
      if (!applicationOptions?.midi) return
      const referenceOptions = { users: getGame().users }
      const [source, target] = await Promise.all([
        createActorReference(workflow.actor, { ...referenceOptions, token: workflow.token }),
        createActorReference(token.actor, { ...referenceOptions, token }),
      ])
      const plannedChange = damageItem.options ? damageItem.hpDamage : damageItem.hpDamage || damageItem.healingAdjustedTotalDamage
      const isHealing = plannedChange < 0 || (!plannedChange
        && (workflow.activity?.type === 'heal' || workflow.activity?.actionType === 'heal'))
      // A temporary-HP grant and its reversal are not ordinary healing/damage.
      if (!isHealing && damageItem.hpDamage === 0 && damageItem.tempDamage < 0) {
        delete applicationOptions.midi[MODULE_ID]
        return
      }
      let nonCriticalMax = null
      if (!isHealing) {
        try { nonCriticalMax = applicationDamageMaximum(workflow, damageItem, token, getMidiSettings(), createRoll) }
        catch (_error) { /* Missing maximum metadata must not discard applied HP statistics. */ }
      }
      const context = {
        collector: 'midi-qol',
        type: isHealing ? 'healing' : 'damage',
        workflowId: workflow.itemCardUuid,
        messageUuid: workflow.itemCardUuid,
        occurrenceId: damageApplicationSelector(damageItem),
        data: { isCritical: Boolean(workflow.isCritical), nonCriticalMax },
        source, target,
        item: workflow.item ? {
          uuid: workflow.item.uuid, name: workflow.item.name, type: workflow.item.type,
          activityId: workflow.activity?.id ?? null,
        } : null,
        combat: combatReference(),
      }
      context.applicationId = (await normalizeEvent({ ...context, data: { amount: 0 } })).id
      applicationOptions.midi[MODULE_ID] = context
    } catch (error) {
      logger.error('Could not attach Midi-QOL application context', error)
    }
  })
  const cardContext = (options, amount, operationId) => {
    const midi = options.midi
    const saved = midi?.[MODULE_ID]?.cardApplication
    if (options.midiUndo === true && !saved) return null
    const card = midiUsageCard(getGame().messages, saved?.cardUuid ?? options.origin ?? options.originatingMessage ?? midi?.itemCardUuid)
    if (!card?.uuid) return null
    const direct = typeof options.midiUndo === 'boolean'
    const type = direct && saved ? saved.type : amount < 0 ? 'healing' : 'damage'
    const applicationId = saved?.applicationId ?? (direct ? sha256(`${card.uuid}:chat-card:${operationId}`) : null)
    if (direct && !saved) {
      // Midi saves nested options on its damage card so Undo can recover this application after reload.
      const applicationOptions = options.midi ??= {}
      applicationOptions[MODULE_ID] = { cardApplication: { cardUuid: card.uuid, type, applicationId } }
    }
    return {
      type, applicationId, cardUuid: card.uuid, occurrenceId: 'chat-card', targetTokenUuid: midi?.targetUuid ?? midi?.token ?? null,
      combat: combatReference(),
    }
  }
  const cardReferences = async (actor, context) => {
    const { users, messages } = getGame()
    const card = midiUsageCard(messages, context.cardUuid)
    const sourceActor = card?.getAssociatedActor?.()
    if (!sourceActor) return null
    const item = card.getAssociatedItem?.()
    const targetToken = context.targetTokenUuid ? resolveUuid(context.targetTokenUuid) : null
    const activeTokens = actor.getActiveTokens?.(false, true) ?? []
    const token = targetToken?.actor?.uuid === actor.uuid ? targetToken : actor.token ?? (activeTokens.length === 1 ? activeTokens[0] : null)
    const [source, target] = await Promise.all([
      createActorReference(sourceActor, { users, token: card.getAssociatedToken?.() }),
      createActorReference(actor, { users, token }),
    ])
    return {
      collector: 'midi-qol', workflowId: card.uuid, messageUuid: card.uuid, source, target,
      item: item ? { uuid: item.uuid, name: item.name, type: item.type, activityId: card.getAssociatedActivity?.()?.id ?? null } : null,
    }
  }
  const recordApplication = async (actor, { before, context, operationId, undo }) => {
    const after = hp(actor)
    if (!enabled() || !after) return
    const hpDamage = Math.max(0, before.value - after.value)
    const tempHpDamage = Math.max(0, before.temp - after.temp)
    const healing = Math.max(0, after.value - before.value)
    const type = context.type ?? 'damage'
    const reversed = type === 'healing' ? hpDamage > 0
      : healing > 0 || (hpDamage === 0 && after.temp > before.temp)
    const isUndo = context.cardUuid ? undo === true && reversed : reversed
    const amount = type === 'healing' ? healing : hpDamage + tempHpDamage
    if ((!isUndo && (amount === 0 || undo === true)) || (isUndo && !context.applicationId)) return
    // Snapshot immediately: later hooks may apply another update to this actor.
    const event = {
      ...context, type, timestamp: new Date().toISOString(),
      occurrenceId: `${context.occurrenceId}:${operationId}`,
      data: {
        ...context.data, applicationId: context.applicationId, isUndo, amount: isUndo ? 0 : amount,
        ...(type === 'damage' && !isUndo ? { hpDamage, tempHpDamage } : {}),
      },
    }
    try {
      if (context.cardUuid) {
        const references = await cardReferences(actor, context)
        if (!references || !enabled()) return
        Object.assign(event, references)
      }
      return await channel.submitEvents([event])
    } catch (error) {
      logger.error('Could not record Midi-QOL HP application', error)
    }
  }
  listen('dnd5e.preApplyDamage', (actor, amount, _updates, options) => {
    const tagged = options?.midi?.[MODULE_ID]
    const before = hp(actor)
    if (!enabled() || !before || !options || (tagged?.target && tagged.target.actorUuid !== actor.uuid)) return
    const operationId = createOperationId()
    const context = tagged?.target ? tagged : cardContext(options, amount, operationId)
    if (!context) return
    if (typeof options.midiUndo === 'boolean') {
      // Midi's direct HP updates mark both Apply and Undo. The two damage hooks
      // can receive different options, but the committed update carries the pre-hook options.
      options[MODULE_ID] = { before, operationId, ...(context.cardUuid ? { context, undo: options.midiUndo } : {}) }
      return
    }
    if (!pending.has(options)) pending.set(options, new Map())
    pending.get(options).set(actor.uuid, { before, context: structuredClone(context), operationId })
  })
  listen('updateActor', (actor, changes, options, userId) => {
    if (userId !== getGame().user.id) return
    const application = options?.[MODULE_ID]
    const context = application?.context ?? options?.midi?.[MODULE_ID]
    const changedHp = changes?.system?.attributes?.hp
    if (!application?.before || (!context?.cardUuid && context?.target?.actorUuid !== actor.uuid)
      || (changedHp?.value === undefined && changedHp?.temp === undefined)) return
    return recordApplication(actor, { ...application, context })
  })
  listen('dnd5e.applyDamage', (actor, _amount, options) => {
    const actors = options && pending.get(options)
    const application = actors?.get(actor.uuid)
    actors?.delete(actor.uuid)
    if (application) return recordApplication(actor, application)
  })
  return {
    getStatus: () => !getGame().modules.get('midi-qol')?.active ? 'unavailable' : enabled() ? 'appliedDamageAndHealing' : 'disabled',
    stop: () => { for (const [name, id] of ids) hooks.off(name, id) },
  }
}
