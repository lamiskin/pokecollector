// "Not one of these? Find the card" on the scan review page (components/
// FindCardDialog.jsx, mounted by pages/ScanQueue.jsx). The job mirrors the
// Gumshoos sitting in scan-review-groups.spec.js: the scanner misread the
// number and never offered the printing, so the reviewer looks it up by set and
// number, then uses it, which POSTs the candidate before the ordinary add.
import { expect, test } from '@playwright/test'
import { isPhone, openCompareForArticle } from './fixtures/phoneReview'

const USER = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const card = (id, name, set, number, series = 'sv') => ({
  id: `${id}_en`,
  tcg_card_id: id,
  name,
  set,
  number,
  lang: 'en',
  image: `https://assets.tcgdex.net/en/${series}/${id.split('-')[0]}/${number}/low.webp`,
})

const SETS = [
  { tcg_set_id: 'sv03', name: 'Obsidian Flames', abbreviation: 'OBF', printed_total: 197, release_date: '2023-08-11', lang: 'en' },
  { tcg_set_id: 'sv01', name: 'Scarlet & Violet', abbreviation: 'SVI', printed_total: 198, release_date: '2023-03-31', lang: 'en' },
  { tcg_set_id: 'sm1', name: 'Sun & Moon', abbreviation: 'SUM', printed_total: 149, release_date: '2017-02-03', lang: 'en' },
]

// What the catalogue holds for each set and number the reviewer can type.
const CATALOGUE = {
  'sv03:177': [card('sv03-177', 'Gumshoos', 'Obsidian Flames', '177')],
  'sm1:110': [card('sm1-110', 'Gumshoos GX', 'Sun & Moon', '110', 'sm')],
}

function gumshoos(overrides = {}) {
  return {
    id: 1532, position: 2, status: 'done', resolved: false, has_image: true,
    recognized: {
      name: 'Gumshoos', number: '0735/197', language: 'en',
      _agreement: { agrees: false, cardId: 'sv03-177_en', cvScore: 0.777, reason: 'different-card' },
    },
    matches: [
      card('sm1-110', 'Gumshoos GX', 'Sun & Moon', '110', 'sm'),
    ],
    ...overrides,
  }
}

async function install(page, {
  candidatesStatus = 200,
  candidatesDetail = 'nope',
  setsGate = null,
} = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'find-card-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const state = { item: gumshoos(), lookups: [], candidates: [] }
  const job = () => ({
    id: 377, total: 1, processed: 1, pending: 0, processing: 0, retrying: 0, failed: 0, active: 0,
    attention: state.item.resolved ? 0 : 1,
    expires_at: '2030-01-01T00:00:00Z', binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
    items: [state.item],
  })
  await page.route('https://assets.tcgdex.net/**', route => route.fulfill({ body: pixel, contentType: 'image/png' }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') return route.fulfill({ json: { language: 'en', currency: 'EUR', exchange_rate: 1, price_primary: 'trend', price_display: '["trend"]', debug_mode: 'false' } })
    if (path === '/api/settings/exchange-rate') return route.fulfill({ json: { rate: 1 } })
    if (path === '/api/settings/tcgdex-filter-languages') return route.fulfill({ json: { languages: [{ code: 'en', name: 'English' }] } })
    if (path === '/api/binders/') {
      return route.fulfill({ json: [{ id: 4, name: 'Sitting binder', binder_type: 'collection' }] })
    }
    if (path === '/api/cards/recognize/jobs') return route.fulfill({ json: { jobs: [job()] } })
    if (path === '/api/cards/recognize/jobs/377') return route.fulfill({ json: job() })
    if (/\/api\/cards\/recognize\/jobs\/377\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ body: pixel, contentType: 'image/png' })
    }
    if (path === '/api/sets/') {
      // A test can hold the set list back to type while it is still loading.
      if (setsGate) await setsGate
      return route.fulfill({ json: SETS })
    }
    if (path === '/api/sync/status') return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
    if (path.endsWith('/items/1532/lookup') && request.method() === 'GET') {
      const setId = url.searchParams.get('set_id')
      const number = url.searchParams.get('number')
      state.lookups.push({ setId, number, lang: url.searchParams.get('lang') })
      if (number === '999') return route.fulfill({ status: 500, json: { detail: 'lookup failed' } })
      return route.fulfill({ json: { cards: CATALOGUE[`${setId}:${number}`] || [] } })
    }
    if (path.endsWith('/items/1532/candidates') && request.method() === 'POST') {
      state.candidates.push(request.postDataJSON())
      if (candidatesStatus !== 200) return route.fulfill({ status: candidatesStatus, json: { detail: candidatesDetail } })
      const picked = request.postDataJSON().card_id
      const found = Object.values(CATALOGUE).flat().find(entry => entry.id === picked)
      state.item = gumshoos({ matches: [...state.item.matches, { ...found, _source: 'reviewer' }] })
      return route.fulfill({ json: state.item })
    }
    return route.fulfill({ json: {} })
  })
  return state
}

