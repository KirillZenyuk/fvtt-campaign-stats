import test from 'node:test'
import assert from 'node:assert/strict'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { SETTINGS } from '../scripts/constants.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'

const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party' }
const ally = { actorUuid: 'Actor.ally', name: 'Ally', group: 'party' }
const enemy = { actorUuid: 'Actor.goblin', name: 'Goblin', group: 'other' }
const wolf = { actorUuid: 'Actor.wolf', name: 'Wolf', group: 'summon', side: 'ally', summonerActorUuid: hero.actorUuid }
const bite = { uuid: 'Actor.wolf.Item.bite', name: 'Bite', type: 'weapon' }
const event = (workflowId, source, target, amount, overrides = {}) => rawEvent({
  workflowId, source, target, data: { amount }, ...overrides,
})

async function setup(t) {
  const memory = createPack()
  const world = createWorld({ pack: memory.pack })
  const clients = {}
  for (const id of ['gm-a', 'gm-b', 'player']) {
    const game = world.client(id)
    const storage = new CampaignStatsStorageService({ getGame: () => game })
    const channel = new CollectionChannel({ getGame: () => game, getHooks: () => world.hooks, storage })
    await channel.start()
    clients[id] = { game, storage, channel }
    t.after(() => channel.stop())
  }
  return { ...memory, world, clients, gm: clients['gm-a'] }
}

test('Actor totals preserve direction for party interactions and count self healing once per application', async t => {
  const { gm } = await setup(t)
  const allyItem = { uuid: 'Actor.ally.Item.blade', name: 'Ally blade', type: 'weapon' }
  await gm.channel.submitEvents([
    event('out', hero, enemy, 9), event('friendly', ally, hero, 4), event('incoming', enemy, hero, 6), event('toAlly', hero, ally, 3),
    event('healAlly', hero, ally, 7, { type: 'healing' }), event('healFromAlly', ally, hero, 5, { type: 'healing' }),
    event('self', hero, hero, 2, { type: 'healing' }), event('enemyHeal', enemy, hero, 3, { type: 'healing' }),
    event('attack', hero, enemy, null, { type: 'attack', data: { hit: true, isCritical: true } }),
    event('attack', hero, enemy, null, { type: 'itemUse', data: {} }),
    event('allyAttack', ally, hero, null, { type: 'attack', data: { hit: true }, item: allyItem }),
    event('allyAttack', ally, hero, null, { type: 'itemUse', data: {}, item: allyItem }),
  ])
  const { actor } = await gm.channel.getActorSummary(hero.actorUuid)
  const totals = actor.summary
  assert.equal(totals.damageDealt, 12)
  assert.equal(totals.damageTaken, 10)
  assert.equal(totals.healingDone, 9)
  assert.equal(totals.healingReceived, 10)
  assert.equal(totals.eventCount, 4)
  assert.equal(totals.healingEventCount, 4)
  assert.equal(totals.attacks, 1)
  assert.equal(totals.criticals, 1)
  assert.equal(totals.hitRateLabel, '100.0%')
  assert.equal(totals.itemUses, 1)
  assert.deepEqual(totals.actors.map(actor => actor.actorUuid), [hero.actorUuid])
  assert.deepEqual(totals.items.map(item => item.itemUuid), ['Actor.hero.Item.sword'])
  assert.equal(totals.favoriteAttack.name, 'Sword')
  assert.equal(JSON.stringify(actor).includes('Ally blade'), false)
  assert.equal(JSON.stringify(actor).includes('goblin'), false)
  const global = await gm.channel.getPartyDamageSummary()
  assert.equal(global.damageDealt, 16)
  assert.equal(global.damageTaken, 13)
  assert.equal(global.actors.length, 2)
})

test('unlinked copies share a base character profile; identical names, NPCs, summons, and duplicate reports remain distinct', async t => {
  const { gm } = await setup(t)
  const copy = (id, name) => ({ ...hero, actorUuid: `Scene.test.Token.${id}.Actor.hero`, baseActorUuid: hero.actorUuid,
    tokenUuid: `Scene.test.Token.${id}`, name })
  const reports = [
    event('copyA', copy('a', 'Old name'), enemy, 5),
    event('copyB', copy('b', 'New name'), enemy, 7, { timestamp: '2026-11-13T12:00:00Z' }),
    event('sameName', { ...ally, name: 'New name' }, enemy, 2),
    event('ownedNpc', { ...enemy, side: 'ally', playerIds: ['player'] }, enemy, 10),
    event('summon', { actorUuid: 'Actor.summon', group: 'summon', summonerActorUuid: hero.actorUuid }, enemy, 10),
  ]
  await gm.channel.submitEvents(reports)
  await gm.channel.submitEvents(reports)
  const result = await gm.channel.getActorSummary(hero.actorUuid)
  assert.equal(gm.storage.getStatus().eventCount, 5)
  assert.equal(result.actors.length, 2)
  assert.equal(result.actor.name, 'New name')
  assert.equal(result.actor.summary.actors[0].name, 'New name')
  assert.equal(result.actor.summary.damageDealt, 12)
  assert.equal((await gm.channel.getActorSummary(ally.actorUuid)).actor.summary.damageDealt, 2)
  assert.equal(result.actor.actorUuid, hero.actorUuid)
  assert.equal(JSON.stringify(result).includes('Actor.summon'), false)
  assert.equal(JSON.stringify(result).includes('goblin'), false)
})

