// A photo whose recognition failed can still be fixed by hand: Find the card
// works on it in ordinary review (desktop and phone) and in the sort guide, and
// the sort guide offers Retry. A failure that remains says why.
import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { isPhone } from './fixtures/phoneReview'

const SHOTS = '/tmp/opencode/sort-sweep-shots'
mkdirSync(SHOTS, { recursive: true })

const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const PHOTO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#1f2937"/><circle cx="150" cy="180" r="90" fill="#b45309"/><text x="150" y="310" text-anchor="middle" fill="#f9fafb" font-size="24">Scan photo</text></svg>'
const CARD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#0ea5e9"/><text x="125" y="180" text-anchor="middle" fill="#fff" font-size="20">Gumshoos</text></svg>'

const CARD = {
  id: 'sv03-177_en',
  tcg_card_id: 'sv03-177',
  name: 'Gumshoos',
  set: 'Obsidian Flames',
  set_id: 'sv03',
  set_abbreviation: 'OBF',
  number: '177',
  rarity: 'Rare',
  lang: 'en',
  image: 'https://assets.tcgdex.net/en/sv/sv03/177/low.webp',
  image_hd: 'https://assets.tcgdex.net/en/sv/sv03/177/high.webp',
}

const SETS = [{
  tcg_set_id: 'sv03', name: 'Obsidian Flames', abbreviation: 'OBF',
  printed_total: 197, release_date: '2023-08-11', lang: 'en',
}]

function failedItem(overrides = {}) {
  return {
    id: 1701,
    position: 0,
    status: 'failed',
    resolved: false,
    has_image: true,
    imageStem: null,
    error: 'The scanner could not read this card.',
    recognized: { name: 'Failed Mon', language: 'en' },
    matches: [],
    reviewOutcome: null,
    confirmedCardId: null,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    ...overrides,
  }
}

