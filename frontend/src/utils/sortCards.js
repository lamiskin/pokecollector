// Sort new cards (steps 3): the saved setup, the sort-mode Live scan session,
// and the guided screen rules. Pure and DOM-free so tests and scripts can drive
// them without a browser.
import { CARD_VARIANTS } from './cardVariants.js'
import { DEFAULT_SCAN_CONDITION, SCAN_CONDITIONS } from './scanDefaults.js'
import { isAutoApproved } from './scanGroups.js'

export const SORT_ROOMS = Object.freeze([4, 8, 12])
export const SORT_FINISH_OPTIONS = Object.freeze(['', 'Normal', 'Reverse Holo', 'Holo'])
export const SORT_STAGES = Object.freeze([
  'which_card', 'finish', 'scan_check', 'choose', 'place', 'check', 'piles', 'list',
])
export const SORT_STAGE_TOTAL = 8
export const SORT_STAGE_STEP = Object.freeze({
  which_card: 2, finish: 2, scan_check: 3, choose: 4, place: 5, check: 6, piles: 7, list: 8,
})
export const SORT_ACTIVE_STATUSES = new Set(['pending', 'processing', 'retrying'])
export const SORT_CHOOSE_QUESTION_TYPES = new Set(['compare', 'keep_both', 'choose_copy', 'duplicate'])
export const SORT_PLACE_QUESTION_TYPES = new Set(['trainer_kind', 'unknown', 'spare', 'colour', 'ordered_slot'])

const positiveId = value => {
  if (typeof value === 'boolean') return null
  if (Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim()) && Number(value) > 0) {
    return Number(value)
  }
  return null
}

/** The setup the form edits, normalised like the server's copy. */
export function normalizeSortSetup(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const variant = typeof source.variant === 'string' && CARD_VARIANTS.includes(source.variant)
    ? source.variant
    : ''
  const condition = SCAN_CONDITIONS.includes(source.condition)
    ? source.condition
    : DEFAULT_SCAN_CONDITION
  const room = Number(source.room)
  return {
    holdBinderId: positiveId(source.holdBinderId),
    boxBinderId: positiveId(source.boxBinderId),
    variant,
    condition,
    room: SORT_ROOMS.includes(room) ? room : 4,
  }
}

export function sortSetupReady(setup) {
  const normalized = normalizeSortSetup(setup)
  return normalized.holdBinderId !== null
    && normalized.boxBinderId !== null
    && normalized.holdBinderId !== normalized.boxBinderId
}

export function sortSetupPayload(setup) {
  const normalized = normalizeSortSetup(setup)
  return {
    holdBinderId: normalized.holdBinderId,
    boxBinderId: normalized.boxBinderId,
    variant: normalized.variant || null,
    condition: normalized.condition,
    room: normalized.room,
  }
}

/**
 * Sort mode's Live scan session, built from the sort setup and the collector's
 * remembered language (read only: sort mode never writes Live scan's setup or
 * review defaults). Owned caveats and set-aside rules are off while sorting:
 * every new card is compared in the sort screens instead.
 */
export function buildSortLiveSession(sortSetup, { lang = 'en' } = {}) {
  const setup = normalizeSortSetup(sortSetup)
  const language = ['en', 'ja', 'mixed'].includes(lang) ? lang : 'en'
  return {
    binderId: setup.holdBinderId !== null ? String(setup.holdBinderId) : '',
    lang: language,
    variant: setup.variant || '',
    condition: setup.condition || '',
    owned: { levels: [], scope: 'collection', binderIds: [] },
    setAside: { minValue: null, artists: [] },
    duplicates: 'off',
    setHint: null,
    setHintName: null,
  }
}

export function hasActiveSortItems(items = []) {
  return (Array.isArray(items) ? items : []).some(item => item && SORT_ACTIVE_STATUSES.has(item.status))
}

