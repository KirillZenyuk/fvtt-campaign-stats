import test from 'node:test'
import assert from 'node:assert/strict'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { registerMidiWorkflowCollector } from '../scripts/collectors/midi-workflow.js'
import { SETTINGS } from '../scripts/constants.js'
import { createHooks, createPack, createWorld } from './helpers/foundry.js'

function token(id, type = 'npc') {
  const actor = {
    uuid: `Actor.${id}`, name: id, type, getFlag: () => null,
    testUserPermission: user => type === 'character' && !user.isGM,
  }
  return { actor, document: { uuid: `Scene.test.Token.${id}`, actorLink: true, disposition: type === 'character' ? 1 : -1 } }
}

async function setup(t) {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const gm = world.client('gm-a')
  gm.combat = { started: true, uuid: 'Combat.battle', name: 'Battle', round: 2, turn: 1 }
  const storage = new CampaignStatsStorageService({ getGame: () => gm })
  const channel = new CollectionChannel({ getGame: () => gm, getHooks: () => world.hooks, storage })
  await channel.start()
  const hooks = createHooks()
  let midiSettings = { autoCheckHit: 'all' }
  const collector = registerMidiWorkflowCollector(channel, { getGame: () => gm, hooks, getMidiSettings: () => midiSettings })
  t.after(() => { collector.stop(); channel.stop() })
  const hero = token('hero', 'character')
  const enemy = token('goblin')
  const workflow = {
    itemCardUuid: 'ChatMessage.attack', actor: hero.actor, token: hero,
    item: { uuid: 'Actor.hero.Item.sword', name: 'Sword', type: 'weapon' }, activity: { id: 'slash' },
    targets: new Set([enemy]), hitTargets: new Set([enemy]),
    attackRoll: { total: 24, dice: [{ faces: 20, results: [{ result: 19, active: true }] }] },
    isCritical: false, isFumble: false,
  }
  const complete = changes => hooks.trigger('midi-qol.RollComplete', { ...workflow, ...changes })
  return { ...memory, world, gm, storage, channel, hooks, collector, hero, enemy, workflow, complete,
    configure: value => { midiSettings = value } }
}

test('completed attacks retain final d20, native crit/fumble flags, outcomes, and combat references', async t => {
  const { complete, storage, channel } = await setup(t)
  await complete({ isCritical: true, attackRoll: { total: 24, dice: [{ faces: 20, results: [
    { result: 3, active: false, discarded: true }, { result: 19, active: true },
  ] }] } })
  await complete({ itemCardUuid: 'ChatMessage.miss', hitTargets: new Set() })
  await complete({ itemCardUuid: 'ChatMessage.fumble', hitTargets: new Set(), isFumble: true,
    attackRoll: { total: 6, dice: [{ faces: 20, results: [{ result: 1 }] }] } })
  const events = await storage.readEvents()
  const critical = events.find(event => event.type === 'attack' && event.data.isCritical)
  assert.equal(critical.data.d20, 19) // Native critical thresholds need not be 20.
  assert.equal(critical.data.attackTotal, 24)
  assert.equal(critical.data.hit, true)
  assert.equal(critical.item.activityId, 'slash')
  assert.equal(critical.target.tokenUuid, 'Scene.test.Token.goblin')
  assert.deepEqual(critical.combat, { uuid: 'Combat.battle', name: 'Battle', round: 2, turn: 1 })
  const summary = await channel.getPartyDamageSummary()
  assert.equal(events.length, 6)
  assert.equal(summary.attacks, 3)
  assert.equal(summary.itemUses, 3)
  assert.equal(summary.hits, 1)
  assert.equal(summary.misses, 2)
  assert.equal(summary.criticals, 1)
  assert.equal(summary.fumbles, 1)
  assert.equal(summary.hitRateLabel, '33.3%')
  assert.equal(summary.favoriteAttack.attacks, 3)
})

test('a kept Foundry min/max d20 result retains its original face and separate attack total', async t => {
  const { complete, storage } = await setup(t)
  await complete({ attackRoll: { total: 17, d20: { faces: 20, results: [
    { result: 3, active: false, rerolled: true },
    { result: 7, count: 12, active: true, rerolled: true },
  ] } } })
  const attack = (await storage.readEvents()).find(event => event.type === 'attack')
  assert.equal(attack.data.d20, 7)
  assert.equal(attack.data.attackTotal, 17)
})

test('multi-target attacks count one roll/use/crit and distinct outcomes; repeated completion deduplicates', async t => {
  const { complete, enemy, storage, channel } = await setup(t)
  const missed = token('missed')
  const glancing = token('glancing')
  const changes = { targets: new Set([enemy, missed, glancing]), hitTargetsEC: new Set([glancing]), isCritical: true }
  await complete(changes)
  await complete(changes)
  assert.equal((await storage.readEvents()).length, 4)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.itemUses, 1)
  assert.equal(summary.attacks, 1)
  assert.equal(summary.criticals, 1)
  assert.equal(summary.hits, 2)
  assert.equal(summary.misses, 1)
  assert.equal(summary.hitRateLabel, '66.7%')
  assert.equal(summary.items[0].attacks, 1)
  assert.equal(summary.d20.attack.unknown[18], 1)
})

