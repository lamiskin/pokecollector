import { expect, test } from '@playwright/test'
const FAKE_CAMERA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']
test.use({ permissions: ['camera'], launchOptions: { args: FAKE_CAMERA } })

const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const SETUP = {
  holdBinderId: 3, boxBinderId: 5, variant: 'Reverse Holo', condition: 'NM', room: 4,
}
const BINDERS = [
  { id: 3, name: 'Hold Binder', color: '#22c55e', layout: null, protected: false, pages: [] },
  { id: 5, name: 'Singles Box', color: '#eab308', layout: null, protected: false, pages: [] },
  {
    id: 4, name: 'Red Binder', color: '#ef1515', protected: false,
    layout: { page_count: 4, rows: 3, columns: 4 },
    pages: Array.from({ length: 4 }, (_, index) => ({
      page: index + 1,
      section: index === 0 ? 'fire' : index === 1 ? 'water' : index === 2 ? 'supporters' : 'items',
      placed: 0, wished: 0,
    })),
  },
]

const CANDIDATES = {
  'card-new_en': { id: 'card-new_en', name: 'Ember Pup', set: 'Demo Set', number: '001', tcg_card_id: 'card-new' },
  'card-alt_en': { id: 'card-alt_en', name: 'Ember Pup Alt', set: 'Demo Set', number: '002', tcg_card_id: 'card-alt' },
}

function placeholderArt(label, color = '#b45309', tag = 'ART') {
  const safe = String(label || 'Card').replace(/[<>&]/g, '')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350" viewBox="0 0 250 350">`
    + `<rect width="250" height="350" rx="16" fill="#111827"/>`
    + `<rect x="12" y="12" width="226" height="326" rx="12" fill="${color}"/>`
    + `<rect x="28" y="72" width="194" height="160" rx="10" fill="#f8fafc" opacity="0.92"/>`
    + `<circle cx="125" cy="152" r="46" fill="${color}" opacity="0.75"/>`
    + `<text x="125" y="48" text-anchor="middle" font-family="sans-serif" font-size="13" font-weight="700" fill="#fff">${tag}</text>`
    + `<text x="125" y="278" text-anchor="middle" font-family="sans-serif" font-size="19" font-weight="700" fill="#fff">${safe}</text>`
    + `<text x="125" y="306" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#fff">placeholder artwork</text>`
    + `</svg>`
}

