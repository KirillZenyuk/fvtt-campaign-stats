import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEvent, normalizeEvents } from '../scripts/events/normalized-event.js'
import { createActorReference } from '../scripts/events/actor-reference.js'
import { rawEvent } from './helpers/foundry.js'

test('round/turn events require valid combat positions and remain distinct from start/end', async () => {
  const input = { collector: 'foundry', occurrenceId: 'update:1', combat: { uuid: 'Combat.test', round: 1, turn: 0 } }
  const events = await normalizeEvents(['combatStart', 'combatEnd', 'combatRound', 'combatTurn'].map(type => ({ ...input, type })))
  assert.equal(new Set(events.map(event => event.id)).size, 4)
  for (const type of ['combatRound', 'combatTurn']) {
    await assert.rejects(normalizeEvent({ ...input, type, combat: null }), /combat reference/)
    await assert.rejects(normalizeEvent({ ...input, type, combat: { uuid: 'Combat.test', round: 0 } }), /positive combat round/)
  }
  await assert.rejects(normalizeEvent({ ...input, type: 'combatTurn', combat: { ...input.combat, turn: null } }), /non-negative turn/)
  assert.equal((await normalizeEvent({ ...input, type: 'combatRound', combat: { ...input.combat, turn: null } })).combat.turn, null)
})

test('semantic identity deduplicates independent client reports without depending on time or snapshots', async () => {
  const first = await normalizeEvent(rawEvent())
  const second = await normalizeEvent(rawEvent({
    id: 'client-supplied-id', collector: 'midi-qol', timestamp: '2026-11-13T00:00:00.000Z',
    source: { ...rawEvent().source, name: 'Renamed hero', side: 'enemy' },
    messageUuid: 'ChatMessage.extra',
  }))
  assert.equal(first.id, second.id)
  assert.equal(first.id.length, 64)
  assert.deepEqual(await normalizeEvent(first), first)
})

test('target, activity, occurrence, type, and workflow distinguish legitimate events', async () => {
  const inputs = [
    rawEvent(),
    rawEvent({ occurrenceId: 'second-application' }),
    rawEvent({ workflowId: 'workflow-2' }),
    rawEvent({ target: { actorUuid: 'Actor.enemy-2', tokenUuid: 'Scene.scene.Token.enemy-2' } }),
    rawEvent({ item: { ...rawEvent().item, activityId: 'other-activity' } }),
    rawEvent({ type: 'attack', data: { hit: true } }),
  ]
  assert.equal(new Set((await normalizeEvents(inputs)).map(event => event.id)).size, inputs.length)
})

test('HP and temporary HP form applied damage; criticals do not increase non-critical maximum', async () => {
  const event = await normalizeEvent(rawEvent({ data: { hpDamage: 12, tempHpDamage: 3, nonCriticalMax: 11, isCritical: true } }))
  assert.equal(event.data.amount, 15)
  assert.equal(event.data.nonCriticalMax, 11)
  assert.ok(event.data.amount / event.data.nonCriticalMax > 1)
  await assert.rejects(normalizeEvent(rawEvent({ data: { amount: 99, hpDamage: 5, tempHpDamage: 2 } })), /actual HP/)
})

test('healing accepts actual restoration, including zero, and rejects temporary HP loss', async () => {
  const event = await normalizeEvent(rawEvent({ type: 'healing', data: { amount: 0 } }))
  assert.equal(event.data.amount, 0)
  await assert.rejects(normalizeEvent(rawEvent({ type: 'healing', data: { hpDamage: 5, tempHpDamage: 2 } })), /healing/)
})

test('Undo metadata is validated without treating reversed damage as healing', async () => {
  const valid = await normalizeEvent(rawEvent({ data: { amount: 0, isUndo: true, applicationId: 'a'.repeat(64), reversesEventIds: ['b'.repeat(64)] } }))
  assert.deepEqual(await normalizeEvent(valid), valid)
  for (const data of [
    { amount: 1, isUndo: true, applicationId: 'a'.repeat(64) },
    { amount: 0, isUndo: true },
    { amount: 0, reversesEventIds: ['b'.repeat(64)] },
    { amount: 0, isUndo: true, applicationId: 'bad' },
    { amount: 0, isUndo: true, applicationId: 'a'.repeat(64), reversesEventIds: ['bad'] },
    { amount: 0, isUndo: true, applicationId: 'a'.repeat(64), reversesEventIds: Array(257).fill('b'.repeat(64)) },
  ]) await assert.rejects(normalizeEvent(rawEvent({ data })))
})

