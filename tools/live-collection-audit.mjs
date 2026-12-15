// Run explicitly in the test world's GM console. No hooks/events are synthesized.
const MODULE = 'fvtt-campaign-stats'
const clone = value => foundry.utils.deepClone(value)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function initialize(previous = globalThis.csAudit) {
  if (game.world.id !== 'test') throw new Error('Use this audit in the local test world')
  if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) throw new Error('An active GM client is required')
  if (previous?.fixtures) return previous
  const api = game.modules.get(MODULE)?.api
  if (!api) throw new Error('Campaign Stats is not ready')
  const source = game.actors.getName('Akra')
  const weaponOwner = game.actors.getName('Randal')
  if (!source || !weaponOwner) throw new Error('Expected test-world source actors Akra and Randal')
  const originalWeapon = weaponOwner.items.find(item => item.type === 'weapon'
    && Array.from(item.system.activities ?? []).some(activity => activity.type === 'attack'))
  if (!originalWeapon) throw new Error('Randal has no native attack weapon')
  const audit = previous ?? { api, baseline: await api.storage.readEvents(), startedAt: new Date().toISOString(), cases: [] }
  audit.api = api
  audit.label = `CS Audit ${new Date().toISOString().replace(/[:.]/g, '-')}`
  audit.original = { sceneId: canvas.scene?.id, combatId: game.combat?.id,
    selected: canvas.tokens.controlled.map(token => token.id), targets: Array.from(game.user.targets, token => token.id),
    collectionEnabled: game.settings.get(MODULE, 'enabled'), midiCollection: game.settings.get(MODULE, 'collectFromMidiQol') }
  const character = source.toObject()
  delete character._id
  character.name = `${audit.label} Hero`
  character.flags = {}
  character.effects = []
  const hero = await Actor.create(character)
  const makeNpc = (suffix, hp = 100, ac = 12) => Actor.create({ name: `${audit.label} ${suffix}`, type: 'npc',
    system: { attributes: { hp: { value: hp, max: hp, temp: 0 }, ac: { calc: 'flat', flat: ac } },
      abilities: { str: { value: 10 }, dex: { value: 10 }, con: { value: 10 }, int: { value: 10 }, wis: { value: 10 }, cha: { value: 10 } } } })
  const first = await makeNpc('Target A'), second = await makeNpc('Target B')
  const scene = await Scene.create({ name: audit.label, width: 2000, height: 1600,
    grid: { type: 1, size: 100, distance: 5, units: 'ft' }, tokenVision: false, globalLight: true })
  const actors = [hero, first, second]
  const tokenData = await Promise.all(actors.map(async (actor, index) => {
    const token = (await actor.getTokenDocument()).toObject()
    return { ...token, name: actor.name, x: 500 + (index === 1 ? 100 : 0), y: 500 + (index === 2 ? 100 : 0),
      actorId: actor.id, actorLink: true, disposition: index === 0 ? 1 : -1 }
  }))
  const tokens = await scene.createEmbeddedDocuments('Token', tokenData)
  await scene.view()
  const attackItem = originalWeapon.toObject()
  delete attackItem._id
  attackItem.name = `${audit.label} Strike`
  attackItem.effects = []
  attackItem.flags = {}
  const activity = Object.values(attackItem.system.activities).find(activity => activity.type === 'attack')
  attackItem.system.activities = { [activity._id]: activity }
  activity.attack = { ...activity.attack, flat: true, bonus: '5', ability: '', critical: { threshold: 20 } }
  activity.damage = { ...activity.damage, includeBase: false,
    parts: [{ custom: { enabled: true, formula: '4' }, types: ['force'] }] }
  activity.consumption = { ...activity.consumption, targets: [] }
  const [strike] = await hero.createEmbeddedDocuments('Item', [attackItem])
  audit.fixtures = { heroId: hero.id, firstId: first.id, secondId: second.id, sceneId: scene.id,
    tokenIds: tokens.map(token => token.id), strikeId: strike.id }
  globalThis.csAudit = audit
  return audit
}

