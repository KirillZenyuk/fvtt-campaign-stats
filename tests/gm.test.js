import test from 'node:test'
import assert from 'node:assert/strict'
import { CollectionChannel } from '../scripts/collection/collection-channel.js'
import { CampaignStatsStorageService } from '../scripts/storage/storage-service.js'
import { summarizeGmStats } from '../scripts/aggregation/gm-summary.js'
import { COLLECTION, SETTINGS } from '../scripts/constants.js'
import { createPack, createWorld, rawEvent } from './helpers/foundry.js'

const hero = { actorUuid: 'Actor.hero', name: 'Hero', group: 'party', side: 'ally' }
const ally = { actorUuid: 'Actor.ally', name: 'Ally', group: 'party', side: 'ally' }
const enemy = { actorUuid: 'Actor.enemy', name: 'Enemy', group: 'other', side: 'enemy' }
const friend = { actorUuid: 'Actor.friend', name: 'Friendly NPC', group: 'other', side: 'ally' }
const item = (uuid, name = uuid) => ({ uuid, name, type: 'spell' })
const event = (workflowId, source, target, amount, changes = {}) => rawEvent({ workflowId, source, target,
  item: source ? item(`${source.actorUuid}.Item.ability`) : null, data: { amount }, ...changes })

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

test('GM sides follow disposition while party, friendly NPCs, summons, and unattributed changes stay separate', async t => {
  const { gm } = await setup(t)
  const charmed = { ...ally, side: 'enemy' }
  const summon = { actorUuid: 'Actor.summon', name: 'Summon', group: 'summon', side: 'ally', summonerActorUuid: hero.actorUuid }
  await gm.channel.submitEvents([
    event('enemy', enemy, hero, 12), event('friend', friend, enemy, 5), event('hero', hero, enemy, 8),
    event('neutral', { ...enemy, side: 'neutral' }, hero, 3), event('unknown', { ...enemy, side: 'unknown' }, hero, 2),
    event('unattributed', null, hero, 1), event('summon', summon, enemy, 4), event('charmed', charmed, hero, 6),
    event('friendHeal', friend, hero, 7, { type: 'healing' }), event('selfHeal', hero, hero, 2, { type: 'healing' }),
    event('enemyHeal', enemy, enemy, 3, { type: 'healing' }),
  ])
  const { summary } = await gm.channel.getGmSummary()
  const side = id => summary.sides.find(row => row.id === id)
  const group = id => summary.groups.find(row => row.id === id)
  assert.equal(side('enemy').damageDealt, 18)
  assert.equal(side('enemy').damageTaken, 17)
  assert.equal(side('ally').damageDealt, 17)
  assert.equal(side('neutral').damageDealt, 3)
  assert.equal(side('unknown').damageDealt, 3)
  assert.equal(group('party').damageDealt, 14)
  assert.equal(group('summon').damageDealt, 4)
  assert.equal(group('other').damageDealt, 22)
  assert.equal(group('unattributed').damageDealt, 1)
  assert.equal(summary.partyDamageTaken, 24)
  assert.equal(summary.partyHealingReceived, 9)
  assert.equal(summary.partyOnPartyDamage, 6)
  assert.equal(summary.partyHealingApplications, 2)
  assert.equal(summary.victims.length, 1)
  assert.equal(summary.partyDamagePerObservedRound, null)
  const records = await gm.storage.readEvents()
  assert.deepEqual(summarizeGmStats([...records, ...records]), summary)
})

test('hostile ability ranking prioritizes party damage, keeps equal names distinct, and counts one AoE use', async t => {
  const { gm } = await setup(t)
  const cone = item('Item.cone', 'Flame')
  const blast = item('Item.blast', 'Flame')
  await gm.channel.submitEvents([
    event('cone', enemy, null, null, { type: 'itemUse', data: {}, item: cone }),
    event('cone', enemy, hero, 7, { item: cone }), event('cone', enemy, ally, 9, { item: cone }),
    event('cone', enemy, enemy, 40, { item: cone }),
    event('blast', enemy, null, null, { type: 'itemUse', data: {}, item: blast }), event('blast', enemy, hero, 20, { item: blast }),
    event('noItem', enemy, hero, 3, { item: null }),
    event('healing', enemy, hero, 9, { type: 'healing', item: item('Item.healing') }),
  ])
  const { summary } = await gm.channel.getGmSummary()
  assert.deepEqual(summary.abilities.map(row => row.itemUuid), ['Item.blast', 'Item.cone'])
  const second = summary.abilities[1]
  assert.equal(second.uses, 1)
  assert.equal(second.damageDealt, 56)
  assert.equal(second.partyDamage, 16)
  assert.equal(second.damageApplications, 3)
  assert.equal(summary.partyDamageTaken, 39)
  assert.equal(summary.partyHealingReceived, 9)
  assert.equal(summary.victims[0].actorUuid, hero.actorUuid)
  assert.equal(summary.victims[0].damageApplications, 3)
})

