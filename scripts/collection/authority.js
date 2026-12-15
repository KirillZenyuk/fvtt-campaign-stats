export function getActiveGM(currentGame = game) {
  return currentGame.users.activeGM ?? null
}

export function isActiveGM(currentGame = game) {
  const user = currentGame.user
  return Boolean(user?.isGM && user.active && getActiveGM(currentGame)?.id === user.id)
}

export function assertActiveGM(currentGame = game) {
  if (!isActiveGM(currentGame)) {
    throw new Error('Only the active GM may access Campaign Stats raw storage')
  }
}