async function installSortApi(page, {
  duplicateQuestion = false, allowAllTicks = false, closeFailure = false,
  initiallyClosed = false,
} = {}) {
  const choices = {}
  const api = {
    resolvedAdds: [], planCalls: [],
    setClosed() { jobStatus = 'closed' },
  }
  let plan = null
  let ticks = {}
  let jobStatus = initiallyClosed ? 'closed' : 'open'
  let rev = 1
  let holdBinderId = SETUP.holdBinderId
  let boxBinderId = SETUP.boxBinderId
  const candidatesById = CANDIDATES
  const copyFinish = {
    copy_id: 'placement:old', item_id: 11, card_id: 'card-finish_en',
    variant: 'Normal', condition: 'NM', rarity: 'Rare', movable: true,
    name: 'Finish Friend', lang: 'en', images_small: '/api/images/card/card-finish_en/small',
    images_large: '/api/images/card/card-finish_en/large', has_scan_photo: true,
    location: {
      kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 2, slot: 3,
      placement_id: 'old', binder_card_id: 20,
    },
  }
  const copyCompare = {
    copy_id: 'placement:compare', item_id: 12, card_id: 'card-compare_en',
    variant: 'Normal', condition: 'NM', rarity: 'Rare', movable: true,
    name: 'Compare Card', lang: 'en', images_small: '/api/images/card/card-compare_en/small',
    images_large: '/api/images/card/card-compare_en/large', has_scan_photo: false,
    location: {
      kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 2, slot: 5,
      placement_id: 'compare', binder_card_id: 21,
    },
  }
  const items = [
    {
      id: 101, position: 0, status: 'done', resolved: false,
      matches: [CANDIDATES['card-new_en'], CANDIDATES['card-alt_en']],
      recognized: {}, reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { variant: 'Normal', condition: 'NM' }, has_image: true,
    },
    {
      id: 102, position: 1, status: 'done', resolved: false,
      matches: [{ id: 'card-finish_en', name: 'Finish Friend', set: 'Demo Set', number: '003', tcg_card_id: 'card-finish' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-finish_en' } },
      reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { condition: 'NM' }, has_image: true,
    },
    {
      id: 103, position: 2, status: 'done', resolved: false,
      matches: [{ id: 'card-compare_en', name: 'Compare Card', set: 'Demo Set', number: '004', tcg_card_id: 'card-compare' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-compare_en' } },
      reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { variant: 'Reverse Holo', condition: 'HP' }, has_image: true,
    },
    {
      id: 104, position: 3, status: 'done', resolved: false,
      matches: [{ id: 'card-trainer_en', name: 'Mystery Trainer', set: 'Demo Set', number: '005', tcg_card_id: 'card-trainer' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-trainer_en' } },
      reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { variant: 'Normal', condition: 'NM' }, has_image: true,
    },
  ]

  function baseRecord(id, name, extra = {}) {
    const cardId = `card-${id}_en`
    return {
      item_id: id, position: items.find(item => item.id === id)?.position ?? 0,
      card_id: cardId, tcg_card_id: `card-${id}`, name, lang: 'en', rarity: 'Rare',
      variant: 'Normal', condition: 'NM', section: 'fire', member_key: String(id),
      images_small: `/api/images/card/${cardId}/small`,
      images_large: `/api/images/card/${cardId}/large`,
      verdict: 'new', question: null, question_id: null, reason: null,
      unit_key: `card:${cardId}`, chosen_copy: null, copies: [], place: null,
      ...extra,
    }
  }

  if (duplicateQuestion) {
    choices['102'] = { variant: 'Normal' }
    items[0].recognized = { _agreement: { agrees: true, cardId: 'card-new_en' } }
  }

  function buildView(withPlan = true) {
    const verdicts = {}
    const questions = []
    const chosenCardId = choices['101']?.card_id
    if (chosenCardId && candidatesById[chosenCardId]) {
      verdicts['101'] = baseRecord(101, candidatesById[chosenCardId].name, {
        card_id: chosenCardId,
        place: { binder_id: 4, page: 1, slots: [1], moves: [] },
      })
    }
    if (!choices['102']?.variant) {
      verdicts['102'] = baseRecord(102, 'Finish Friend', {
        card_id: 'card-finish_en', verdict: 'ask', question: 'finish', copies: [copyFinish],
      })
      questions.push({
        id: 'finish:102', type: 'finish', item_id: 102, card_id: 'card-finish_en',
        options: [
          { variant: 'Normal', verdict: 'same' },
          { variant: 'Reverse Holo', verdict: 'swap' },
        ],
      })
    } else {
      verdicts['102'] = baseRecord(102, 'Finish Friend', {
        card_id: 'card-finish_en', verdict: 'swap', copies: [copyFinish],
        chosen_copy: copyFinish.copy_id,
        place: {
          source: 'swap', copy_id: copyFinish.copy_id, location: copyFinish.location,
          binder_id: 4, page: 2, slot: 3, slots: [3], moves: [],
        },
      })
    }
    const decision = choices['103']?.decision
    if (!decision) {
      verdicts['103'] = baseRecord(103, 'Compare Card', {
        card_id: 'card-compare_en', verdict: 'ask', question: 'compare',
        copies: [copyCompare],
      })
      questions.push({
        id: 'compare:103', type: 'compare', item_id: 103, card_id: 'card-compare_en',
        copy_id: copyCompare.copy_id,
      })
    } else {
      const record = baseRecord(103, 'Compare Card', {
        card_id: 'card-compare_en', verdict: decision, copies: [copyCompare],
      })
      if (decision === 'swap') {
        record.place = {
          source: 'swap', copy_id: copyCompare.copy_id, location: copyCompare.location,
          binder_id: 4, page: 2, slot: 5, slots: [5], moves: [],
        }
      } else if (decision === 'keep_both') {
        record.place = { binder_id: 4, page: 1, slots: [2], moves: [] }
      }
      verdicts['103'] = record
    }
    const section = choices['104']?.section
    if (!section) {
      verdicts['104'] = baseRecord(104, 'Mystery Trainer', {
        card_id: 'card-trainer_en', verdict: 'new', question: 'trainer_kind', section: null,
      })
      questions.push({
        id: 'section:104', type: 'trainer_kind', item_id: 104,
        card_id: 'card-trainer_en', name: 'Mystery Trainer',
      })
    } else {
      verdicts['104'] = baseRecord(104, 'Mystery Trainer', {
        card_id: 'card-trainer_en', verdict: 'new', section,
        place: {
          binder_id: 4, page: section === 'supporters' ? 3 : 4, slots: [1], moves: [],
        },
      })
    }
    if (duplicateQuestion) {
      verdicts['101'] = baseRecord(101, 'Ember Pup', {
        card_id: 'card-new_en', verdict: 'ask', question: 'duplicate', reason: 'duplicate',
      })
      verdicts['104'] = baseRecord(104, 'Ember Pup', {
        card_id: 'card-trainer_en', verdict: 'ask', question: 'duplicate', reason: 'duplicate',
        images_small: '/api/images/card/card-new_en/small',
        images_large: '/api/images/card/card-new_en/large',
      })
      questions.push({
        id: 'duplicate:101', type: 'duplicate', item_id: 101, item_ids: [101, 104],
        card_id: 'card-new_en',
        options: [
          { item_id: 101, variant: 'Normal', condition: 'NM' },
          { item_id: 104, variant: 'Normal', condition: 'NM' },
        ],
      })
    }
    return {
      job_id: 42, status: jobStatus, rev, choices: { ...choices },
      items, verdicts, questions, places: {}, plan: withPlan ? plan : null, ticks: { ...ticks },
    }
  }

  function cardSnapshot(record) {
    return {
      id: record.card_id, card_id: record.card_id, tcg_card_id: record.tcg_card_id,
      item_id: record.item_id, name: record.name, lang: record.lang,
      rarity: record.rarity, variant: record.variant, condition: record.condition,
      images_small: record.images_small, images_large: record.images_large,
    }
  }

  function buildTasks(view, replanUnit = null) {
    const records = [view.verdicts['101'], view.verdicts['102'], view.verdicts['103'], view.verdicts['104']].filter(Boolean)
    const tasks = []
    for (const record of records) {
      const place = record.place
      if (!place) continue
      const card = cardSnapshot(record)
      if (place.source === 'swap' && record.copies?.[0]) {
        const copy = record.copies[0]
        const unitKey = `swap:${record.item_id}`
        const targetSlot = replanUnit === unitKey ? (Number(place.slot) === 3 ? 6 : 4) : Number(place.slot)
        tasks.push({
          id: `swap:${record.item_id}`, unit_key: unitKey, kind: 'swap', item_id: record.item_id,
          card_id: record.card_id, card, copy, from: copy.location,
          old_to: { kind: 'hold', binder_id: 3 },
          to: {
            kind: 'pocket', binder_id: place.binder_id, page: place.page, slot: targetSlot,
            placement_id: copy.location.placement_id, binder_card_id: copy.location.binder_card_id,
          },
          section: record.section, shape: 1,
          changed: record.item_id === 103 && replanUnit !== unitKey,
          changed_reason: record.item_id === 103 && replanUnit !== unitKey ? 'pocket' : null,
        })
      } else {
        const unitKey = record.unit_key
        const targetSlot = replanUnit === unitKey ? 2 : Number(place.slots?.[0] || 1)
        tasks.push({
          id: `put:${record.item_id}`, unit_key: unitKey, kind: 'put', item_id: record.item_id,
          card_id: record.card_id, card,
          to: { kind: 'pocket', binder_id: place.binder_id, page: place.page, slot: targetSlot },
          section: record.section, shape: 1, changed: false, changed_reason: null,
        })
      }
    }
    return tasks
  }

  function mergeChoices(changes) {
    for (const [key, value] of Object.entries(changes || {})) {
      if (value === null) {
        delete choices[key]
      } else if (value && typeof value === 'object' && choices[key] && typeof choices[key] === 'object') {
        choices[key] = { ...choices[key], ...value }
      } else {
        choices[key] = value
      }
    }
  }

  page.on('pageerror', error => console.error('PAGEERROR', error))

  await page.route('**/api/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return json(USER)
    if (path === '/api/settings/') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: 'true', holo_effects_enabled: 'false', debug_mode: 'false',
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/live-scan/status') {
      return json({ live_scan: true, identity: false, identity_languages: [], catalogues: {} })
    }
    if (path.startsWith('/api/images/card/')) {
      const cardId = decodeURIComponent(path.split('/')[4] || '')
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: placeholderArt(cardId.replace(/_en$/, ''), '#7c3aed', 'CATALOGUE'),
      })
    }
    if (/^\/api\/collection\/\d+\/photo$/.test(path)) {
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: placeholderArt('Your copy', '#0f766e', 'YOUR PHOTO'),
      })
    }
    if (/^\/api\/cards\/recognize\/jobs\/42\/items\/\d+\/image$/.test(path)) {
      const itemId = Number(path.split('/')[7])
      const item = items.find(entry => entry.id === itemId)
      const name = item?.matches?.[0]?.name || `Photo ${itemId}`
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: placeholderArt(name, '#b45309', 'SCAN PHOTO'),
      })
    }
    if (path === '/api/sort/binders') return json({ binders: BINDERS })
    if (path === '/api/binders/' || path === '/api/binders') return json([])
    if (path === '/api/binders/4/layout' && method === 'GET') {
      return json({
        binder_id: 4,
        layout: { page_count: 4, rows: 3, columns: 4, first_page_single: false },
        placements: [
          { id: 1, binder_card_id: 20, card_id: 'card-finish_en', page: 2, slot: 3 },
          { id: 2, binder_card_id: 21, card_id: 'card-compare_en', page: 2, slot: 5 },
        ],
        entries: [
          {
            binder_card_id: 20, card_id: 'card-finish_en', name: 'Finish Friend',
            images_small: '/api/images/card/card-finish_en/small',
            images_large: '/api/images/card/card-finish_en/large',
            collection_item_id: 11, has_scan_photo: false, variant: 'Normal',
          },
          {
            binder_card_id: 21, card_id: 'card-compare_en', name: 'Compare Card',
            images_small: '/api/images/card/card-compare_en/small',
            images_large: '/api/images/card/card-compare_en/large',
            collection_item_id: 12, has_scan_photo: false, variant: 'Normal',
          },
        ],
        wishes: [],
      })
    }
    if (path === '/api/sort/setup' && method === 'GET') {
      return json({ ...SETUP, holdBinderId, boxBinderId })
    }
    if (path === '/api/sort/setup' && method === 'PUT') {
      const body = request.postDataJSON()
      holdBinderId = body.holdBinderId
      boxBinderId = body.boxBinderId
      return json({ ...SETUP, ...body })
    }
    if (path === '/api/sort/jobs' && method === 'GET') {
      return json({ jobs: [{ id: 42, total: 4, unresolved: 4, status: 'done', sort_status: null }] })
    }
    if (path === '/api/sort/jobs/42/begin' && method === 'POST') return json(buildView())
    if (path === '/api/sort/jobs/42' && method === 'GET') return json(buildView())
    if (path === '/api/sort/jobs/42/choices' && method === 'PUT') {
      const body = request.postDataJSON()
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', rev } }, 409)
      mergeChoices(body.choices)
      rev += 1
      return json(buildView())
    }
    if (path === '/api/sort/jobs/42/ticks' && method === 'POST') {
      const body = request.postDataJSON() || {}
      if (!allowAllTicks && body.task_id === 'put:104' && body.on) {
        return json({ detail: { code: 'pocket_taken', message: 'That pocket is no longer empty. Nothing was changed.' } }, 409)
      }
      if (!allowAllTicks && !body.on && body.task_id === 'swap:103') {
        return json({ detail: { code: 'old_location_taken', message: 'The old place for a card is no longer free. Nothing was changed.' } }, 409)
      }
      if (body.on) {
        ticks = { ...ticks, [body.task_id]: { task_id: body.task_id, on: true, at: '2026-12-30T08:00:00' } }
      } else if (ticks[body.task_id]) {
        const next = { ...ticks }
        delete next[body.task_id]
        ticks = next
      }
      rev += 1
      return json(buildView())
    }
    if (path === '/api/sort/jobs/42/ticks/bulk' && method === 'POST') {
      const body = request.postDataJSON() || {}
      for (const taskId of body.task_ids || []) {
        if (!allowAllTicks && body.on && taskId === 'put:104') {
          return json({ detail: { code: 'pocket_taken', message: 'That pocket is no longer empty. Nothing was changed.', task_id: taskId } }, 409)
        }
        if (!allowAllTicks && !body.on && taskId === 'swap:103') {
          return json({ detail: { code: 'old_location_taken', message: 'The old place for a card is no longer free. Nothing was changed.', task_id: taskId } }, 409)
        }
        if (body.on) {
          ticks = { ...ticks, [taskId]: { task_id: taskId, on: true, at: '2026-12-30T08:00:00' } }
        } else if (ticks[taskId]) {
          const next = { ...ticks }
          delete next[taskId]
          ticks = next
        }
      }
      rev += 1
      return json(buildView())
    }
    if (path === '/api/sort/jobs/42/close' && method === 'POST') {
      let body = {}
      try { body = request.postDataJSON() || {} } catch { body = {} }
      if (closeFailure) {
        return json({ detail: { code: 'finish_failed', message: 'The sort could not be finished.' } }, 500)
      }
      jobStatus = body.stopped ? 'stopped' : 'closed'
      rev += 1
      return json(buildView())
    }
    if (path === '/api/sort/jobs/42/plan' && method === 'POST') {
      let body = {}
      try { body = request.postDataJSON() || {} } catch { body = {} }
      api.planCalls.push(body.unit_key || null)
      const base = buildView(false)
      if (!plan) {
        plan = { v: 1, holdBinderId: 3, boxBinderId: 5, tasks: buildTasks(base) }
      } else if (body.unit_key) {
        const tasks = plan.tasks.map(task => (
          task.unit_key === body.unit_key
            ? { ...task, to: { ...task.to, slot: Math.max(1, Number(task.to.slot) - 1) }, changed: false, changed_reason: null }
            : task
        ))
        if (tasks.some(task => task.unit_key === body.unit_key) && body.unit_key.startsWith('swap:')) {
          plan = { ...plan, tasks }
        } else {
          const rebuilt = buildTasks(base, body.unit_key)
          plan = { ...plan, tasks: rebuilt }
        }
      }
      rev += 1
      return json(buildView())
    }
    if (/^\/api\/cards\/recognize\/jobs\/42\/items\/\d+\/resolve-and-add$/.test(path) && method === 'POST') {
      const id = Number(path.split('/').slice(-2)[0])
      const body = request.postDataJSON() || {}
      const item = items.find(entry => entry.id === id)
      if (item?.resolved) return json({ detail: 'This scan has already been handled.' }, 409)
      if (item) item.resolved = true
      api.resolvedAdds.push({ id, body })
      const verdict = buildView(false).verdicts[String(id)] || {}
      return json({
        item: { ...(item || { id }), resolved: true },
        collection_item: {
          id: 900 + id,
          card_id: verdict.card_id,
          has_scan_photo: false,
          card: verdict.card_id ? cardSnapshot(verdict) : null,
        },
        binder_allocation: { binder_id: body.binder_id, allocated: 1, reason: null },
      })
    }
    if (/^\/api\/cards\/recognize\/jobs\/42\/items\/\d+\/resolve$/.test(path)) {
      const id = Number(path.split('/').slice(-2)[0])
      const item = items.find(entry => entry.id === id)
      if (item) {
        item.resolved = true
        item.reviewOutcome = { result: 'dismissed' }
      }
      return json({ id })
    }
    return json({})
  })
  return api
}

