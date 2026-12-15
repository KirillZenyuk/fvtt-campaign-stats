import { MODULE_ID } from '../constants.js'

const column = (key, label, type = 'number', value = row => row[key]) => ({ key, label: `${MODULE_ID}.${label}`, type, value })
const actor = column('name', 'views.actor', 'text')
const damage = [column('damageDealt', 'damage.dealt'), column('damageTaken', 'damage.taken'),
  column('healingDone', 'healing.done'), column('healingReceived', 'healing.received')]
const publicViews = ['global', 'combat', 'actor']
const descending = key => ({ key, direction: 'descending' })
const definitions = {
  damage: { views: publicViews, initial: descending('damageDealt'), columns: [actor, ...damage] },
  attacks: { views: publicViews, initial: descending('attacks'), columns: [actor,
    column('attacks', 'attacks.rolls'), column('hits', 'attacks.hits'), column('misses', 'attacks.misses'),
    column('unknownOutcomes', 'attacks.unknown'), column('criticals', 'attacks.criticals'), column('fumbles', 'attacks.fumbles'),
    column('accuracy', 'attacks.accuracy', 'number', row => row.hits + row.misses > 0 ? row.hits / (row.hits + row.misses) : null)] },
  items: { views: publicViews, initial: descending('uses'), columns: [column('name', 'items.item', 'text'),
    column('actorName', 'views.actor', 'text'), column('uses', 'items.uses'), column('attacks', 'attacks.rolls'),
    column('damageDealt', 'damage.dealt'), column('averageDamagePerUse', 'items.averageDamage'),
    column('efficiency', 'items.efficiency', 'number', row => row.efficiencyEligible ? row.efficiency : null),
    column('coverage', 'items.coverage', 'number', row => row.damageObservations > 0 ? row.knownMaxObservations / row.damageObservations : null)] },
  actorCombats: { views: ['actor'], initial: descending('date'), columns: [column('name', 'views.combat', 'text'),
    column('date', 'actor.combatDate', 'number', row => Date.parse(row.startedAt ?? row.lastEventAt)), ...damage,
    column('attacks', 'attacks.rolls'), column('itemUses', 'items.uses'), column(null, 'actor.details')] },
  gmSides: { views: ['gm'], columns: [column('name', 'gm.category', 'text'), ...damage] },
  gmGroups: { views: ['gm'], columns: [column('name', 'gm.category', 'text'), ...damage] },
  gmAbilities: { views: ['gm'], initial: descending('partyDamage'), columns: [column('name', 'items.item', 'text'),
    column('sourceName', 'gm.source', 'text'), column('uses', 'items.uses'), column('damageDealt', 'damage.dealt'),
    column('partyDamage', 'gm.toParty'), column('damageApplications', 'damage.applications')] },
  gmVictims: { views: ['gm'], initial: descending('damageApplications'), columns: [actor,
    column('damageTaken', 'damage.taken'), column('damageApplications', 'damage.applications'),
    column('healingReceived', 'healing.received'), column('healingApplications', 'gm.healingApplications')] },
}

const definition = id => Object.hasOwn(definitions, id) ? definitions[id] : null
export const canSortTable = (view, id) => definition(id)?.views.includes(view) ?? false
const initialDirection = field => field.type === 'text' ? 'ascending' : 'descending'
function stateFor(config, state) {
  return state && ['ascending', 'descending'].includes(state.direction)
    && config.columns.some(field => field.key && field.key === state.key) ? state : config.initial ?? null
}

export function toggleTableSort(id, current, key) {
  const config = definition(id)
  const field = config?.columns.find(field => field.key && field.key === key)
  if (!field) return null
  const state = stateFor(config, current)
  return { key, direction: state?.key === key
    ? state.direction === 'ascending' ? 'descending' : 'ascending' : initialDirection(field) }
}

/** Sort copies using raw values; unknown values remain last in either direction. */
export function prepareTable(id, rows, requested, locale) {
  const config = definition(id)
  if (!config) return { rows: [...rows], headers: [] }
  const state = stateFor(config, requested)
  const field = config.columns.find(field => field.key && field.key === state?.key)
  let sorted = [...rows]
  if (field) {
    let collator
    try { collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' }) }
    catch (_error) { collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }) }
    const direction = state.direction === 'ascending' ? 1 : -1
    sorted = rows.map((row, index) => {
      const value = field.value(row)
      return { row, index, value, known: field.type === 'number'
        ? Number.isFinite(value) : typeof value === 'string' && value.trim().length > 0 }
    }).sort((a, b) => {
      if (!a.known || !b.known) return a.known ? -1 : b.known ? 1 : a.index - b.index
      const compared = field.type === 'number' ? a.value - b.value : collator.compare(a.value, b.value)
      return compared * direction || a.index - b.index
    }).map(entry => entry.row)
  }
  return { rows: sorted, headers: config.columns.map(field => ({
    table: id, key: field.key, label: field.label,
    ariaSort: field.key && field.key === state?.key ? state.direction : 'none',
    indicator: field.key && field.key === state?.key ? state.direction === 'ascending' ? '↑' : '↓' : '',
    nextDirectionLabel: `${MODULE_ID}.sort.${toggleTableSort(id, state, field.key)?.direction ?? 'ascending'}`,
  })) }
}