// On a phone the button is in the compare sheet, opened from the card's row.
async function openFindCard(page, article) {
  let scope = article
  if (isPhone(test.info())) {
    await openCompareForArticle(page, article, test.info())
    scope = page.getByRole('dialog').last()
  }
  await scope.getByRole('button', { name: 'Not one of these? Find the card' }).click()
}

async function openDialog(page) {
  await page.goto('/scans/377')
  const article = page.locator('article').filter({ hasText: 'Gumshoos' }).first()
  await expect(article).toBeVisible({ timeout: 20_000 })
  await openFindCard(page, article)
  const dialog = page.getByRole('dialog', { name: 'Find the card' })
  await expect(dialog.getByText('Pick the set and type the number printed on the card')).toBeVisible()
  // Wait for the sets and the scanner's prefill, so a typed number is not overwritten.
  await expect(dialog.locator('select')).toHaveValue('sv03')
  await expect(dialog.locator('input[inputmode="text"]')).toHaveValue('735')
  return dialog
}

test.describe('find the card', () => {
  test('starts from the scanner reading: the set with the printed total, and the number read', async ({ page }) => {
    await install(page)
    await openDialog(page)
  })

  test('a number typed while the sets are loading is kept, not replaced by the prefill', async ({ page }) => {
    let release
    await install(page, { setsGate: new Promise(resolve => { release = resolve }) })
    await page.goto('/scans/377')
    const article = page.locator('article').filter({ hasText: 'Gumshoos' }).first()
    await expect(article).toBeVisible({ timeout: 20_000 })
    await openFindCard(page, article)
    const dialog = page.getByRole('dialog', { name: 'Find the card' })
    const number = dialog.locator('input[inputmode="text"]')
    await number.fill('177')
    release()
    // The set still comes from the scanner reading; the typed number stays.
    await expect(dialog.locator('select')).toHaveValue('sv03')
    await expect(number).toHaveValue('177')
  })

  test('a looked-up card is listed by name, set and number, and "Use this card" joins the scan', async ({ page }) => {
    const state = await install(page)
    const dialog = await openDialog(page)
    // The scanner's 735 is not in the catalogue: say so, then look up the right number.
    await expect(dialog.getByText('No card with that number in this set.')).toBeVisible()

    await dialog.locator('input[inputmode="text"]').fill('177')
    await expect(dialog.getByText('Obsidian Flames · 177')).toBeVisible()
    await expect(dialog.getByText('Gumshoos', { exact: true })).toBeVisible()
    expect(state.lookups.at(-1)).toEqual({ setId: 'sv03', number: '177', lang: 'en' })

    await dialog.getByRole('button', { name: 'Use this card' }).click()
    await expect(dialog.getByText('Pick the set and type the number printed on the card')).toHaveCount(0)
    expect(state.candidates).toEqual([{ card_id: 'sv03-177_en' }])
  })

  test('the set filter narrows the list but keeps the chosen set selectable', async ({ page }) => {
    await install(page)
    const dialog = await openDialog(page)
    await dialog.getByPlaceholder('Filter sets…').fill('sun')
    const options = page.locator('select option')
    await expect(options.filter({ hasText: 'Sun & Moon' })).toHaveCount(1)
    await expect(options.filter({ hasText: 'Obsidian Flames' })).toHaveCount(1)
    await expect(options.filter({ hasText: 'Scarlet & Violet' })).toHaveCount(0)
  })

  test('a different set is looked up with its own number', async ({ page }) => {
    const state = await install(page)
    const dialog = await openDialog(page)
    await dialog.locator('select').selectOption('sm1')
    await dialog.locator('input[inputmode="text"]').fill('110')
    await expect(dialog.getByText('Sun & Moon · 110')).toBeVisible()
    expect(state.lookups.at(-1)).toEqual({ setId: 'sm1', number: '110', lang: 'en' })
  })

  test('a failed lookup says why', async ({ page }) => {
    await install(page)
    const dialog = await openDialog(page)
    await dialog.locator('input[inputmode="text"]').fill('999')
    await expect(dialog.getByText('lookup failed')).toBeVisible()
  })

  test('a failed pick keeps the dialog open and lets the reviewer try again', async ({ page }) => {
    const state = await install(page, { candidatesStatus: 500 })
    const dialog = await openDialog(page)
    await dialog.locator('input[inputmode="text"]').fill('177')
    await dialog.getByRole('button', { name: 'Use this card' }).click()
    await expect(dialog.getByText('nope')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Use this card' })).toBeEnabled()
    expect(state.candidates).toHaveLength(1)
    await expect(dialog.getByText('Pick the set and type the number printed on the card')).toBeVisible()
  })

  test('a failed pick shows the server reason', async ({ page }) => {
    await install(page, {
      candidatesStatus: 409,
      candidatesDetail: 'This scan is still being processed.',
    })
    const dialog = await openDialog(page)
    await dialog.locator('input[inputmode="text"]').fill('177')
    await dialog.getByRole('button', { name: 'Use this card' }).click()
    await expect(dialog.getByText('This scan is still being processed.')).toBeVisible()
  })
})
