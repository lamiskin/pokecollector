// "Organise my cards": pure helpers for grouping tasks by current location,
// tick progress, `after` blockers and preview answer keys.

/** Normalise a ticks payload (array, Set or {id: ...} object) to a Set of strings. */
export function tickSet(ticks) {
  if (ticks instanceof Set) return new Set(Array.from(ticks, value => String(value)))
  if (Array.isArray(ticks)) return new Set(ticks.map(value => String(value)))
  if (ticks && typeof ticks === 'object') return new Set(Object.keys(ticks))
  return new Set()
}

export function taskIdOf(task) {
  return task?.id == null ? '' : String(task.id)
}

export function taskMap(tasks = []) {
  const map = new Map()
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task) continue
    const id = taskIdOf(task)
    if (id) map.set(id, task)
  }
  return map
}

export function isTaskTicked(task, ticks) {
  const set = ticks instanceof Set ? ticks : tickSet(ticks)
  return set.has(taskIdOf(task))
}

/**
 * Tasks grouped by where each card is now: binder, then page, with
 * "Not placed" groups last. Group keys are independent of binder names so
 * they stay stable while the binder list loads.
 */
export function groupOrganiseTasks(tasks = [], { binders = [] } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : []
  const binderList = Array.isArray(binders) ? binders : []
  const binderIndex = new Map(binderList.map((binder, index) => [Number(binder.id), index]))
  const binderNames = new Map(binderList.map(binder => [Number(binder.id), binder.name]))
  const groups = []
  const byKey = new Map()
  for (const task of list) {
    const from = task?.from && typeof task.from === 'object' ? task.from : {}
    const binderId = from.binder_id != null ? Number(from.binder_id) : null
    const isPocket = from.kind === 'pocket' && from.page != null
    const page = isPocket ? Number(from.page) : null
    const key = isPocket
      ? `pocket:${binderId ?? 'none'}:${page}`
      : `not_placed:${binderId ?? 'none'}`
    let group = byKey.get(key)
    if (!group) {
      const suppliedName = typeof from.binder_name === 'string' && from.binder_name
        ? from.binder_name
        : ''
      const knownName = binderId != null ? (binderNames.get(binderId) || '') : ''
      group = {
        key,
        binderId,
        binderName: suppliedName || knownName,
        page,
        notPlaced: !isPocket,
        order: binderId != null && binderIndex.has(binderId)
          ? binderIndex.get(binderId)
          : Number.MAX_SAFE_INTEGER,
        tasks: [],
      }
      byKey.set(key, group)
      groups.push(group)
    }
    group.tasks.push(task)
  }
  groups.sort((a, b) => {
    if (a.notPlaced !== b.notPlaced) return a.notPlaced ? 1 : -1
    if (a.order !== b.order) return a.order - b.order
    if (a.binderName !== b.binderName) return a.binderName.localeCompare(b.binderName)
    if (a.binderId !== b.binderId) return (a.binderId ?? 0) - (b.binderId ?? 0)
    if (!a.notPlaced && a.page !== b.page) return (a.page ?? 0) - (b.page ?? 0)
    return 0
  })
  return groups
}

export function organiseProgress(tasks = [], ticks = []) {
  const set = ticks instanceof Set ? ticks : tickSet(ticks)
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : []
  let done = 0
  for (const task of list) {
    if (set.has(taskIdOf(task))) done += 1
  }
  return { done, total: list.length }
}

export function groupProgress(group, ticks = []) {
  const set = ticks instanceof Set ? ticks : tickSet(ticks)
  const tasks = Array.isArray(group?.tasks) ? group.tasks : []
  let done = 0
  for (const task of tasks) {
    if (set.has(taskIdOf(task))) done += 1
  }
  return { done, total: tasks.length, complete: tasks.length > 0 && done === tasks.length }
}

/** The task ids a task must wait for (from its `after` list). */
export function taskAfterIds(task) {
  const after = task?.after
  if (Array.isArray(after)) return after.map(String).filter(Boolean)
  if (typeof after === 'string' && after) return [after]
  return []
}

/**
 * The first task in `after` that is still unticked, or null when the task may
 * be ticked. Unknown ids are ignored (they cannot block the list).
 */
export function firstAfterBlocker(task, tasksById, ticks = []) {
  const set = ticks instanceof Set ? ticks : tickSet(ticks)
  const byId = tasksById instanceof Map ? tasksById : taskMap()
  for (const id of taskAfterIds(task)) {
    if (set.has(id)) continue
    const blocker = byId.get(id)
    if (blocker) return blocker
  }
  return null
}

