import test from 'node:test'
import assert from 'node:assert/strict'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { registerMidiDamageCollector } from '../scripts/collectors/midi-damage.js'
import { registerMidiWorkflowCollector } from '../scripts/collectors/midi-workflow.js'
import { summarizePartyDamage } from '../scripts/aggregation/party-damage.js'
import { SETTINGS } from '../scripts/constants.js'
import { createHooks, createPack, createWorld, rawEvent } from './helpers/foundry.js'

function participant(uuid, type, value = 5, temp = 2) {
  const actor = {
    uuid, type, name: uuid, system: { attributes: { hp: { value, temp } } },
    testUserPermission: user => type === 'character' && !user.isGM,
    getFlag: () => null,
  }
  const token = { uuid: `Scene.test.Token.${uuid.split('.').at(-1)}`, actor, actorLink: true, disposition: type === 'character' ? 1 : -1 }
  return { actor, token }
}

async function setup(t, collectorOptions = {}) {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const gm = world.client('gm-a')
  const storage = new CampaignStatsStorageService({ getGame: () => gm })
  const channel = new CollectionChannel({ getGame: () => gm, getHooks: () => world.hooks, storage })
  await channel.start()
  const hooks = createHooks()
  let operation = 0
  const collector = registerMidiDamageCollector(channel, { getGame: () => gm, hooks, createOperationId: () => `gm-a-${++operation}`, ...collectorOptions })
  t.after(() => { collector.stop(); channel.stop() })
  const hero = participant('Actor.hero', 'character')
  const enemy = participant('Actor.goblin', 'npc')
  const workflow = { itemCardUuid: 'ChatMessage.cast1', actor: hero.actor, token: hero.token, item: { uuid: 'Actor.hero.Item.sword', name: 'Sword', type: 'weapon' }, isCritical: true }
  const context = async (target = enemy, changes = {}) => {
    const damageItem = { damageSelector: 'combinedDamage', calcDamageOptions: { midi: {} }, hpDamage: 5, tempDamage: 2, ...changes }
    await hooks.trigger('midi-qol.preTargetDamageApplication', target.token, { workflow, damageItem })
    return structuredClone(damageItem.calcDamageOptions)
  }
  const apply = async (target, options, value, temp) => {
    await hooks.trigger('dnd5e.preApplyDamage', target.actor, 999, {}, options)
    Object.assign(target.actor.system.attributes.hp, { value, temp })
    await hooks.trigger('dnd5e.applyDamage', target.actor, 999, options)
  }
  return { ...memory, world, gm, storage, channel, collector, hooks, hero, enemy, workflow, context, apply }
}

test('native pre-critical maximum survives applied damage, completed use, serialized context, Undo, and reapplication', async t => {
  const base = { terms: [
    { constructor: { name: 'BasicDie' }, number: 1, faces: 8, modifiers: [] },
    { constructor: { name: 'OperatorTerm' }, operator: '+' }, { constructor: { name: 'NumericTerm' }, number: 4 },
  ] }
  const { gm, world, hooks, workflow, context, apply, enemy, channel, storage } = await setup(t, { createRoll: () => base })
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1)
  const config = { parts: ['1d8', '4'], options: { isCritical: true } }
  await hooks.trigger('dnd5e.postBuildDamageRollConfig', {}, config, 0)
  const critical = { formula: '2d8 + 4', total: 18, options: config.options }
  await hooks.trigger('dnd5e.postDamageRollConfiguration', [critical])
  workflow.damageRolls = [critical]
  enemy.actor.system.attributes.hp = { value: 25, temp: 0 }
  const options = await context(enemy, { rawDamageDetail: [{ type: 'fire', value: 18 }] })
  await apply(enemy, options, 7, 0)
  const uses = registerMidiWorkflowCollector(channel, { getGame: () => gm, hooks })
  t.after(() => uses.stop())
  await hooks.trigger('midi-qol.RollComplete', workflow)
  const events = await storage.readEvents()
  assert.equal(events.find(event => event.type === 'damage').data.nonCriticalMax, 12)
  assert.equal(JSON.stringify(events).includes('fire'), false)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.items[0].damageDealt, 18)
  assert.equal(summary.items[0].efficiencyLabel, '150.0%')
  await apply(enemy, structuredClone(options), 25, 0)
  assert.equal((await channel.getPartyDamageSummary()).items[0].damageDealt, 0)
  assert.equal((await channel.getPartyDamageSummary()).items[0].uses, 1)
  await apply(enemy, structuredClone(options), 7, 0)
  assert.equal((await channel.getPartyDamageSummary()).items[0].efficiencyLabel, '150.0%')
  const count = storage.getStatus().eventCount
  await apply(enemy, structuredClone(options), 7, 0) // No inference for an unchanged HP application.
  assert.equal(storage.getStatus().eventCount, count)
})