test('non-damaging spells count once per cast and rank by uses without merging identical names', async t => {
  const { complete, storage, channel } = await setup(t)
  const spell = { uuid: 'Actor.hero.Item.bless', name: 'Bless', type: 'spell' }
  const cast = { item: spell, attackRoll: null, targets: new Set(), spellLevel: 2 }
  await complete({ ...cast, itemCardUuid: 'ChatMessage.bless1' })
  await complete({ ...cast, itemCardUuid: 'ChatMessage.bless2' })
  await complete({ ...cast, item: { ...spell, uuid: 'Actor.hero.Item.otherBless' }, itemCardUuid: 'ChatMessage.other' })
  await complete()
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.damageDealt, 0)
  assert.equal(summary.itemUses, 4)
  assert.equal(summary.spellUses, 3)
  assert.equal(summary.actors.length, 1)
  assert.equal(summary.items.length, 3)
  assert.equal(summary.favoriteSpell.itemUuid, spell.uuid)
  assert.equal(summary.favoriteSpell.uses, 2)
  assert.equal(summary.favoriteAttack.name, 'Sword')
  assert.equal((await storage.readEvents()).find(event => event.item.uuid === spell.uuid).data.spellLevel, 2)
})

test('disabled or unknown hit checking and missing targets preserve unknown outcomes, including zero accuracy', async t => {
  const { configure, complete, channel, storage } = await setup(t)
  configure({ autoCheckHit: 'none' })
  await complete()
  configure(undefined)
  await complete({ itemCardUuid: 'ChatMessage.unknown' })
  configure({ autoCheckHit: 'all' })
  await complete({ itemCardUuid: 'ChatMessage.noTarget', targets: new Set(), attackRoll: { total: 10, dice: [] } })
  assert.equal((await channel.getPartyDamageSummary()).hitRateLabel, '—')
  await complete({ itemCardUuid: 'ChatMessage.missed', hitTargets: new Set() })
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.attacks, 4)
  assert.equal(summary.unknownOutcomes, 3)
  assert.equal(summary.misses, 1)
  assert.equal(summary.hits, 0)
  assert.equal(summary.hitRateLabel, '0.0%')
  const untargeted = (await storage.readEvents()).find(event => event.type === 'attack' && !event.target)
  assert.equal(untargeted.data.d20, null)
  assert.equal(untargeted.data.hit, null)
})

test('aborted/incomplete workflows, paused settings, inactive Midi, and missing GM do not persist events', async t => {
  const { complete, world, gm, collector, documents, channel, hooks } = await setup(t)
  for (const changes of [{ aborted: true }, { abort: true }, { itemCardUuid: null }, { actor: null }, { item: null }]) await complete(changes)
  for (const setting of [SETTINGS.ENABLED, SETTINGS.COLLECT_FROM_MIDI_QOL]) {
    world.values.set(setting, false)
    await complete()
    assert.equal(collector.getStatus(), 'disabled')
    world.values.set(setting, true)
  }
  gm.modules.get('midi-qol').active = false
  await complete()
  assert.equal(collector.getStatus(), 'unavailable')
  gm.modules.get('midi-qol').active = true
  assert.equal(collector.getStatus(), 'attacksAndItemUses')
  world.setWriter(null)
  await complete()
  assert.equal(channel.getStatus().lastSubmission.reason, 'noActiveGM')
  assert.equal(documents.size, 0)
  collector.stop()
  assert.equal(hooks.count('midi-qol.RollComplete'), 0)
})

test('player and second-GM observations reach one writer; public summaries omit enemy attacks and abilities', async t => {
  const { world, gm, complete, workflow, enemy, storage, channel } = await setup(t)
  const reporters = []
  for (const id of ['player', 'gm-b']) {
    const client = world.client(id)
    client.combat = gm.combat
    const clientStorage = new CampaignStatsStorageService({ getGame: () => client })
    const reporter = new CollectionChannel({ getGame: () => client, getHooks: () => world.hooks, storage: clientStorage })
    await reporter.start()
    const hooks = createHooks()
    const collector = registerMidiWorkflowCollector(reporter, { getGame: () => client, hooks, getMidiSettings: () => ({ autoCheckHit: 'all' }) })
    t.after(() => { collector.stop(); reporter.stop() })
    await hooks.trigger('midi-qol.RollComplete', workflow)
    reporters.push(reporter)
    assert.equal(clientStorage.ready, false)
  }
  await world.socket.flush()
  await complete()
  await complete({ itemCardUuid: 'ChatMessage.secret', actor: enemy.actor, token: enemy,
    item: { uuid: 'Actor.goblin.Item.secret', name: 'Secret ability', type: 'weapon' } })
  assert.equal(storage.getStatus().eventCount, 4)
  assert.equal(await reporters[0].getPartyDamageSummary(), null)
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const pending = reporters[0].getPartyDamageSummary()
  await world.socket.flush()
  const summary = await pending
  assert.equal(summary.attacks, 1)
  assert.equal(summary.itemUses, 1)
  assert.equal(summary.actors.length, 1)
  assert.equal(summary.items.length, 1)
  assert.equal(JSON.stringify(summary).includes('secret'), false)
  assert.equal(JSON.stringify(summary).includes('goblin'), false)
  assert.deepEqual(summary, await channel.getPartyDamageSummary())
})

test('large target sets are submitted in bounded batches without multiplying rolls or uses', async t => {
  const { complete, storage, channel } = await setup(t)
  const targets = new Set(Array.from({ length: 105 }, (_, index) => token(`enemy${index}`)))
  await complete({ targets, hitTargets: targets })
  assert.equal(storage.getStatus().eventCount, 106)
  const summary = await channel.getPartyDamageSummary()
  assert.equal(summary.attacks, 1)
  assert.equal(summary.itemUses, 1)
  assert.equal(summary.hits, 105)
})
