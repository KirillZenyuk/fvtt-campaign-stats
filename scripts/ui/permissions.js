import { MODULE_ID, SETTINGS } from '../constants.js'

export function canViewStats(currentGame = game) {
  return currentGame.user.isGM || currentGame.settings.get(MODULE_ID, SETTINGS.ALLOW_PLAYER_VIEW)
}

export function getStatsViews(currentGame = game) {
  if (!canViewStats(currentGame)) return []
  return ['global', 'combat', 'actor', ...(currentGame.user.isGM ? ['gm'] : [])]
    .map(id => ({ id, label: `${MODULE_ID}.views.${id}` }))
}