/** Scans the collector has to settle: not resolved, not agreed, not chosen. */
export function unsureSortItems(items = [], choices = {}) {
  return (Array.isArray(items) ? items : []).filter(item => {
    if (!item || item.resolved) return false
    if (item.status !== 'done' && item.status !== 'failed') return false
    if (isAutoApproved(item)) return false
    const choice = choices?.[String(item.id)]
    return !(choice && typeof choice === 'object' && typeof choice.card_id === 'string' && choice.card_id)
  })
}

/**
 * The scan-check list: every scanned photo in first-scanned-first order, with
 * its detected card (or none) resolved from the sort view's verdicts.
 */
export function sortScanCheckRows(items = [], verdicts = {}) {
  const verdictMap = verdicts instanceof Map
    ? verdicts
    : new Map(Object.entries(verdicts && typeof verdicts === 'object' ? verdicts : {}))
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  return list
    .map(item => {
      const record = verdictMap.get(String(item.id)) || null
      const context = sortRecognizedSummary(item)
      const dismissed = item.reviewOutcome?.result === 'dismissed'
      const detected = Boolean(
        record
        && record.card_id
        && record.verdict !== 'missing'
        && !dismissed,
      )
      const setName = detected ? (record.set_id || record.set || '') : ''
      const cardNumber = detected ? (record.number || '') : ''
      return {
        item,
        record,
        detected,
        dismissed,
        photoNumber: Number(item.position ?? 0) + 1,
        name: detected ? (record.name || context.name || '') : '',
        setName,
        number: cardNumber ? String(cardNumber) : '',
        meta: [setName, cardNumber ? `#${cardNumber}` : null].filter(Boolean).join(' · '),
        variant: detected ? (record.variant || item.captureDefaults?.variant || '') : '',
        condition: detected ? (record.condition || item.captureDefaults?.condition || '') : '',
        contextName: context.name,
        contextMeta: context.meta,
      }
    })
    .sort((left, right) => {
      const leftPosition = Number.isFinite(Number(left.item.position))
        ? Number(left.item.position)
        : Number.MAX_SAFE_INTEGER
      const rightPosition = Number.isFinite(Number(right.item.position))
        ? Number(right.item.position)
        : Number.MAX_SAFE_INTEGER
      if (leftPosition !== rightPosition) return leftPosition - rightPosition
      return String(left.item.id ?? '').localeCompare(String(right.item.id ?? ''))
    })
}

/** Recognised scanner text for a scan item, with only the fields present. */
export function sortRecognizedSummary(item) {
  const recognized = item?.recognized && typeof item.recognized === 'object'
    ? item.recognized
    : {}
  const name = recognized.name || recognized.name_en || recognized.text || ''
  const number = recognized.number_local || recognized.number || ''
  const set = recognized.set_code || recognized.set || ''
  const rarity = recognized.rarity || ''
  const meta = [set, number ? `#${number}` : null, rarity].filter(Boolean).join(' · ')
  const fallbackName = Array.isArray(item?.matches) && item.matches[0]?.name
    ? item.matches[0].name
    : ''
  return { name: name || fallbackName, meta }
}

/**
 * Unanswered photos with no card suggestions at all: the photos a bulk skip
 * would hide. They stay visible in the list until the collector skips them.
 */
export function noSuggestionSortItems(items = [], choices = {}) {
  return (Array.isArray(items) ? items : []).filter(item => {
    if (!item || item.resolved) return false
    if (item.status !== 'done' && item.status !== 'failed') return false
    if (isAutoApproved(item)) return false
    const matches = Array.isArray(item.matches) ? item.matches.filter(Boolean) : []
    if (matches.length) return false
    const choice = choices?.[String(item.id)]
    return !(choice && typeof choice === 'object' && typeof choice.card_id === 'string' && choice.card_id)
  })
}

export function sortQuestions(view, types) {
  const wanted = types instanceof Set ? types : new Set(types || [])
  return (Array.isArray(view?.questions) ? view.questions : [])
    .filter(question => question && wanted.has(question.type))
}

export function finishSortQuestions(view) {
  return sortQuestions(view, ['finish'])
}

export function holoSortQuestions(view) {
  return sortQuestions(view, ['holo'])
}