test('unavailable efficiency metadata does not prevent recording actual applied HP changes', async t => {
  const { context, apply, enemy, storage } = await setup(t, { getMidiSettings: () => { throw new Error('Unavailable Midi settings') } })
  await apply(enemy, await context(), 0, 0)
  const [event] = await storage.readEvents()
  assert.equal(event.data.amount, 7)
  assert.equal(event.data.nonCriticalMax, null)
})

test('scaled maxima flow through native critical capture and non-critical reparse while unsupported damage still persists', async t => {
  const numeric = number => ({ constructor: { name: 'NumericTerm' }, number })
  const op = operator => ({ constructor: { name: 'OperatorTerm' }, operator })
  const createRoll = formula => {
    if (formula === '(1d6 + 2) * 2') return { terms: [
      { constructor: { name: 'ParentheticalTerm' }, term: '1d6 + 2' }, op('*'), numeric(2),
    ] }
    if (formula === '1d6 + 2') return { terms: [
      { constructor: { name: 'BasicDie' }, number: 1, faces: 6, modifiers: [] }, op('+'), numeric(2),
    ] }
    throw new Error('Unsupported formula')
  }
  const { gm, world, workflow, hooks, enemy, context, apply, channel, storage } = await setup(t, { createRoll })
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1)
  const uses = registerMidiWorkflowCollector(channel, { getGame: () => gm, hooks })
  t.after(() => uses.stop())
  const config = { parts: ['(1d6 + 2) * 2'], options: { isCritical: true } }
  await hooks.trigger('dnd5e.postBuildDamageRollConfig', {}, config)
  const critical = { formula: '(2d6 + 2) * 2', total: 26, options: config.options }
  await hooks.trigger('dnd5e.postDamageRollConfiguration', [critical])
  workflow.damageRolls = [critical]
  enemy.actor.system.attributes.hp = { value: 30, temp: 0 }
  await apply(enemy, await context(enemy, { rawDamageDetail: [{ type: 'fire', value: 26 }] }), 4, 0)
  await hooks.trigger('midi-qol.RollComplete', workflow)
  assert.equal((await channel.getPartyDamageSummary()).items[0].efficiencyLabel, '162.5%')
  workflow.isCritical = false
  workflow.itemCardUuid = 'ChatMessage.noncritical'
  workflow.damageRolls = [{ _evaluated: true, _formula: '(1d6 + 2) * 2', formula: '(1d6 + 2) * 2', total: 10, terms: [numeric(10)] }]
  enemy.actor.system.attributes.hp.value = 20
  await apply(enemy, await context(enemy, { rawDamageDetail: [{ type: 'fire', value: 10 }] }), 10, 0)
  await hooks.trigger('midi-qol.RollComplete', workflow)
  workflow.itemCardUuid = 'ChatMessage.unsupported'
  workflow.damageRolls = [{ _evaluated: true, _formula: '2d6kh1', total: 7, terms: [numeric(7)] }]
  await apply(enemy, await context(enemy, { rawDamageDetail: [{ type: 'fire', value: 7 }] }), 3, 0)
  await hooks.trigger('midi-qol.RollComplete', workflow)
  const damage = (await storage.readEvents()).filter(event => event.type === 'damage')
  assert.equal(damage.length, 3)
  assert.deepEqual(new Map(damage.map(event => [event.workflowId, event.data.nonCriticalMax])), new Map([
    ['ChatMessage.cast1', 16], ['ChatMessage.noncritical', 16], ['ChatMessage.unsupported', null],
  ]))
  const item = (await channel.getPartyDamageSummary()).items[0]
  assert.equal(item.damageDealt, 43)
  assert.equal(item.knownMaxObservations, 2)
  assert.equal(item.damageObservations, 3)
  assert.equal(item.efficiencyLabel, '112.5%')
  assert.equal(JSON.stringify(damage).includes('1d6'), false)
})

