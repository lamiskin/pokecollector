// The Sort new cards review step: one stack-ordered list of questions built
// from the scan items, verdicts, questions and saved choices, plus the pure
// helpers for answering, skipping and moving on. DOM-free so tests can drive it.
import { isAutoApproved } from './scanGroups.js'
import { sortRecognizedSummary, hasActiveSortItems } from './sortCards.js'
import {
  compareReverseScan,
  scanPositionOf,
  scanPositionForId,
  maxScanPositionForIds,
} from './sortOrder.js'
import { SORT_SECTIONS } from './sortSections.js'

export const REVIEW_STEPS = Object.freeze(['scan', 'review', 'piles', 'put_away'])
export const REVIEW_STEP_TOTAL = 4
export const REVIEW_STEP_NUMBER = Object.freeze({
  scan: 1, review: 2, piles: 3, put_away: 4,
})
export const REVIEW_STEP_LABELS = Object.freeze({
  scan: 'sortCards.guide.steps.scan',
  review: 'sortCards.guide.steps.review',
  piles: 'sortCards.guide.steps.piles',
  put_away: 'sortCards.guide.steps.putAway',
})

export const REVIEW_FINISH_CYCLE = Object.freeze(['Normal', 'Reverse Holo', 'Holo'])
export const REVIEW_DECISIONS = Object.freeze(['swap', 'keep', 'keep_both'])
export const REVIEW_ORDERED_ACTIONS = Object.freeze(['hold', 'after', 'skip'])
export const REVIEW_EMPTY_TYPES = Object.freeze(['empty', 'missing_card'])
export const REVIEW_PLACE_TYPES = Object.freeze([
  'trainer_kind', 'unknown', 'colour', 'spare', 'ordered_slot',
])
export const REVIEW_CHOOSE_TYPES = Object.freeze([
  'duplicate', 'compare', 'keep_both', 'choose_copy',
])

const CLEAR_SKIP = Object.freeze({ skipped: null, skipped_question: null })

const CHOOSE_QUESTION_TYPES = new Set(['compare', 'keep_both', 'choose_copy'])
const PLACE_QUESTION_TYPES = new Set([
  'trainer_kind', 'unknown', 'colour', 'spare', 'ordered_slot',
])
const TYPE_RANK = {
  empty: 0,
  missing_card: 1,
  which_card: 1,
  finish: 2,
  holo: 3,
  duplicate: 4,
  compare: 5,
  keep_both: 5,
  choose_copy: 5,
  ordered_slot: 6,
  trainer_kind: 7,
  unknown: 7,
  colour: 7,
  spare: 8,
}

function asId(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null
  }
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function reviewChoices(view) {
  return asObject(view?.choices)
}

export function reviewItemChoice(view, itemId) {
  const choices = reviewChoices(view)
  return asObject(choices[String(itemId)])
}

export function reviewItemSkipped(view, itemId) {
  return reviewItemChoice(view, itemId).skipped === true
}

export function reviewItems(view) {
  return (Array.isArray(view?.items) ? view.items : [])
    .filter(item => item && item.id != null)
}

export function reviewItemsById(view) {
  return new Map(reviewItems(view).map(item => [Number(item.id), item]))
}

export function reviewVerdicts(view) {
  const source = asObject(view?.verdicts)
  return Object.values(source).filter(record => record && record.item_id != null)
}

export function reviewVerdictsById(view) {
  return new Map(reviewVerdicts(view).map(record => [String(record.item_id), record]))
}

export function reviewItemQuestionIds(question) {
  const ids = []
  const add = value => {
    const id = asId(value)
    if (id != null && !ids.includes(id)) ids.push(id)
  }
  if (!question || typeof question !== 'object') return ids
  add(question.item_id)
  for (const value of Array.isArray(question.item_ids) ? question.item_ids : []) add(value)
  for (const option of Array.isArray(question.options) ? question.options : []) {
    if (!option || typeof option !== 'object') continue
    add(option.item_id)
    for (const value of Array.isArray(option.item_ids) ? option.item_ids : []) add(value)
  }
  for (const row of Array.isArray(question.rows) ? question.rows : []) {
    if (row && typeof row === 'object') add(row.item_id)
  }
  return ids
}

export function reviewQuestionMentionsItem(question, itemId) {
  const wanted = asId(itemId)
  if (wanted == null) return false
  return reviewItemQuestionIds(question).includes(wanted)
}

function itemMatches(item) {
  return (Array.isArray(item?.matches) ? item.matches : [])
    .filter(match => match && typeof match === 'object')
}

function itemDismissed(item) {
  return (item?.reviewOutcome && item.reviewOutcome.result === 'dismissed')
    || (item?.resolved === true && item?.reviewOutcome?.result === 'dismissed')
}

function matchIndexFor(item, cardId) {
  if (cardId == null) return -1
  return itemMatches(item).findIndex(match => String(match.id) === String(cardId))
}

function cardRecordFromMatch(match) {
  if (!match) return null
  return {
    card_id: match.id || null,
    name: match.name || match.tcg_card_id || '',
    set: match.set,
    set_id: match.set_id || match.set,
    number: match.number,
    rarity: match.rarity,
    images_small: match.images_small || match.image || null,
    images_large: match.images_large || match.image_hd || match.image || null,
  }
}

export function reviewQuestionOptionMeta(option) {
  if (!option || typeof option !== 'object') return ''
  const bits = [
    option.set_id || option.set || '',
    option.number ? `#${option.number}` : '',
    option.rarity || '',
  ].filter(Boolean)
  return bits.join(' · ')
}

