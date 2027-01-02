// One checklist per physical destination for splitting the scanned stack.
// Pure so the grouping and stack order can be tested without a browser.
import { binderOrderRank, compareReverseScan, scanPositionOf } from './sortOrder.js'
import { isStayingSortRecord } from './sortCards.js'

const DUPLICATE_REASONS = new Set(['duplicate', 'duplicate_owned', 'duplicate_other'])

function entryCardMeta(record, task) {
  const card = record && typeof record === 'object' ? record : {}
  const taskCard = task?.card && typeof task.card === 'object' ? task.card : {}
  const set = card.set_id || card.set || card.set_abbreviation
    || taskCard.set_id || taskCard.set || taskCard.set_abbreviation
    || task?.set_id || task?.set || ''
  const number = card.number ?? taskCard.number ?? task?.number ?? ''
  return [set, number].filter(value => value != null && String(value).trim() !== '').join(' · ')
}

function isDuplicateRecord(record, task = null) {
  return DUPLICATE_REASONS.has(record?.reason)
    || DUPLICATE_REASONS.has(task?.reason)
    || record?.question === 'duplicate'
}

function destinationForTask(task, { bindersById, holdId, holdName, boxId, boxName }) {
  const to = task?.to && typeof task.to === 'object' ? task.to : {}
  if (to.kind === 'pocket' && to.binder_id != null) {
    const binderId = Number(to.binder_id)
    const binder = bindersById?.get?.(binderId)
      || bindersById?.[binderId]
      || null
    return {
      key: `binder:${binderId}`,
      binderId,
      kind: 'binder',
      name: binder?.name || to.binder_name || `#${binderId}`,
    }
  }
  if (to.kind === 'box') {
    const binderId = to.binder_id != null ? Number(to.binder_id) : boxId
    const binder = bindersById?.get?.(binderId)
      || bindersById?.[binderId]
      || null
    return {
      key: `box:${binderId ?? 'box'}`,
      binderId,
      kind: 'box',
      name: binder?.name || to.binder_name || boxName || 'Box',
    }
  }
  if (to.kind === 'hold') {
    const binderId = to.binder_id != null ? Number(to.binder_id) : holdId
    const binder = bindersById?.get?.(binderId)
      || bindersById?.[binderId]
      || null
    return {
      key: `hold:${binderId ?? 'hold'}`,
      binderId,
      kind: 'hold',
      name: binder?.name || to.binder_name || holdName || 'Starting binder',
    }
  }
  if (to.kind === 'not_placed') {
    const binderId = to.binder_id != null ? Number(to.binder_id) : null
    if (binderId != null && Number.isFinite(binderId)) {
      const binder = bindersById?.get?.(binderId)
        || bindersById?.[binderId]
        || null
      const sameAsHold = holdId != null && binderId === Number(holdId)
      return {
        key: sameAsHold ? `hold:${binderId}` : `binder:${binderId}`,
        binderId,
        kind: sameAsHold ? 'hold' : 'binder',
        name: binder?.name || to.binder_name || holdName || `#${binderId}`,
      }
    }
  }
  if (to.kind === 'not_placed' || to.kind === 'none') {
    return {
      key: `hold:${holdId ?? 'hold'}`,
      binderId: holdId,
      kind: 'hold',
      name: holdName || 'Starting binder',
    }
  }
  return {
    key: `other:${to.kind || 'other'}`,
    binderId: to.binder_id != null ? Number(to.binder_id) : null,
    kind: 'other',
    name: to.binder_name || boxName || 'Other',
  }
}

function scanPositionOfEntry(entry) {
  return entry.scanItem?.position
    ?? entry.record?.position
    ?? entry.item?.position
    ?? null
}

/**
 * Group the scanned cards by destination (binder or box, including cards
 * staying in the starting binder). Every group is in stack order: top card
 * first = last scanned first.
 */