export function changedReason(taskId, changed) {
  if (!changed || typeof changed !== 'object' || Array.isArray(changed)) return null
  const key = String(taskId)
  if (!Object.prototype.hasOwnProperty.call(changed, key)) return null
  const value = changed[key]
  if (!value) return null
  return typeof value === 'string' ? value : true
}

/** Stable id used by the preview's holo list and `special_copy_ids`. */
export function holoCopyId(entry) {
  const value = entry?.copy_id ?? entry?.id ?? entry?.item_id
  return value == null ? '' : String(value)
}

/** The `answers` key for a family with no colour: "<line_id>:<lang>". */
export function colourAnswerKey(entry) {
  const line = entry?.line_id ?? entry?.key ?? ''
  const lang = entry?.lang != null ? String(entry.lang) : ''
  return lang ? `${line}:${lang}` : String(line)
}

/** How many cards the tick list will contain: sections, box and hold. */
export function previewTaskCount(counts) {
  const place = Number(counts?.place) || 0
  const box = Number(counts?.box) || 0
  const hold = Number(counts?.hold) || 0
  return place + box + hold
}

export function movesOthersList(movesOthers) {
  if (Array.isArray(movesOthers)) return movesOthers
  if (movesOthers && typeof movesOthers === 'object' && Array.isArray(movesOthers.cards)) {
    return movesOthers.cards
  }
  return []
}

/** Ordered-section swap offers in the preview, in their stable order. */
export function orderedOffersList(preview) {
  const offers = preview?.ordered_offers
  if (!Array.isArray(offers)) return []
  return offers.filter(offer => offer && typeof offer === 'object')
}

/** The stable key for one ordered swap offer. */
export function orderedOfferKey(offer) {
  const value = offer?.copy_id ?? offer?.id
  return value == null ? '' : String(value)
}

/** The distinguishable copy options for one ordered swap offer. */
export function orderedOfferOptions(offer) {
  const options = Array.isArray(offer?.options)
    ? offer.options.filter(option => option && typeof option === 'object')
    : []
  if (options.length) return options
  if (!offer) return []
  return [{
    copy_id: offer.copy_id,
    card_id: offer.card_id,
    name: offer.name,
    rarity: offer.rarity,
    variant: offer.variant,
    condition: offer.condition,
    set_id: offer.set_id,
    number: offer.number,
    card: offer.card,
    from: offer.from,
  }]
}

export function orderedOfferRecommendedCopyId(offer) {
  const value = offer?.recommended_copy_id
  return value == null ? null : String(value)
}

/**
 * The selected copy for an offer: a current local pick wins, then a local
 * swap entry, then the server's chosen/recommended copy, then the only option.
 */
export function orderedOfferSelectedCopyId(offer, choices, picks = {}) {
  const options = orderedOfferOptions(offer)
  const ids = new Set(options.map(option => String(option.copy_id)).filter(Boolean))
  const key = orderedOfferKey(offer)
  const pickValue = picks && typeof picks === 'object' ? picks[key] : null
  if (pickValue != null && ids.has(String(pickValue))) return String(pickValue)
  const local = choices && typeof choices === 'object' && !Array.isArray(choices)
    ? choices
    : {}
  const localSwap = options.find(option => local[String(option.copy_id)] === 'swap')
  if (localSwap) return String(localSwap.copy_id)
  if (local[key] === 'swap' && ids.has(key)) return key
  if (offer?.chosen_copy_id != null && ids.has(String(offer.chosen_copy_id))) {
    return String(offer.chosen_copy_id)
  }
  const recommended = orderedOfferRecommendedCopyId(offer)
  if (recommended && ids.has(recommended)) return recommended
  if (options.length === 1) return String(options[0].copy_id)
  return null
}

/**
 * The answer for one ordered swap offer: a local answer wins, then the
 * server's echoed choice; anything else is unanswered.
 */
export function orderedOfferChoice(offer, choices) {
  const options = orderedOfferOptions(offer)
  const local = choices && typeof choices === 'object' && !Array.isArray(choices)
    ? choices
    : {}
  const key = orderedOfferKey(offer)
  if (options.some(option => local[String(option.copy_id)] === 'swap')) return 'swap'
  if (local[key] === 'swap' || local[key] === 'keep') return local[key]
  if (options.some(option => local[String(option.copy_id)] === 'keep')) return 'keep'
  if (offer?.choice === 'swap' || offer?.choice === 'keep') return offer.choice
  return null
}

/** The `ordered_swaps` request field: only real answered offers are sent. */
export function orderedSwapPayload(choices) {
  const payload = {}
  if (!choices || typeof choices !== 'object' || Array.isArray(choices)) return payload
  for (const [key, value] of Object.entries(choices)) {
    if (value === 'swap' || value === 'keep') payload[String(key)] = value
  }
  return payload
}