test('Midi 14.7 canonical options and categorized damage preserve maxima and isolate damage-card reversals', async t => {
  const { workflow, hooks, enemy, apply, channel, storage } = await setup(t)
  const namespaced = maximum => ({ 'fvtt-campaign-stats': { nonCriticalMax: maximum } })
  workflow.damageRolls = [{ formula: '4', total: 4, options: namespaced(4) }]
  workflow.otherDamageRolls = [{ formula: '2', total: 2, options: namespaced(2) }]
  await hooks.trigger('dnd5e.postDamageRollConfiguration', [...workflow.damageRolls, ...workflow.otherDamageRolls])
  const nativeContext = async (category, value) => {
    const damageItem = { hpDamage: value, tempDamage: 0, options: { midi: {} },
      damages: [{ value, type: 'force', midiCategory: category }],
      get calcDamageOptions() { throw new Error('Deprecated alias must not be read') },
      get healingAdjustedTotalDamage() { throw new Error('Deprecated alias must not be read') } }
    await hooks.trigger('midi-qol.preTargetDamageApplication', enemy.token, { workflow, damageItem })
    return structuredClone(damageItem.options)
  }
  const base = await nativeContext('defaultDamage', 4)
  const other = await nativeContext('otherDamage', 2)
  await apply(enemy, base, 1, 2)
  await apply(enemy, other, 0, 2)
  await apply(enemy, other, 1, 2)
  const events = await storage.readEvents()
  const damage = events.filter(event => !event.data.isUndo)
  const defaultDamage = damage.find(event => event.data.amount === 4)
  const otherDamage = damage.find(event => event.data.amount === 1)
  assert.equal(damage.length, 2)
  assert.equal(defaultDamage.data.nonCriticalMax, 4)
  assert.equal(otherDamage.data.nonCriticalMax, 2)
  assert.notEqual(defaultDamage.data.applicationId, otherDamage.data.applicationId)
  assert.deepEqual(events.find(event => event.data.isUndo).data.reversesEventIds, [otherDamage.id])
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 4)
})

test('Midi 14.7 damage cards record only the initiating client’s committed HP update across different hook options', async t => {
  const { gm, context, hooks, enemy, storage, channel } = await setup(t)
  enemy.actor.system.attributes.hp = { value: 10, temp: 0 }
  const cardOptions = await context()
  const updateCard = async (value, midiUndo) => {
    const count = storage.getStatus().eventCount
    const options = structuredClone(cardOptions)
    Object.defineProperty(options, 'midiUndo', { value: midiUndo })
    const changes = { system: { attributes: { hp: { value } } } }
    await hooks.trigger('dnd5e.preApplyDamage', enemy.actor, 4, changes, options)
    enemy.actor.system.attributes.hp.value = value
    const committed = structuredClone(options)
    await hooks.trigger('updateActor', enemy.actor, changes, committed, 'other-user')
    await hooks.trigger('updateActor', enemy.actor, {}, committed, gm.user.id)
    await hooks.trigger('dnd5e.applyDamage', enemy.actor, 4, cardOptions)
    assert.equal(storage.getStatus().eventCount, count)
    await hooks.trigger('updateActor', enemy.actor, changes, committed, gm.user.id)
    assert.equal(storage.getStatus().eventCount, count + 1)
  }
  await updateCard(6, false)
  const [original] = await storage.readEvents()
  await updateCard(10, true)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 0)
  await updateCard(6, false)
  const events = await storage.readEvents()
  const undo = events.find(event => event.data.isUndo)
  const reapplied = events.find(event => !event.data.isUndo && event.id !== original.id)
  assert.deepEqual([original.data.amount, undo.data.amount, reapplied.data.amount], [4, 0, 4])
  assert.deepEqual(undo.data.reversesEventIds, [original.id])
  assert.equal(reapplied.data.applicationId, original.data.applicationId)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 4)
})