test('Actor combat history contains own scoped totals and retains fully undone participation', async t => {
  const { gm } = await setup(t)
  const combat = (id, name) => ({ uuid: `Combat.${id}`, name, round: 1, turn: 0 })
  const first = combat('first', 'First battle')
  const second = combat('second', 'Second battle')
  const undone = combat('undone', 'Undone battle')
  const applicationId = 'a'.repeat(64)
  const original = event('undoMe', hero, enemy, 7, { combat: undone, data: { amount: 7, applicationId } })
  await gm.channel.submitEvents([
    event('first', hero, enemy, 10, { combat: first }), event('second', hero, enemy, 4, { combat: second }),
    event('allySecond', ally, enemy, 7, { combat: second }), event('outside', hero, enemy, 2, { combat: null }),
    event('secondHeal', enemy, hero, 3, { type: 'healing', combat: second }), original,
    event('bless', hero, null, null, { type: 'itemUse', combat: null, data: {}, item: { uuid: 'Item.bless', name: 'Bless', type: 'spell' } }),
  ])
  await gm.channel.submitEvents([{ ...original, combat: null, occurrenceId: 'undo', data: { amount: 0, applicationId, isUndo: true } }])
  const { actor } = await gm.channel.getActorSummary(hero.actorUuid)
  assert.equal(actor.summary.damageDealt, 16)
  assert.equal(actor.summary.healingReceived, 3)
  assert.equal(actor.summary.spellUses, 1)
  assert.equal(actor.summary.favoriteSpell.name, 'Bless')
  assert.equal(actor.combats.length, 3)
  assert.equal(actor.combats.find(row => row.uuid === second.uuid).damageDealt, 4)
  assert.equal(actor.combats.find(row => row.uuid === second.uuid).healingReceived, 3)
  assert.equal(actor.combats.find(row => row.uuid === undone.uuid).damageDealt, 0)
  assert.equal(actor.combats.some(row => !row.uuid), false)
})

test('fully undone profiles stay selectable, clearing removes them, and invalid selections are rejected', async t => {
  const { gm } = await setup(t)
  const applicationId = 'b'.repeat(64)
  const original = event('application', hero, enemy, 7, { data: { amount: 7, applicationId } })
  await gm.channel.submitEvents([original])
  await gm.channel.submitEvents([{ ...original, occurrenceId: 'undo', data: { amount: 0, applicationId, isUndo: true } }])
  const result = await gm.channel.getActorSummary('Actor.missing')
  assert.equal(result.actor.actorUuid, hero.actorUuid)
  assert.equal(result.actor.summary.damageDealt, 0)
  assert.equal(result.actor.combats.length, 1)
  assert.equal(result.actors.length, 1)
  await gm.storage.clearEvents()
  gm.channel.notifyStatus()
  assert.deepEqual(await gm.channel.getActorSummary(hero.actorUuid), { actors: [], actor: null })
  for (const value of ['', {}, 12, 'x'.repeat(513)]) await assert.rejects(gm.channel.getActorSummary(value), /Invalid actor UUID/)
})

test('Global, Combat, and Actor share cached reads, return detached copies, and refresh after writes and GM handoff', async t => {
  const { gm, calls, world, clients } = await setup(t)
  await gm.channel.submitEvents([event('first', hero, enemy, 7)])
  const result = await gm.channel.getActorSummary(hero.actorUuid)
  const reads = calls.loads.length
  result.actor.summary.damageDealt = 999
  result.actors[0].name = 'Changed by caller'
  await gm.channel.getPartyDamageSummary()
  await gm.channel.getCombatSummary()
  assert.equal((await gm.channel.getActorSummary(hero.actorUuid)).actor.summary.damageDealt, 7)
  assert.equal(calls.loads.length, reads)
  await gm.channel.submitEvents([event('second', hero, enemy, 2)])
  assert.equal((await gm.channel.getActorSummary(hero.actorUuid)).actor.summary.damageDealt, 9)
  world.setWriter('gm-b')
  await world.hooks.trigger('userConnected', world.users.get('gm-a'), false)
  assert.equal((await clients['gm-b'].channel.getActorSummary(hero.actorUuid)).actor.summary.damageDealt, 9)
  assert.equal(await gm.channel.getActorSummary(), null)
})

