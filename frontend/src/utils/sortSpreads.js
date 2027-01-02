// Shared spread/tick helpers for the final sorting screens (Organise my cards
// and Sort new cards). Pure and DOM-free so the grouping and sequential tick
// rules can be unit-tested without a browser.
import { visibleBinderPages } from './binderLayout.js'
import { compareSortText } from './sortOrder.js'
import { firstAfterBlocker, taskAfterIds, tickSet } from './sortOrganise.js'

export const BOX_STEP = 'box'

function lookup(map, id) {
  if (id == null) return null
  const key = Number(id)
  if (map instanceof Map) {
    return map.get(key) ?? map.get(String(id)) ?? map.get(id) ?? null
  }
  if (Array.isArray(map)) {
    return map.find(item => item && Number(item.id) === key) || null
  }
  if (map && typeof map === 'object') {
    return map[key] ?? map[String(id)] ?? map[id] ?? null
  }
  return null
}

export function binderForId(bindersById, binderId) {
  return lookup(bindersById, binderId)
}

export function binderNameForId(bindersById, binderId) {
  return binderForId(bindersById, binderId)?.name || ''
}

export function locationBinderName(location, bindersById, fallback = '') {
  const known = location?.binder_id != null
    ? binderNameForId(bindersById, location.binder_id)
    : ''
  return known || location?.binder_name || fallback
}

export function isPocketLocation(location) {
  return Boolean(
    location
    && typeof location === 'object'
    && location.kind === 'pocket'
    && location.binder_id != null
    && location.page != null
    && location.slot != null,
  )
}

export function locationPocketKey(location) {
  if (!isPocketLocation(location)) return null
  const binder = Number(location.binder_id)
  const page = Number(location.page)
  const slot = Number(location.slot)
  if (!Number.isFinite(binder) || !Number.isFinite(page) || !Number.isFinite(slot)) return null
  return `${binder}:${page}:${slot}`
}

export function normaliseLayout(layout) {
  if (!layout || typeof layout !== 'object') return null
  const pageCount = Number(layout.page_count)
  const rows = Number(layout.rows)
  const columns = Number(layout.columns)
  if (!(pageCount > 0 && rows > 0 && columns > 0)) return null
  return {
    page_count: pageCount,
    rows,
    columns,
    first_page_single: Boolean(layout.first_page_single),
  }
}

export function spreadPagesForPage(page, layout) {
  const normal = normaliseLayout(layout)
  if (!normal) return [Number(page)]
  return visibleBinderPages(
    Number(page),
    normal.page_count,
    true,
    normal.first_page_single,
  )
}

/** Every physical spread of a paged binder, including spreads with no moves. */
export function binderSpreadPageGroups(layout) {
  const normal = normaliseLayout(layout)
  if (!normal) return []
  const groups = []
  let page = 1
  while (page <= normal.page_count) {
    const pages = spreadPagesForPage(page, normal)
    if (!pages.length) break
    groups.push(pages)
    const last = Number(pages[pages.length - 1]) || page
    page = last + 1
  }
  return groups
}

/** Previous and next physical spreads of the same binder around `pages`. */
export function neighbourSpreadPages(pages, layout) {
  const groups = binderSpreadPageGroups(layout)
  if (!groups.length) return { previous: null, next: null, index: -1, total: 0 }
  const wanted = (Array.isArray(pages) ? pages : [pages])
    .map(Number)
    .filter(Number.isFinite)
  const index = groups.findIndex(group => (
    group.length === wanted.length
    && group.every((page, position) => page === wanted[position])
  ))
  if (index < 0) {
    const first = wanted[0] ?? 1
    const fallback = groups.findIndex(group => group.includes(first))
    if (fallback < 0) return { previous: null, next: null, index: -1, total: groups.length }
    return {
      previous: fallback > 0 ? groups[fallback - 1] : null,
      next: fallback < groups.length - 1 ? groups[fallback + 1] : null,
      index: fallback,
      total: groups.length,
    }
  }
  return {
    previous: index > 0 ? groups[index - 1] : null,
    next: index < groups.length - 1 ? groups[index + 1] : null,
    index,
    total: groups.length,
  }
}