test('actual applied HP loss persists through the collector, storage, and party summary', async t => {
  const { enemy, context, apply, storage, channel, hooks, calls } = await setup(t)
  const options = await context()
  assert.equal(storage.getStatus().eventCount, 0) // Rolled/planned damage is not an event.
  await apply(enemy, options, 0, 0)
  const events = await storage.readEvents()
  assert.equal(events.length, 1)
  assert.equal(events[0].data.amount, 7) // Five HP plus two temp HP, not 999 rolled damage.
  assert.equal(events[0].data.isCritical, true)
  assert.equal(events[0].data.nonCriticalMax, null)
  assert.equal(events[0].item.name, 'Sword')
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 7)
  const reads = calls.loads.length
  summary.damageDealt = 100
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 7)
  assert.equal(calls.loads.length, reads) // Several open dashboards reuse one summary.
  await hooks.trigger('dnd5e.applyDamage', enemy.actor, 999, options)
  assert.equal(storage.getStatus().eventCount, 1)
})

test('blocked/unchanged applications, temporary HP grants, and disabled collectors do not create applied events', async t => {
  const { enemy, context, apply, storage, world, collector, gm } = await setup(t)
  await apply(enemy, await context(), 5, 2)
  await apply(enemy, await context(enemy, { hpDamage: 0, tempDamage: -3 }), 5, 5)
  const options = await context()
  world.values.set(SETTINGS.COLLECT_FROM_MIDI_QOL, false)
  await apply(enemy, options, 0, 0)
  assert.equal(storage.getStatus().eventCount, 0)
  assert.equal(collector.getStatus(), 'disabled')
  gm.modules.get('midi-qol').active = false
  assert.equal(collector.getStatus(), 'unavailable')
})

test('one multi-target cast keeps targets separate; party received damage is counted too', async t => {
  const { enemy, hero, context, apply, channel } = await setup(t)
  await apply(enemy, await context(), 0, 0)
  const other = participant('Actor.secondGoblin', 'npc', 10, 0)
  await apply(other, await context(other), 6, 0)
  await apply(hero, await context(hero), 3, 0)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 15)
  assert.equal(summary.damageTaken, 4)
  assert.equal(summary.eventCount, 3)
  assert.equal(summary.actors.length, 1)
  assert.equal(JSON.stringify(summary).includes('goblin'), false)
})

test('context survives transfer to the client applying damage; only the active GM persists', async t => {
  const { context, enemy, world, storage } = await setup(t)
  const options = await context()
  const applyingGame = world.client('gm-b')
  const applyingStorage = new CampaignStatsStorageService({ getGame: () => applyingGame })
  const applyingChannel = new CollectionChannel({ getGame: () => applyingGame, getHooks: () => world.hooks, storage: applyingStorage })
  await applyingChannel.start()
  const hooks = createHooks()
  let operation = 0
  const collector = registerMidiDamageCollector(applyingChannel, { getGame: () => applyingGame, hooks, createOperationId: () => `gm-b-${++operation}` })
  t.after(() => { collector.stop(); applyingChannel.stop() })
  await hooks.trigger('dnd5e.preApplyDamage', enemy.actor, 999, {}, options)
  enemy.actor.system.attributes.hp = { value: 0, temp: 0 }
  await hooks.trigger('dnd5e.applyDamage', enemy.actor, 999, options)
  await world.socket.flush()
  assert.equal(applyingStorage.ready, false)
  assert.equal(storage.getStatus().eventCount, 1)
})

test('a GM can apply, undo, and reapply damage from a player card without the original Midi workflow', async t => {
  const { gm, hooks, hero, enemy, workflow, storage, channel } = await setup(t)
  const card = {
    id: 'cast1', uuid: workflow.itemCardUuid, type: 'usage', flags: { 'midi-qol': { messageType: 'attack' } },
    getAssociatedActor: () => hero.actor, getAssociatedToken: () => hero.token,
    getAssociatedItem: () => workflow.item, getAssociatedActivity: () => ({ id: 'strike' }),
  }
  gm.messages = new Map([[card.id, card]])
  enemy.actor.token = enemy.token
  const commit = async (options, value, temp, undo) => {
    Object.defineProperty(options, 'midiUndo', { value: undo })
    const changes = { system: { attributes: { hp: { value, temp } } } }
    await hooks.trigger('dnd5e.preApplyDamage', enemy.actor, undo ? -4 : 4, changes, options)
    Object.assign(enemy.actor.system.attributes.hp, { value, temp })
    await hooks.trigger('updateActor', enemy.actor, changes, structuredClone(options), gm.user.id)
    await hooks.trigger('dnd5e.applyDamage', enemy.actor, 4, options)
  }

  // The damage tray can serialize its originating message through Midi's GM socket.
  const options = { originatingMessage: { _id: card.id }, midi: {} }
  await commit(options, 3, 0, false)
  const [event] = await storage.readEvents()
  assert.equal(event.data.amount, 4)
  assert.equal(event.data.hpDamage, 2)
  assert.equal(event.data.tempHpDamage, 2)
  assert.equal(event.data.nonCriticalMax, null)
  assert.equal(event.workflowId, card.uuid)
  assert.equal(event.source.actorUuid, hero.actor.uuid)
  assert.equal(event.target.tokenUuid, enemy.token.uuid)
  assert.equal(event.item.activityId, 'strike')
  assert.equal(event.combat, null)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 4)
  assert.equal((await channel.getActorSummary(hero.actor.uuid)).actor.summary.damageDealt, 4)

  // Midi persists nested options on its Undo card but drops the originating message object.
  const savedMidi = JSON.stringify(options.midi)
  await commit({ midi: JSON.parse(savedMidi) }, 5, 2, true)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 0)
  await commit({ midi: JSON.parse(savedMidi) }, 3, 0, false)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 4)
  assert.equal(storage.getStatus().eventCount, 3)
})