test('private scope selection includes NPC-only combats and handles cross-scope Undo and out-of-combat activity', async t => {
  const { gm } = await setup(t)
  const combat = uuid => ({ uuid, name: uuid, round: 1, turn: 0 })
  const applicationId = 'a'.repeat(64)
  const original = event('undo', enemy, hero, 5, { combat: combat('Combat.first'), data: { amount: 5, applicationId } })
  await gm.channel.submitEvents([
    original, event('npcOnly', friend, enemy, 11, { combat: combat('Combat.npc') }),
    event('other', enemy, hero, 8, { combat: combat('Combat.other') }), event('outside', enemy, hero, 3, { combat: null }),
    { type: 'combatRound', occurrenceId: 'round2', combat: { ...combat('Combat.first'), round: 2 } },
  ])
  await gm.channel.submitEvents([{ ...original, combat: null, occurrenceId: 'reverse', data: { amount: 0, applicationId, isUndo: true } }])
  const first = await gm.channel.getGmSummary('Combat.first')
  assert.equal(first.combats.length, 3)
  assert.equal(first.combat.roundsObserved, 2)
  assert.equal(first.summary.partyDamageTaken, 0)
  assert.equal(first.summary.partyDamagePerObservedRound, 0)
  assert.deepEqual(first.summary.abilities, [])
  assert.equal((await gm.channel.getGmSummary('Combat.npc')).summary.sides.find(row => row.id === 'ally').damageDealt, 11)
  assert.equal((await gm.channel.getGmSummary('Combat.other')).summary.partyDamagePerObservedRound, 8)
  const fallback = await gm.channel.getGmSummary('Combat.missing')
  assert.equal(fallback.combat, null)
  assert.equal(fallback.summary.partyDamageTaken, 11)
  for (const value of ['', {}, 'x'.repeat(513)]) await assert.rejects(gm.channel.getGmSummary(value), /Invalid combat UUID/)
})

test('party harm ranks application frequency, combines unlinked copies, and counts self-targeting once', async t => {
  const { gm } = await setup(t)
  const copy = id => ({ ...hero, actorUuid: `Scene.test.Token.${id}.Actor.hero`, baseActorUuid: hero.actorUuid, tokenUuid: `Scene.test.Token.${id}` })
  const summon = { actorUuid: 'Actor.summon', group: 'summon', side: 'ally', summonerActorUuid: hero.actorUuid }
  await gm.channel.submitEvents([
    event('copyA', enemy, copy('a'), 1), event('copyB', enemy, copy('b'), 1), event('ally', enemy, ally, 10),
    event('selfDamage', hero, hero, 3), event('summon', summon, hero, 4), event('selfHealing', hero, hero, 2, { type: 'healing' }),
  ])
  const { summary } = await gm.channel.getGmSummary()
  assert.equal(summary.victims.length, 2)
  assert.equal(summary.victims[0].actorUuid, hero.actorUuid)
  assert.equal(summary.victims[0].damageTaken, 9)
  assert.equal(summary.victims[0].damageApplications, 4)
  assert.equal(summary.victims[0].healingApplications, 1)
  assert.equal(summary.partyDamageApplications, 5)
  assert.equal(summary.partyHealingApplications, 1)
  assert.equal(summary.partyOnPartyDamage, 3)
  assert.equal(summary.groups.find(row => row.id === 'summon').damageDealt, 4)
  assert.equal(summary.groups.find(row => row.id === 'party').damageDealt, 3)
})