export function reviewAnswerLabel(t, entry, { bindersById } = {}) {
  if (!entry) return ''
  const choice = entry.choice || {}
  if (entry.skipped) return t('sortCards.review.answerSkipped')
  if (!entry.answered) return ''
  switch (entry.type) {
    case 'which_card': {
      const name = choice.card_name
        || entry.record?.name
        || itemMatches(entry.item).find(match => String(match.id) === String(choice.card_id))?.name
        || t('sortCards.guide.newCard')
      return name
    }
    case 'finish':
      return finishLabel(t, choice.variant || entry.record?.variant)
    case 'holo':
      return choice.special === true
        ? t('sortCards.answers.specialYes')
        : t('sortCards.answers.specialNo')
    case 'duplicate': {
      const option = (entry.question?.options || [])
        .find(item => String(item.item_id) === String(entry.answerValue))
      const bits = [
        option?.set_id || entry.duplicateOptionMeta?.setId,
        option?.number || entry.duplicateOptionMeta?.number,
        option?.variant ? finishLabel(t, option.variant) : null,
        option?.condition || null,
      ].filter(Boolean)
      return bits.join(' · ') || t('sortCards.review.chosenCopy')
    }
    case 'compare':
    case 'keep_both':
    case 'choose_copy':
      return decisionLabel(t, entry.answerValue, entry.orderedUpgrade)
    case 'trainer_kind':
    case 'unknown':
    case 'colour':
      return sectionLabel(t, choice.section)
    case 'spare':
      return choice.accept_spare === true
        ? (entry.question?.spare
          ? fill(t('sortCards.guide.useSpare'), {
            binder: binderName(t, bindersById, entry.question.spare.binder_id),
            page: entry.question.spare.page,
          })
          : t('sortCards.answers.useSpare'))
        : t('sortCards.review.keepInBoxSimple')
    case 'ordered_slot':
      return orderedLabel(t, entry.answerValue)
    default:
      return ''
  }
}

function finishLabel(t, value) {
  return {
    Normal: t('sortCards.start.finishNormal'),
    'Reverse Holo': t('sortCards.start.finishReverse'),
    Holo: t('sortCards.start.finishHolo'),
    'First Edition': t('sortCards.start.finishFirstEdition'),
  }[value] || t('sortCards.start.finishMixed')
}

function decisionLabel(t, decision, orderedUpgrade = false) {
  if (decision === 'keep_both' && orderedUpgrade) return t('sortCards.guide.decisionOrderedSwap')
  return {
    swap: t('sortCards.guide.decisionSwap'),
    keep: t('sortCards.guide.decisionKeep'),
    keep_both: t('sortCards.guide.decisionKeepBoth'),
  }[decision] || t('sortCards.guide.verdictAsk')
}

function sectionLabel(t, key) {
  if (!key) return ''
  try {
    return t(`sortCards.sections.${key}`)
  } catch {
    return key
  }
}

function orderedLabel(t, action) {
  return {
    hold: t('sortCards.guide.orderedHold'),
    after: t('sortCards.guide.orderedAfter'),
    skip: t('sortCards.guide.orderedSkip'),
  }[action] || ''
}

function binderName(t, bindersById, binderId) {
  const lookup = bindersById instanceof Map
    ? bindersById.get(Number(binderId)) ?? bindersById.get(String(binderId))
    : bindersById?.[Number(binderId)] ?? bindersById?.[String(binderId)]
  return lookup?.name || t('sortCards.start.chooseBinder')
}

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function baseQuestion(fields) {
  const itemIds = fields.itemIds || [fields.itemId]
  return {
    itemIds,
    answered: false,
    skipped: false,
    answerValue: null,
    options: [],
    suggestedValue: null,
    position: scanPositionOf(fields.item),
    context: fields.item ? sortRecognizedSummary(fields.item) : { name: '', meta: '' },
    ...fields,
  }
}

function openQuestionState(item, record, choice, type) {
  const skipped = choice.skipped === true
  return { skipped, record, choice, type }
}

/**
 * Build every review question for a sort view, in stack order (last scanned,
 * top of the pile first) with the per-card question order after the card's
 * earlier questions.
 */
