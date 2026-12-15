export function d20Die(roll) {
  if (roll.d20?.faces === 20) return roll.d20
  const dice = roll.dice?.filter(die => die.faces === 20)
  return dice?.length === 1 ? dice[0] : null
}

export function d20Mode(roll) {
  // D&D5e uses 0, 1, and -1 for normal, advantage, and disadvantage.
  switch (roll.options?.advantageMode) {
    case 0: return 'normal'
    case 1: return 'advantage'
    case -1: return 'disadvantage'
    default: return null
  }
}

export function naturalD20(die) {
  // Foundry min/max modifiers can mark a kept face as both active and rerolled.
  // Its `count` is the adjusted value and `result` is the face that was rolled.
  const kept = die?.results?.filter(entry => !entry.discarded && entry.active !== false
    && (!entry.rerolled || entry.active === true)) ?? []
  const face = kept.length === 1 ? kept[0].result : null
  return Number.isInteger(face) && face >= 1 && face <= 20 ? face : null
}