export function inventory(audit = globalThis.csAudit) {
  const fixture = audit?.fixtures
  if (!fixture) throw new Error('Initialize fixtures first')
  const actor = game.actors.get(fixture.heroId)
  const strike = actor.items.get(fixture.strikeId)
  return { fixtures: fixture, baseline: audit.baseline.length,
    hero: { name: actor.name, hp: actor.system.attributes.hp },
    strike: strike.system.activities.contents.map(activity => ({ id: activity.id, attack: activity.attack,
      damage: activity.damage, consumption: activity.consumption, target: activity.target })),
    healing: actor.items.find(item => Array.from(item.system.activities ?? []).some(activity => activity.type === 'heal'))?.system.activities.contents
      .map(activity => ({ id: activity.id, healing: activity.healing })),
    midi: Object.fromEntries(['autoCheckHit', 'autoRollAttack', 'autoRollDamage', 'autoApplyDamage', 'autoCheckSaves', 'autoFastForward']
      .map(key => [key, MidiQOL.configSettings()[key]])) }
}

export async function useStrike(audit = globalThis.csAudit, options = {}) {
  const fixture = audit.fixtures
  const actor = game.actors.get(options.actorId ?? fixture.heroId)
  const strike = actor.items.get(options.itemId ?? fixture.strikeId)
  const targets = (options.targetIndexes ?? [1]).map(index => canvas.tokens.get(fixture.tokenIds[index]))
  const before = await audit.api.storage.readEvents()
  const token = canvas.tokens.placeables.find(token => token.actor.id === actor.id)
  token.control({ releaseOthers: true })
  const beforeHp = targets.map(target => ({ uuid: target.document.uuid, ...clone(target.actor.system.attributes.hp) }))
  const activity = strike.system.activities.contents.find(entry => entry.type === (options.activityType ?? 'attack'))
  if (!activity) throw new Error(`Missing requested activity on ${strike.name}`)
  // Keep the native workflow repeatable on the isolated fixture. The collector still sees
  // the actual roll, workflow outcome, and document changes produced by D&D5e and Midi.
  const attackHook = options.d20 == null ? null : Hooks.on('dnd5e.postBuildAttackRollConfig', (config, roll) => {
    if (config?.subject?.uuid && config.subject.uuid !== activity.uuid) return
    roll.options ??= {}
    roll.options.minimum = roll.options.maximum = options.d20
  })
  let timeout
  let workflow
  try {
    workflow = await Promise.race([MidiQOL.completeActivityUse(activity, {
      consume: false, create: { measuredTemplate: false },
      midiOptions: { configureDialog: false, targetsToUse: new Set(targets),
        workflowOptions: { autoRollAttack: true, autoRollDamage: 'always', autoFastAttack: true, fastForwardAttack: true,
          fastForwardDamage: true, targetConfirmation: 'none', attackRollDSN: false, attackMode: 'oneHanded' } },
    }, { configure: false }, {}), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Workflow is still waiting for a roll or confirmation')), 15000)
    })])
  } finally {
    clearTimeout(timeout)
    if (attackHook !== null) Hooks.off('dnd5e.postBuildAttackRollConfig', attackHook)
  }
  await delay(1000)
  const records = (await audit.api.storage.readEvents()).filter(event => !before.some(old => old.id === event.id))
  audit.lastWorkflow = workflow
  audit.lastRecords = records
  audit.lastBeforeHp = beforeHp
  return { workflow: workflow ? { id: workflow.id, aborted: workflow.aborted,
    state: workflow.currentAction?.name, attack: workflow.attackRoll?.total,
    critical: workflow.isCritical, fumble: workflow.isFumble, hits: workflow.hitTargets?.size,
    damage: workflow.damageTotal, contexts: workflow.damageList?.map(entry => Boolean(entry.options?.midi?.[MODULE])) } : null,
    beforeHp: beforeHp.map(({ uuid, value, temp }) => ({ uuid, value, temp })),
    afterHp: targets.map(target => ({ uuid: target.document.uuid, value: target.actor.system.attributes.hp.value,
      temp: target.actor.system.attributes.hp.temp })),
    records: records.map(event => ({ type: event.type, target: event.target?.tokenUuid, amount: event.data.amount,
      max: event.data.nonCriticalMax, total: event.data.attackTotal, d20: event.data.d20,
      hit: event.data.hit, critical: event.data.isCritical, fumble: event.data.isFumble })) }
}

