import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { canSortTable, prepareTable, toggleTableSort } from '../scripts/ui/table-sort.js'

const state = (key, direction = 'descending') => ({ key, direction })
const names = table => table.rows.map(row => row.name)

test('numeric sorting uses raw values, preserves zero, and keeps unknown/non-finite values last in both directions', () => {
  const rows = [{ name: 'ten', averageDamagePerUse: 10 }, { name: 'two', averageDamagePerUse: 2 },
    { name: 'zero', averageDamagePerUse: 0 }, { name: 'missing', averageDamagePerUse: null },
    { name: 'infinite', averageDamagePerUse: Infinity }, { name: 'formatted', averageDamagePerUse: '99.0' }]
  const before = structuredClone(rows)
  rows.forEach(Object.freeze)
  Object.freeze(rows)
  assert.deepEqual(names(prepareTable('items', rows, state('averageDamagePerUse'))), ['ten', 'two', 'zero', 'missing', 'infinite', 'formatted'])
  assert.deepEqual(names(prepareTable('items', rows, state('averageDamagePerUse', 'ascending'))), ['zero', 'two', 'ten', 'missing', 'infinite', 'formatted'])
  assert.deepEqual(rows, before)
  assert.notEqual(prepareTable('items', rows).rows, rows)
})

test('accuracy, efficiency, and coverage compare numeric ratios rather than labels or observation counts', () => {
  const attacks = [{ name: 'nine', hits: 9, misses: 91, hitRateLabel: '9.0%' },
    { name: 'ten', hits: 10, misses: 90, hitRateLabel: '10.0%' }, { name: 'unknown', hits: 0, misses: 0 }, { name: 'zero', hits: 0, misses: 4 }]
  assert.deepEqual(names(prepareTable('attacks', attacks, state('accuracy'))), ['ten', 'nine', 'zero', 'unknown'])
  assert.deepEqual(names(prepareTable('attacks', attacks, state('accuracy', 'ascending'))), ['zero', 'nine', 'ten', 'unknown'])
  const items = [{ name: 'belowMinimum', efficiency: 100, efficiencyEligible: false },
    { name: 'low', efficiency: 0.3, efficiencyEligible: true }, { name: 'high', efficiency: 1.2, efficiencyEligible: true }]
  assert.deepEqual(names(prepareTable('items', items, state('efficiency'))), ['high', 'low', 'belowMinimum'])
  assert.deepEqual(names(prepareTable('items', items, state('efficiency', 'ascending'))), ['low', 'high', 'belowMinimum'])
  const coverage = [{ name: 'many', knownMaxObservations: 20, damageObservations: 100 },
    { name: 'few', knownMaxObservations: 2, damageObservations: 3 }, { name: 'none', knownMaxObservations: 0, damageObservations: 0 }]
  assert.deepEqual(names(prepareTable('items', coverage, state('coverage'))), ['few', 'many', 'none'])
})

test('text sorting respects natural names, preserves input order for ties, and tolerates an unavailable locale', () => {
  const rows = [{ name: 'Hero 10' }, { name: 'hero 2' }, { name: 'Hero 1' }, { name: 'Hero 2' }, { name: null }]
  const sorted = prepareTable('damage', rows, state('name', 'ascending'), 'en')
  assert.deepEqual(names(sorted), ['Hero 1', 'hero 2', 'Hero 2', 'Hero 10', null])
  assert.deepEqual(names(prepareTable('damage', rows, state('name', 'ascending'), 'invalid_locale')), names(sorted))
  assert.equal(sorted.rows[1], rows[1])
})

test('combat dates sort chronologically with observed-time fallback and missing dates last', () => {
  const rows = [{ name: 'early', startedAt: '2026-01-31T12:00:00Z', dateLabel: '31/01' },
    { name: 'late', lastEventAt: '2026-12-02T12:00:00Z', dateLabel: '02/12' }, { name: 'unknown' }]
  assert.deepEqual(names(prepareTable('actorCombats', rows)), ['late', 'early', 'unknown'])
  assert.deepEqual(names(prepareTable('actorCombats', rows, state('date', 'ascending'))), ['early', 'late', 'unknown'])
})

test('header state toggles numeric/text directions, marks the current column, and leaves action headers unsortable', () => {
  const defaults = prepareTable('items', [])
  const uses = defaults.headers.find(header => header.key === 'uses')
  assert.equal(uses.ariaSort, 'descending')
  assert.equal(uses.indicator, '↓')
  assert.equal(uses.nextDirectionLabel.endsWith('.ascending'), true)
  assert.deepEqual(toggleTableSort('items', null, 'uses'), state('uses', 'ascending'))
  const named = toggleTableSort('items', null, 'name')
  assert.deepEqual(named, state('name', 'ascending'))
  assert.deepEqual(toggleTableSort('items', named, 'name'), state('name'))
  assert.equal(toggleTableSort('actorCombats', null, null), null)
  assert.equal(prepareTable('actorCombats', []).headers.at(-1).key, null)
})

test('category defaults preserve semantic order and table/column allowlists reject forged controls', () => {
  const rows = [{ name: 'Friendly', damageDealt: 1 }, { name: 'Hostile', damageDealt: 7 }, { name: 'Unknown', damageDealt: 0 }]
  assert.deepEqual(names(prepareTable('gmSides', rows)), ['Friendly', 'Hostile', 'Unknown'])
  assert.deepEqual(names(prepareTable('gmSides', rows, state('damageDealt'))), ['Hostile', 'Friendly', 'Unknown'])
  assert.equal(canSortTable('gm', 'gmAbilities'), true)
  assert.equal(canSortTable('global', 'gmAbilities'), false)
  assert.equal(canSortTable('combat', 'actorCombats'), false)
  for (const key of ['__proto__', 'constructor', 'missing']) {
    assert.equal(canSortTable('gm', key), false)
    assert.equal(toggleTableSort(key, null, 'name'), null)
    assert.equal(toggleTableSort('items', null, key), null)
  }
  const labels = JSON.parse(readFileSync(new URL('../lang/en.json', import.meta.url), 'utf8'))
  for (const table of ['damage', 'attacks', 'items', 'actorCombats', 'gmSides', 'gmGroups', 'gmAbilities', 'gmVictims']) {
    for (const header of prepareTable(table, []).headers) {
      assert.equal(typeof header.label.split('.').reduce((value, key) => value?.[key], labels), 'string')
    }
  }
})
