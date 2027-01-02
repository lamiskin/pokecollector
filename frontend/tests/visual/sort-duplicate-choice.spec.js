import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#b45309"/></svg>'
mkdirSync(SHOTS, { recursive: true })

const BINDERS = [
  { id: 3, name: 'Starting Binder', color: '#eab308', layout: null, protected: false, pages: [] },
  { id: 5, name: 'Singles Box', color: '#22c55e', layout: null, protected: false, pages: [] },
  {
    id: 4, name: 'Red Binder', color: '#ef1515', protected: false,
    layout: { page_count: 2, rows: 3, columns: 4 },
    pages: [1, 2].map(page => ({ page, section: 'fire', placed: 0, wished: 0 })),
  },
]

function item(id, position, cardId, name, capture) {
  return {
    id, position, status: 'done', resolved: true,
    matches: [{ id: cardId, name }],
    recognized: {}, reviewOutcome: { result: 'added' }, confirmedCardId: cardId,
    captureDefaults: capture, has_image: true,
  }
}

const ITEMS = [
  item(301, 0, 'card-me05-043', 'Primeape', { variant: 'Normal', condition: 'NM' }),
  item(302, 1, 'card-me05-043', 'Primeape', { variant: 'Normal', condition: 'NM' }),
  item(303, 2, 'card-sv10-091', 'Primeape', { variant: 'Normal', condition: 'NM' }),
]

const OPTION_ME = {
  item_id: 301,
  item_ids: [301, 302],
  card_id: 'card-me05-043',
  variant: 'Normal',
  condition: 'NM',
  rarity: 'Common',
  set_id: 'ME05',
  number: '043',
  images_small: '/api/images/card/card-me05-043/small',
  images_large: '/api/images/card/card-me05-043/large',
}
const OPTION_SV = {
  item_id: 303,
  item_ids: [303],
  card_id: 'card-sv10-091',
  variant: 'Normal',
  condition: 'NM',
  rarity: 'Common',
  set_id: 'SV10',
  number: '091',
  images_small: '/api/images/card/card-sv10-091/small',
  images_large: '/api/images/card/card-sv10-091/large',
}

function duplicateRecord(itemId, position, option, extra = {}) {
  return {
    item_id: itemId,
    position,
    card_id: option.card_id,
    tcg_card_id: option.card_id,
    name: 'Primeape',
    lang: 'en',
    rarity: 'Common',
    variant: 'Normal',
    condition: 'NM',
    section: 'fire',
    member_key: '57',
    set_id: option.set_id,
    number: option.number,
    images_small: option.images_small,
    images_large: option.images_large,
    verdict: 'ask',
    question: 'duplicate',
    question_id: 'duplicate:301',
    reason: 'duplicate',
    unit_key: 'line:56:en',
    chosen_copy: null,
    copies: [],
    place: null,
    ...extra,
  }
}

function installDuplicatePage(page) {
  let rev = 1
  const choices = { _stage: 'choose' }

  const buildView = () => {
    const winner = choices[301]?.duplicate_winner ?? null
    const winnerOption = winner === 303 ? OPTION_SV : winner === 301 ? OPTION_ME : null
    const viewItems = ITEMS
    const verdicts = {}
    if (!winner) {
      verdicts[301] = duplicateRecord(301, 0, OPTION_ME)
      verdicts[302] = duplicateRecord(302, 1, OPTION_ME, {
        question_id: 'duplicate:301', reason: 'duplicate',
      })
      verdicts[303] = duplicateRecord(303, 2, OPTION_SV, {
        question_id: 'duplicate:301', reason: 'duplicate',
      })
    } else {
      const place = {
        binder_id: 4, page: 1, slot: 2, slots: [2], moves: [],
      }
      for (const [itemId, option] of [[301, OPTION_ME], [302, OPTION_ME], [303, OPTION_SV]]) {
        if (itemId === winner) {
          verdicts[itemId] = duplicateRecord(itemId, itemId === 303 ? 2 : 0, option, {
            verdict: 'new',
            question: null,
            question_id: null,
            reason: null,
            place,
          })
        } else {
          verdicts[itemId] = duplicateRecord(itemId, itemId === 303 ? 2 : itemId - 301, option, {
            verdict: 'stay',
            question: null,
            question_id: null,
            reason: option.card_id === winnerOption.card_id ? 'duplicate' : 'duplicate_other',
            place: null,
          })
        }
      }
    }
    return {
      job_id: 152, status: 'open', rev,
      choices: { ...choices },
      items: viewItems,
      verdicts,
      questions: [{
        id: 'duplicate:301',
        type: 'duplicate',
        item_id: 301,
        item_ids: [301, 302, 303],
        card_id: 'card-me05-043',
        card_name: 'Primeape',
        blocking: !winner,
        recommended_item_id: null,
        options: [OPTION_ME, OPTION_SV],
      }],
      places: {},
      plan: null,
      ticks: {},
    }
  }

  async function mount(page) {
    await page.addInitScript(user => {
      localStorage.setItem('token', 'synthetic-duplicate-choice-token')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
    }, USER)
    await page.route('**/api/**', async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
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
      if (path === '/api/profile/') return json({ feature_enabled: false })
      if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
      if (path === '/api/pokedex/species') return json([])
      if (path.startsWith('/api/images/')) {
        return route.fulfill({
          status: 200, contentType: 'image/svg+xml', body: SVG,
        })
      }
      if (path === '/api/sort/binders') {
        return json({
          binders: BINDERS, room: {}, spares: {}, roomTarget: 4,
          boxBinderName: 'Singles Box',
        })
      }
      if (path === '/api/sort/setup') {
        return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
      }
      if (path === '/api/sort/jobs') return json({ jobs: [] })
      if (path === '/api/sort/jobs/152' && method === 'GET') return json(buildView())
      if (path === '/api/sort/jobs/152/begin' && method === 'POST') return json(buildView())
      if (path === '/api/sort/jobs/152/choices' && method === 'PUT') {
        const body = request.postDataJSON() || {}
        for (const [key, value] of Object.entries(body.choices || {})) {
          choices[key] = { ...(choices[key] || {}), ...(value || {}) }
        }
        rev += 1
        return json(buildView())
      }
      return json([])
    })
  }

  return { mount, choices }
}