export async function setAutomaticApplication(audit = globalThis.csAudit) {
  const key = 'ConfigSettings'
  audit.original.midiConfig ??= clone(game.settings.get('midi-qol', key))
  await game.settings.set('midi-qol', key, { ...clone(audit.original.midiConfig), autoApplyDamage: 'yesCard' })
  for (const token of canvas.scene.tokens) if (audit.fixtures.tokenIds.includes(token.id)) await token.update({ name: token.actor.name })
  const actor = game.actors.get(audit.fixtures.heroId)
  const item = actor.items.get(audit.fixtures.strikeId)
  const activity = item.system.activities.contents[0]
  await item.update({ [`system.activities.${activity.id}.midiProperties.forceRollDialog`]: 'never' })
  return { autoApplyDamage: MidiQOL.configSettings().autoApplyDamage }
}

export async function restoreSettings(audit = globalThis.csAudit, { viewOriginal = true } = {}) {
  if (!audit?.original) return
  const original = audit.original.midiConfig
  const current = game.settings.get('midi-qol', 'ConfigSettings')
  if (original && current.autoApplyDamage !== original.autoApplyDamage) {
    await game.settings.set('midi-qol', 'ConfigSettings', { ...clone(current), autoApplyDamage: original.autoApplyDamage })
  }
  if (viewOriginal && audit.original.sceneId !== canvas.scene?.id) await game.scenes.get(audit.original.sceneId)?.view()
}