export function reviewQuestions(view) {
  if (!view) return []
  const items = reviewItems(view)
  const itemsById = new Map(items.map(item => [Number(item.id), item]))
  const verdicts = reviewVerdictsById(view)
  const choices = reviewChoices(view)
  const rawQuestions = Array.isArray(view.questions) ? view.questions.filter(Boolean) : []
  const entries = []
  const seen = new Set()
  const skipQuestionsForItem = new Map()
  for (const item of items) {
    const id = Number(item.id)
    const choice = asObject(choices[String(id)])
    if (choice.skipped !== true) continue
    if (!skipQuestionsForItem.has(id)) skipQuestionsForItem.set(id, [])
    skipQuestionsForItem.get(id).push(choice.skipped_question || null)
  }

  const push = entry => {
    if (!entry || !entry.key || seen.has(entry.key)) return
    seen.add(entry.key)
    entries.push(entry)
  }

  // Which-card and empty-scan questions.
  for (const item of items) {
    if (itemDismissed(item)) continue
    const id = Number(item.id)
    const choice = asObject(choices[String(id)])
    const skipped = choice.skipped === true
    if (skipped && typeof choice.card_id === 'string' && choice.card_id) {
      // A skipped unsure scan keeps its provisional card identity; it is still
      // a skipped which-card question until answered again.
      push(baseQuestion({
        key: `which_card:${id}`,
        type: 'which_card',
        itemId: id,
        item,
        record: verdicts.get(String(id)) || null,
        question: null,
        choice,
        skipped: true,
        answered: false,
        canRetry: item.status === 'failed',
        matches: itemMatches(item),
      }))
      continue
    }
    if (skipped && ['which_card', 'empty', 'missing_card'].includes(choice.skipped_question)) {
      const matches = itemMatches(item)
      const type = choice.skipped_question === 'which_card'
        ? (matches.length ? 'which_card' : 'empty')
        : choice.skipped_question
      push(baseQuestion({
        key: `${type}:${id}`,
        type,
        itemId: id,
        item,
        record: verdicts.get(String(id)) || null,
        question: null,
        choice,
        skipped: true,
        matches,
        canRetry: item.status === 'failed' || (item.status === 'done' && matches.length === 0),
      }))
      continue
    }
    if (!item.resolved && (item.status === 'done' || item.status === 'failed')) {
      const auto = isAutoApproved(item)
      const matches = itemMatches(item)
      const chosenId = typeof choice.card_id === 'string' && choice.card_id ? choice.card_id : null
      if (chosenId) {
        const chosenMatch = matches.find(match => String(match.id) === String(chosenId))
        push(baseQuestion({
          key: `which_card:${id}`,
          type: 'which_card',
          itemId: id,
          item,
          record: verdicts.get(String(id)) || null,
          question: null,
          choice,
          answered: true,
          answerValue: chosenId,
          choiceCardName: chosenMatch?.name || null,
          matches,
          canRetry: item.status === 'failed',
        }))
      } else if (!auto && !skipped) {
        const type = matches.length ? 'which_card' : 'empty'
        push(baseQuestion({
          key: `${type}:${id}`,
          type,
          itemId: id,
          item,
          record: null,
          question: null,
          choice,
          matches,
          canRetry: item.status === 'failed' || (item.status === 'done' && matches.length === 0),
          suggestedValue: type === 'which_card' && matches[0]?.id ? matches[0].id : null,
        }))
      }
    }
  }

  // Backend-typed questions.
  for (const question of rawQuestions) {
    const type = question.type
    if (!type) continue
    if (type === 'duplicate') {
      const itemIds = reviewItemQuestionIds(question)
      const winner = itemIds
        .map(id => ({ id, value: asObject(choices[String(id)]).duplicate_winner }))
        .find(entry => entry.value != null)
      const skipped = itemIds.length > 0 && itemIds.every(id => asObject(choices[String(id)]).skipped === true)
      const anchorId = asId(question.item_id) ?? itemIds[0]
      const item = itemsById.get(Number(anchorId)) || null
      push(baseQuestion({
        key: question.id || `duplicate:${anchorId}`,
        type: 'duplicate',
        itemId: Number(anchorId),
        itemIds,
        item,
        record: verdicts.get(String(anchorId)) || null,
        question,
        choice: asObject(choices[String(anchorId)]),
        answered: winner != null && !skipped,
        skipped,
        answerValue: winner?.value ?? null,
        options: (Array.isArray(question.options) ? question.options : [])
          .map(option => ({
            ...option,
            name: option.name || option.tcg_card_id || question.card_name || null,
          })),
        suggestedValue: question.recommended_item_id ?? null,
      }))
      continue
    }
    if (type === 'holo') {
      const itemIds = reviewItemQuestionIds(question)
      const holoByItem = new Map(
        (Array.isArray(view.holos) ? view.holos : [])
          .filter(entry => entry && entry.item_id != null)
          .map(entry => [Number(entry.item_id), entry]),
      )
      const holoIds = new Set(itemIds)
      for (const entry of holoByItem.values()) {
        if (typeof entry.special === 'boolean') holoIds.add(Number(entry.item_id))
      }
      for (const [itemId, item] of itemsById.entries()) {
        if (asObject(choices[String(itemId)]).skipped_question === 'holo') {
          holoIds.add(itemId)
        }
      }
      for (const rawId of holoIds) {
        const itemId = Number(rawId)
        const item = itemsById.get(itemId)
        if (!item || itemDismissed(item)) continue
        const choice = asObject(choices[String(itemId)])
        const holo = holoByItem.get(itemId)
        const special = typeof choice.special === 'boolean'
          ? choice.special
          : (typeof holo?.special === 'boolean' ? holo.special : null)
        const skipped = choice.skipped === true
        push(baseQuestion({
          key: `holo:${itemId}`,
          type: 'holo',
          itemId,
          item,
          record: verdicts.get(String(itemId)) || null,
          question,
          choice,
          answered: special !== null && !skipped,
          skipped,
          answerValue: special,
          suggestedValue: null,
        }))
      }
      continue
    }
    if (type === 'finish') {
      const itemId = asId(question.item_id)
      if (itemId == null) continue
      const item = itemsById.get(Number(itemId))
      if (!item || itemDismissed(item)) continue
      const choice = asObject(choices[String(itemId)])
      const skipped = choice.skipped === true
      const variant = typeof choice.variant === 'string' && choice.variant ? choice.variant : null
      const options = (Array.isArray(question.options) ? question.options : [])
        .filter(option => option && option.variant)
      const swapOptions = options.filter(option => option.verdict === 'swap')
      push(baseQuestion({
        key: `finish:${itemId}`,
        type: 'finish',
        itemId: Number(itemId),
        item,
        record: verdicts.get(String(itemId)) || null,
        question,
        choice,
        answered: Boolean(variant) && !skipped,
        skipped,
        answerValue: variant,
        options,
        suggestedValue: swapOptions.length === 1 ? swapOptions[0].variant : null,
      }))
      continue
    }
    if (type === 'missing_card') {
      const itemId = asId(question.item_id)
      if (itemId == null) continue
      const item = itemsById.get(Number(itemId))
      if (!item || itemDismissed(item)) continue
      const choice = asObject(choices[String(itemId)])
      const skipped = choice.skipped === true
      push(baseQuestion({
        key: `missing_card:${itemId}`,
        type: 'missing_card',
        itemId: Number(itemId),
        item,
        record: verdicts.get(String(itemId)) || null,
        question,
        choice,
        skipped,
        name: question.name || itemMatches(item)[0]?.name || '',
        canRetry: item.status !== 'processing',
      }))
      continue
    }
    if (CHOOSE_QUESTION_TYPES.has(type)) {
      const itemId = asId(question.item_id)
      if (itemId == null) continue
      const item = itemsById.get(Number(itemId))
      if (!item || itemDismissed(item)) continue
      const choice = asObject(choices[String(itemId)])
      const skipped = choice.skipped === true
      const record = verdicts.get(String(itemId)) || null
      const decision = REVIEW_DECISIONS.includes(choice.decision) ? choice.decision : null
      const answered = Boolean(decision) && !skipped
      const copies = Array.isArray(record?.copies) ? record.copies.filter(Boolean) : []
      const movable = copies.filter(copy => copy.movable === true)
      const canSwap = movable.length === 1
        || (movable.length > 1 && Boolean(choice.copy_id))
        || copies.some(copy => copy?.location?.reason === 'ordered')
        || (record?.ordered && record.ordered.upgrade === true)
      push(baseQuestion({
        key: `${type}:${itemId}`,
        type,
        itemId: Number(itemId),
        item,
        record,
        question,
        choice,
        answered,
        skipped,
        answerValue: decision,
        copies,
        movableCopies: movable,
        canSwap: Boolean(canSwap),
        orderedUpgrade: question.ordered_upgrade === true || record?.ordered?.upgrade === true,
        copyId: choice.copy_id || null,
        suggestedValue: question.ordered_upgrade === true || record?.ordered?.upgrade === true
          ? 'keep_both'
          : null,
      }))
      continue
    }
    if (type === 'trainer_kind' || type === 'unknown' || type === 'colour') {
      const itemIds = reviewItemQuestionIds(question)
      const anchorId = asId(question.item_id) ?? itemIds[0]
      if (anchorId == null) continue
      const item = itemsById.get(Number(anchorId))
      if (!item || itemDismissed(item)) continue
      const choice = asObject(choices[String(anchorId)])
      const skipped = itemIds.length > 0 && itemIds.every(id => asObject(choices[String(id)]).skipped === true)
      const sections = Array.isArray(question.sections) && question.sections.length
        ? question.sections
        : (Array.isArray(view.sections) && view.sections.length ? view.sections : SORT_SECTIONS)
      push(baseQuestion({
        key: question.id || `${type}:${anchorId}`,
        type,
        itemId: Number(anchorId),
        itemIds: itemIds.length ? itemIds : [Number(anchorId)],
        item,
        record: verdicts.get(String(anchorId)) || null,
        question,
        choice,
        answered: Boolean(choice.section) && !skipped,
        skipped,
        answerValue: choice.section || null,
        name: question.name || verdicts.get(String(anchorId))?.name || '',
        sections: sections.filter(Boolean),
      }))
      continue
    }
    if (type === 'spare') {
      const itemIds = reviewItemQuestionIds(question)
      const anchorId = asId(question.item_id) ?? itemIds[0]
      if (anchorId == null) continue
      const item = itemsById.get(Number(anchorId))
      if (!item || itemDismissed(item)) continue
      const choice = asObject(choices[String(anchorId)])
      const skipped = itemIds.length > 0 && itemIds.every(id => asObject(choices[String(id)]).skipped === true)
      const accepted = itemIds
        .map(id => asObject(choices[String(id)]).accept_spare)
        .find(value => typeof value === 'boolean')
      push(baseQuestion({
        key: question.id || `spare:${anchorId}`,
        type: 'spare',
        itemId: Number(anchorId),
        itemIds: itemIds.length ? itemIds : [Number(anchorId)],
        item,
        record: verdicts.get(String(anchorId)) || null,
        question,
        choice,
        answered: typeof accepted === 'boolean' && !skipped,
        skipped,
        answerValue: typeof accepted === 'boolean' ? accepted : null,
        spare: question.spare || null,
        section: question.section || null,
      }))
      continue
    }
    if (type === 'ordered_slot') {
      const rows = Array.isArray(question.rows) ? question.rows.filter(Boolean) : []
      for (const row of rows) {
        const itemId = asId(row.item_id)
        if (itemId == null) continue
        const item = itemsById.get(Number(itemId))
        if (!item || itemDismissed(item)) continue
        const choice = asObject(choices[String(itemId)])
        const skipped = choice.skipped === true
        const action = REVIEW_ORDERED_ACTIONS.includes(choice.ordered_action)
          ? choice.ordered_action
          : (REVIEW_ORDERED_ACTIONS.includes(row.chosen) ? row.chosen : null)
        push(baseQuestion({
          key: `ordered_slot:${itemId}`,
          type: 'ordered_slot',
          itemId: Number(itemId),
          item,
          record: verdicts.get(String(itemId)) || null,
          question: { ...question, rows: [row] },
          choice,
          answered: Boolean(action) && !skipped,
          skipped,
          answerValue: action,
          row,
          afterAvailable: row.after != null || typeof recordAfterAvailable(verdicts.get(String(itemId))) === 'boolean'
            ? (row.after != null || recordAfterAvailable(verdicts.get(String(itemId))) === true)
            : true,
        }))
      }
      continue
    }
  }

  // Answered holo entries stay changeable even after the backend question goes.
  for (const holo of Array.isArray(view.holos) ? view.holos : []) {
    if (!holo || holo.item_id == null) continue
    const itemId = Number(holo.item_id)
    if (seen.has(`holo:${itemId}`)) continue
    const item = itemsById.get(itemId)
    if (!item || itemDismissed(item)) continue
    const choice = asObject(choices[String(itemId)])
    const special = typeof choice.special === 'boolean'
      ? choice.special
      : (typeof holo.special === 'boolean' ? holo.special : null)
    if (special === null) continue
    const skipped = choice.skipped === true
    push(baseQuestion({
      key: `holo:${itemId}`,
      type: 'holo',
      itemId,
      item,
      record: verdicts.get(String(itemId)) || null,
      question: null,
      choice,
      answered: !skipped,
      skipped,
      answerValue: special,
    }))
  }

  // Explicit section/spare answers stay changeable after the backend removes
  // their question (they are not asked again next time).
  for (const record of reviewVerdicts(view)) {
    const itemId = asId(record.item_id)
    if (itemId == null) continue
    const item = itemsById.get(itemId)
    if (!item || itemDismissed(item)) continue
    const choice = asObject(choices[String(itemId)])
    if (choice.skipped === true) continue
    if (typeof choice.section === 'string' && choice.section
      && !seen.has(`section:${itemId}`)) {
      push(baseQuestion({
        key: `section:${itemId}`,
        type: 'trainer_kind',
        itemId,
        item,
        record,
        question: null,
        choice,
        answered: true,
        answerValue: choice.section,
        name: record.name || itemMatches(item)[0]?.name || '',
        sections: Array.isArray(view.sections) && view.sections.length
          ? view.sections
          : SORT_SECTIONS,
      }))
    }
    if (typeof choice.accept_spare === 'boolean' && !seen.has(`spare:${itemId}`)) {
      push(baseQuestion({
        key: `spare:${itemId}`,
        type: 'spare',
        itemId,
        itemIds: [itemId],
        item,
        record,
        question: null,
        choice,
        answered: true,
        answerValue: choice.accept_spare,
        spare: null,
        section: record.section || null,
      }))
    }
  }

  // Decision questions for automatically decided cards with copies (so their
  // answer stays changeable), as well as answered ordered actions.
  for (const record of reviewVerdicts(view)) {
    const itemId = asId(record.item_id)
    if (itemId == null) continue
    const item = itemsById.get(Number(itemId))
    if (!item || itemDismissed(item)) continue
    const choice = asObject(choices[String(itemId)])
    const type = typeof choice.skipped_question === 'string' ? choice.skipped_question : null
    if (choice.skipped === true && CHOOSE_QUESTION_TYPES.has(type || '') && !seen.has(`${type}:${itemId}`)) {
      const copies = Array.isArray(record.copies) ? record.copies.filter(Boolean) : []
      const movable = copies.filter(copy => copy.movable === true)
      push(baseQuestion({
        key: `${type}:${itemId}`,
        type,
        itemId,
        item,
        record,
        question: null,
        choice,
        skipped: true,
        copies,
        movableCopies: movable,
        canSwap: movable.length > 0 || Boolean(record.ordered?.upgrade),
        orderedUpgrade: record.ordered?.upgrade === true,
        copyId: choice.copy_id || null,
      }))
      continue
    }
    if (seen.has(`which_card:${itemId}`) || seen.has(`finish:${itemId}`)
      || seen.has(`holo:${itemId}`) || seen.has(`duplicate:${itemId}`)) {
      continue
    }
    const excluded = record.reason === 'duplicate'
      || record.reason === 'duplicate_other'
      || record.reason === 'duplicate_owned'
      || record.reason === 'skipped'
      || record.question === 'finish'
      || record.question === 'duplicate'
    if (excluded) continue
    if (record.question && CHOOSE_QUESTION_TYPES.has(record.question)) continue
    const copies = Array.isArray(record.copies) ? record.copies.filter(Boolean) : []
    const eligible = copies.length > 0
      || ['swap', 'keep', 'same', 'keep_both'].includes(record.verdict)
    if (!eligible) continue
    const decision = REVIEW_DECISIONS.includes(choice.decision) ? choice.decision : null
    const movable = copies.filter(copy => copy.movable === true)
    const canSwap = movable.length === 1
      || (movable.length > 1 && Boolean(choice.copy_id))
      || copies.some(copy => copy?.location?.reason === 'ordered')
      || record.ordered?.upgrade === true
    push(baseQuestion({
      key: `compare:${itemId}`,
      type: 'compare',
      itemId,
      item,
      record,
      question: null,
      choice,
      answered: Boolean(decision),
      skipped: false,
      answerValue: decision,
      copies,
      movableCopies: movable,
      canSwap: Boolean(canSwap),
      orderedUpgrade: record.ordered?.upgrade === true,
      copyId: choice.copy_id || null,
      suggestedValue: record.ordered?.upgrade === true
        ? 'keep_both'
        : (REVIEW_DECISIONS.includes(record.verdict) && canSwap || record.verdict === 'keep'
          || record.verdict === 'keep_both'
          ? record.verdict
          : null),
    }))
  }

  // Skipped entries whose backend question was already removed.
  for (const item of items) {
    const id = Number(item.id)
    if (itemDismissed(item)) continue
    const choice = asObject(choices[String(id)])
    if (choice.skipped !== true) continue
    const skippedType = typeof choice.skipped_question === 'string' ? choice.skipped_question : null
    if (!skippedType) continue
    const record = verdicts.get(String(id)) || null
    if (skippedType === 'finish' && !seen.has(`finish:${id}`)) {
      push(baseQuestion({
        key: `finish:${id}`,
        type: 'finish',
        itemId: id,
        item,
        record,
        question: null,
        choice,
        skipped: true,
        options: REVIEW_FINISH_CYCLE.map(variant => ({ variant, verdict: null })),
      }))
    } else if (skippedType === 'holo' && !seen.has(`holo:${id}`)) {
      push(baseQuestion({
        key: `holo:${id}`,
        type: 'holo',
        itemId: id,
        item,
        record,
        question: null,
        choice,
        skipped: true,
      }))
    } else if (skippedType === 'compare' || skippedType === 'keep_both' || skippedType === 'choose_copy') {
      if (!seen.has(`${skippedType}:${id}`) && !seen.has(`compare:${id}`)) {
        const copies = Array.isArray(record?.copies) ? record.copies.filter(Boolean) : []
        const movable = copies.filter(copy => copy.movable === true)
        push(baseQuestion({
          key: `${skippedType}:${id}`,
          type: skippedType,
          itemId: id,
          item,
          record,
          question: null,
          choice,
          skipped: true,
          copies,
          movableCopies: movable,
          canSwap: movable.length > 0 || Boolean(record?.ordered?.upgrade),
          orderedUpgrade: record?.ordered?.upgrade === true,
          copyId: choice.copy_id || null,
        }))
      }
    } else if (['trainer_kind', 'unknown', 'colour'].includes(skippedType)) {
      if (!seen.has(`${skippedType}:${id}`)) {
        const unitKey = record?.unit_key || null
        const siblings = unitKey && skippedType === 'colour'
          ? items.filter(other => {
            if (Number(other.id) === id) return false
            const otherChoice = asObject(choices[String(other.id)])
            const otherRecord = verdicts.get(String(other.id))
            return otherChoice.skipped === true
              && otherChoice.skipped_question === 'colour'
              && otherRecord?.unit_key === unitKey
          }).map(other => Number(other.id))
          : []
        const itemIds = [id, ...siblings]
        if (skippedType === 'colour' && siblings.some(otherId => seen.has(`colour:${otherId}`))) {
          continue
        }
        push(baseQuestion({
          key: `${skippedType}:${id}`,
          type: skippedType,
          itemId: id,
          itemIds,
          item,
          record,
          question: null,
          choice,
          skipped: true,
          name: record?.name || '',
          sections: Array.isArray(view.sections) && view.sections.length
            ? view.sections
            : SORT_SECTIONS,
        }))
      }
    } else if (skippedType === 'spare' && !seen.has(`spare:${id}`)) {
      push(baseQuestion({
        key: `spare:${id}`,
        type: 'spare',
        itemId: id,
        itemIds: [id],
        item,
        record,
        question: null,
        choice,
        skipped: true,
        spare: null,
        section: record?.section || null,
      }))
    } else if (skippedType === 'ordered_slot' && !seen.has(`ordered_slot:${id}`)) {
      push(baseQuestion({
        key: `ordered_slot:${id}`,
        type: 'ordered_slot',
        itemId: id,
        item,
        record,
        question: null,
        choice,
        skipped: true,
        row: {
          item_id: id,
          name: record?.name || '',
          label: record?.ordered?.label || record?.name || '',
          page: record?.ordered?.page,
          slot: record?.ordered?.slot,
          chosen: null,
          after: null,
        },
        afterAvailable: record?.ordered_after_available !== false,
      }))
    }
  }

  // Skipped duplicate groups (the backend removes their question).
  const skippedDuplicates = new Map()
  for (const item of items) {
    const id = Number(item.id)
    if (itemDismissed(item)) continue
    const choice = asObject(choices[String(id)])
    if (choice.skipped !== true || choice.skipped_question !== 'duplicate') continue
    const record = verdicts.get(String(id)) || null
    const key = record?.card_id || record?.name || `item:${id}`
    if (!skippedDuplicates.has(key)) skippedDuplicates.set(key, [])
    skippedDuplicates.get(key).push({ item, record, choice })
  }
  for (const [groupKey, group] of skippedDuplicates.entries()) {
    const ids = group.map(entry => Number(entry.item.id))
    if (ids.some(id => seen.has(`duplicate:${id}`))) continue
    const anchor = group[0]
    push(baseQuestion({
      key: `duplicate:skipped:${groupKey}`,
      type: 'duplicate',
      itemId: Number(anchor.item.id),
      itemIds: ids,
      item: anchor.item,
      record: anchor.record,
      question: {
        id: `duplicate:skipped:${groupKey}`,
        type: 'duplicate',
        item_ids: ids,
        options: group.map(entry => ({
          item_id: Number(entry.item.id),
          card_id: entry.record?.card_id || null,
          variant: entry.record?.variant || null,
          condition: entry.record?.condition || null,
          set_id: entry.record?.set_id || null,
          number: entry.record?.number || null,
          name: entry.record?.name || '',
        })),
        recommended_item_id: null,
      },
      choice: anchor.choice,
      skipped: true,
      options: group.map(entry => ({
        item_id: Number(entry.item.id),
        card_id: entry.record?.card_id || null,
        variant: entry.record?.variant || null,
        condition: entry.record?.condition || null,
        set_id: entry.record?.set_id || null,
        number: entry.record?.number || null,
        name: entry.record?.name || '',
      })),
    }))
  }

  // Answered ordered questions stay changeable from the card row.
  for (const record of reviewVerdicts(view)) {
    const itemId = asId(record.item_id)
    if (itemId == null) continue
    const ordered = record.ordered && typeof record.ordered === 'object' ? record.ordered : null
    if (!ordered || ordered.upgrade === true) continue
    if (seen.has(`ordered_slot:${itemId}`)) continue
    const item = itemsById.get(Number(itemId))
    if (!item || itemDismissed(item)) continue
    const choice = asObject(choices[String(itemId)])
    const action = REVIEW_ORDERED_ACTIONS.includes(choice.ordered_action)
      ? choice.ordered_action
      : (REVIEW_ORDERED_ACTIONS.includes(ordered.action) ? ordered.action : null)
    if (!action) continue
    push(baseQuestion({
      key: `ordered_slot:${itemId}`,
      type: 'ordered_slot',
      itemId,
      item,
      record,
      question: null,
      choice,
      answered: true,
      skipped: false,
      answerValue: action,
      row: {
        item_id: itemId,
        name: record.name || '',
        label: ordered.label || record.name || '',
        page: ordered.page,
        slot: ordered.slot,
        chosen: action,
        after: null,
      },
      afterAvailable: record.ordered_after_available !== false,
    }))
  }

  return sortQuestionsForStack(entries, itemsById)
}