export function validPocketDestination(location, layout) {
  if (!isPocketLocation(location)) return false
  const normal = normaliseLayout(layout)
  if (!normal) return false
  const page = Number(location.page)
  const slot = Number(location.slot)
  if (!Number.isInteger(page) || page < 1 || page > normal.page_count) return false
  if (!Number.isInteger(slot) || slot < 1 || slot > normal.rows * normal.columns) return false
  return true
}

export function classifyNonSpreadTask(task) {
  const to = task?.to && typeof task.to === 'object' ? task.to : {}
  if (to.kind === 'hold') return 'holding'
  if (to.kind === 'box') return 'box'
  return 'other'
}

/**
 * Group tasks whose destination is a valid binder pocket by the spread that
 * displays it, honouring the binder's rows/columns, page count and
 * first_page_single pairing. Everything else is returned in nonSpread so no
 * destination is silently dropped.
 */
export function buildSortSpreads(tasks = [], options = {}) {
  const {
    bindersById = new Map(),
    layoutsById = new Map(),
    binderOrder = [],
  } = options
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : []
  const order = new Map(
    (Array.isArray(binderOrder) ? binderOrder : [])
      .map((id, index) => [Number(id), index]),
  )
  const spreads = []
  const byKey = new Map()
  const nonSpread = []
  const spreadByTaskId = new Map()

  for (const task of list) {
    const to = task?.to && typeof task.to === 'object' ? task.to : {}
    const binderId = to.binder_id != null ? Number(to.binder_id) : NaN
    const binder = Number.isFinite(binderId) ? binderForId(bindersById, binderId) : null
    const layout = normaliseLayout(
      (Number.isFinite(binderId) ? lookup(layoutsById, binderId) : null)
      || binder?.layout,
    )
    if (!validPocketDestination(to, layout)) {
      nonSpread.push(task)
      continue
    }
    const pages = spreadPagesForPage(to.page, layout)
    const key = `spread:${binderId}:${pages[0]}`
    let spread = byKey.get(key)
    if (!spread) {
      spread = {
        key,
        binderId,
        binderName: binder?.name || to.binder_name || `#${binderId}`,
        binderColor: binder?.color || '',
        pages,
        layout,
        pageCount: layout.page_count,
        tasks: [],
      }
      byKey.set(key, spread)
      spreads.push(spread)
    }
    spread.tasks.push(task)
    spreadByTaskId.set(String(task.id), key)
  }

  for (const spread of spreads) {
    spread.tasks.sort((left, right) => {
      const leftTo = left.to || {}
      const rightTo = right.to || {}
      return (Number(leftTo.page) || 0) - (Number(rightTo.page) || 0)
        || (Number(leftTo.slot) || 0) - (Number(rightTo.slot) || 0)
        || compareSortText(left.id, right.id)
    })
  }
  const naturalCompare = (left, right) => {
    const leftOrder = order.has(left.binderId) ? order.get(left.binderId) : Number.MAX_SAFE_INTEGER
    const rightOrder = order.has(right.binderId) ? order.get(right.binderId) : Number.MAX_SAFE_INTEGER
    return leftOrder - rightOrder
      || left.binderId - right.binderId
      || left.pages[0] - right.pages[0]
  }
  spreads.sort(naturalCompare)

  // A swap or `after` blocker can make an earlier spread depend on a later one.
  // Keep every binder contiguous, and reorder only inside a binder when that
  // avoids leaving and re-entering the same binder. A blocker in another
  // binder cannot be pulled forward without interleaving binders, so it is
  // reported as an unavoidable revisit.
  const spreadByKey = new Map(spreads.map(spread => [spread.key, spread]))
  const tasksById = new Map(list.map(task => [String(task.id), task]))
  const dependencies = new Map(spreads.map(spread => [spread.key, new Set()]))
  const crossBinderDependencies = []
  const laterStepDependencies = []
  for (const task of list) {
    const targetKey = spreadByTaskId.get(String(task.id))
    if (!targetKey) continue
    const targetSpread = spreadByKey.get(targetKey)
    for (const afterId of taskAfterIds(task)) {
      const blockerKey = spreadByTaskId.get(String(afterId))
      const blockerTask = tasksById.get(String(afterId))
      if (!blockerKey && blockerTask) {
        // The blocker is only handled in a later non-spread step (the Box
        // check), so its dependent spread must be revisited after that step.
        laterStepDependencies.push({
          taskId: String(task.id),
          afterId: String(afterId),
          spreadKey: targetKey,
        })
        continue
      }
      if (!blockerKey || blockerKey === targetKey) continue
      const blockerSpread = spreadByKey.get(blockerKey)
      if (!blockerSpread || !targetSpread) continue
      if (blockerSpread.binderId === targetSpread.binderId) {
        dependencies.get(targetKey).add(blockerKey)
      } else {
        crossBinderDependencies.push({
          taskId: String(task.id),
          afterId: String(afterId),
          spreadKey: targetKey,
          blockerSpreadKey: blockerKey,
        })
      }
    }
  }
  crossBinderDependencies.sort((left, right) => (
    compareSortText(left.taskId, right.taskId)
    || compareSortText(left.afterId, right.afterId)
  ))
  laterStepDependencies.sort((left, right) => (
    compareSortText(left.taskId, right.taskId)
    || compareSortText(left.afterId, right.afterId)
  ))

  const bindersInOrder = []
  const byBinder = new Map()
  for (const spread of spreads) {
    if (!byBinder.has(spread.binderId)) {
      byBinder.set(spread.binderId, [])
      bindersInOrder.push(spread.binderId)
    }
    byBinder.get(spread.binderId).push(spread)
  }
  const orderedSpreads = []
  for (const binderId of bindersInOrder) {
    const group = byBinder.get(binderId)
    const remaining = [...group]
    const placed = new Set()
    while (remaining.length > 0) {
      let index = remaining.findIndex(
        spread => [...dependencies.get(spread.key)].every(depKey => placed.has(depKey)),
      )
      if (index === -1) index = 0
      const [next] = remaining.splice(index, 1)
      placed.add(next.key)
      orderedSpreads.push(next)
    }
  }
  return {
    spreads: orderedSpreads,
    nonSpread,
    spreadByTaskId,
    crossBinderDependencies,
    laterStepDependencies,
  }
}