function installLiveApi(page, { sortEnabled, liveSetup = null, writes }) {
  return page.route('**/api/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return json(USER)
    if (path === '/api/settings/') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: sortEnabled ? 'true' : 'false',
        holo_effects_enabled: 'false', debug_mode: 'false',
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/live-scan/status') {
      return json({ live_scan: true, identity: false, identity_languages: [], catalogues: {} })
    }
    if (path === '/api/live-scan/queue-cards') return json({ cards: [] })
    if (path === '/api/live-scan/preview-crop') return route.fulfill({ status: 204, body: '' })
    if (path === '/api/live-scan/setup' && method === 'GET') return json({ setup: liveSetup })
    if (path === '/api/live-scan/setup' && method === 'PUT') {
      writes.liveSetup += 1
      return json({ setup: request.postDataJSON()?.setup || {} })
    }
    if (path === '/api/sort/setup') return json(SETUP)
    if (path === '/api/binders/' || path === '/api/sets/') {
      return json([{ id: 3, name: 'Hold Binder', binder_type: 'collection' }])
    }
    return json({})
  })
}

test('Continue from an open conflict opens that sort without leftover block state', async ({ page }) => {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page)
  await page.route('**/api/sort/jobs/43/begin', route => route.fulfill({
    status: 409,
    json: { detail: { code: 'sort_open_exists', job_id: 42, message: 'Another sort is already open.' } },
  }))
  await page.goto('/sort/43')
  await expect(page.getByRole('heading', { name: 'Another sort is open' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page).toHaveURL(/\/sort\/42$/)
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
})

test('scan list shows one photo and restart sort for a stopped sort', async ({ page }) => {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page)
  await page.route('**/api/sort/jobs', route => route.fulfill({
    status: 200,
    json: { jobs: [{ id: 42, total: 1, unresolved: 1, status: 'done', sort_status: 'stopped' }] },
  }))
  await page.goto('/sort')
  await expect(page.getByText('1 photo')).toBeVisible()
  await expect(page.getByText('1 photos')).toHaveCount(0)
  await expect(page.getByText('Restart sort')).toBeVisible()
})