test('competing printings collapse exact copies, ask, collapse and change the pick', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const fixture = installDuplicatePage(page)
  await fixture.mount(page)
  await page.goto('/sort/152')
  await expect(page.getByRole('heading', { name: 'Which one do you prefer?' })).toBeVisible()
  const article = page.locator('article', { hasText: 'Another Primeape is in this pile' })
  await expect(article).toBeVisible()
  const options = article.locator('[data-duplicate-option]')
  // Two exact ME05 copies collapse to one option beside the SV10 printing.
  await expect(options).toHaveCount(2)
  const me = article.locator('[data-duplicate-option="301"]')
  const sv = article.locator('[data-duplicate-option="303"]')
  await expect(me).toContainText('ME05 · 043')
  await expect(me).toContainText('Normal · NM')
  await expect(sv).toContainText('SV10 · 091')
  await expect(me).not.toHaveAttribute('data-recommended', 'true')
  await expect(sv).not.toHaveAttribute('data-recommended', 'true')
  const optionButtons = article.locator('[data-duplicate-option] button[aria-label], [data-duplicate-option] button:has-text("Use this one")')
  const useButtons = article.getByRole('button', { name: /Use this one/ })
  await expect(useButtons).toHaveCount(2)
  for (let index = 0; index < 2; index += 1) {
    const box = await useButtons.nth(index).boundingBox()
    expect(box.height).toBeGreaterThanOrEqual(44)
  }
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-duplicate-choice-open.png`, fullPage: true })

  await sv.getByRole('button', { name: /Use this one/ }).click()
  const summary = page.locator('[data-sort-answered="duplicate:301"]')
  await expect(summary).toContainText('Primeape')
  await expect(summary).toContainText('SV10 · 091')
  await expect(article).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${project}-duplicate-choice-collapsed.png`, fullPage: true })

  await summary.getByRole('button', { name: 'Change answer' }).click()
  await expect(article).toBeVisible()
  await me.getByRole('button', { name: /Use this one/ }).click()
  await expect(summary).toContainText('ME05 · 043')
  // The pick is saved on the group item with the selected option's id.
  expect(fixture.choices['301']?.duplicate_winner).toBe(301)
})

test('strictly better competing printing shows Recommended and does not block', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const USER_ROUTE = USER
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-duplicate-recommended-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER_ROUTE)
  const optionMint = { ...OPTION_ME, item_id: 401, item_ids: [401], condition: 'Mint' }
  const optionWorn = { ...OPTION_SV, item_id: 402, item_ids: [402], condition: 'MP' }
  const records = {
    401: duplicateRecord(401, 0, optionMint, {
      verdict: 'new', question: null, question_id: null, reason: null,
      condition: 'Mint', place: { binder_id: 4, page: 1, slot: 2, slots: [2], moves: [] },
    }),
    402: duplicateRecord(402, 1, optionWorn, {
      verdict: 'stay', question: null, question_id: null, reason: 'duplicate_other',
      condition: 'MP', place: null,
    }),
  }
  records[401].name = 'Eevee'
  records[402].name = 'Eevee'
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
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
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path.startsWith('/api/images/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
    }
    if (path === '/api/sort/binders') {
      return json({
        binders: BINDERS, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box',
      })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    const buildStrictView = () => ({
      job_id: 153, status: 'open', rev: 1,
      choices: { _stage: 'choose' },
      items: [
        item(401, 0, 'card-me05-043', 'Eevee', { variant: 'Normal', condition: 'Mint' }),
        item(402, 1, 'card-sv10-091', 'Eevee', { variant: 'Normal', condition: 'MP' }),
      ],
      verdicts: records,
      questions: [{
        id: 'duplicate:401', type: 'duplicate', item_id: 401, item_ids: [401, 402],
        card_id: 'card-me05-043', card_name: 'Eevee',
        blocking: false, recommended_item_id: 401, options: [optionMint, optionWorn],
      }],
      places: {}, plan: null, ticks: {},
    })
    if (path === '/api/sort/jobs/153' && request.method() === 'GET') {
      return json(buildStrictView())
    }
    if (path === '/api/sort/jobs/153/begin' && request.method() === 'POST') {
      return json(buildStrictView())
    }
    return json([])
  })
  await page.goto('/sort/153')
  const article = page.locator('article', { hasText: 'Another Eevee is in this pile' })
  await expect(article).toBeVisible()
  const mint = article.locator('[data-duplicate-option="401"]')
  const worn = article.locator('[data-duplicate-option="402"]')
  await expect(mint).toHaveAttribute('data-recommended', 'true')
  await expect(worn).not.toHaveAttribute('data-recommended', 'true')
  await expect(mint.getByRole('button', { name: /Use this one/ })).toHaveAccessibleName(/Recommended/)
  await expect(mint.getByRole('button', { name: /Use this one/ })).toContainText('Recommended')
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled()
  await page.screenshot({ path: `${SHOTS}/${project}-duplicate-recommended.png`, fullPage: true })
})
