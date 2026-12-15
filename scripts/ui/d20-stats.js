import { D20_MODES, D20_TYPES, MODULE_ID } from '../constants.js'

const CHECK_TYPES = ['skill', 'ability', 'tool']

export const D20_FILTERS = { type: ['all', 'checks', ...D20_TYPES], mode: ['all', ...D20_MODES] }

export function prepareD20Stats(distribution, filters, locale) {
  const { type = 'all', mode = 'all' } = filters ?? {}
  const selectedTypes = type === 'checks' ? CHECK_TYPES : [type]
  const counts = Array(20).fill(0)
  for (const [kind, modes] of Object.entries(distribution ?? {})) {
    if (type !== 'all' && !selectedTypes.includes(kind)) continue
    for (const [rollMode, faces] of Object.entries(modes)) {
      if (mode !== 'all' && rollMode !== mode) continue
      faces.forEach((value, index) => { counts[index] += value })
    }
  }
  const total = counts.reduce((sum, count) => sum + count, 0)
  const sum = counts.reduce((sum, count, index) => sum + count * (index + 1), 0)
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 })
  const share = count => total ? percent.format(count / total) : '—'
  const reference = mode === 'normal' && total > 0 ? total / 20 : 0
  const maximum = Math.max(1, reference, ...counts)
  const choices = (field, selected) => D20_FILTERS[field].map(value => ({
    value, selected: value === selected, label: `${MODULE_ID}.d20.${field}s.${value}`,
  }))
  const metrics = [
    { label: 'total', value: number.format(total), icon: 'fa-dice-d20' },
    { label: 'mean', value: total ? number.format(sum / total) : '—', icon: 'fa-chart-simple' },
    { label: 'twenties', value: number.format(counts[19]), detail: share(counts[19]), tone: 'gold' },
    { label: 'ones', value: number.format(counts[0]), detail: share(counts[0]), tone: 'red' },
  ].map(metric => ({ ...metric, label: `${MODULE_ID}.d20.${metric.label}` }))

  return {
    total, metrics, referenceHeight: reference ? 100 * reference / maximum : null,
    bars: counts.map((count, index) => ({ face: index + 1, count, percent: share(count), height: 100 * count / maximum })),
    types: choices('type', type), modes: choices('mode', mode),
  }
}