/** Pockets on any displayed spread whose current card is leaving somewhere. */
export function leavingSlots(tasks = []) {
  const result = new Map()
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task) continue
    const oldCopy = task.oldCopy && typeof task.oldCopy === 'object' ? task.oldCopy : null
    const source = oldCopy ? oldCopy.from : task.from
    const key = locationPocketKey(source)
    if (!key) continue
    const card = oldCopy ? oldCopy.card : task.card
    if (!result.has(key)) {
      result.set(key, {
        key,
        task,
        name: (oldCopy ? oldCopy.name : null) || card?.name || task.name || '',
        card,
        artKind: oldCopy ? (oldCopy.artKind || 'copy') : (task.artKind || 'copy'),
        scanItem: oldCopy ? oldCopy.scanItem || null : task.scanItem || null,
        jobId: oldCopy ? oldCopy.jobId ?? null : task.jobId ?? null,
        isSwap: Boolean(oldCopy),
      })
    }
  }
  return result
}

export function spreadProgress(spread, ticks = []) {
  const set = ticks instanceof Set ? ticks : tickSet(ticks)
  const tasks = Array.isArray(spread?.tasks) ? spread.tasks : []
  let done = 0
  for (const task of tasks) {
    if (set.has(String(task?.id))) done += 1
  }
  return { done, total: tasks.length, complete: tasks.length > 0 && done === tasks.length }
}

export function spreadComplete(spread, ticks = []) {
  return spreadProgress(spread, ticks).complete
}

export function firstIncompleteStep(spreads = [], ticks = []) {
  const found = (Array.isArray(spreads) ? spreads : []).find(
    spread => !spreadComplete(spread, ticks),
  )
  return found ? found.key : BOX_STEP
}

export function nextIncompleteStep(spreads = [], ticks = [], currentKey = null) {
  const list = Array.isArray(spreads) ? spreads : []
  const index = list.findIndex(spread => spread.key === currentKey)
  if (index === -1) return firstIncompleteStep(list, ticks)
  for (let offset = 1; offset <= list.length; offset += 1) {
    const spread = list[(index + offset) % list.length]
    if (!spreadComplete(spread, ticks)) return spread.key
  }
  return BOX_STEP
}

/**
 * The order to tick a spread's unticked tasks while respecting `after`.
 * Blocked tasks include those whose blocker is outside this spread or would
 * make a cycle.
 */
