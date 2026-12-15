export const attackDie = roll => roll.d20 ?? roll.dice?.find(die => die.faces === 20)

export function naturalD20(die) {
  // Foundry min/max modifiers can mark a kept face as both active and rerolled.
  // Its `count` is the adjusted value and `result` is the face that was rolled.
  const kept = die?.results?.filter(entry => !entry.discarded && entry.active !== false
    && (!entry.rerolled || entry.active === true)) ?? []
  const face = kept.length === 1 ? kept[0].result : null
  return Number.isInteger(face) && face >= 1 && face <= 20 ? face : null
}