async function install(page, {
  retryFailure = null,
  candidatesFailure = null,
  sortChoices = false,
} = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'failed-fix-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)

  const state = {
    item: failedItem(),
    retryCalls: [],
    candidateCalls: [],
    choiceCalls: [],
    choices: sortChoices ? { _stage: 'which_card' } : {},
    rev: 1,
  }

  const job = () => ({
    id: 777,
    total: 1,
    processed: 1,
    pending: state.item.status === 'pending' ? 1 : 0,
    processing: 0,
    retrying: 0,
    failed: state.item.status === 'failed' ? 1 : 0,
    done: state.item.status === 'done' ? 1 : 0,
    active: ['pending', 'processing', 'retrying'].includes(state.item.status) ? 1 : 0,
    attention: state.item.resolved ? 0 : 1,
    failed_attention: state.item.status === 'failed' ? 1 : 0,
    expires_at: '2030-01-01T00:00:00Z',
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
    items: [{ ...state.item, matches: [...state.item.matches] }],
  })

  const sortView = () => {
    const answers = { ...state.choices }
    const verdicts = {}
    if (answers[String(state.item.id)]?.card_id) {
      verdicts[state.item.id] = {
        item_id: state.item.id, position: 0, card_id: CARD.id, tcg_card_id: CARD.tcg_card_id,
        name: CARD.name, set: CARD.set, set_id: CARD.set_id, number: CARD.number,
        rarity: CARD.rarity, lang: CARD.lang, variant: 'Normal', condition: 'NM',
        verdict: 'new', question: null, copies: [], reason: null,
      }
    }
    return {
      job_id: 777,
      status: 'open',
      rev: state.rev,
      choices: answers,
      items: [{ ...state.item, matches: [...state.item.matches] }],
      verdicts,
      questions: [],
      places: {},
      plan: null,
      ticks: {},
    }
  }

  await page.route('https://assets.tcgdex.net/**', route => route.fulfill({
    body: PIXEL, contentType: 'image/png',
  }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()

    if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return json(USER)
    if (path === '/api/settings/' || path === '/api/settings') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: 'true', holo_effects_enabled: 'false', debug_mode: 'false',
      })
    }
    if (path === '/api/settings/exchange-rate') return json({ rate: 1 })
    if (path === '/api/settings/tcgdex-filter-languages') {
      return json({ languages: [{ code: 'en', name: 'English' }] })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/sync/status') {
      return json({ is_running: false, is_price_sync_running: false })
    }
    if (path === '/api/binders/' || path === '/api/binders') {
      return json([{ id: 4, name: 'Sitting binder', binder_type: 'collection' }])
    }
    if (path.startsWith('/api/sets')) return json(SETS)
    if (path.startsWith('/api/images/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CARD_SVG })
    }
    if (/^\/api\/cards\/recognize\/jobs\/777\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG })
    }
    if (path === '/api/cards/recognize/jobs') return json({ jobs: [job()] })
    if (path === '/api/cards/recognize/jobs/777') return json(job())
    if (path === '/api/cards/collection-defaults') return json({})

    const lookup = path.match(/^\/api\/cards\/recognize\/jobs\/777\/items\/(\d+)\/lookup$/)
    if (lookup && method === 'GET') return json({ cards: [CARD] })

    const candidate = path.match(/^\/api\/cards\/recognize\/jobs\/777\/items\/(\d+)\/candidates$/)
    if (candidate && method === 'POST') {
      state.candidateCalls.push(request.postDataJSON())
      if (candidatesFailure) {
        return json({ detail: candidatesFailure.detail }, candidatesFailure.status)
      }
      const picked = request.postDataJSON().card_id
      if (picked === CARD.id && !state.item.matches.some(entry => entry.id === CARD.id)) {
        state.item = { ...state.item, matches: [{ ...CARD, _source: 'manual' }, ...state.item.matches] }
      }
      return json({ ...state.item })
    }

    const retry = path.match(/^\/api\/cards\/recognize\/jobs\/777\/items\/(\d+)\/retry$/)
    if (retry && method === 'POST') {
      state.retryCalls.push(Number(retry[1]))
      if (retryFailure) {
        return json({ detail: retryFailure.detail }, retryFailure.status)
      }
      state.item = { ...state.item, status: 'pending', error: null, matches: [] }
      return json({ ...state.item })
    }

    const resolveAdd = path.match(/^\/api\/cards\/recognize\/jobs\/777\/items\/(\d+)\/resolve-and-add$/)
    if (resolveAdd && method === 'POST') {
      const body = request.postDataJSON()
      state.item = { ...state.item, resolved: true, confirmedCardId: CARD.id }
      return json({
        item: { ...state.item },
        collection_item: {
          id: 99, card_id: body.card_id, quantity: 1, condition: body.condition,
          variant: body.variant, lang: body.lang, purchase_price: null,
          has_scan_photo: false, card: { id: body.card_id, images_small: 'cached' },
        },
      })
    }

    const catalogue = path.match(/^\/api\/cards\/([^/]+)$/)
    if (catalogue && method === 'GET' && catalogue[1] === CARD.id) {
      return json({ ...CARD, variants_normal: true })
    }

    if (path === '/api/sort/binders') {
      return json({
        binders: [
          { id: 3, name: 'Starting Binder', color: '#eab308', layout: null, protected: false, pages: [] },
          { id: 5, name: 'Singles Box', color: '#22c55e', layout: null, protected: false, pages: [] },
        ],
        room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box',
      })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/sort/jobs/777' && method === 'GET') return json(sortView())
    if (path === '/api/sort/jobs/777/begin' && method === 'POST') return json(sortView())
    if (path === '/api/sort/jobs/777/choices' && method === 'PUT') {
      const body = request.postDataJSON() || {}
      state.choiceCalls.push(body)
      for (const [key, value] of Object.entries(body.choices || {})) {
        state.choices[key] = state.choices[key] && typeof state.choices[key] === 'object'
          ? { ...state.choices[key], ...(value || {}) }
          : value
      }
      state.rev += 1
      return json(sortView())
    }
    return json({})
  })

  return state
}

async function openAndPick(page, scope) {
  await scope.getByRole('button', { name: /Find the card/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Find the card' })
  await expect(dialog).toBeVisible()
  await dialog.locator('select').selectOption('sv03')
  await dialog.locator('input[inputmode="text"]').fill('177')
  await expect(dialog.getByText('Obsidian Flames · 177')).toBeVisible()
  await dialog.getByRole('button', { name: 'Use this card' }).click()
}

test('desktop review: a failed photo offers Find the card and adds the picked card', async ({ page }, testInfo) => {
  test.skip(isPhone(testInfo), 'desktop ordinary review')
  const state = await install(page)
  await page.goto('/scans/777')
  const article = page.locator('article[data-scan-item-id="1701"]')
  await expect(article).toBeVisible()
  await expect(article.getByText('The scanner could not read this card.')).toBeVisible()
  await expect(article.getByRole('button', { name: 'Retry' })).toBeVisible()
  const find = article.getByRole('button', { name: 'Find the card', exact: true })
  await expect(find).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/desktop-failed-photo-controls.png`, fullPage: true })

  await openAndPick(page, article)
  await expect.poll(() => state.candidateCalls).toEqual([{ card_id: 'sv03-177_en' }])
  await expect(page.getByRole('dialog', { name: 'Add to collection' })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Add to collection' }).getByText('Gumshoos')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/desktop-failed-picked-card.png`, fullPage: true })
})