function recordAfterAvailable(record) {
  return typeof record?.ordered_after_available === 'boolean'
    ? record.ordered_after_available
    : undefined
}

function sortQuestionsForStack(entries, itemsById) {
  const positionOf = entry => {
    if (entry.position != null) return entry.position
    if (entry.question) {
      return maxScanPositionForIds(itemsById, reviewItemQuestionIds(entry.question))
    }
    const item = itemsById.get(Number(entry.itemId))
    return scanPositionOf(item)
  }
  return [...entries].sort((left, right) => {
    const stack = compareReverseScan(
      { entry: left },
      { entry: right },
      value => positionOf(value.entry),
      value => value.entry.key,
    )
    if (stack !== 0) return stack
    const rank = (TYPE_RANK[left.type] ?? 99) - (TYPE_RANK[right.type] ?? 99)
    if (rank !== 0) return rank
    return String(left.key).localeCompare(String(right.key))
  })
}

export function questionUnanswered(entry) {
  return Boolean(entry) && !entry.answered && !entry.skipped
}

export function unansweredReviewQuestions(view) {
  return reviewQuestions(view).filter(questionUnanswered)
}

export function skippedReviewQuestions(view) {
  return reviewQuestions(view).filter(entry => entry?.skipped === true)
}

export function reviewQuestionStats(view) {
  const questions = reviewQuestions(view)
  const answered = questions.filter(entry => entry.answered).length
  const skipped = questions.filter(entry => entry.skipped).length
  const unanswered = questions.length - answered - skipped
  return { total: questions.length, answered, skipped, unanswered }
}