test('players can select any recorded party character, without receiving NPC profiles, abilities, or raw events', async t => {
  const { gm, world, clients } = await setup(t)
  await gm.channel.submitEvents([
    event('hero', hero, enemy, 7), event('ally', ally, enemy, 2),
    event('secret', enemy, hero, 4, { item: { uuid: 'Item.secret', name: 'Secret ability' } }),
  ])
  assert.equal(await clients.player.channel.getActorSummary(), null)
  assert.equal(await clients['gm-b'].channel.getActorSummary(), null)
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const pending = [clients.player.channel.getActorSummary(ally.actorUuid), clients['gm-b'].channel.getActorSummary(hero.actorUuid)]
  await world.socket.flush()
  const [player, secondGm] = await Promise.all(pending)
  assert.equal(player.actor.actorUuid, ally.actorUuid)
  assert.equal(player.actor.summary.damageDealt, 2)
  assert.equal(player.actors.length, 2)
  assert.equal(secondGm.actor.summary.damageTaken, 4)
  for (const summary of [player, secondGm]) {
    assert.equal(JSON.stringify(summary).includes('goblin'), false)
    assert.equal(JSON.stringify(summary).includes('secret'), false)
    assert.equal(JSON.stringify(summary).includes('workflowId'), false)
  }
  world.setWriter(null)
  assert.equal(await clients.player.channel.getActorSummary(), null)
})

test('incoming attacks and historical ownership changes do not become outgoing rolls or NPC character profiles', async t => {
  const { gm } = await setup(t)
  await gm.channel.submitEvents([
    event('incomingAttack', enemy, hero, null, { type: 'attack', data: { hit: true, isCritical: true }, item: { uuid: 'Item.secret', name: 'Secret ability' } }),
    event('notPartyNow', { ...hero, group: 'other' }, enemy, 10, { timestamp: '2026-11-13T12:00:00Z' }),
  ])
  const { actor, actors } = await gm.channel.getActorSummary(hero.actorUuid)
  assert.equal(actors.length, 1)
  assert.equal(actor.summary.attacks, 0)
  assert.equal(actor.summary.criticals, 0)
  assert.equal(actor.summary.damageDealt, 0)
  assert.equal(actor.summary.hitRateLabel, '—')
  assert.deepEqual(actor.summary.items, [])
  assert.equal(actor.combats.length, 1)
  assert.equal(JSON.stringify(actor).includes('secret'), false)
})

test('personal summon and combined summaries preserve direction, union application counts, and item measurements', async t => {
  const { gm, world } = await setup(t)
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 1)
  const summon = (id, target, amount, overrides = {}) => event(id, wolf, target, amount, { item: bite, ...overrides })
  await gm.channel.submitEvents([
    event('own', hero, null, null, { type: 'itemUse', data: {} }), event('own', hero, enemy, 7),
    summon('wolf', null, null, { type: 'itemUse', data: {} }),
    summon('wolf', enemy, null, { type: 'attack', data: { hit: true, isCritical: true } }),
    summon('wolf', { ...enemy, actorUuid: 'Actor.second' }, null, { type: 'attack', data: { hit: false, isCritical: true } }),
    summon('wolf', enemy, 10, { data: { amount: 10, nonCriticalMax: 12 } }),
    summon('wolf', hero, 2, { data: { amount: 2, nonCriticalMax: 12 } }),
    event('hurtWolf', enemy, wolf, 4, { item: { uuid: 'Item.secret', name: 'Secret ability' } }),
    event('healWolf', hero, wolf, 3, { type: 'healing' }),
    summon('healOwner', hero, 2, { type: 'healing' }), summon('healSelf', wolf, 1, { type: 'healing' }),
  ])
  const { actor, actors } = await gm.channel.getActorSummary(hero.actorUuid)
  const direct = actor.summary, summons = actor.summonSummary, combined = actor.combinedSummary
  assert.deepEqual([direct.damageDealt, direct.damageTaken, direct.healingDone, direct.healingReceived], [7, 2, 3, 2])
  assert.deepEqual([summons.damageDealt, summons.damageTaken, summons.healingDone, summons.healingReceived], [12, 4, 3, 4])
  assert.deepEqual([combined.damageDealt, combined.damageTaken, combined.healingDone, combined.healingReceived], [19, 6, 6, 6])
  assert.deepEqual([direct.eventCount, summons.eventCount, combined.eventCount], [2, 3, 4])
  assert.deepEqual([direct.healingEventCount, summons.healingEventCount, combined.healingEventCount], [2, 3, 3])
  assert.deepEqual([summons.attacks, summons.hits, summons.misses, summons.criticals, summons.itemUses], [1, 1, 1, 1, 1])
  assert.equal(combined.itemUses, 2)
  assert.equal(summons.items[0].averageDamagePerUse, 12)
  assert.equal(summons.items[0].efficiency, 0.5)
  assert.equal(summons.items[0].efficiencyEligible, true)
  assert.equal(summons.items[0].actorName, 'Hero')
  assert.equal(combined.items.length, 2)
  assert.equal(JSON.stringify(actor).includes('Secret ability'), false)
  assert.equal(JSON.stringify(actor).includes('goblin'), false)
  assert.deepEqual(Object.keys(actors[0]).sort(), ['actorUuid', 'firstEventAt', 'lastEventAt', 'name'])
  assert.equal((await gm.channel.getPartyDamageSummary()).damageDealt, 7)
  combined.damageDealt = 999
  assert.equal((await gm.channel.getActorSummary()).actor.combinedSummary.damageDealt, 19)
})

