// What "Add all" will file for the cards it is about to add. Pure: the same
// resolver the save path uses (resolveScanItemAddValues) is run for each card,
// then only the counts are summarised. A finish that would come from the
// catalogue fetch is shown as "default finish" instead of guessed.
import { DEFAULT_SCAN_CONDITION, resolveScanItemAddValues } from './scanDefaults.js'

const increment = (map, key) => map.set(key, (map.get(key) || 0) + 1)

const counted = map => [...map.entries()]
  .map(([key, count], order) => ({ key, count, order }))
  .sort((left, right) => right.count - left.count || left.order - right.order)
  .map(({ key, count }) => ({ key, count }))

const normalizeDestinationId = value => {
  if (value == null || value === 'none') return null
  const id = Number(value)
  return Number.isFinite(id) ? id : String(value)
}

export function scanAddSummary({
  items = [],
  itemDecisions = {},
  stagedSnapshots = {},
  itemDestinations = {},
  jobBinder = null,
} = {}) {
  const conditions = new Map()
  const finishes = new Map()
  const destinations = new Map()
  let total = 0
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    total += 1
    const resolution = resolveScanItemAddValues({
      overrides: itemDecisions[item.id],
      snapshot: stagedSnapshots[String(item.id)],
      catalogueVariant: null,
      lang: null,
    })
    increment(conditions, resolution.values.condition ?? DEFAULT_SCAN_CONDITION)
    const defaultFinish = resolution.sources.variant === 'api' || resolution.values.variant == null
    increment(finishes, defaultFinish ? null : resolution.values.variant)
    const destinationId = Object.hasOwn(itemDestinations, item.id)
      ? itemDestinations[item.id]
      : jobBinder?.id
    increment(destinations, normalizeDestinationId(destinationId))
  }
  return {
    total,
    conditions: counted(conditions).map(({ key, count }) => ({ value: key, count })),
    finishes: counted(finishes).map(({ key, count }) => ({ value: key, isDefault: key == null, count })),
    destinations: counted(destinations).map(({ key, count }) => ({ id: key, count })),
  }
}

export function formatScanAddSummary(summary, { t, destinationName = id => `#${id}` } = {}) {
  if (!summary?.total) return ''
  const part = (entries, label) => (
    entries.length === 1
      ? label(entries[0])
      : entries.map(entry => `${entry.count} ${label(entry)}`).join(', ')
  )
  const conditions = part(summary.conditions, entry => String(entry.value))
  const finishes = part(summary.finishes, entry => (
    entry.isDefault ? t('scanner.addSummaryDefaultFinish') : String(entry.value)
  ))
  const destinations = part(summary.destinations, entry => (
    entry.id == null ? t('scanner.fileIntoNone') : destinationName(entry.id)
  ))
  return t('scanner.autoAddSummary').replace(
    '{values}',
    [conditions, finishes, destinations].filter(Boolean).join(' · '),
  )
}
