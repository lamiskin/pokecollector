// Pure helpers for the "Your answers" screen in Sort new cards: grouping,
// deterministic scan ordering, answer controls and plain-word error text.
import { SORT_SECTIONS } from './sortSections.js'

export const SORT_ANSWER_FINISHES = Object.freeze([
  'Normal', 'Reverse Holo', 'Holo', 'First Edition',
])
export const SORT_ANSWER_CONDITIONS = Object.freeze(['Mint', 'NM', 'LP', 'MP', 'HP'])
export const SORT_ANSWER_ORDERED_ACTIONS = Object.freeze(['hold', 'after', 'skip'])

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function unique(values) {
  return Array.from(new Set((Array.isArray(values) ? values : []).filter(
    value => value !== undefined && value !== null && value !== '',
  )))
}

export function questionMentionsItem(question, itemId) {
  if (!question || typeof question !== 'object' || itemId === undefined || itemId === null) {
    return false
  }
  const wanted = Number(itemId)
  const add = value => value !== undefined && value !== null
    && typeof value !== 'boolean' && Number(value) === wanted
  if (add(question.item_id)) return true
  if (Array.isArray(question.item_ids) && question.item_ids.some(add)) return true
  if (Array.isArray(question.options) && question.options.some(option => (
    option && (add(option.item_id)
      || (Array.isArray(option.item_ids) && option.item_ids.some(add)))
  ))) return true
  if (Array.isArray(question.rows) && question.rows.some(row => row && add(row.item_id))) {
    return true
  }
  return false
}

/** An answer still needs the collector's attention before it is settled. */
export function answerNeedsLook(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (['ask', 'missing'].includes(entry.verdict)) return true
  if (entry.question) return true
  if (entry.reason === 'missing_card') return true
  if (entry.status === 'failed') return true
  if (!entry.verdict) return true
  return false
}

export function compareSortAnswers(left, right) {
  const leftPosition = Number(left?.position)
  const rightPosition = Number(right?.position)
  const leftHas = Number.isFinite(leftPosition)
  const rightHas = Number.isFinite(rightPosition)
  if (leftHas && rightHas && leftPosition !== rightPosition) {
    return leftPosition - rightPosition
  }
  if (leftHas !== rightHas) return leftHas ? -1 : 1
  const leftId = Number(left?.item_id)
  const rightId = Number(right?.item_id)
  if (Number.isFinite(leftId) && Number.isFinite(rightId) && leftId !== rightId) {
    return leftId - rightId
  }
  return String(left?.item_id ?? '').localeCompare(String(right?.item_id ?? ''))
}

export function sortAnswerList(answers = []) {
  return (Array.isArray(answers) ? answers : [])
    .filter(entry => entry && typeof entry === 'object')
    .slice()
    .sort(compareSortAnswers)
}

/**
 * Deterministic groups for the phone-friendly list: answers needing a look
 * first, then the rest in scan order. Filters narrow to one subset.
 */
export function groupSortAnswers(answers = [], filter = 'all') {
  const sorted = sortAnswerList(answers)
  const look = sorted.filter(answerNeedsLook)
  const rest = sorted.filter(entry => !answerNeedsLook(entry))
  const locked = sorted.filter(entry => entry.locked === true || entry.editable === false)
  const counts = {
    all: sorted.length,
    look: look.length,
    locked: locked.length,
  }
  if (filter === 'look') {
    return { groups: look.length ? [{ key: 'look', entries: look }] : [], counts }
  }
  if (filter === 'locked') {
    return { groups: locked.length ? [{ key: 'locked', entries: locked }] : [], counts }
  }
  const groups = []
  if (look.length) groups.push({ key: 'look', entries: look })
  if (rest.length) groups.push({ key: 'rest', entries: rest })
  return { groups, counts }
}

export function sortAnswerQuestionLabelKey(type) {
  return {
    finish: 'sortCards.answers.questions.finish',
    holo: 'sortCards.answers.questions.holo',
    colour: 'sortCards.answers.questions.section',
    trainer_kind: 'sortCards.answers.questions.section',
    unknown: 'sortCards.answers.questions.section',
    compare: 'sortCards.answers.questions.choose',
    keep_both: 'sortCards.answers.questions.choose',
    choose_copy: 'sortCards.answers.questions.choose',
    duplicate: 'sortCards.answers.questions.duplicate',
    spare: 'sortCards.answers.questions.spare',
    ordered_slot: 'sortCards.answers.questions.ordered',
    missing_card: 'sortCards.answers.questions.missingCard',
  }[type] || null
}

export function sortAnswerStageForTypes(types = [], fallback = null) {
  const list = (Array.isArray(types) ? types : [types]).filter(Boolean)
  for (const type of list) {
    const stage = {
      finish: 'finish',
      holo: 'finish',
      duplicate: 'choose',
      compare: 'choose',
      keep_both: 'choose',
      choose_copy: 'choose',
      colour: 'place',
      spare: 'place',
      ordered_slot: 'place',
      trainer_kind: 'place',
      unknown: 'place',
      missing_card: 'which_card',
    }[type]
    if (stage) return stage
  }
  return fallback || null
}