export function planSpreadTicks(spread, ticks = [], tasksById = new Map()) {
  const set = ticks instanceof Set ? new Set(ticks) : tickSet(ticks)
  const map = tasksById instanceof Map ? tasksById : new Map()
  const remaining = (Array.isArray(spread?.tasks) ? spread.tasks : [])
    .filter(task => task && !set.has(String(task.id)))
  const ordered = []
  while (remaining.length > 0) {
    const index = remaining.findIndex(
      task => !firstAfterBlocker(task, map, set),
    )
    if (index === -1) {
      return {
        ordered,
        blocked: remaining.map(task => ({
          task,
          blocker: firstAfterBlocker(task, map, set),
        })),
      }
    }
    const [task] = remaining.splice(index, 1)
    ordered.push(task)
    set.add(String(task.id))
  }
  return { ordered, blocked: [] }
}

/**
 * Tick every still-unticked task of a spread one at a time. sendTick receives
 * the task and the current rev and resolves with { rev, ticks }; its first
 * failure stops the sequence and is returned for the caller to show.
 */
/**
 * The order to untick a spread's ticked tasks: latest ticks first, and plan
 * order reversed when ticks share a timestamp, so dependants go before the
 * card they waited for.
 */
export function spreadUntickTaskIds(spread, ticks = {}) {
  const set = tickSet(ticks)
  const map = ticks && typeof ticks === 'object' && !(ticks instanceof Set) && !Array.isArray(ticks)
    ? ticks
    : {}
  const indexed = (Array.isArray(spread?.tasks) ? spread.tasks : [])
    .filter(task => task && set.has(String(task.id)))
    .map((task, index) => ({ task, index }))
  indexed.sort((left, right) => {
    const leftAt = String(map[String(left.task.id)]?.at || '')
    const rightAt = String(map[String(right.task.id)]?.at || '')
    if (leftAt !== rightAt) return rightAt.localeCompare(leftAt)
    return right.index - left.index
  })
  return indexed.map(entry => String(entry.task.id))
}

export async function runSpreadFill({ spread, ticks, tasksById, rev, sendTick }) {
  const plan = planSpreadTicks(spread, ticks, tasksById)
  let currentTicks = ticks instanceof Set ? new Set(ticks) : tickSet(ticks)
  let currentRev = rev
  for (const task of plan.ordered) {
    try {
      const answer = await sendTick(task, currentRev)
      if (answer?.ticks != null) {
        currentTicks = answer.ticks instanceof Set
          ? new Set(answer.ticks)
          : tickSet(answer.ticks)
      }
      if (answer?.rev != null) currentRev = Number(answer.rev)
    } catch (error) {
      return {
        ok: false,
        failed: task,
        error,
        ticks: currentTicks,
        rev: currentRev,
      }
    }
  }
  if (plan.blocked.length > 0) {
    return {
      ok: false,
      blocked: plan.blocked,
      ticks: currentTicks,
      rev: currentRev,
    }
  }
  return { ok: true, ticks: currentTicks, rev: currentRev }
}

function copyTaskBase(task) {
  const card = task?.card && typeof task.card === 'object' ? task.card : null
  const copy = task?.copy && typeof task.copy === 'object' ? task.copy : null
  return {
    id: task?.id == null ? '' : String(task.id),
    kind: task?.kind || 'move',
    name: card?.name || copy?.name || '',
    card: card || copy || null,
    scanItem: null,
    jobId: null,
    artKind: 'copy',
    from: task?.from && typeof task.from === 'object' ? task.from : { kind: 'none' },
    to: task?.to && typeof task.to === 'object' ? task.to : {},
    oldCopy: null,
    after: Array.isArray(task?.after) ? task.after.map(String) : [],
    changed: Boolean(task?.changed),
    changedReason: task?.changed_reason
      || (typeof task?.changed === 'string' ? task.changed : null),
    ordered: task?.ordered && typeof task.ordered === 'object' ? task.ordered : null,
    plannedWishes: Array.isArray(task?.planned_wishes)
      ? task.planned_wishes.filter(wish => wish && typeof wish === 'object')
      : [],
    raw: task,
  }
}

/**
 * Organise tasks move existing copies to a pocket, box or hold. An ordered
 * upgrade swap also moves the old ordered copy out to the holding binder; its
 * incoming copy comes from the source binder, not the old copy's pocket.
 */