export function questionAnchorPosition(view, entry) {
  const itemsById = reviewItemsById(view)
  if (entry.position != null) return entry.position
  const item = itemsById.get(Number(entry.itemId))
  return scanPositionOf(item)
}

export function questionStackPercent(view, entry, livePositions = null) {
  const positions = livePositions && livePositions.length
    ? livePositions
    : reviewItems(view).map(item => scanPositionOf(item)).filter(value => value != null)
  if (!positions.length) return 50
  const position = questionAnchorPosition(view, entry)
  if (position == null) return 50
  const top = Math.max(...positions)
  const bottom = Math.min(...positions)
  if (top === bottom) return 50
  const percent = ((top - position) / (top - bottom)) * 100
  return Math.min(100, Math.max(0, percent))
}

/** A stack-ordered row for every scanned photo, including removed ones. */
export function reviewRows(view) {
  const questions = reviewQuestions(view)
  const verdicts = reviewVerdictsById(view)
  const choices = reviewChoices(view)
  const items = [...reviewItems(view)].sort((left, right) => compareReverseScan(
    left,
    right,
    scanPositionOf,
    item => item.id,
  ))
  const questionsByItem = new Map()
  for (const entry of questions) {
    const id = Number(entry.itemId)
    if (!questionsByItem.has(id)) questionsByItem.set(id, [])
    questionsByItem.get(id).push(entry)
    for (const otherId of entry.itemIds || []) {
      if (Number(otherId) === id) continue
      if (!questionsByItem.has(Number(otherId))) questionsByItem.set(Number(otherId), [])
    }
  }
  return items.map((item, index) => {
    const id = Number(item.id)
    const record = verdicts.get(String(id)) || null
    const choice = asObject(choices[String(id)])
    const dismissed = itemDismissed(item)
    const skipped = choice.skipped === true
    const matches = itemMatches(item)
    const chosenCardId = typeof choice.card_id === 'string' && choice.card_id ? choice.card_id : null
    const chosenMatch = chosenCardId
      ? matches.find(match => String(match.id) === String(chosenCardId))
      : null
    const recordName = record?.name || chosenMatch?.name || null
    const context = sortRecognizedSummary(item)
    const name = recordName || context.name || (matches[0]?.name || '')
    const hasCard = Boolean(record && record.verdict !== 'missing' && record.card_id)
      || Boolean(matches.length)
      || Boolean(chosenCardId)
    const live = !dismissed && hasCard && !(skipped && REVIEW_EMPTY_TYPES.includes(choice.skipped_question || ''))
    return {
      item,
      id,
      position: scanPositionOf(item),
      photoNumber: Number(item.position ?? 0) + 1,
      stackIndex: index,
      record,
      choice,
      dismissed,
      skipped,
      live,
      name,
      context,
      matches,
      chosenMatch,
      hasQuestion: questionsByItem.has(id),
      questions: questionsByItem.get(id) || [],
      primaryQuestion: (questionsByItem.get(id) || []).find(entry => Number(entry.itemId) === id)
        || (questionsByItem.get(id) || [])[0]
        || null,
      wanted: record?.wanted === true,
      wishlisted: record?.wishlisted === true && record?.wanted !== true,
    }
  })
}