export async function runCase(name, audit = globalThis.csAudit) {
  if (!audit?.fixtures || canvas.scene?.id !== audit.fixtures.sceneId || game.world.id !== 'test') {
    throw new Error('Open the audit scene in the test world first')
  }
  const { heroId, firstId, secondId, strikeId } = audit.fixtures
  const hero = game.actors.get(heroId)
  const first = game.actors.get(firstId)
  const second = game.actors.get(secondId)
  const strike = hero.items.get(strikeId)
  const scenarios = {
    hit: { hp: 100, ac: 12, d20: 12, applied: [4], hits: 1, maximum: 4 },
    miss: { hp: 100, ac: 99, d20: 2, applied: [], hits: 0 },
    critical: { hp: 100, ac: 12, d20: 20, applied: [4], hits: 1, maximum: 4, critical: true },
    fumble: { hp: 100, ac: 12, d20: 1, applied: [], hits: 0, fumble: true },
    overkill: { hp: 1, temp: 1, ac: 12, d20: 12, applied: [2], hits: 1, maximum: 4 },
    multi: { hp: 100, ac: 12, d20: 12, applied: [4, 4], hits: 2, maximum: 4, targetIndexes: [1, 2] },
    heal: { hp: hero.system.attributes.hp.max - 1, ac: 1, applied: [1], healing: true },
    full: { hp: hero.system.attributes.hp.max, ac: 1, applied: [], healing: true },
    resistance: { hp: 100, ac: 12, d20: 12, applied: [2], hits: 1, maximum: 4, resistance: true },
    criticalDice: { hp: 100, ac: 12, d20: 20, hits: 1, maximum: 6, critical: true, formula: '1d6' },
    multiSpell: { hp: 100, ac: 12, d20: 12, applied: [4, 4], hits: 2, maximum: 4, targetIndexes: [1, 2], spell: true },
  }
  const scenario = scenarios[name]
  if (!scenario) throw new Error(`Unknown scenario ${name}`)
  let item = strike
  if (scenario.healing) item = hero.items.find(candidate => candidate.system.activities?.contents.some(entry => entry.type === 'heal'))
  else if (scenario.spell) {
    const source = hero.items.getName('Guiding Bolt')
    if (!source) throw new Error('No attack spell found on the isolated hero')
    item = hero.items.getName(`${audit.label} Multi Spell`)
    if (!item) {
      const data = source.toObject()
      delete data._id
      data.name = `${audit.label} Multi Spell`
      data.flags = {}
      data.effects = []
      const activity = Object.values(data.system.activities).find(entry => entry.type === 'attack')
      activity.effects = []
      data.system.activities = { [activity._id]: activity }
      ;[item] = await hero.createEmbeddedDocuments('Item', [data])
    }
  }
  if (scenario.healing) await hero.update({ 'system.attributes.hp.value': scenario.hp, 'system.attributes.hp.temp': 0 })
  else {
    const affected = scenario.targetIndexes ? [first, second] : [first]
    for (const actor of affected) await actor.update({ 'system.attributes.hp.value': scenario.hp,
      'system.attributes.hp.temp': scenario.temp ?? 0, 'system.attributes.ac.flat': scenario.ac,
      'system.traits.dr.value': scenario.resistance ? ['force'] : [] })
    const activity = item.system.activities.contents[0]
    const path = `system.activities.${activity.id}`
    await item.update({ [`${path}.target.affects.count`]: scenario.targetIndexes ? '2' : '1',
      [`${path}.attack.flat`]: true, [`${path}.attack.bonus`]: '5', [`${path}.consumption.targets`]: [],
      [`${path}.damage.parts`]: [{ custom: { enabled: true, formula: scenario.formula ?? '4' }, types: ['force'] }],
      [`${path}.midiProperties.forceRollDialog`]: 'never' })
  }
  const result = await useStrike(audit, { itemId: item.id, activityType: scenario.healing ? 'heal' : 'attack',
    targetIndexes: scenario.healing ? [0] : scenario.targetIndexes, d20: scenario.d20 })
  const records = result.records
  const uses = records.filter(record => record.type === 'itemUse')
  const attacks = records.filter(record => record.type === 'attack')
  const applications = records.filter(record => record.type === (scenario.healing ? 'healing' : 'damage'))
  const changes = result.beforeHp.map((hp, index) => {
    const after = result.afterHp[index]
    return scenario.healing ? after.value - hp.value : hp.value + hp.temp - after.value - after.temp
  })
  const expectedApplied = scenario.applied ?? [result.workflow?.damage]
  const matches = (left, right) => JSON.stringify([...left].sort((a, b) => a - b)) === JSON.stringify([...right].sort((a, b) => a - b))
  const checks = { completed: Boolean(result.workflow && !result.workflow.aborted), oneUse: uses.length === 1,
    hpMatchesExpected: matches(changes.filter(Boolean), expectedApplied),
    recordedApplications: matches(applications.map(record => record.amount), expectedApplied),
    correctTargets: applications.every(record => record.amount === changes[result.beforeHp.findIndex(hp => hp.uuid === record.target)]),
    noDuplicates: new Set(applications.map(record => record.target)).size === applications.length,
    maximum: scenario.maximum == null || applications.every(record => record.max === scenario.maximum),
    attacks: attacks.length === (scenario.healing ? 0 : (scenario.targetIndexes?.length ?? 1)),
    noUnexpectedEvents: records.length === uses.length + attacks.length + applications.length }
  if (!scenario.healing) {
    checks.hits = attacks.filter(record => record.hit === true).length === scenario.hits
      && attacks.filter(record => record.hit === false).length === attacks.length - scenario.hits
    checks.attackTotals = attacks.every(record => record.total === result.workflow?.attack)
    const face = audit.lastWorkflow?.attackRoll?.d20?.results.find(entry => entry.active && !entry.discarded)?.result
    checks.keptD20 = Number.isInteger(face) && attacks.every(record => record.d20 === face)
    checks.crit = attacks.every(record => record.critical === Boolean(scenario.critical))
    checks.fumble = attacks.every(record => record.fumble === Boolean(scenario.fumble))
  }
  if (scenario.spell) checks.spellUse = audit.lastRecords.filter(record => record.type === 'itemUse' && record.item?.type === 'spell').length === 1
  return mark(name, checks, { hpChanges: changes, damage: applications.map(record => [record.amount, record.max]),
    rolls: attacks.map(record => [record.d20, record.total, record.hit, record.critical, record.fumble]), uses: uses.length })
}

export async function runCases(names = ['hit', 'miss', 'critical', 'fumble', 'overkill', 'heal', 'full', 'multi']) {
  const audit = await initialize()
  if (canvas.scene?.id !== audit.fixtures.sceneId) await game.scenes.get(audit.fixtures.sceneId).view()
  const results = []
  try {
    await setAutomaticApplication(audit)
    for (const name of names) results.push(await runCase(name, audit))
  } finally { await restoreSettings(audit) }
  return results
}