export function adaptOrganiseTasks(tasks = []) {
  return (Array.isArray(tasks) ? tasks : []).filter(Boolean).map(task => {
    const base = copyTaskBase(task)
    if (base.kind === 'swap') {
      const incoming = task.card && typeof task.card === 'object' ? task.card : null
      const oldSnapshot = task.copy && typeof task.copy === 'object' ? task.copy : null
      const incomingFrom = incoming?.location && typeof incoming.location === 'object'
        ? incoming.location
        : base.from
      return {
        ...base,
        kind: 'swap',
        card: incoming,
        name: incoming?.name || oldSnapshot?.name || '',
        artKind: 'copy',
        from: incomingFrom,
        to: base.to,
        oldCopy: oldSnapshot ? {
          card: oldSnapshot,
          name: oldSnapshot.name || '',
          from: task.from && typeof task.from === 'object' ? task.from : { kind: 'none' },
          to: task.old_to && typeof task.old_to === 'object' ? task.old_to : { kind: 'hold' },
          scanItem: null,
          jobId: null,
          artKind: 'copy',
        } : null,
      }
    }
    return {
      ...base,
      card: task.card || task.copy || null,
      name: task.card?.name || task.copy?.name || '',
      artKind: 'copy',
    }
  })
}

/**
 * Sort guide tasks cover new cards from the starting binder (put/box/swap),
 * existing copies moved between pockets, and swaps whose old copy goes to the
 * holding binder. The incoming origin for a swap is the starting binder, not
 * the old copy's pocket.
 */
export function adaptGuideTasks(tasks = [], options = {}) {
  const {
    itemsById = new Map(),
    jobId = null,
    holdId = null,
    holdName = '',
    boxId = null,
    boxName = '',
  } = options
  const holdLocation = {
    kind: 'not_placed',
    binder_id: holdId,
    binder_name: holdName,
  }
  const boxLocation = {
    kind: 'box',
    binder_id: boxId,
    binder_name: boxName,
  }
  return (Array.isArray(tasks) ? tasks : []).filter(Boolean).map(task => {
    const kind = task.kind || 'put'
    const scanItem = task.item_id != null
      ? (itemsById instanceof Map ? itemsById.get(task.item_id) : itemsById?.[task.item_id]) || null
      : null
    if (kind === 'swap') {
      const oldCard = task.copy && typeof task.copy === 'object' ? task.copy : null
      const oldTo = task.old_to && typeof task.old_to === 'object' && task.old_to.kind
        ? task.old_to
        : { kind: 'hold', binder_id: holdId, binder_name: holdName }
      const base = copyTaskBase(task)
      return {
        ...base,
        kind: 'swap',
        name: task.card?.name || oldCard?.name || '',
        card: task.card || oldCard || null,
        scanItem,
        jobId,
        artKind: 'scan',
        from: holdLocation,
        to: task.to && typeof task.to === 'object' ? task.to : boxLocation,
        oldCopy: {
          card: oldCard,
          name: oldCard?.name || '',
          from: task.from && typeof task.from === 'object' ? task.from : { kind: 'none' },
          to: oldTo,
          scanItem: null,
          jobId: null,
          artKind: 'copy',
        },
      }
    }
    if (kind === 'put' || kind === 'box') {
      const base = copyTaskBase(task)
      return {
        ...base,
        kind,
        card: task.card || task.copy || null,
        name: task.card?.name || task.copy?.name || '',
        scanItem,
        jobId,
        artKind: 'scan',
        from: holdLocation,
      }
    }
    const base = copyTaskBase(task)
    const card = task.copy || task.card || null
    return {
      ...base,
      kind,
      card,
      name: card?.name || task.card?.name || task.copy?.name || '',
      artKind: task.item_id != null ? 'scan' : 'copy',
      scanItem,
      jobId,
    }
  })
}

// Lists follow the pocket numbering. A source heading repeats when the numbering
// returns to that source, so nobody is sent 1, 3, then back to 2.
export function sourceRuns(tasks, sourceName) {
  const runs = []
  for (const task of tasks) {
    const binder = sourceName(task)
    const last = runs[runs.length - 1]
    if (last?.binder === binder) last.tasks.push(task)
    else runs.push({ binder, tasks: [task] })
  }
  return runs
}