test('GM summaries stay local; players, second GMs, forged requests, and public scopes cannot retrieve private details', async t => {
  const { gm, world, clients, calls } = await setup(t)
  const packets = []
  world.socket.on(COLLECTION.SOCKET, packet => packets.push(packet))
  await gm.channel.submitEvents([
    event('secret', enemy, hero, 10, { item: item('Item.secret', 'Secret ability') }),
    event('hidden', enemy, enemy, 20, { item: item('Item.secret', 'Secret ability'), combat: { uuid: 'Combat.hidden', name: 'Hidden encounter' } }),
  ])
  world.values.set(SETTINGS.ALLOW_PLAYER_VIEW, true)
  const privateData = await gm.channel.getGmSummary()
  assert.equal(privateData.summary.abilities[0].name, 'Secret ability')
  const reads = calls.loads.length
  await assert.rejects(clients.player.channel.getGmSummary(), /active GM/)
  await assert.rejects(clients['gm-b'].channel.getGmSummary(), /active GM/)
  assert.equal(calls.loads.length, reads)
  const privateEntry = t.mock.method(gm.channel, 'getGmSummary', async () => { throw new Error('Socket reached private entry point') })
  for (const senderId of ['player', 'gm-b']) world.socket.emit(COLLECTION.SOCKET, {
    type: 'partyDamageRequest', scope: 'gm', protocolVersion: 1, senderId, targetGMId: 'gm-a', requestId: `fake-${senderId}`,
  })
  await world.socket.flush()
  assert.equal(privateEntry.mock.callCount(), 0)
  assert.equal(packets.some(packet => packet.type === 'partyDamageSummary' && packet.requestId.startsWith('fake-')), false)
  const pending = [clients.player.channel.getPartyDamageSummary(), clients.player.channel.getCombatSummary(), clients.player.channel.getActorSummary()]
  await world.socket.flush()
  for (const summary of await Promise.all(pending)) {
    assert.equal(JSON.stringify(summary).includes('Secret ability'), false)
    assert.equal(JSON.stringify(summary).includes('Hidden encounter'), false)
    assert.equal(JSON.stringify(summary).includes('Actor.enemy'), false)
  }
  assert.equal(JSON.stringify(packets).includes('Secret ability'), false)
  assert.equal(JSON.stringify(packets).includes('Hidden encounter'), false)
})

test('private cache detaches callers, refreshes after writes, and clears without reusing public data', async t => {
  const { gm, calls } = await setup(t)
  await gm.channel.submitEvents([event('first', enemy, hero, 7)])
  const data = await gm.channel.getGmSummary()
  const reads = calls.loads.length
  data.summary.abilities[0].damageDealt = 999
  assert.equal((await gm.channel.getGmSummary('Combat.battle')).summary.abilities[0].damageDealt, 7)
  assert.equal(calls.loads.length, reads)
  await gm.channel.submitEvents([event('second', enemy, hero, 2)])
  assert.equal((await gm.channel.getGmSummary()).summary.partyDamageTaken, 9)
  await gm.storage.clearEvents()
  gm.channel.notifyStatus()
  const empty = await gm.channel.getGmSummary('Combat.battle')
  assert.deepEqual(empty.combats, [])
  assert.equal(empty.combat, null)
  assert.equal(empty.summary.partyDamageTaken, 0)
  assert.deepEqual(empty.summary.abilities, [])
})

test('losing GM authority during a private read rejects the result; the new writer can reopen it', async t => {
  const { gm, world, clients, beforeLoad } = await setup(t)
  await gm.channel.submitEvents([event('first', enemy, hero, 7)])
  beforeLoad(() => world.setWriter('gm-b'))
  await assert.rejects(gm.channel.getGmSummary(), /active GM/)
  beforeLoad(null)
  await world.hooks.trigger('userConnected', world.users.get('gm-a'), false)
  assert.equal((await clients['gm-b'].channel.getGmSummary()).summary.partyDamageTaken, 7)
  await assert.rejects(gm.channel.getGmSummary(), /active GM/)
})

test('a failed private read can retry without poisoning subsequent GM summaries', async t => {
  const { gm, beforeLoad } = await setup(t)
  await gm.channel.submitEvents([event('first', enemy, hero, 7)])
  beforeLoad(() => { throw new Error('Simulated private read failure') })
  await assert.rejects(gm.channel.getGmSummary(), /Simulated private read/)
  beforeLoad(null)
  assert.equal((await gm.channel.getGmSummary()).summary.partyDamageTaken, 7)
})