async function openSortList(page, options = {}) {
  const { stopAtPiles = false, ...apiOptions } = options
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const fixture = await installSortApi(page, apiOptions)
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  await page.getByRole('button', { name: 'Use Ember Pup', exact: true }).click()
  await expect(page.locator('[data-sort-match="101"][data-sort-match-answered="true"]')).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Which finish are these?' })).toBeVisible()
  await page.getByRole('button', { name: /^Reverse/ }).first().click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  const compareCard = page.locator('article', { hasText: 'Compare Card' })
  await compareCard.getByRole('button', { name: 'Put the new one in' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Where should these go?' })).toBeVisible()
  await page.getByRole('button', { name: 'Supporters' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Check before you put them away' })).toBeVisible()
  await page.getByRole('button', { name: 'Put them away' }).click()
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  if (stopAtPiles) return fixture
  await page.getByRole('button', { name: 'Put the cards away' }).click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  return fixture
}

test('list offers changing answers and returns to the list', async ({ page }, testInfo) => {
  await openSortList(page)
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await page.locator('[data-change-answers="true"]').click()
  await expect(page.getByRole('heading', { name: 'Your answers' })).toBeVisible()
  await page.screenshot({ path: `/tmp/opencode/organise-swap-shots/${testInfo.project.name}-change-answers.png`, fullPage: true })
  await page.locator('[data-answers-back="true"]').click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
})

test('pile checklist groups by destination in stack order, checks off and survives reload', async ({ page }, testInfo) => {
  await openSortList(page, { stopAtPiles: true })
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  await expect(page.getByText('Step 7 of 8')).toBeVisible()
  const summary = page.locator('[data-piles-summary="true"]')
  await expect(summary).toContainText(/cards in \d+ piles/)
  const destinations = page.locator('[data-pile-destination]')
  await expect(destinations.first()).toBeVisible()
  const firstDestination = destinations.first()
  const firstItem = firstDestination.locator('[data-pile-item]').first()
  await expect(firstItem).toBeVisible()
  await firstItem.locator('button[aria-pressed]').first().click()
  await expect(firstItem).toHaveAttribute('data-pile-checked', 'true')
  await expect(summary).toContainText('1 checked')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `/tmp/opencode/organise-swap-shots/${testInfo.project.name}-pile-checklist.png`, fullPage: true })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  await expect(page.locator('[data-pile-item]').first()).toHaveAttribute('data-pile-checked', 'true')
  await page.getByRole('button', { name: 'Skip this step' }).click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
})

async function taskButton(page, taskId) {
  return page.locator(`[data-sort-task="${taskId}"] button[aria-pressed]`).first()
}

test('Finish confirms when any card is unticked', async ({ page }) => {
  await openSortList(page)
  const emberTask = await taskButton(page, 'put:101')
  await emberTask.click()
  await expect(page.getByText('1 of 4 moved')).toBeVisible()
  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Some cards are not ticked.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Sort finished. Your cards are filed.').first()).toBeVisible()
})

test('Finish does not confirm when every card is ticked', async ({ page }) => {
  await openSortList(page, { allowAllTicks: true })
  await page.getByRole('button', { name: 'All 3 slots are filled → next' }).click()
  await expect(page.getByText('3 of 4 moved')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 3–4' })).toBeVisible()
  await page.getByRole('button', { name: 'All 1 slots are filled → next' }).click()
  await expect(page.getByText('4 of 4 moved')).toBeVisible()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Sort finished. Your cards are filed.').first()).toBeVisible()
})

test('Finish stays put with an error when the close request fails', async ({ page }) => {
  await openSortList(page, { closeFailure: true })
  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/sort\/42$/)
  await expect(page.getByText('The sort could not be finished.').first()).toBeVisible()
})

test('an already-closed sort leaves the flow when Finished is pressed', async ({ page }) => {
  const fixture = await openSortList(page)
  fixture.setClosed()
  await page.reload()
  await page.getByRole('button', { name: /Box check/ }).click()
  const finished = page.getByRole('button', { name: 'Finished', exact: true })
  await expect(finished).toBeEnabled()
  await finished.click()
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Sort finished. Your cards are filed.').first()).toBeVisible()
})

test('duplicate question shows the real card name and both pictures', async ({ page }) => {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page, { duplicateQuestion: true })
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  const article = page.locator('article', { hasText: 'Another Ember Pup is in this pile' })
  await expect(article).toBeVisible()
  await expect(article.getByRole('img')).toHaveCount(2)
})

test('Stop this sort confirms and returns to the sort setup from an early stage', async ({ page }) => {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page)
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  await page.getByRole('button', { name: 'Stop this sort' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('No cards have been filed or moved.')
  await dialog.getByRole('button', { name: 'Stop this sort' }).click()
  await expect(page).toHaveURL(/\/sort$/)
  await expect(page.getByRole('heading', { name: 'Sort new cards' })).toBeVisible()
  await expect(page.getByText('Sort stopped.').first()).toBeVisible()
})

test('Stop this sort shows an error and stays when the close request fails', async ({ page }) => {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page, { closeFailure: true })
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  await page.getByRole('button', { name: 'Stop this sort' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Stop this sort' }).click()
  await expect(page).toHaveURL(/\/sort\/42$/)
  await expect(page.getByText('The sort could not be finished.').first()).toBeVisible()
})

test('sort setup and guided screens at 390px with demo data', async ({ page, isMobile }, testInfo) => {
  test.skip(!isMobile, 'Phone screenshots at 390px')
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page)

  await page.goto('/sort')
  await expect(page.getByRole('heading', { name: 'Sort new cards' })).toBeVisible()
  await expect(page.getByLabel('Every card starts in')).toHaveValue('3')
  await expect(page.getByLabel('Singles box')).toHaveValue('5')
  await expect(page.getByRole('button', { name: 'Reverse', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '4 families' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('4 still to sort')).toBeVisible()
  await page.getByRole('button', { name: '8 families' }).click()
  await expect(page.getByRole('button', { name: '8 families' })).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await page.getByRole('button', { name: 'Start scanning' }).click()
  await expect(page).toHaveURL(/\/scan\/live\?sort=1$/)

  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  await expect(page.getByText('Step 2 of 8')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  const emberMatch = page.locator('[data-sort-match="101"]')
  await expect(emberMatch.locator('figure img')).toHaveCount(2)
  await emberMatch.getByRole('button', { name: 'Zoom Ember Pup' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Use Ember Pup Alt', exact: true }).click()
  await expect(page.locator('[data-sort-match="101"][data-sort-match-answered="true"]')).toContainText('Ember Pup Alt')
  await page.locator('[data-sort-match="101"]').getByRole('button', { name: 'Change chosen card: Ember Pup Alt' }).click()
  await expect(emberMatch.getByRole('button', { name: 'Use Ember Pup', exact: true })).toBeVisible()
  await emberMatch.getByRole('button', { name: 'Use Ember Pup Alt', exact: true }).click()
  await expect(page.locator('[data-sort-match="101"][data-sort-match-answered="true"]')).toContainText('Ember Pup Alt')
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Which finish are these?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('button', { name: /^Reverse/ }).first().click()
  await expect(page.getByText('Every finish is clear.')).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  const compareCard = page.locator('article', { hasText: 'Compare Card' })
  await expect(compareCard.locator('img')).toHaveCount(2)
  await expect(compareCard.locator('img').first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await compareCard.locator('button[aria-label^="Zoom image"]').first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await compareCard.getByRole('button', { name: 'Put the new one in' }).click()
  await expect(page.locator('article', { hasText: 'Compare Card' })).toHaveCount(0)
  const chosen = page.locator('[data-sort-answered="choose:103"]')
  await expect(chosen).toContainText('Compare Card')
  await expect(chosen).toContainText('Put the new one in')
  await chosen.getByRole('button', { name: 'Change answer' }).click()
  await expect(page.locator('article', { hasText: 'Compare Card' })).toBeVisible()
  await page.locator('article', { hasText: 'Compare Card' })
    .getByRole('button', { name: 'Put the new one in' }).click()
  await expect(chosen).toContainText('Put the new one in')
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Where should these go?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('button', { name: 'Supporters' }).click()
  await expect(page.getByText(/Red Binder · Page 3/)).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Check before you put them away' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  const putAway = page.getByRole('button', { name: 'Put them away' })
  await expect(putAway).toBeEnabled()
  await expect(page.getByText('All cards go into the starting binder first, then the list is frozen.')).toBeVisible()

  await putAway.click()
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  await page.getByRole('button', { name: 'Put the cards away' }).click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await expect(page.getByText('Tap a card after putting it away. Tap again to undo.')).toBeVisible()
  await expect(page.getByText('0 of 4 moved')).toBeVisible()
  await expect(page.getByText('This changed')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Find another place' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await page.getByRole('button', { name: 'Find another place' }).click()
  await expect(page.getByText('This changed')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Find another place' })).toHaveCount(0)

  const emberTask = await taskButton(page, 'put:101')
  await emberTask.click()
  await expect(page.getByText('1 of 4 moved')).toBeVisible()
  await expect(emberTask).toHaveAttribute('aria-pressed', 'true')

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  await expect(await taskButton(page, 'put:101')).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: /Red Binder, pages 3–4/ }).click()
  const trainerTask = await taskButton(page, 'put:104')
  await trainerTask.click()
  await expect(page.locator('[data-sort-task="put:104"]').getByRole('alert'))
    .toContainText('That pocket is no longer empty. Nothing was changed.')

  await page.getByRole('button', { name: /Red Binder, pages 1–2/ }).click()
  const emberBack = await taskButton(page, 'put:101')
  await emberBack.click()
  await expect(page.getByText('0 of 4 moved')).toBeVisible()
  await expect(emberBack).toHaveAttribute('aria-pressed', 'false')
  await emberBack.focus()
  await page.keyboard.press('Space')
  await expect(emberBack).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: 'Stop this sort' }).click()
  const filedDialog = page.getByRole('dialog')
  await expect(filedDialog).toContainText('Cards you already ticked stay where they are')
  await filedDialog.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Sort finished. Your cards are filed.').first()).toBeVisible()
})

test('sort setup room selector at phone and desktop', async ({ page, isMobile }) => {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await installSortApi(page)
  await page.goto('/sort')
  await expect(page.getByRole('heading', { name: 'Sort new cards' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Room to grow' })).toBeVisible()
  await expect(page.getByRole('button', { name: '4 families' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '12 families' }).click()
  await expect(page.getByRole('button', { name: '12 families' })).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test.describe('sort-mode Live scan', () => {
  test.setTimeout(90_000)

  test('sort mode leaves saved Live scan setup and review defaults byte-identical, including header pickers', async ({ page }) => {
    const localLiveSetup = JSON.stringify({
      binderId: '7', lang: 'ja',
      owned: { levels: ['exact'], scope: 'lists', binderIds: ['7'] },
      setAside: { minValue: 15, artists: ['Ken Sugimori'] },
      duplicates: 'species',
    })
    const localDefaults = JSON.stringify({ revision: 5, condition: 'LP', variant: 'Holo', lang: 'ja' })
    const writes = { liveSetup: 0 }
    await page.addInitScript(({ user, liveSetup, defaults }) => {
      localStorage.setItem('token', 'sort-live-token')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
      localStorage.setItem('live-scan-setup-v1', liveSetup)
      localStorage.setItem('scan-defaults', defaults)
    }, { user: USER, liveSetup: localLiveSetup, defaults: localDefaults })
    await installLiveApi(page, { sortEnabled: true, liveSetup: { lang: 'ja', binderId: '7' }, writes })

    await page.goto('/scan/live?sort=1')
    await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByRole('button', { name: 'Start scanning' })).toHaveCount(0)
    const finish = page.getByLabel('Finish', { exact: true })
    const condition = page.getByLabel('Condition', { exact: true })
    await expect(finish).toHaveValue('Reverse Holo')
    await expect(condition).toHaveValue('NM')
    await finish.selectOption('Holo')
    await condition.selectOption('LP')
    await expect(finish).toHaveValue('Holo')
    await expect(condition).toHaveValue('LP')

    const stored = await page.evaluate(() => ({
      live: localStorage.getItem('live-scan-setup-v1'),
      defaults: localStorage.getItem('scan-defaults'),
    }))
    expect(stored.live).toBe(localLiveSetup)
    expect(stored.defaults).toBe(localDefaults)
    expect(writes.liveSetup).toBe(0)
    await page.getByRole('button', { name: 'Change' }).click()
    await expect(page).toHaveURL(/\/sort$/)
  })

  test('ordinary Live scan still saves setup and review defaults', async ({ page }) => {
    const localLiveSetup = JSON.stringify({ binderId: '', lang: 'en' })
    const localDefaults = JSON.stringify({ revision: 0 })
    const writes = { liveSetup: 0 }
    await page.addInitScript(({ user, liveSetup, defaults }) => {
      localStorage.setItem('token', 'ordinary-live-token')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
      localStorage.setItem('live-scan-setup-v1', liveSetup)
      localStorage.setItem('scan-defaults', defaults)
    }, { user: USER, liveSetup: localLiveSetup, defaults: localDefaults })
    await installLiveApi(page, { sortEnabled: true, liveSetup: null, writes })

    await page.goto('/scan/live')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Start scanning' }).click()
    await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect.poll(() => writes.liveSetup).toBeGreaterThanOrEqual(1)
    const storedAfterStart = await page.evaluate(() => ({
      live: localStorage.getItem('live-scan-setup-v1'),
      defaults: JSON.parse(localStorage.getItem('scan-defaults') || '{}'),
    }))
    expect(storedAfterStart.live).not.toBe(localLiveSetup)
    const revision = storedAfterStart.defaults.revision || 0
    expect(revision).toBeGreaterThan(0)
    await page.getByLabel('Finish', { exact: true }).selectOption('Holo')
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('scan-defaults') || '{}').variant)).toBe('Holo')
    const finalDefaults = await page.evaluate(() => JSON.parse(localStorage.getItem('scan-defaults') || '{}'))
    expect(finalDefaults.revision).toBeGreaterThan(revision)
  })

  test('switch off: /scan/live?sort=1 behaves like ordinary Live scan', async ({ page }) => {
    const writes = { liveSetup: 0 }
    await page.addInitScript(user => {
      localStorage.setItem('token', 'off-live-token')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
    }, USER)
    await installLiveApi(page, { sortEnabled: false, liveSetup: null, writes })
    await page.goto('/scan/live?sort=1')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Capture', exact: true })).toHaveCount(0)
  })
})

async function installCaseApi(page, { build, initialChoices = {} }) {
  const state = {
    choices: { ...initialChoices },
    choicesWrites: [],
    rev: 1,
  }
  const makeView = () => ({
    job_id: 42,
    status: 'open',
    rev: state.rev,
    choices: { ...state.choices },
    items: [],
    verdicts: {},
    questions: [],
    places: {},
    plan: null,
    ticks: {},
    ...build(state.choices),
  })
  await page.addInitScript(user => {
    localStorage.setItem('token', 'sort-demo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await page.route('**/api/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return json(USER)
    if (path === '/api/settings/') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: 'true', holo_effects_enabled: 'false', debug_mode: 'false',
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/live-scan/status') {
      return json({ live_scan: true, identity: false, identity_languages: [], catalogues: {} })
    }
    if (path.startsWith('/api/images/card/')) {
      const cardId = decodeURIComponent(path.split('/')[4] || '')
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: placeholderArt(cardId.replace(/_en$/, ''), '#7c3aed', 'CATALOGUE'),
      })
    }
    if (/^\/api\/cards\/recognize\/jobs\/42\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: placeholderArt('Scan photo', '#b45309', 'SCAN PHOTO'),
      })
    }
    if (path === '/api/sort/binders') return json({ binders: [] })
    if (path === '/api/sort/setup' && method === 'GET') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Reverse Holo', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs' && method === 'GET') return json({ jobs: [] })
    if (path === '/api/sort/jobs/42/begin' && method === 'POST') return json(makeView())
    if (path === '/api/sort/jobs/42' && method === 'GET') return json(makeView())
    if (path === '/api/sort/jobs/42/choices' && method === 'PUT') {
      const body = request.postDataJSON()
      state.choicesWrites.push(body.choices)
      for (const [key, value] of Object.entries(body.choices || {})) {
        if (key === '_stage') state.choices[key] = value
        else state.choices[key] = { ...(state.choices[key] || {}), ...value }
      }
      state.rev += 1
      return json(makeView())
    }
    return json({})
  })
  return state
}

function caseRecord(id, name) {
  const cardId = `card-${name.toLowerCase().replace(/\s+/g, '-')}_en`
  return {
    item_id: id, card_id: cardId, tcg_card_id: cardId,
    name, lang: 'en', rarity: 'Rare', variant: 'Holo', condition: 'NM',
    images_small: `/api/images/card/${cardId}/small`,
    images_large: `/api/images/card/${cardId}/large`,
    verdict: 'new', question: null, section: null, copies: [], place: null,
    unit_key: `card:${cardId}`,
  }
}

test('holo list sends every holo answer in one request', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const first = caseRecord(1, 'Ember Pup')
  const second = caseRecord(2, 'Aqua Sprite')
  const item = (id, position) => ({
    id, position, status: 'done', resolved: true, has_image: false,
  })
  const fixture = await installCaseApi(page, {
    build: choices => {
      const answers = [1, 2].map(id => (
        choices[String(id)]?.special === true ? true
          : choices[String(id)]?.special === false ? false : null
      ))
      const allDecided = answers.every(value => value === true || value === false)
      return {
        items: [item(1, 0), item(2, 1)],
        verdicts: { 1: first, 2: second },
        questions: allDecided
          ? []
          : [{ id: 'holo', type: 'holo', item_id: 1, item_ids: [1, 2] }],
        holos: [
          { item_id: 1, special: answers[0] },
          { item_id: 2, special: answers[1] },
        ],
      }
    },
  })
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which holos are special?' })).toBeVisible()
  await expect(page.getByText('Tick the ones for Special cards. The rest are filed as usual.')).toBeVisible()
  const firstRow = page.getByRole('button', { name: /^Ember Pup/ })
  const secondRow = page.getByRole('button', { name: /^Aqua Sprite/ })
  await expect(firstRow).toHaveAttribute('aria-pressed', 'false')
  await expect(secondRow).toHaveAttribute('aria-pressed', 'false')
  await firstRow.click()
  await expect(firstRow).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect.poll(() => fixture.choicesWrites.length).toBe(1)
  expect(fixture.choicesWrites[0]).toEqual({
    1: { special: true },
    2: { special: false },
  })
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Nothing to compare here.' })).toBeVisible()
})

test('reloading while the holo question is open returns to the holo list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const first = caseRecord(1, 'Ember Pup')
  const second = caseRecord(2, 'Aqua Sprite')
  const item = (id, position) => ({
    id, position, status: 'done', resolved: true, has_image: false,
  })
  await installCaseApi(page, {
    initialChoices: { 1: { special: true } },
    build: choices => ({
      items: [item(1, 0), item(2, 1)],
      verdicts: { 1: first, 2: second },
      questions: [{ id: 'holo', type: 'holo', item_id: 2, item_ids: [1, 2] }],
      holos: [
        { item_id: 1, special: choices['1']?.special ?? null },
        { item_id: 2, special: choices['2']?.special ?? null },
      ],
    }),
  })
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which holos are special?' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Ember Pup/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: /^Aqua Sprite/ })).toHaveAttribute('aria-pressed', 'false')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Which holos are special?' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Ember Pup/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: /^Aqua Sprite/ })).toHaveAttribute('aria-pressed', 'false')
})

