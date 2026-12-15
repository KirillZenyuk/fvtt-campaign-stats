import { PARTICIPANT_GROUPS, SIDES } from '../constants.js'

function dispositionSide(disposition) {
  if (disposition === 1) return SIDES.ALLY
  if (disposition === -1) return SIDES.ENEMY
  if (disposition === 0) return SIDES.NEUTRAL
  return SIDES.UNKNOWN
}

/** Snapshot affiliations now; historical events must survive token deletion. */
export async function createActorReference(actor, {
  token = actor?.token,
  users = game.users,
  resolveUuid = uuid => fromUuid(uuid),
} = {}) {
  if (!actor) return null
  const document = token?.document ?? token
  const baseActor = document?.baseActor ?? actor
  const players = Array.from(users).filter(user => !user.isGM)
  const assignedPlayers = players.filter(user => user.character
    && [actor.uuid, baseActor.uuid].includes(user.character.uuid))
  const owners = players.filter(user => actor.testUserPermission(user, 'OWNER'))
  let summonerActorUuid = null
  const origin = actor.getFlag('dnd5e', 'summon.origin')
  if (typeof origin === 'string') {
    try {
      const item = await resolveUuid(origin)
      if (item?.parent?.documentName === 'Actor') summonerActorUuid = item.parent.uuid
    } catch (_error) {
      // A removed summoning item must not prevent recording the creature's event.
    }
  }
  const group = summonerActorUuid ? PARTICIPANT_GROUPS.SUMMON
    : assignedPlayers.length || (actor.type === 'character' && owners.length)
      ? PARTICIPANT_GROUPS.PARTY : PARTICIPANT_GROUPS.OTHER
  return {
    actorUuid: actor.uuid,
    baseActorUuid: baseActor.uuid,
    tokenUuid: document?.uuid ?? null,
    name: document?.name ?? actor.name,
    playerIds: [...new Set([...owners, ...assignedPlayers].map(user => user.id))].sort(),
    group,
    side: dispositionSide(document?.disposition ?? actor.prototypeToken?.disposition),
    linked: document ? Boolean(document.actorLink) : null,
    summonerActorUuid,
  }
}