export function sortAnswerControlForTypes(types = [], fallback = null) {
  const list = (Array.isArray(types) ? types : [types]).filter(Boolean)
  for (const type of list) {
    const control = {
      finish: 'variant',
      holo: 'special',
      colour: 'section',
      trainer_kind: 'section',
      unknown: 'section',
      compare: 'decision',
      keep_both: 'decision',
      choose_copy: 'copies',
      duplicate: 'duplicate',
      spare: 'spare',
      ordered_slot: 'ordered',
      missing_card: 'card',
    }[type]
    if (control) return control
  }
  return fallback || null
}

export function sortAnswerErrorInfo(error, { itemName = '' } = {}) {
  const status = error?.response?.status ?? null
  const detail = error?.response?.data?.detail
  const code = detail && typeof detail === 'object' ? (detail.code || null) : null
  const serverMessage = typeof detail === 'string'
    ? detail
    : (detail && typeof detail === 'object' && typeof detail.message === 'string'
      ? detail.message
      : '')
  const info = {
    code,
    status,
    serverMessage,
    itemName,
    itemId: detail && typeof detail === 'object' ? (detail.item_id ?? null) : null,
    questionTypes: detail && typeof detail === 'object' && Array.isArray(detail.question_types)
      ? detail.question_types.filter(Boolean).map(String)
      : [],
    questionIds: detail && typeof detail === 'object' && Array.isArray(detail.question_ids)
      ? detail.question_ids.map(String)
      : [],
    key: 'sortCards.answers.errors.generic',
  }
  if (code === 'sort_answer_needs_question') {
    info.key = 'sortCards.answers.errors.needsQuestion'
    return info
  }
  info.key = {
    sort_answer_ticked: 'sortCards.answers.errors.ticked',
    sort_answer_blocked: 'sortCards.answers.errors.blocked',
    sort_answer_filed: 'sortCards.answers.errors.filed',
    stale_rev: 'sortCards.answers.errors.staleRev',
    sort_job_closed: 'sortCards.answers.errors.closed',
  }[code] || 'sortCards.answers.errors.generic'
  return info
}

export function formatSortAnswerErrorInfo(info, t) {
  const name = info?.itemName || t('sortCards.guide.newCard')
  if (info?.code === 'sort_answer_needs_question') {
    const labels = (info.questionTypes || [])
      .map(type => sortAnswerQuestionLabelKey(type))
      .filter(Boolean)
      .map(key => t(key))
    const questions = labels.length
      ? unique(labels).join(', ')
      : t('sortCards.answers.questions.another')
    return fill(t('sortCards.answers.errors.needsQuestion'), { name, questions })
  }
  if (info?.code === 'sort_answer_filed' && info.serverMessage) return info.serverMessage
  if (info?.key === 'sortCards.answers.errors.generic' && info?.serverMessage) {
    return info.serverMessage
  }
  return fill(t(info?.key || 'sortCards.answers.errors.generic'), { name })
}

/**
 * Which bounded controls apply to one answer entry, from the effective answer
 * plus the current view's questions, owned copies, places and holos.
 */
