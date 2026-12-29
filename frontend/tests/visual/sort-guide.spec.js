import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/sort-new-cards/shots-step3'
mkdirSync(SHOTS, { recursive: true })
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

function installSortApi(page) {
  const choices = {}
  let rev = 1
  let holdBinderId = SETUP.holdBinderId
  let boxBinderId = SETUP.boxBinderId
  const candidatesById = CANDIDATES
  const copyFinish = {
    copy_id: 'placement:old', item_id: 11, card_id: 'card-finish_en',
    variant: 'Normal', condition: 'NM', rarity: 'Rare', movable: true,
    location: {
      kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 2, slot: 3,
      placement_id: 'old', binder_card_id: 20,
    },
  }
  const copyCompare = {
    copy_id: 'placement:compare', item_id: 12, card_id: 'card-compare_en',
    variant: 'Normal', condition: 'NM', rarity: 'Rare', movable: true,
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
      captureDefaults: { variant: 'Normal', condition: 'NM' }, has_image: false,
    },
    {
      id: 102, position: 1, status: 'done', resolved: false,
      matches: [{ id: 'card-finish_en', name: 'Finish Friend', set: 'Demo Set', number: '003', tcg_card_id: 'card-finish' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-finish_en' } },
      reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { condition: 'NM' }, has_image: false,
    },
    {
      id: 103, position: 2, status: 'done', resolved: false,
      matches: [{ id: 'card-compare_en', name: 'Compare Card', set: 'Demo Set', number: '004', tcg_card_id: 'card-compare' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-compare_en' } },
      reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { variant: 'Reverse Holo', condition: 'HP' }, has_image: false,
    },
    {
      id: 104, position: 3, status: 'done', resolved: false,
      matches: [{ id: 'card-trainer_en', name: 'Mystery Trainer', set: 'Demo Set', number: '005', tcg_card_id: 'card-trainer' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-trainer_en' } },
      reviewOutcome: null, confirmedCardId: null,
      captureDefaults: { variant: 'Normal', condition: 'NM' }, has_image: false,
    },
  ]

  function baseRecord(id, name, extra = {}) {
    return {
      item_id: id, position: items.find(item => item.id === id)?.position ?? 0,
      card_id: `card-${id}_en`, name, lang: 'en', rarity: 'Rare',
      variant: 'Normal', condition: 'NM', section: 'fire',
      verdict: 'new', question: null, question_id: null, reason: null,
      unit_key: `card:card-${id}_en`, chosen_copy: null, copies: [], place: null,
      ...extra,
    }
  }

  function buildView() {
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
    return {
      job_id: 42, status: 'open', rev, choices: { ...choices },
      items, verdicts, questions, places: {}, plan: null, ticks: {},
    }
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
        sort_cards_enabled: 'true', holo_effects_enabled: 'false', debug_mode: 'false',
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/live-scan/status') {
      return json({ live_scan: true, identity: false, identity_languages: [], catalogues: {} })
    }
    if (path === '/api/sort/binders') return json({ binders: BINDERS })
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
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/01-sort-start-390.png`, fullPage: true })

  await page.getByRole('button', { name: 'Start scanning' }).click()
  await expect(page).toHaveURL(/\/scan\/live\?sort=1$/)

  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  await expect(page.getByText('Step 2 of 6')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/02-which-card-390.png`, fullPage: true })

  await page.getByRole('button', { name: /Ember Pup/ }).first().click()
  await expect(page.getByText('Every photo has a card.')).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Which finish are these?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/03-finish-390.png`, fullPage: true })
  await page.getByRole('button', { name: /^Reverse/ }).first().click()
  await expect(page.getByText('Every finish is clear.')).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Which one do you prefer?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/04-choose-390.png`, fullPage: true })
  const compareCard = page.locator('article', { hasText: 'Compare Card' })
  await compareCard.getByRole('button', { name: 'Put the new one in' }).click()
  await expect(compareCard.getByRole('button', { name: 'Put the new one in' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Where should these go?' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/05-place-390.png`, fullPage: true })
  await page.getByRole('button', { name: 'Supporters' }).click()
  await expect(page.getByText(/Red Binder, page 3/)).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()

  await expect(page.getByRole('heading', { name: 'Check before you put them away' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  const putAway = page.getByRole('button', { name: 'Put them away' })
  await expect(putAway).toBeDisabled()
  await expect(page.getByText('The tick list comes next. Putting cards away is not available yet.')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/06-check-390.png`, fullPage: true })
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