test('damage applied by a player from a Midi card is saved by the GM; unrelated D&D5e applications are ignored', async t => {
  const { hero, enemy, workflow, world, storage, channel } = await setup(t)
  const player = world.client('player')
  const playerStorage = new CampaignStatsStorageService({ getGame: () => player })
  const playerChannel = new CollectionChannel({ getGame: () => player, getHooks: () => world.hooks, storage: playerStorage })
  await playerChannel.start()
  const hooks = createHooks()
  const collector = registerMidiDamageCollector(playerChannel, { getGame: () => player, hooks, createOperationId: () => 'player-1' })
  t.after(() => { collector.stop(); playerChannel.stop() })
  const card = {
    id: 'cast1', uuid: workflow.itemCardUuid, type: 'usage', flags: { 'midi-qol': { messageType: 'attack' } },
    getAssociatedActor: () => hero.actor, getAssociatedToken: () => hero.token, getAssociatedItem: () => workflow.item,
  }
  player.messages = new Map([[card.id, card]])
  const apply = async (origin, value) => {
    const options = { origin }
    await hooks.trigger('dnd5e.preApplyDamage', enemy.actor, 2, {}, options)
    enemy.actor.system.attributes.hp.value = value
    await hooks.trigger('dnd5e.applyDamage', enemy.actor, 2, options)
    await world.socket.flush()
  }
  await apply({ ...card, flags: {} }, 3)
  await apply(card, 3)
  assert.equal(storage.getStatus().eventCount, 0)
  await apply(card, 1)
  assert.equal(playerStorage.ready, false)
  assert.equal(storage.getStatus().eventCount, 1)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 2)
})

test('party aggregation separates healing while ignoring duplicates, other creatures, summons, and malformed legacy data', () => {
  const first = rawEvent({ id: 'one' })
  const summary = summarizePartyDamage([
    first, first, rawEvent({ id: 'healing', type: 'healing' }),
    rawEvent({ id: 'summon', source: { actorUuid: 'Actor.wolf', group: 'summon' } }),
    rawEvent({ id: 'legacy', data: {} }),
  ])
  assert.equal(summary.damageDealt, 7)
  assert.equal(summary.eventCount, 1)
  assert.equal(summary.healingDone, 7)
  assert.equal(summary.healingEventCount, 1)
})

test('healing records only restored HP, capped at maximum, including self healing', async t => {
  const { hero, context, apply, channel, storage } = await setup(t)
  hero.actor.system.attributes.hp.max = 10
  const options = await context(hero, { hpDamage: -20, healingAdjustedTotalDamage: -20 })
  await apply(hero, options, 50, 2)
  const [event] = await storage.readEvents()
  assert.equal(event.type, 'healing')
  assert.equal(event.data.amount, 5)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.healingDone, 5)
  assert.equal(summary.healingReceived, 5)
  assert.equal(summary.healingEventCount, 1)
  assert.equal(summary.damageDealt, 0)
})

test('healing at full HP and temporary HP grants/reversals contribute no healing', async t => {
  const { hero, context, apply, storage } = await setup(t)
  hero.actor.system.attributes.hp = { value: 10, max: 10, temp: 0 }
  const options = await context(hero, { hpDamage: 0, healingAdjustedTotalDamage: -20 })
  await apply(hero, options, 10, 5)
  await apply(hero, options, 10, 0)
  assert.equal(storage.getStatus().eventCount, 0)
})