export function reviewLiveCount(view) {
  return reviewRows(view).filter(row => row.live).length
}

export function nextFinishVariant(current) {
  const index = REVIEW_FINISH_CYCLE.indexOf(current)
  if (index < 0) return REVIEW_FINISH_CYCLE[0]
  return REVIEW_FINISH_CYCLE[(index + 1) % REVIEW_FINISH_CYCLE.length]
}

/** Suggestion accepted by "Accept all suggestions", or null. */
export function questionSuggestion(entry) {
  if (!entry || entry.answered || entry.skipped) return null
  if (entry.suggestedValue == null) return null
  if (entry.type === 'spare') return null
  return entry.suggestedValue
}

export function hasReviewSuggestions(view) {
  return reviewQuestions(view).some(entry => questionSuggestion(entry) != null)
}

/** Choice patch that answers one question, clearing any earlier skip. */
export function answerChoices(entry, value) {
  if (!entry) return {}
  const itemId = String(entry.itemId)
  switch (entry.type) {
    case 'which_card':
      return { [itemId]: { card_id: String(value), ...CLEAR_SKIP } }
    case 'finish':
      return { [itemId]: { variant: value, ...CLEAR_SKIP } }
    case 'holo':
      return { [itemId]: { special: Boolean(value), ...CLEAR_SKIP } }
    case 'duplicate': {
      const patch = {}
      const winner = Number(value)
      for (const id of entry.itemIds || [entry.itemId]) {
        patch[String(id)] = id === entry.itemId || String(id) === String(entry.itemId)
          ? { duplicate_winner: winner, ...CLEAR_SKIP }
          : { ...CLEAR_SKIP }
      }
      if (!patch[itemId]) patch[itemId] = { duplicate_winner: winner, ...CLEAR_SKIP }
      return patch
    }
    case 'compare':
    case 'keep_both':
    case 'choose_copy': {
      if (value && typeof value === 'object' && value.copy_id) {
        return {
          [itemId]: {
            copy_id: value.copy_id,
            decision: value.decision || 'swap',
            ...CLEAR_SKIP,
          },
        }
      }
      const patch = { decision: value, ...CLEAR_SKIP }
      if (value !== 'swap') patch.copy_id = null
      return { [itemId]: patch }
    }
    case 'trainer_kind':
    case 'unknown':
    case 'colour':
      return { [itemId]: { section: value, ...CLEAR_SKIP } }
    case 'spare':
      return { [itemId]: { accept_spare: Boolean(value), ...CLEAR_SKIP } }
    case 'ordered_slot':
      return { [itemId]: { ordered_action: value, ...CLEAR_SKIP } }
    default:
      return {}
  }
}