export function buildSortPiles({
  tasks = [],
  verdicts = [],
  itemsById = new Map(),
  bindersById = new Map(),
  holdId = null,
  holdName = '',
  boxId = null,
  boxName = '',
} = {}) {
  const context = { bindersById, holdId, holdName, boxId, boxName }
  const groups = new Map()
  const taskItemIds = new Set()
  const addEntry = (destination, entry) => {
    if (!groups.has(destination.key)) groups.set(destination.key, { ...destination, entries: [] })
    groups.get(destination.key).entries.push(entry)
  }
  const lookupItem = id => (
    itemsById instanceof Map
      ? itemsById.get(Number(id)) || itemsById.get(id)
      : itemsById?.[id] || itemsById?.[Number(id)]
  )
  const verdictByItem = new Map()
  for (const record of Array.isArray(verdicts) ? verdicts : []) {
    if (record && record.item_id != null) verdictByItem.set(Number(record.item_id), record)
  }

  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || task.item_id == null) continue
    const itemId = Number(task.item_id)
    if (!Number.isFinite(itemId) || taskItemIds.has(itemId)) continue
    taskItemIds.add(itemId)
    const item = lookupItem(itemId) || task.scanItem || null
    const record = task.card || null
    const verdictRecord = verdictByItem.get(itemId) || null
    addEntry(destinationForTask(task, context), {
      key: `task:${task.id}`,
      itemId,
      name: task.name || record?.name || item?.recognized?.name || '',
      item,
      record: record || { card_id: task.card_id, name: task.name },
      itemPosition: item?.position ?? record?.position ?? null,
      taskId: String(task.id),
      duplicate: isDuplicateRecord(record, task) || isDuplicateRecord(verdictRecord),
      cardMeta: entryCardMeta(record || task.card, task),
      wanted: record?.wanted === true || task?.wanted === true || verdictRecord?.wanted === true,
      wishlisted: record?.wishlisted === true || task?.wishlisted === true
        || verdictRecord?.wishlisted === true,
    })
  }

  for (const record of Array.isArray(verdicts) ? verdicts : []) {
    if (!record || record.item_id == null) continue
    const itemId = Number(record.item_id)
    if (!Number.isFinite(itemId) || taskItemIds.has(itemId)) continue
    if (!isStayingSortRecord(record)
      && !['duplicate_owned', 'duplicate_other'].includes(record.reason)) {
      continue
    }
    const item = lookupItem(itemId) || null
    addEntry({
      key: `hold:${holdId ?? 'hold'}`,
      binderId: holdId,
      kind: 'hold',
      name: holdName || 'Starting binder',
    }, {
      key: `stay:${itemId}`,
      itemId,
      name: record.name || item?.recognized?.name || '',
      item,
      record,
      itemPosition: item?.position ?? record?.position ?? null,
      staying: true,
      duplicate: isDuplicateRecord(record),
      cardMeta: entryCardMeta(record, null),
      wanted: record?.wanted === true,
      wishlisted: record?.wishlisted === true,
    })
  }

  const binderOrder = []
  if (bindersById instanceof Map) {
    for (const binder of bindersById.values()) {
      if (binder?.id != null) binderOrder.push(Number(binder.id))
    }
  } else if (bindersById && typeof bindersById === 'object') {
    for (const binder of Object.values(bindersById)) {
      if (binder?.id != null) binderOrder.push(Number(binder.id))
    }
  }
  const orderIndex = new Map(binderOrder.map((id, index) => [id, index]))
  const result = Array.from(groups.values())
  for (const group of result) {
    group.entries.sort((left, right) => compareReverseScan(
      left,
      right,
      scanPositionOfEntry,
      entry => entry.itemId ?? entry.key,
    ))
  }
  result.sort((left, right) => (
    binderOrderRank(orderIndex, left.binderId) - binderOrderRank(orderIndex, right.binderId)
    || Number(left.binderId ?? 0) - Number(right.binderId ?? 0)
    || String(left.kind).localeCompare(String(right.kind))
    || String(left.name).localeCompare(String(right.name))
  ))
  return result
}

export function pileEntryCounts(groups = []) {
  const list = Array.isArray(groups) ? groups : []
  return {
    groups: list.length,
    cards: list.reduce((sum, group) => sum + (group.entries?.length || 0), 0),
  }
}

export function checkedPileIds(storageValue, groups = []) {
  const allowed = new Set()
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const entry of group.entries || []) {
      allowed.add(String(entry.itemId))
    }
  }
  const parsed = Array.isArray(storageValue) ? storageValue : []
  return new Set(parsed.map(String).filter(id => allowed.has(id)))
}

/** Ticks belong to one card in one destination pile, so a moved card is unticked. */
export function pileEntryCheckKey(group, entry) {
  return `${group?.key ?? 'pile'}:${entry?.itemId ?? entry?.key ?? ''}`
}

export function checkedPileKeys(storageValue, groups = []) {
  const allowed = new Set()
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const entry of group.entries || []) {
      allowed.add(pileEntryCheckKey(group, entry))
    }
  }
  const parsed = Array.isArray(storageValue) ? storageValue : []
  return new Set(parsed.map(String).filter(key => allowed.has(key)))
}

export { scanPositionOf }