test('damage Apply -> Undo -> Apply survives serialized card context and repeated callbacks', async t => {
  const { enemy, context, apply, storage, channel, hooks } = await setup(t)
  const options = await context()
  await apply(enemy, options, 0, 0)
  const [original] = await storage.readEvents()
  await apply(enemy, options, 5, 2)
  let history = await storage.readEvents()
  const reversal = history.find(event => event.data.isUndo)
  assert.deepEqual(reversal.data.reversesEventIds, [original.id])
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 0)
  assert.equal((await channel.getPartyDamageSummary()).healingDone, 0)
  const storedOptions = JSON.parse(JSON.stringify(options))
  await apply(enemy, storedOptions, 0, 0)
  await hooks.trigger('dnd5e.applyDamage', enemy.actor, 999, storedOptions)
  let summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 7)
  assert.equal(summary.eventCount, 1)
  assert.equal(storage.getStatus().eventCount, 3)
  // A replayed old Undo must not consume the new application's pending reversal.
  await channel.submitEvents([reversal, { ...reversal, occurrenceId: 'new-undo' }])
  summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 0)
  history = await storage.readEvents()
  assert.equal(history.find(event => event.id === original.id).data.amount, 7)
})

test('temporary-HP-only damage can be reversed without counting restored temporary HP as healing', async t => {
  const { enemy, context, apply, channel } = await setup(t)
  const options = await context(enemy, { hpDamage: 0, tempDamage: 2 })
  await apply(enemy, options, 5, 0)
  assert.equal((await channel.getPartyDamageSummary()).damageDealt, 2)
  await apply(enemy, options, 5, 2)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 0)
  assert.equal(summary.healingDone, 0)
})

test('healing Undo removes healing rather than adding damage; reapply counts exactly once', async t => {
  const { hero, context, apply, channel } = await setup(t)
  const options = await context(hero, { hpDamage: -5 })
  await apply(hero, options, 10, 2)
  await apply(hero, options, 5, 2)
  let summary = await channel.getPartyDamageSummary()
  assert.equal(summary.healingDone, 0)
  assert.equal(summary.healingReceived, 0)
  assert.equal(summary.damageTaken, 0)
  await apply(hero, options, 10, 2)
  summary = await channel.getPartyDamageSummary()
  assert.equal(summary.healingDone, 5)
  assert.equal(summary.healingReceived, 5)
  assert.equal(summary.healingEventCount, 1)
})

test('a new active GM resolves Undo from persisted history without the original collector memory', async t => {
  const { enemy, context, apply, world } = await setup(t)
  const savedOptions = JSON.parse(JSON.stringify(await context()))
  await apply(enemy, savedOptions, 0, 0)
  world.setWriter('gm-b')
  const client = world.client('gm-b')
  const storage = new CampaignStatsStorageService({ getGame: () => client })
  const channel = new CollectionChannel({ getGame: () => client, getHooks: () => world.hooks, storage })
  await channel.start()
  const hooks = createHooks()
  const collector = registerMidiDamageCollector(channel, { getGame: () => client, hooks, createOperationId: () => 'gm-b-undo' })
  t.after(() => { collector.stop(); channel.stop() })
  await hooks.trigger('dnd5e.preApplyDamage', enemy.actor, -5, {}, savedOptions)
  enemy.actor.system.attributes.hp = { value: 5, temp: 2 }
  await hooks.trigger('dnd5e.applyDamage', enemy.actor, -5, savedOptions)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 0)
  assert.equal(summary.eventCount, 0)
  assert.equal(storage.getStatus().eventCount, 2)
})

test('reversal references work independently of timestamp sorting and preserve legacy damage totals', () => {
  const applicationId = 'a'.repeat(64)
  const original = rawEvent({ id: 'b'.repeat(64), data: { amount: 7, applicationId } })
  const undo = rawEvent({ id: 'c'.repeat(64), timestamp: '2000-01-01T00:00:00Z', data: { amount: 0, applicationId, isUndo: true, reversesEventIds: [original.id] } })
  const legacy = rawEvent({ id: 'legacy', data: { amount: 3 } })
  assert.equal(summarizePartyDamage([undo, original, legacy]).damageDealt, 3)
})