export function chooseSortQuestions(view) {
  return sortQuestions(view, SORT_CHOOSE_QUESTION_TYPES)
    .filter(question => question?.blocking !== false)
}

export function placeSortQuestions(view) {
  return sortQuestions(view, SORT_PLACE_QUESTION_TYPES)
}

export function missingSortQuestions(view) {
  return sortQuestions(view, ['missing_card'])
}

export function sortVerdicts(view) {
  return Object.values(view?.verdicts && typeof view.verdicts === 'object' ? view.verdicts : {})
}

export function sortCheckCardCount(view) {
  const verdicts = view?.verdicts && typeof view.verdicts === 'object' ? view.verdicts : {}
  return Object.keys(verdicts).length
}

/** An ordered-section card answered Hold stays in the starting binder. */
export function orderedHoldSortRecord(record) {
  return record?.ordered?.action === 'hold' || record?.ordered_action === 'hold'
}

const STAYING_VERDICTS = new Set(['keep', 'same', 'stay'])

export function isStayingSortRecord(record) {
  return Boolean(record)
    && (STAYING_VERDICTS.has(record.verdict) || orderedHoldSortRecord(record))
}

/** What still blocks the Check step, earliest stage first. */
export function checkBlockers(view) {
  if (!view) return []
  const items = Array.isArray(view.items) ? view.items : []
  const choices = view.choices && typeof view.choices === 'object' ? view.choices : {}
  const blockers = []
  const activeCount = items.filter(item => item && SORT_ACTIVE_STATUSES.has(item.status)).length
  if (activeCount > 0) {
    blockers.push({ stage: 'which_card', reason: 'processing', count: activeCount })
  }
  const whichCardCount = unsureSortItems(items, choices).length + missingSortQuestions(view).length
  if (whichCardCount > 0) {
    blockers.push({ stage: 'which_card', reason: 'which_card', count: whichCardCount })
  }
  const finishCount = finishSortQuestions(view).length + holoSortQuestions(view).length
  if (finishCount > 0) blockers.push({ stage: 'finish', reason: 'finish', count: finishCount })
  const chooseCount = chooseSortQuestions(view).length
  if (chooseCount > 0) blockers.push({ stage: 'choose', reason: 'choose', count: chooseCount })
  const placeCount = placeSortQuestions(view).length
  if (placeCount > 0) blockers.push({ stage: 'place', reason: 'place', count: placeCount })
  return blockers
}

/**
 * Where a refreshed page or another phone resumes: the first stage with
 * something unanswered, else a requested stage, the saved stage, or the first
 * screen with something to decide.
 */
export function initialSortStage(view, requestedStage = null) {
  if (!view) return 'which_card'
  if (hasActiveSortItems(view.items)) return 'which_card'
  const choices = view.choices && typeof view.choices === 'object' ? view.choices : {}
  if (unsureSortItems(view.items, choices).length) return 'which_card'
  if (view.plan && typeof view.plan === 'object' && Array.isArray(view.plan.tasks)) {
    const planStages = ['check', 'piles', 'list']
    if (requestedStage && planStages.includes(requestedStage)) return requestedStage
    if (typeof choices._stage === 'string' && planStages.includes(choices._stage)) {
      return choices._stage
    }
    return 'list'
  }
  if (missingSortQuestions(view).length) return 'which_card'
  if (finishSortQuestions(view).length) return 'finish'
  if (holoSortQuestions(view).length) return 'finish'
  if (requestedStage && SORT_STAGES.includes(requestedStage)) return requestedStage
  const saved = choices._stage
  if (typeof saved === 'string' && SORT_STAGES.includes(saved)) return saved
  if (Array.isArray(view.items) && view.items.length > 0) return 'scan_check'
  if (chooseSortQuestions(view).length) return 'choose'
  if (placeSortQuestions(view).length) return 'place'
  const needsChoice = sortVerdicts(view).some(verdict => (
    (Array.isArray(verdict.copies) && verdict.copies.length > 0)
    || ['swap', 'keep', 'same', 'keep_both'].includes(verdict.verdict)
  ))
  return needsChoice ? 'choose' : 'place'
}