test('saved summoner aliases follow base characters and per-event owners without name or recursive inference', async t => {
  const { gm } = await setup(t)
  const copy = { ...hero, actorUuid: 'Scene.test.Token.hero.Actor.hero', baseActorUuid: hero.actorUuid, name: 'Twin' }
  await gm.channel.submitEvents([
    event('copy', copy, null, null, { type: 'itemUse', data: {}, combat: null }),
    event('ally', { ...ally, name: 'Twin' }, null, null, { type: 'itemUse', data: {}, combat: null }),
    event('wolfHero', { ...wolf, summonerActorUuid: copy.actorUuid }, enemy, 5, { item: bite }),
    event('wolfAlly', { ...wolf, summonerActorUuid: ally.actorUuid }, enemy, 7, { item: bite, timestamp: '2026-11-13T12:00:00Z' }),
    event('friendlyNpc', { ...wolf, group: 'other' }, enemy, 100),
    event('enemySummon', { ...wolf, summonerActorUuid: enemy.actorUuid }, enemy, 200),
    event('nested', { ...wolf, summonerActorUuid: wolf.actorUuid }, enemy, 300),
  ])
  const own = await gm.channel.getActorSummary(hero.actorUuid)
  assert.equal(own.actors.length, 2)
  assert.equal(own.actor.name, 'Twin')
  assert.equal(own.actor.summonSummary.damageDealt, 5)
  assert.equal(own.actor.summary.damageDealt, 0)
  assert.equal((await gm.channel.getActorSummary(ally.actorUuid)).actor.summonSummary.damageDealt, 7)
})

test('summon-only encounters survive cross-scope Undo and are visible to permitted socket viewers', async t => {
  const { gm, clients, world } = await setup(t)
  const combat = { uuid: 'Combat.summons', name: 'Summon encounter', round: 1, turn: 0 }
  const applicationId = 'c'.repeat(64)
  const original = event('wolf', wolf, enemy, 20, { item: bite, combat, data: { amount: 20, applicationId } })
  await gm.channel.submitEvents([event('owner', hero, null, null, { type: 'itemUse', data: {}, combat: null }), original])
  await gm.channel.submitEvents([{ ...original, combat: null, occurrenceId: 'undo', data: { amount: 0, applicationId, isUndo: true } }])
  let actor = (await gm.channel.getActorSummary()).actor
  assert.equal(actor.combinedSummary.damageDealt, 0)
  assert.equal(actor.combats[0].summonTotals.damageDealt, 0)
  assert.equal(actor.combats[0].uuid, combat.uuid)
  await gm.channel.submitEvents([{ ...original, occurrenceId: 'reapply', data: { amount: 6, applicationId } }])
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const pending = [clients.player.channel.getActorSummary(hero.actorUuid), clients.player.channel.getCombatSummary(combat.uuid)]
  await world.socket.flush()
  const [personal, encounter] = await Promise.all(pending)
  actor = personal.actor
  assert.equal(actor.summonSummary.damageDealt, 6)
  assert.equal(actor.combinedSummary.damageDealt, 6)
  assert.equal(actor.combats[0].damageDealt, 0)
  assert.equal(actor.combats[0].combinedTotals.damageDealt, 6)
  assert.equal(encounter.combat.uuid, combat.uuid)
  assert.equal(encounter.combat.summary.damageDealt, 0)
  assert.equal(JSON.stringify(personal).includes('goblin'), false)
  assert.equal(JSON.stringify(personal).includes('workflowId'), false)
  const gmSummary = (await gm.channel.getGmSummary()).summary
  assert.equal(gmSummary.groups.find(row => row.id === 'summon').damageDealt, 6)
  world.setWriter('gm-b')
  await world.hooks.trigger('userConnected', world.users.get('gm-a'), false)
  assert.equal((await clients['gm-b'].channel.getActorSummary()).actor.combinedSummary.damageDealt, 6)
})