export async function runCombatLifecycle() {
  const audit = await initialize()
  const { sceneId, tokenIds } = audit.fixtures
  if (canvas.scene?.id !== sceneId) await game.scenes.get(sceneId).view()
  const previous = game.combat
  const combat = await Combat.create({ name: audit.label, scene: sceneId, active: false, round: 0 })
  try {
    await combat.createEmbeddedDocuments('Combatant', tokenIds.map((tokenId, index) => ({ tokenId, sceneId, initiative: 20 - index })))
    await combat.activate()
    await combat.startCombat()
    await combat.nextTurn()
    await combat.nextRound()
    await combat.update({ round: 0, turn: null })
    await delay(500)
    const records = (await audit.api.storage.readEvents()).filter(event => event.combat?.uuid === combat.uuid)
    const expected = { combatStart: 1, combatRound: 2, combatTurn: 3, combatEnd: 1 }
    const counts = Object.fromEntries(Object.keys(expected).map(type => [type, records.filter(event => event.type === type).length]))
    const aggregate = (await audit.api.getCombatSummary(combat.uuid)).combat
    return mark('combat lifecycle', {
      events: Object.keys(expected).every(type => counts[type] === expected[type]),
      correctName: records.every(record => record.combat.name === combat.name),
      ended: aggregate?.status === 'ended', rounds: aggregate?.roundsObserved === 2, turns: aggregate?.turnsObserved === 3,
    }, { counts, summary: { status: aggregate?.status, rounds: aggregate?.roundsObserved, turns: aggregate?.turnsObserved } })
  } finally {
    if (previous?.id !== combat.id) {
      if (previous) await previous.activate()
      else if (combat.active) await combat.update({ active: false })
    }
    await restoreSettings(audit)
  }
}

export function mark(label, checks, details = {}) {
  const errors = Object.entries(checks).filter(([, value]) => value !== true).map(([name]) => name)
  const result = { label, status: errors.length ? 'FAIL' : 'PASS', checks, errors, details }
  globalThis.csAudit.cases.push(result)
  return result
}

export function inspectMaximum(audit = globalThis.csAudit) {
  const workflow = audit.lastWorkflow
  const entry = workflow.damageList?.[0]
  return { rolls: workflow.damageRolls?.map(roll => ({ formula: roll.formula, total: roll.total,
    meta: roll.options?.[MODULE], terms: roll.terms.map(term => ({ type: term.constructor.name, number: term.number, faces: term.faces })) })),
    raw: workflow.rawDamageDetail, damages: entry?.damages, calculated: entry?.calculatedDamages,
    optionKeys: Object.keys(entry?.options ?? {}), damageType: workflow.defaultDamageType,
    workflowKeys: Object.keys(workflow).filter(key => /damage/i.test(key)) }
}

export async function checkpoint(audit = globalThis.csAudit) {
  const { sha256 } = await import('../scripts/utils/sha256.js')
  const state = { label: audit.label, startedAt: audit.startedAt, original: audit.original,
    fixtures: audit.fixtures, cases: audit.cases, baselineIds: audit.baseline.map(event => event.id),
    baselineHash: audit.baselineHash ?? sha256(JSON.stringify(audit.baseline)) }
  sessionStorage.setItem(`${MODULE}.audit`, JSON.stringify(state))
  return { baseline: state.baselineIds.length, cases: state.cases.length, saved: true }
}

export async function resume() {
  const state = JSON.parse(sessionStorage.getItem(`${MODULE}.audit`) ?? 'null')
  if (!state || !game.user.isGM || game.world.id !== 'test') throw new Error('No audit checkpoint for this test world')
  const api = game.modules.get(MODULE).api
  const events = await api.storage.readEvents()
  const baseline = events.filter(event => state.baselineIds.includes(event.id))
  const { sha256 } = await import('../scripts/utils/sha256.js')
  if (sha256(JSON.stringify(baseline)) !== state.baselineHash) throw new Error('Original history changed')
  globalThis.csAudit = { ...state, api, baseline }
  await game.scenes.get(state.fixtures.sceneId).view()
  return { resumed: true, baseline: baseline.length, cases: state.cases.length, events: events.length }
}

export async function eventsSince(ids) {
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(100)
    const events = await globalThis.csAudit.api.storage.readEvents()
    const added = events.filter(event => !ids.has(event.id))
    if (added.length) return added
  }
  return []
}