test('invalid inputs are rejected before reaching storage', async () => {
  const inputs = [
    rawEvent({ schemaVersion: 999 }), rawEvent({ type: 'notAnEvent' }), rawEvent({ timestamp: 'invalid' }),
    rawEvent({ workflowId: null }), rawEvent({ data: { amount: NaN } }), rawEvent({ data: { amount: -1 } }),
    rawEvent({ target: null }), rawEvent({ source: { actorUuid: 'Actor.hero', group: 'enemy' } }),
    rawEvent({ type: 'attack', source: null }), rawEvent({ type: 'itemUse', item: null }),
    rawEvent({ type: 'combatStart', combat: null }), rawEvent({ data: { amount: Infinity } }),
    rawEvent({ data: { amount: 1, isCritical: 'true' } }),
    rawEvent({ source: { actorUuid: 'Actor.hero', playerIds: ['x'.repeat(513)] } }),
  ]
  for (const input of inputs) await assert.rejects(normalizeEvent(input))
  await assert.rejects(normalizeEvents({}), /array/)
})

test('normalization strips unrelated data and never mutates the caller', async () => {
  const input = rawEvent({ extra: 'discard', data: { ...rawEvent().data, damageTypes: ['fire'] } })
  const before = structuredClone(input)
  const event = await normalizeEvent(input)
  assert.deepEqual(input, before)
  assert.equal(event.extra, undefined)
  assert.equal(event.data.damageTypes, undefined)
  event.source.playerIds.push('another-player')
  assert.deepEqual(input.source.playerIds, ['player'])
})

test('message-only and occurrence-only events have stable identities', async () => {
  for (const identity of [{ messageUuid: 'ChatMessage.message' }, { occurrenceId: 'combat-start:1' }]) {
    const first = await normalizeEvent(rawEvent({ workflowId: null, ...identity }))
    const second = await normalizeEvent(rawEvent({ workflowId: null, ...identity }))
    assert.equal(first.id, second.id)
  }
})

function actor(overrides = {}) {
  return {
    uuid: 'Actor.hero', name: 'Hero', type: 'character', prototypeToken: { disposition: 1 },
    testUserPermission: user => user.id === 'player', getFlag: () => null, ...overrides,
  }
}
const users = [{ id: 'player', isGM: false, character: { uuid: 'Actor.hero' } }, { id: 'gm', isGM: true }]

test('party membership and disposition are independent; an owned NPC stays in Other', async () => {
  const hero = await createActorReference(actor(), { users, token: { uuid: 'Token.hero', actorLink: true, disposition: -1 } })
  assert.equal(hero.group, 'party')
  assert.equal(hero.side, 'enemy')
  const npc = await createActorReference(actor({ uuid: 'Actor.guard', type: 'npc' }), { users })
  assert.equal(npc.group, 'other')
  assert.equal(npc.side, 'ally')
})

test('unlinked tokens preserve their own identity and the assigned base character', async () => {
  const first = await createActorReference(actor({ uuid: 'Scene.scene.Token.first.Actor.hero' }), {
    users, token: { uuid: 'Scene.scene.Token.first', baseActor: { uuid: 'Actor.hero' }, actorLink: false, disposition: 0 },
  })
  assert.equal(first.group, 'party')
  assert.equal(first.linked, false)
  assert.equal(first.actorUuid, 'Scene.scene.Token.first.Actor.hero')
  assert.equal(first.baseActorUuid, 'Actor.hero')
  assert.equal(first.side, 'neutral')
})

test('native summons resolve their summoning item; missing origins do not break collection', async () => {
  const summoned = actor({ uuid: 'Actor.wolf', type: 'npc', getFlag: () => 'Actor.hero.Item.summon' })
  const reference = await createActorReference(summoned, {
    users, resolveUuid: async () => ({ parent: { uuid: 'Actor.hero', documentName: 'Actor' } }),
  })
  assert.equal(reference.group, 'summon')
  assert.equal(reference.summonerActorUuid, 'Actor.hero')
  const unresolved = await createActorReference(summoned, { users, resolveUuid: async () => { throw new Error('Removed') } })
  assert.equal(unresolved.group, 'other')
  assert.equal(unresolved.summonerActorUuid, null)
  assert.equal(await createActorReference(null, { users }), null)
})