export function sortAnswerControlModel(entry, context = {}) {
  const {
    record = null,
    questions = [],
    places = {},
    holos = [],
    sections = [],
    choices = {},
  } = context
  const itemId = Number(entry?.item_id)
  const itemQuestions = (Array.isArray(questions) ? questions : [])
    .filter(question => question && questionMentionsItem(question, itemId))
  const questionOf = type => itemQuestions.find(question => question?.type === type) || null
  const copies = Array.isArray(record?.copies) ? record.copies.filter(Boolean) : []
  const movableCopies = copies.filter(copy => copy?.movable === true)
  const orderedUpgrade = entry?.ordered?.upgrade === true
    || record?.ordered?.upgrade === true
  const decisionQuestion = questionOf('choose_copy')
    || questionOf('compare')
    || questionOf('keep_both')
    || questionOf('duplicate')
  const decisionType = decisionQuestion?.type || null
  const canSwap = movableCopies.length === 1
    || (movableCopies.length > 1 && Boolean(entry?.copy_id))
    || copies.some(copy => copy?.location?.reason === 'ordered')
  const decisionShow = Boolean(
    copies.length || decisionType || entry?.decision || orderedUpgrade,
  )
  const decisionOptions = orderedUpgrade
    ? ['keep_both', 'keep']
    : decisionType === 'choose_copy'
      ? ['keep_both', 'keep']
      : decisionType === 'compare'
        ? [...(canSwap ? ['swap'] : []), 'keep_both', 'keep']
        : decisionType === 'keep_both'
          ? ['keep_both', 'keep']
          : [...(canSwap ? ['swap'] : []), 'keep_both', 'keep']
  const effectiveDecision = entry?.decision
    || (decisionOptions.includes(entry?.verdict) ? entry?.verdict : null)
  const copyOptions = movableCopies.length > 0 ? movableCopies : copies
  const copyShow = Boolean(entry?.copy_id)
    || copyOptions.length > 1
    || decisionType === 'choose_copy'

  const duplicateQuestion = questionOf('duplicate')
  const duplicateOptions = Array.isArray(duplicateQuestion?.options)
    ? duplicateQuestion.options.filter(Boolean)
    : []
  const duplicateShow = Boolean(duplicateQuestion)
    && duplicateOptions.length > 1
    && Number(duplicateQuestion.item_id) === itemId

  const finishQuestion = questionOf('finish')
  const finishQuestionOptions = Array.isArray(finishQuestion?.options)
    ? finishQuestion.options.map(option => option?.variant).filter(Boolean)
    : []
  const finishOptions = finishQuestionOptions.length
    ? unique([...finishQuestionOptions, entry?.variant])
    : unique([...SORT_ANSWER_FINISHES, entry?.variant])

  const sectionQuestion = questionOf('colour')
    || questionOf('trainer_kind')
    || questionOf('unknown')
  const offeredSections = sectionQuestion?.type === 'colour'
    && Array.isArray(sectionQuestion.sections)
    && sectionQuestion.sections.length
    ? sectionQuestion.sections
    : (Array.isArray(sections) && sections.length ? sections : SORT_SECTIONS)
  const sectionOptions = unique([...offeredSections, entry?.section])

  const orderedQuestion = questionOf('ordered_slot')
  const orderedRow = Array.isArray(orderedQuestion?.rows)
    ? orderedQuestion.rows.find(row => row && Number(row.item_id) === itemId) || null
    : null
  const entryOrdered = entry?.ordered && typeof entry.ordered === 'object'
    ? entry.ordered
    : null
  const orderedAction = SORT_ANSWER_ORDERED_ACTIONS.includes(entry?.ordered_action)
    ? entry.ordered_action
    : (SORT_ANSWER_ORDERED_ACTIONS.includes(entryOrdered?.action)
      ? entryOrdered.action
      : (SORT_ANSWER_ORDERED_ACTIONS.includes(record?.ordered?.action)
        ? record.ordered.action
        : null))
  const orderedShow = Boolean(
    orderedRow
    || entry?.ordered_action
    || record?.ordered_action
    || (entryOrdered
      && !entryOrdered.upgrade
      && [undefined, null, 'ask', ...SORT_ANSWER_ORDERED_ACTIONS].includes(entryOrdered.action)),
  )
  const orderedAfterAvailable = typeof entry?.ordered_after_available === 'boolean'
    ? entry.ordered_after_available
    : (orderedRow ? orderedRow.after != null : null)

  const spareQuestion = questionOf('spare')
  const unitPlace = entry?.unit_key && places?.[entry.unit_key]
    ? places[entry.unit_key]
    : null
  const spareInfo = spareQuestion?.spare
    || (unitPlace?.full && unitPlace?.spare ? unitPlace.spare : null)
    || null
  const spareShow = Boolean(
    typeof entry?.accept_spare === 'boolean' || spareQuestion || spareInfo,
  )

  const holoEntry = (Array.isArray(holos) ? holos : [])
    .find(item => item && Number(item.item_id) === itemId) || null
  const holoQuestion = questionOf('holo')
  const specialShow = Boolean(
    typeof entry?.special === 'boolean'
    || holoEntry
    || holoQuestion
    || record?.question === 'holo',
  )
  const specialValue = typeof entry?.special === 'boolean'
    ? entry.special
    : (typeof holoEntry?.special === 'boolean' ? holoEntry.special : null)

  const winner = entry?.duplicate_winner
    ?? (choices && typeof choices === 'object'
      ? choices[String(duplicateQuestion?.item_id)]?.duplicate_winner
      : null)

  return {
    itemId,
    questionTypes: unique(itemQuestions.map(question => question.type)),
    decision: {
      show: decisionShow,
      value: entry?.decision ?? null,
      effective: effectiveDecision,
      options: decisionOptions,
      canSwap,
      orderedUpgrade,
      kind: decisionType,
    },
    copies: {
      show: copyShow,
      options: copyOptions,
      chosen: entry?.copy_id || record?.chosen_copy || null,
    },
    duplicate: {
      show: duplicateShow,
      question: duplicateQuestion,
      options: duplicateOptions,
      winner: winner ?? null,
    },
    variant: {
      show: true,
      value: entry?.variant ?? null,
      options: finishOptions,
    },
    condition: {
      show: true,
      value: entry?.condition ?? null,
      options: unique([...SORT_ANSWER_CONDITIONS, entry?.condition]),
    },
    section: {
      show: true,
      value: entry?.section ?? null,
      options: sectionOptions,
    },
    ordered: {
      show: orderedShow,
      value: orderedAction,
      afterAvailable: orderedAfterAvailable,
    },
    spare: {
      show: spareShow,
      value: typeof entry?.accept_spare === 'boolean' ? entry.accept_spare : null,
      spare: spareInfo,
      boxBinderId: entry?.box_binder_id ?? null,
    },
    special: {
      show: specialShow,
      value: specialValue,
    },
    card: { show: true },
  }
}
