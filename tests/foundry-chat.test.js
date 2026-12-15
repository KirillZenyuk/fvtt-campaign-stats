import test from 'node:test'
import assert from 'node:assert/strict'
import { registerFoundryChatCollector } from '../scripts/collectors/foundry-chat.js'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { SETTINGS } from '../scripts/constants.js'
import { logger } from '../scripts/logger.js'
import { createHooks, createPack, createWorld } from './helpers/foundry.js'

const roll = (natural = 19, changes = {}) => ({ _evaluated: true, total: natural + 5,
  dice: [{ faces: 20, results: [{ result: natural, active: true }] }], ...changes })

async function setup(t) {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const gm = world.client('gm-a')
  gm.modules.get('midi-qol').active = false
  gm.combat = { started: true, uuid: 'Combat.battle', name: 'Battle', round: 2, turn: 1 }
  const storage = new CampaignStatsStorageService({ getGame: () => gm })
  const channel = new CollectionChannel({ getGame: () => gm, getHooks: () => world.hooks, storage })
  await channel.start()
  const hooks = createHooks()
  const collector = registerFoundryChatCollector(channel, { getGame: () => gm, hooks })
  const actor = { uuid: 'Actor.hero', name: 'Hero', type: 'character', getFlag: () => null,
    testUserPermission: user => !user.isGM }
  const token = { uuid: 'Scene.test.Token.hero', name: 'Hero', actorLink: false, disposition: 1, actor, baseActor: actor }
  const sword = { uuid: 'Actor.hero.Item.sword', name: 'Sword', type: 'weapon' }
  const message = (id, changes = {}) => ({
    uuid: `ChatMessage.${id}`, type: 'attack', timestamp: Date.parse('2026-11-21T12:00:00Z'),
    visible: true, isContentVisible: true, flags: {}, system: { activity: { id: 'slash' } }, rolls: [roll()],
    getOriginatingMessage() { return this }, getAssociatedToken: () => token,
    getAssociatedActor: () => actor, getAssociatedItem: () => sword, ...changes,
  })
  const emit = card => hooks.trigger('createChatMessage', card)
  t.after(() => { collector.stop(); channel.stop() })
  return { ...memory, world, gm, storage, channel, hooks, collector, actor, token, sword, message, emit }
}

test('native usage and linked attack cards retain snapshots and deduplicate without inferring HP or hits', async t => {
  const { message, emit, storage, channel } = await setup(t)
  const use = message('use', { type: 'usage', rolls: [] })
  const attack = message('attack', { getOriginatingMessage: () => use,
    rolls: [roll(19, { isCritical: true, isFumble: false, dice: [{ faces: 20, results: [
      { result: 3, active: false, discarded: true }, { result: 19, active: true }, { result: 1, rerolled: true },
    ] }] })] })
  for (const card of [use, attack, message('second', { getOriginatingMessage: () => use, rolls: [roll(1, { isFumble: true })] }), use, attack]) await emit(card)
  const events = await storage.readEvents()
  assert.equal(events.length, 3)
  const critical = events.find(event => event.data.isCritical)
  assert.equal(critical.collector, 'foundry-chat')
  assert.equal(critical.workflowId, use.uuid)
  assert.equal(critical.messageUuid, attack.uuid)
  assert.equal(critical.source.tokenUuid, 'Scene.test.Token.hero')
  assert.equal(critical.source.baseActorUuid, 'Actor.hero')
  assert.equal(critical.source.linked, false)
  assert.equal(critical.source.group, 'party')
  assert.equal(critical.item.activityId, 'slash')
  assert.deepEqual(critical.combat, { uuid: 'Combat.battle', name: 'Battle', round: 2, turn: 1 })
  assert.equal(critical.timestamp, '2026-11-21T12:00:00.000Z')
  assert.equal(critical.data.d20, 19)
  assert.equal(critical.target, null)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.attacks, 2)
  assert.equal(summary.itemUses, 1)
  assert.equal(summary.criticals, 1)
  assert.equal(summary.fumbles, 1)
  assert.equal(summary.hits + summary.misses, 0)
  assert.equal(summary.unknownOutcomes, 2)
  assert.equal(summary.hitRateLabel, '—')
  assert.equal(summary.damageDealt + summary.healingDone, 0)
})