/** Choice patch that explicitly skips a question; null means leave as is. */
export function skippedQuestionChoices(entry) {
  if (!entry) return {}
  const type = entry.type === 'missing_card' ? 'missing_card' : entry.type
  const patch = {}
  for (const id of entry.itemIds || [entry.itemId]) {
    patch[String(id)] = { skipped: true, skipped_question: type }
  }
  return patch
}

export function questionDismissesOnSkip(entry) {
  return Boolean(entry) && REVIEW_EMPTY_TYPES.includes(entry.type)
}

/** All unanswered questions as skipped choices plus items that must be dismissed. */
export function continueAnywayPlan(view) {
  const unanswered = unansweredReviewQuestions(view)
  let choices = {}
  const dismiss = new Set()
  for (const entry of unanswered) {
    choices = mergeChoicePatches(choices, skippedQuestionChoices(entry))
    if (questionDismissesOnSkip(entry)) {
      for (const id of entry.itemIds || [entry.itemId]) dismiss.add(Number(id))
    }
  }
  return { choices, dismiss: Array.from(dismiss), count: unanswered.length }
}

export function mergeChoicePatches(...patches) {
  const merged = {}
  for (const patch of patches) {
    if (!patch || typeof patch !== 'object') continue
    for (const [key, value] of Object.entries(patch)) {
      if (key === '_stage') {
        merged[key] = value
        continue
      }
      if (value === null) {
        merged[key] = null
        continue
      }
      if (value && typeof value === 'object' && merged[key] && typeof merged[key] === 'object') {
        merged[key] = { ...merged[key], ...value }
      } else {
        merged[key] = value
      }
    }
  }
  return merged
}