test('summons cannot create party profiles without saved party evidence; later evidence refreshes existing history', async t => {
  const { gm, clients, world } = await setup(t)
  await gm.channel.submitEvents([event('unproven', wolf, enemy, 9, { item: bite })])
  assert.deepEqual(await gm.channel.getActorSummary(), { actors: [], actor: null })
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const hidden = clients.player.channel.getCombatSummary()
  await world.socket.flush()
  assert.deepEqual(await hidden, { combats: [], combat: null })
  await gm.channel.submitEvents([event('partyEvidence', hero, null, null, { type: 'itemUse', data: {}, combat: null,
    timestamp: '2026-11-23T12:00:00Z' })])
  const { actor } = await gm.channel.getActorSummary()
  assert.equal(actor.actorUuid, hero.actorUuid)
  assert.equal(actor.summonSummary.damageDealt, 9)
  assert.equal(actor.firstEventAt, '2026-11-12T12:00:00.000Z')
  assert.equal(actor.lastEventAt, '2026-11-23T12:00:00.000Z')
})

test('combined efficiency keeps source identities when several summons share an item and workflow', async t => {
  const { gm, world } = await setup(t)
  world.values.set(SETTINGS.MINIMUM_USES_FOR_EFFICIENCY, 3)
  const shared = { uuid: 'Item.shared', name: 'Shared attack', type: 'weapon' }
  const sources = [hero, wolf, { ...wolf, actorUuid: 'Actor.wolf2' }]
  const reports = sources.flatMap(source => [
    event('shared', source, null, null, { type: 'itemUse', item: shared, data: {} }),
    event('shared', source, enemy, null, { type: 'attack', item: shared, data: { hit: true } }),
    event('shared', source, enemy, 4, { item: shared, data: { amount: 4, nonCriticalMax: 8 } }),
    event('shared', source, { ...enemy, actorUuid: 'Actor.second' }, 2, { item: shared, data: { amount: 2, nonCriticalMax: 8 } }),
  ])
  await gm.channel.submitEvents(reports)
  await gm.channel.submitEvents(reports)
  const { actor } = await gm.channel.getActorSummary()
  assert.deepEqual([actor.summary.attacks, actor.summonSummary.attacks, actor.combinedSummary.attacks], [1, 2, 3])
  assert.deepEqual([actor.summary.itemUses, actor.summonSummary.itemUses, actor.combinedSummary.itemUses], [1, 2, 3])
  assert.equal(actor.summonSummary.items[0].efficiencyUses, 2)
  assert.equal(actor.summonSummary.items[0].efficiencyEligible, false)
  assert.equal(actor.combinedSummary.items[0].efficiencyUses, 3)
  assert.equal(actor.combinedSummary.items[0].efficiencyEligible, true)
  assert.equal(actor.combinedSummary.items[0].averageDamagePerUse, 6)
})

test('ambiguous synthetic summoner aliases are excluded instead of crediting the wrong character', async t => {
  const { gm } = await setup(t)
  const alias = 'Scene.test.Token.reused.Actor.character'
  await gm.channel.submitEvents([
    event('oldAlias', { ...hero, actorUuid: alias, baseActorUuid: hero.actorUuid }, null, null, { type: 'itemUse', data: {} }),
    event('newAlias', { ...ally, actorUuid: alias, baseActorUuid: ally.actorUuid }, null, null, { type: 'itemUse', data: {} }),
    event('uncertain', { ...wolf, summonerActorUuid: alias }, enemy, 99, { item: bite }),
    event('certain', wolf, enemy, 4, { item: bite }),
  ])
  assert.equal((await gm.channel.getActorSummary(hero.actorUuid)).actor.summonSummary.damageDealt, 4)
  assert.equal((await gm.channel.getActorSummary(ally.actorUuid)).actor.summonSummary.damageDealt, 0)
})