test('non-damaging spell usage cards count separately, including nested origins and activity outside combat', async t => {
  const { gm, message, emit, channel, storage } = await setup(t)
  gm.combat.started = false
  const spell = { uuid: 'Actor.hero.Item.light', name: 'Light', type: 'spell' }
  const first = message('first', { type: 'usage', rolls: [], getAssociatedItem: () => spell })
  const second = message('second', { ...first, uuid: 'ChatMessage.second', getOriginatingMessage: () => first })
  await emit(first)
  await emit(second)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.spellUses, 2)
  assert.equal(summary.itemUses, 2)
  assert.equal(summary.attacks, 0)
  assert.equal(summary.favoriteSpell.name, 'Light')
  assert.equal((await storage.readEvents()).every(event => event.combat === null), true)
})

test('each evaluated attack roll has an identity; ambiguous dice and absent native critical flags stay unknown', async t => {
  const { message, emit, channel, storage } = await setup(t)
  await emit(message('several', { rolls: [roll(20), roll(1), roll(5, { total: -2,
    dice: [{ faces: 20, results: [{ result: 5 }, { result: 6 }] }] }),
  roll(2, { _evaluated: false }), roll(2, { total: NaN }), roll(2, { dice: [{ faces: 6, results: [{ result: 2 }] }] })] }))
  const events = await storage.readEvents()
  assert.equal(events.length, 3)
  assert.equal(new Set(events.map(event => event.id)).size, 3)
  assert.equal(events.every(event => event.data.isCritical === null && event.data.isFumble === null), true)
  assert.equal(events.find(event => event.data.attackTotal === -2).data.d20, null)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.attacks, 3)
  assert.equal(summary.itemUses, 0) // An attack card alone does not prove an activation.
})

test('Midi takes precedence regardless of the integration setting, and tagged cards are never collected', async t => {
  const { gm, world, message, emit, storage, collector } = await setup(t)
  gm.modules.get('midi-qol').active = true
  assert.equal(collector.getStatus(), 'midiPreferred')
  await emit(message('midi'))
  world.values.set(SETTINGS.COLLECT_FROM_MIDI_QOL, false)
  await emit(message('midi-opt-out'))
  gm.modules.get('midi-qol').active = false
  await emit(message('tagged', { flags: { 'midi-qol': {} } }))
  await emit(message('tagged-origin', { getOriginatingMessage: () => message('origin', { flags: { 'midi-qol': {} } }) }))
  assert.equal(storage.getStatus().eventCount, 0)
  assert.equal(collector.getStatus(), 'attacksAndItemUses')
  await emit(message('native'))
  assert.equal(storage.getStatus().eventCount, 1)
})

test('disabled, non-writer, no-GM and stopped collectors skip cards without replay', async t => {
  const { gm, world, message, emit, storage, collector, hooks } = await setup(t)
  world.values.set(SETTINGS.ENABLED, false)
  assert.equal(collector.getStatus(), 'disabled')
  await emit(message('paused'))
  world.values.set(SETTINGS.ENABLED, true)
  gm.user = world.users.get('gm-b')
  assert.equal(collector.getStatus(), 'standby')
  await emit(message('standby'))
  gm.user = world.users.get('player')
  await emit(message('player'))
  gm.user = world.users.get('gm-a')
  world.setWriter(null)
  assert.equal(collector.getStatus(), 'noActiveGM')
  await emit(message('no-gm'))
  world.setWriter('gm-a')
  assert.equal(storage.getStatus().eventCount, 0)
  collector.stop()
  assert.equal(hooks.count('createChatMessage'), 0)
  await emit(message('stopped'))
  assert.equal(storage.getStatus().eventCount, 0)
})

