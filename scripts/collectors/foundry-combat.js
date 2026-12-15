import { MODULE_ID, SETTINGS } from '../constants.js'
import { isActiveGM } from '../collection/authority.js'
import { logger } from '../logger.js'

const snapshot = combat => ({ uuid: combat.uuid, name: combat.name || `Combat ${combat.id}`,
  round: combat.round ?? 0, turn: combat.turn ?? null })

/** Observe committed document changes, including those initiated by another GM. */
export function registerFoundryCombatCollector(channel, {
  getGame = () => game, hooks = Hooks, now = () => new Date(),
  createOperationId = () => foundry.utils.randomID(16),
} = {}) {
  const combats = getGame().combats
  const previous = new Map(Array.from(combats?.contents ?? combats ?? [], combat => [combat.uuid, snapshot(combat)]))
  const subscriptions = []
  const enabled = () => getGame().settings.get(MODULE_ID, SETTINGS.ENABLED)
  const listen = (name, handler) => subscriptions.push([name, hooks.on(name, handler)])
  const submit = async events => {
    if (!events.length || !enabled() || !isActiveGM(getGame())) return
    try { await channel.submitEvents(events) }
    catch (error) { logger.error('Could not record combat lifecycle', error) }
  }
  const updated = (combat, changed) => {
    const current = snapshot(combat)
    const before = previous.get(combat.uuid) ?? { ...current, ...combat.previous }
    previous.set(combat.uuid, current) // Keep observing while paused or on a non-writing client.
    if (!enabled() || !isActiveGM(getGame()) || !('round' in changed || 'turn' in changed)) return
    const roundChanged = current.round !== before.round
    const turnChanged = roundChanged || current.turn !== before.turn
    if (!turnChanged) return
    const revision = combat._stats?.modifiedTime
    const timestamp = Number.isFinite(revision) && revision > 0 ? new Date(revision).toISOString() : now().toISOString()
    const context = { collector: 'foundry', timestamp,
      occurrenceId: `update:${revision ?? createOperationId()}:${current.round}:${current.turn}`, combat: current }
    const events = []
    if (current.round > 0) {
      if (!(before.round > 0)) events.push({ ...context, type: 'combatStart' })
      if (roundChanged) events.push({ ...context, type: 'combatRound' })
      if (current.turn !== null && current.turn >= 0) events.push({ ...context, type: 'combatTurn' })
    } else if (before.round > 0) events.push({ ...context, type: 'combatEnd', combat: { ...current, round: before.round, turn: before.turn } })
    return submit(events)
  }
  listen('createCombat', combat => {
    previous.set(combat.uuid, { ...snapshot(combat), round: 0, turn: null })
    return updated(combat, { round: combat.round, turn: combat.turn })
  })
  listen('updateCombat', updated)
  listen('deleteCombat', combat => {
    const last = snapshot(combat)
    previous.delete(combat.uuid)
    if (!(last.round > 0)) return
    return submit([{ collector: 'foundry', type: 'combatEnd', occurrenceId: 'deleted',
      timestamp: now().toISOString(), combat: last }])
  })
  return {
    getStatus: () => !enabled() ? 'disabled' : isActiveGM(getGame()) ? 'combatLifecycle' : 'standby',
    stop: () => { for (const [name, id] of subscriptions) hooks.off(name, id) },
  }
}