test('phone review: a failed photo opens Fix with Find the card and Retry', async ({ page }, testInfo) => {
  test.skip(!isPhone(testInfo), 'phone review layout')
  const state = await install(page)
  await page.goto('/scans/777')
  const row = page.locator('article[data-scan-item-id="1701"]')
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Fix Failed Mon' }).click()
  const sheet = page.getByRole('dialog', { name: 'Fix failed scan' })
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Find the card', exact: true })).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/mobile-failed-fix-sheet.png`, fullPage: true })

  await sheet.getByRole('button', { name: 'Find the card', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Find the card' })
  await expect(dialog).toBeVisible()
  await dialog.locator('select').selectOption('sv03')
  await dialog.locator('input[inputmode="text"]').fill('177')
  await expect(dialog.getByText('Obsidian Flames · 177')).toBeVisible()
  await dialog.getByRole('button', { name: 'Use this card' }).click()
  await expect.poll(() => state.candidateCalls).toEqual([{ card_id: 'sv03-177_en' }])
  await expect(page.getByRole('dialog', { name: 'Add to collection' })).toBeVisible()
})

test('sort guide: a failed photo offers Find the card and files the picked card', async ({ page }, testInfo) => {
  const state = await install(page, { sortChoices: true })
  await page.goto('/sort/777')
  const row = page.locator('[data-review-row="1701"]')
  await expect(row).toBeVisible()
  // The review carousel offers both Retry and Find the card for the failed photo.
  const carousel = page.locator('[data-review-carousel="true"]')
  await expect(carousel).toHaveAttribute('data-review-question-type', 'empty')
  await expect(carousel.getByRole('button', { name: /Find the card/ })).toBeVisible()
  await expect(carousel.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
  // The compact row keeps the same controls in its details.
  await row.locator('[data-review-row-actions="1701"]').click()
  const detail = row.locator('[data-review-row-detail="1701"]')
  await expect(detail.getByRole('button', { name: 'Fix card', exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
  await expect(row).not.toContainText('The scanner could not read this card.')
  await row.locator('[data-review-row-actions="1701"]').click()
  await page.screenshot({
    path: `${SHOTS}/${isPhone(testInfo) ? 'mobile' : 'desktop'}-sort-failed-photo.png`,
    fullPage: true,
  })
  await openAndPick(page, carousel)
  await expect.poll(() => state.candidateCalls).toEqual([{ card_id: 'sv03-177_en' }])
  await expect.poll(() => state.choiceCalls.at(-1)?.choices).toMatchObject({
    1701: { card_id: 'sv03-177_en' },
  })
  await expect(page.locator('[data-review-row="1701"]')).toContainText('Gumshoos')
})

test('sort guide: a failed photo can be retried', async ({ page }, testInfo) => {
  const state = await install(page, { sortChoices: true })
  await page.goto('/sort/777')
  const row = page.locator('[data-review-row="1701"]')
  await expect(row).toBeVisible()
  const carousel = page.locator('[data-review-carousel="true"]')
  const retry = carousel.getByRole('button', { name: 'Retry', exact: true })
  await expect(retry).toBeVisible()
  await expect(retry).toBeEnabled()
  await page.screenshot({
    path: `${SHOTS}/${isPhone(testInfo) ? 'mobile' : 'desktop'}-sort-failed-retry.png`,
    fullPage: true,
  })
  await retry.click()
  await expect.poll(() => state.retryCalls).toEqual([1701])
  await expect(page.getByRole('heading', { name: 'Reading your cards…' })).toBeVisible()
})

test('sort guide: a retry that still fails says why', async ({ page }, testInfo) => {
  const state = await install(page, {
    sortChoices: true,
    retryFailure: { status: 409, detail: 'The stored scan photo is no longer available.' },
  })
  await page.goto('/sort/777')
  const row = page.locator('[data-review-row="1701"]')
  await expect(row).toBeVisible()
  const carousel = page.locator('[data-review-carousel="true"]')
  await carousel.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect.poll(() => state.retryCalls).toEqual([1701])
  await expect(carousel.getByRole('alert')).toHaveText('The stored scan photo is no longer available.')
  // The row detail shows the same retry failure reason.
  await row.locator('[data-review-row-actions="1701"]').click()
  await expect(row.locator('[data-review-row-detail="1701"]').getByRole('alert'))
    .toHaveText('The stored scan photo is no longer available.')
  await page.screenshot({
    path: `${SHOTS}/${isPhone(testInfo) ? 'mobile' : 'desktop'}-sort-retry-error.png`,
    fullPage: true,
  })
})