test('typed checks, saves, and initiative keep one natural face even when Midi is active', async t => {
  const { gm, world, message, emit, storage, collector, channel } = await setup(t)
  gm.modules.get('midi-qol').active = true
  world.values.set(SETTINGS.COLLECT_FROM_MIDI_QOL, false)
  assert.equal(collector.getD20Status(), 'd20Rolls')
  const skill = message('skill', {
    type: 'check', system: { skill: 'ste' }, rolls: [roll(20, {
      options: { advantageMode: 1 },
      dice: [{ faces: 20, results: [{ result: 3, discarded: true }, { result: 20, active: true }] }],
    })],
  })
  const cards = [
    skill,
    message('check', { type: 'check', system: { type: 'ability' }, rolls: [roll(11, { options: { advantageMode: 0 } })] }),
    message('tool', { type: 'check', system: { tool: 'thief' } }),
    message('save', { type: 'save', flags: { 'midi-qol': {} }, rolls: [roll(1, { options: { advantageMode: -1 } })] }),
    message('death', { type: 'save', system: { type: 'death' } }),
    message('initiative', { type: 'check', system: { type: 'initiative' } }),
    message('base-initiative', { type: 'base', flags: { core: { initiativeRoll: true } } }),
    skill,
  ]
  for (const card of cards) await emit(card)
  await emit(message('fixed-initiative', { type: 'check', system: { type: 'initiative' }, rolls: [roll(10, { dice: [] })] }))
  const events = await storage.readEvents()
  assert.equal(events.length, 7)
  assert.equal(events.every(event => event.type === 'd20Roll'), true)
  const kinds = Object.groupBy(events, event => event.data.d20Type)
  assert.equal(kinds.initiative.length, 2)
  assert.equal(kinds.ability[0].data.d20, 11)
  assert.equal(kinds.tool[0].data.d20, 19)
  assert.equal(kinds.deathSave[0].data.d20, 19)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.attacks, 0)
  assert.equal(summary.itemUses, 0)
  assert.equal(summary.d20.skill.advantage[19], 1)
  assert.equal(summary.d20.skill.advantage[2], 0)
  assert.equal(summary.d20.save.disadvantage[0], 1)
  assert.equal(summary.d20.initiative.unknown[18], 2)
  assert.deepEqual((await channel.getActorSummary('Actor.hero')).actor.summary.d20, summary.d20)
})

test('untyped rolls, damage cards, hidden content and unresolved references are skipped', async t => {
  const { message, emit, storage } = await setup(t)
  for (const type of ['base', 'skill', 'savingThrow', 'damage', 'heal', undefined]) await emit(message(`other-${type}`, { type }))
  await emit(message('hidden', { isContentVisible: false }))
  await emit(message('invisible', { visible: false }))
  await emit(message('missing-actor', { getAssociatedToken: () => null, getAssociatedActor: () => null }))
  await emit(message('missing-item', { type: 'usage', getAssociatedItem: () => null }))
  assert.equal(storage.getStatus().eventCount, 0)
})

test('speaker actor fallback and NPC snapshots work without exposing NPCs in party profiles', async t => {
  const { actor, message, emit, storage, channel } = await setup(t)
  const npc = { ...actor, uuid: 'Actor.goblin', name: 'Goblin', type: 'npc', testUserPermission: () => false,
    prototypeToken: { disposition: -1 } }
  await emit(message('npc', { getAssociatedToken: () => null, getAssociatedActor: () => null, speakerActor: npc }))
  const [event] = await storage.readEvents()
  assert.equal(event.source.group, 'other')
  assert.equal(event.source.side, 'enemy')
  assert.equal(event.source.tokenUuid, null)
  assert.equal((await channel.getPartyDamageSummary()).actors.length, 0)
})

test('authority and settings are rechecked after reference preparation, and submissions respect batch limits', async t => {
  const { gm, world, actor, message, emit, storage, channel } = await setup(t)
  actor.getFlag = () => { world.setWriter('gm-b'); return null }
  await emit(message('handoff'))
  actor.getFlag = () => { gm.modules.get('midi-qol').active = true; return null }
  world.setWriter('gm-a')
  await emit(message('midi-enabled'))
  gm.modules.get('midi-qol').active = false
  actor.getFlag = () => { world.values.set(SETTINGS.ENABLED, false); return null }
  await emit(message('paused-during-preparation'))
  world.values.set(SETTINGS.ENABLED, true)
  actor.getFlag = () => null
  const sizes = []
  const submit = channel.submitEvents.bind(channel)
  t.mock.method(channel, 'submitEvents', events => { sizes.push(events.length); return submit(events) })
  await emit(message('bulk', { rolls: Array.from({ length: 103 }, () => roll()) }))
  assert.deepEqual(sizes, [100, 3])
  assert.equal(storage.getStatus().eventCount, 103)
})

test('a failed storage submission is logged and the same card can be retried', async t => {
  const { message, emit, failWrites, storage } = await setup(t)
  const errors = []
  t.mock.method(logger, 'error', (...args) => errors.push(args))
  failWrites(() => true)
  const card = message('retry')
  await emit(card)
  assert.equal(errors.length, 1)
  assert.equal(storage.getStatus().reason, 'writeFailed')
  failWrites(null)
  assert.deepEqual(await storage.readEvents(), [])
  await emit(card)
  assert.equal(storage.getStatus().eventCount, 1)
})