/** Where a review row is headed, before the frozen plan exists. */
export function rowDestination(row, {
  bindersById = new Map(), holdId = null, holdName = '', boxId = null, boxName = '',
} = {}) {
  const record = row?.record || null
  const choice = row?.choice || {}
  const holder = { id: holdId, name: holdName }
  const boxer = { id: boxId, name: boxName }
  const binderNameOf = id => {
    if (id == null) return ''
    const key = Number(id)
    return bindersById instanceof Map
      ? (bindersById.get(key)?.name || bindersById.get(String(id))?.name || '')
      : (bindersById?.[key]?.name || bindersById?.[id]?.name || '')
  }
  if (!row || row.dismissed) {
    return { key: 'removed', name: '', kind: 'removed', binderId: null }
  }
  if (choice.skipped === true || record?.reason === 'skipped') {
    return {
      key: `hold:${holder.id ?? 'hold'}`,
      name: holder.name || binderNameOf(holder.id) || '',
      kind: 'hold',
      binderId: holder.id,
    }
  }
  if (record) {
    const place = record.place && typeof record.place === 'object' ? record.place : null
    const location = place?.location && typeof place.location === 'object' ? place.location : null
    if (place?.binder_id != null) {
      const binderId = Number(place.binder_id)
      return {
        key: `binder:${binderId}`,
        name: binderNameOf(binderId) || place.binder_name || '',
        kind: 'binder',
        binderId,
      }
    }
    if (location?.binder_id != null) {
      const binderId = Number(location.binder_id)
      return {
        key: `binder:${binderId}`,
        name: binderNameOf(binderId) || location.binder_name || '',
        kind: 'binder',
        binderId,
      }
    }
    if (record.box_reason || record.box_binder_id != null) {
      const binderId = record.box_binder_id != null ? Number(record.box_binder_id) : boxer.id
      return {
        key: `box:${binderId ?? 'box'}`,
        name: binderNameOf(binderId) || boxer.name || '',
        kind: 'box',
        binderId,
      }
    }
    if (['keep', 'same', 'stay', 'missing'].includes(record.verdict)
      || record.ordered?.action === 'hold') {
      return {
        key: `hold:${holder.id ?? 'hold'}`,
        name: holder.name || binderNameOf(holder.id) || '',
        kind: 'hold',
        binderId: holder.id,
      }
    }
    if (record.question) {
      return { key: 'asking', name: '', kind: 'asking', binderId: null }
    }
  }
  if (row.skipped) {
    return {
      key: `hold:${holder.id ?? 'hold'}`,
      name: holder.name || binderNameOf(holder.id) || '',
      kind: 'hold',
      binderId: holder.id,
    }
  }
  return { key: 'unknown', name: '', kind: 'unknown', binderId: null }
}

export function reviewDestinationSummary(rows, options = {}) {
  const groups = new Map()
  for (const row of rows) {
    if (!row.live) continue
    const destination = rowDestination(row, options)
    if (!destination.key || destination.kind === 'asking' || destination.kind === 'unknown') continue
    if (!groups.has(destination.key)) {
      groups.set(destination.key, { ...destination, count: 0 })
    }
    groups.get(destination.key).count += 1
  }
  return Array.from(groups.values())
    .sort((left, right) => String(left.key).localeCompare(String(right.key)))
}

function hasPlanTasks(view) {
  return Boolean(view?.plan && typeof view.plan === 'object' && Array.isArray(view.plan.tasks))
}

/** What a frozen plan from an older flow should do when it opens. */
export function legacyStageToReviewStep(savedStage) {
  if (!savedStage) return null
  if (savedStage === 'piles' || savedStage === 'check') return 'piles'
  if (savedStage === 'list' || savedStage === 'put_away') return 'put_away'
  return null
}

/** Which of the four steps a saved or frozen sort should open at. */
export function initialReviewStep(view, { finishRequested = false } = {}) {
  if (!view) return 'review'
  if (hasActiveSortItems(view.items)) return 'scan'
  const choices = asObject(view.choices)
  const saved = typeof choices._stage === 'string' ? choices._stage : null
  if (hasPlanTasks(view)) {
    if (saved === 'piles' || saved === 'check') return 'piles'
    if (finishRequested) return 'put_away'
    if (saved === 'list' || saved === 'put_away') return 'put_away'
    // Old stages froze the view and defaulted to the tick list.
    return 'put_away'
  }
  return 'review'
}