test('colour question offers its ten colours and answers its item_id', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const colours = [
    'grass', 'fire', 'water', 'lightning', 'psychic',
    'fighting', 'darkness', 'metal', 'dragon', 'colorless',
  ]
  const record = caseRecord(7, 'Mystery Mon')
  const fixture = await installCaseApi(page, {
    build: choices => {
      const section = choices['7']?.section
      return {
        items: [
          { id: 7, position: 0, status: 'done', resolved: true, has_image: false },
          { id: 8, position: 1, status: 'done', resolved: true, has_image: false },
        ],
        verdicts: {
          7: {
            ...record,
            section: section || null,
            question: section ? null : 'colour',
            place: section ? { binder_id: 4, page: 1, slots: [1], moves: [] } : null,
          },
        },
        questions: section
          ? []
          : [{
            id: 'colour:7', type: 'colour', item_id: 7, item_ids: [7, 8],
            unit_key: 'unit:7', name: 'Mystery Mon', sections: colours,
          }],
      }
    },
  })
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Nothing to compare here.' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Which colour is Mystery Mon?' })).toBeVisible()
  await expect(page.getByText('The card list has no colour for it. Its family will be kept together under this one.')).toBeVisible()
  await expect(page.getByText('Choose a colour first')).toBeVisible()
  const group = page.getByRole('group', { name: 'Which colour is Mystery Mon?' })
  await expect(group.getByRole('button')).toHaveCount(10)
  await expect(group.getByRole('button', { name: 'Fire' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await group.getByRole('button', { name: 'Fire' }).click()
  await expect.poll(() => fixture.choicesWrites.at(-1)).toEqual({ 7: { section: 'fire' } })
})

test('unknown section question offers the job sections', async ({ page }) => {
  const record = {
    ...caseRecord(9, 'Mystery Item'),
    question: 'unknown',
    verdict: 'new',
  }
  await installCaseApi(page, {
    build: () => ({
      items: [{ id: 9, position: 0, status: 'done', resolved: true, has_image: false }],
      verdicts: { 9: record },
      questions: [{ id: 'unknown:9', type: 'unknown', item_id: 9, name: 'Mystery Item' }],
      sections: ['fire', 'water'],
    }),
  })
  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Nothing to compare here.' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Which section is Mystery Item?' })).toBeVisible()
  const group = page.getByRole('group', { name: 'Which section is Mystery Item?' })
  await expect(group.getByRole('button')).toHaveCount(2)
  await expect(group.getByRole('button', { name: 'Fire' })).toBeVisible()
  await expect(group.getByRole('button', { name: 'Water' })).toBeVisible()
})