export function stageBlocked(view, stage) {
  if (!view) return true
  if (hasActiveSortItems(view.items)) return true
  const choices = view.choices && typeof view.choices === 'object' ? view.choices : {}
  if (stage === 'which_card') {
    return unsureSortItems(view.items, choices).length > 0
      || missingSortQuestions(view).length > 0
  }
  if (stage === 'finish') {
    return finishSortQuestions(view).length > 0 || holoSortQuestions(view).length > 0
  }
  if (stage === 'scan_check' || stage === 'piles') return false
  if (stage === 'choose') return chooseSortQuestions(view).length > 0
  if (stage === 'place') return placeSortQuestions(view).length > 0
  if (stage === 'check') return checkBlockers(view).length > 0
  if (stage === 'list') {
    return !(view.plan && typeof view.plan === 'object' && Array.isArray(view.plan.tasks))
  }
  return false
}

export function nextSortStage(stage) {
  const index = SORT_STAGES.indexOf(stage)
  return index >= 0 && index < SORT_STAGES.length - 1 ? SORT_STAGES[index + 1] : stage
}

export function previousSortStage(stage) {
  const index = SORT_STAGES.indexOf(stage)
  return index > 0 ? SORT_STAGES[index - 1] : stage
}

export function sortStageChoices(choices = {}) {
  const source = choices && typeof choices === 'object' ? choices : {}
  return {
    cardId: itemId => {
      const entry = source[String(itemId)]
      return entry && typeof entry === 'object' && typeof entry.card_id === 'string'
        ? entry.card_id
        : null
    },
    answer: (itemId, patch) => ({ [String(itemId)]: patch }),
  }
}

/** Scan items still to add through resolve-and-add, with their settled verdict. */
export function sortItemsToFile(view) {
  const items = Array.isArray(view?.items) ? view.items : []
  const verdicts = view?.verdicts && typeof view.verdicts === 'object' ? view.verdicts : {}
  return items
    .filter(item => item && !item.resolved && !SORT_ACTIVE_STATUSES.has(item.status))
    .map(item => ({ item, record: verdicts[String(item.id)] || null }))
}

/** The resolve-and-add body for a sort item: starting binder, chosen finish and condition. */
export function sortFilingPayload(record, item, setup) {
  const match = Array.isArray(item?.matches)
    ? item.matches.find(entry => String(entry?.id) === String(record?.card_id))
    : null
  const variant = record?.variant || item?.captureDefaults?.variant || setup?.variant || 'Normal'
  const condition = record?.condition || item?.captureDefaults?.condition || setup?.condition || 'NM'
  const lang = record?.lang || item?.captureDefaults?.lang || 'en'
  return {
    card_id: record?.card_id,
    confirmed_card_id: record?.tcg_card_id || match?.tcg_card_id || null,
    quantity: 1,
    condition,
    variant,
    printing_details: [],
    lang,
    binder_id: setup?.holdBinderId,
    review_group: isAutoApproved(item) ? 'autoApproved' : 'needsReview',
  }
}

/** Frozen plan tasks grouped by target binder, then page; box tasks follow their binder. */
export function groupPlanTasks(view, binders = []) {
  const plan = view?.plan && typeof view.plan === 'object' ? view.plan : null
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  const names = new Map((Array.isArray(binders) ? binders : []).map(binder => [Number(binder.id), binder.name]))
  const groups = []
  const byKey = new Map()
  for (const task of tasks) {
    const to = task?.to && typeof task.to === 'object' ? task.to : {}
    const binderId = to.binder_id != null ? Number(to.binder_id) : null
    const page = to.kind === 'pocket' && to.page != null ? Number(to.page) : null
    const key = `${binderId ?? 'none'}:${page ?? 'none'}`
    let group = byKey.get(key)
    if (!group) {
      group = {
        key,
        binderId,
        binderName: binderId != null ? (names.get(binderId) || `#${binderId}`) : '',
        page,
        tasks: [],
      }
      byKey.set(key, group)
      groups.push(group)
    }
    group.tasks.push(task)
  }
  return groups
}
