import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const PHOTO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#1f2937"/><rect x="60" y="60" width="180" height="300" rx="12" fill="#b45309"/></svg>'
const CARD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#0ea5e9"/></svg>'
mkdirSync(SHOTS, { recursive: true })

function match(id, name, extra = {}) {
  return {
    id,
    tcg_card_id: id.replace(/_en$/, ''),
    name,
    set: 'Demo Set',
    set_id: 'demo',
    set_abbreviation: 'DEM',
    number: '010',
    rarity: 'Rare',
    lang: 'en',
    ...extra,
  }
}

function baseItem(id, position, matches = [], extra = {}) {
  return {
    id,
    position,
    status: 'done',
    resolved: false,
    matches,
    recognized: {},
    reviewOutcome: null,
    confirmedCardId: null,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    has_image: true,
    imageStem: null,
    ...extra,
  }
}

const ITEMS = [
  baseItem(701, 0, [match('card-first_en', 'First Found')], {
    recognized: { _agreement: { agrees: true, cardId: 'card-first_en' } },
  }),
  baseItem(702, 1, [], {
    resolved: true,
    reviewOutcome: { result: 'dismissed', group: 'failed' },
    recognized: { text: 'Empty table' },
  }),
  baseItem(703, 2, [match('card-third_en', 'Third Found')], {
    recognized: { _agreement: { agrees: true, cardId: 'card-third_en' } },
  }),
]

const VERDICTS = {
  701: {
    item_id: 701, position: 0, card_id: 'card-first_en', name: 'First Found',
    set_id: 'ME05', number: '001', lang: 'en', rarity: 'Rare', variant: 'Holo',
    condition: 'NM', verdict: 'new', question: null, copies: [], reason: null,
  },
  703: {
    item_id: 703, position: 2, card_id: 'card-third_en', name: 'Third Found',
    set_id: 'SV10', number: '091', lang: 'en', rarity: 'Rare',
    variant: 'Reverse Holo', condition: 'LP', verdict: 'new',
    question: null, copies: [], reason: null,
  },
}

function installScanCheck(page) {
  let rev = 1
  const choices = { _stage: 'scan_check' }
  const candidateWrites = []
  const stageWrites = []
  const missedUploads = []
  let items = ITEMS.map(item => ({ ...item }))
  const localVerdicts = { ...VERDICTS }

  function buildView() {
    const verdicts = {}
    for (const [id, record] of Object.entries(localVerdicts)) {
      const chosen = choices[id]?.card_id
      if (chosen) {
        verdicts[id] = {
          ...record,
          card_id: chosen,
          name: 'Found Card',
          set_id: 'ME05',
          number: '077',
        }
      } else {
        verdicts[id] = { ...record }
      }
    }
    return {
      job_id: 160,
      status: 'open',
      rev,
      choices: { ...choices },
      items: items.map(item => ({ ...item })),
      verdicts,
      questions: [],
      places: {},
      plan: null,
      ticks: {},
    }
  }

  async function mount(page) {
    await page.addInitScript(user => {
      localStorage.setItem('token', 'synthetic-scan-check-token')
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
      if (path === '/api/sets/' && method === 'GET') {
        return json([{
          id: 'demo', tcg_set_id: 'demo', name: 'Demo Set', abbreviation: 'DEM',
          printed_total: 100, release_date: '2026-01-01', lang: 'en',
        }])
      }
      if (path.startsWith('/api/images/card/')) {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CARD_SVG })
      }
      if (/^\/api\/cards\/recognize\/jobs\/160\/items\/\d+\/image$/.test(path)) {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG })
      }
      if (/^\/api\/cards\/recognize\/jobs\/160\/items\/\d+\/lookup$/.test(path)) {
        return json({ cards: [match('card-found_en', 'Found Card', { number: '077' })] })
      }
      const candidateMatch = path.match(/^\/api\/cards\/recognize\/jobs\/160\/items\/(\d+)\/candidates$/)
      if (candidateMatch && method === 'POST') {
        const body = request.postDataJSON()
        candidateWrites.push(body)
        const item = items.find(entry => String(entry.id) === candidateMatch[1])
        const found = match('card-found_en', 'Found Card', { number: '077' })
        if (item && !item.matches.some(entry => entry.id === found.id)) {
          item.matches = [found, ...item.matches]
        }
        return json({ ...item, matches: [...item.matches] })
      }
      const skipMatch = path.match(/^\/api\/cards\/recognize\/jobs\/160\/items\/(\d+)\/(resolve|reopen)$/)
      if (skipMatch && method === 'POST') {
        const item = items.find(entry => String(entry.id) === skipMatch[1])
        const removed = skipMatch[2] === 'resolve'
        item.resolved = removed
        item.reviewOutcome = removed ? { result: 'dismissed', group: 'needsReview' } : null
        return json({ ...item })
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
      if (path === '/api/cards/recognize/jobs/160/items' && method === 'POST') {
        missedUploads.push(request.postData() || '')
        const added = baseItem(704, 3, [match('card-missed_en', 'Missed Card')], {
          recognized: { _agreement: { agrees: true, cardId: 'card-missed_en' } },
        })
        items = [...items, added]
        localVerdicts[704] = {
          item_id: 704, position: 3, card_id: 'card-missed_en', name: 'Missed Card',
          set_id: 'ME05', number: '010', lang: 'en', rarity: 'Rare', variant: 'Normal',
          condition: 'NM', verdict: 'new', question: null, copies: [], reason: null,
        }
        return json({ appended: [{ id: 704, position: 3 }] })
      }
      if (path === '/api/sort/jobs/160' && method === 'GET') return json(buildView())
      if (path === '/api/sort/jobs/160/begin' && method === 'POST') {
        return json(buildView())
      }
      if (path === '/api/sort/jobs/160/choices' && method === 'PUT') {
        const body = request.postDataJSON() || {}
        if (body.choices?._stage) stageWrites.push(body.choices._stage)
        for (const [key, value] of Object.entries(body.choices || {})) {
          choices[key] = { ...(choices[key] || {}), ...(value || {}) }
        }
        rev += 1
        return json(buildView())
      }
      return json([])
    })
  }

  return { mount, candidateWrites, stageWrites, missedUploads }
}

test('scan check lists photos in scan order, toggles pile order and fixes a card', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const fixture = installScanCheck(page)
  await fixture.mount(page)
  await page.goto('/sort/160')
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await expect(page.getByText('Step 3 of 8')).toBeVisible()
  await expect(page.locator('[data-scan-check-summary]'))
    .toHaveText('3 photos · 2 cards detected · 0 without a card · 1 removed')

  const rows = page.locator('[data-scan-check]')
  await expect(rows).toHaveCount(3)
  await expect.poll(() => rows.evaluateAll(elements => elements.map(el => el.getAttribute('data-scan-check'))))
    .toEqual(['701', '702', '703'])
  const first = page.locator('[data-scan-check="701"]')
  await expect(first).toContainText('Photo 1')
  await expect(first).toContainText('First Found')
  await expect(first).toContainText('ME05 · #001 · Holo · NM')
  await expect(first.locator('img')).toHaveCount(2)
  await expect(first.getByRole('button', { name: 'Photo 1' })).toBeVisible()
  await expect(first.locator('button[aria-label^="Zoom"]')).toBeVisible()

  const gap = page.locator('[data-scan-check="702"]')
  await expect(gap).toHaveAttribute('data-scan-check-detected', 'false')
  await expect(gap).toContainText('Photo 2')
  await expect(gap).toContainText('Removed from this sort')
  await expect(gap).toContainText('Empty table')
  await expect(gap.locator('img')).toHaveCount(1)

  // Photo zoom opens the full-screen viewer.
  await first.getByRole('button', { name: 'Photo 1' }).click()
  const zoom = page.getByRole('dialog')
  await expect(zoom).toBeVisible()
  await expect(zoom).toBeFocused()
  await expect(zoom.locator('img')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('button', { name: 'First scanned first' }).click()
  await expect(page.getByRole('button', { name: 'Top of pile first (last scanned)' }))
    .toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => rows.evaluateAll(elements => elements.map(el => el.getAttribute('data-scan-check'))))
    .toEqual(['703', '702', '701'])
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-scan-check-pile-order.png`, fullPage: true })

  await page.getByRole('button', { name: 'Top of pile first (last scanned)' }).click()
  await expect.poll(() => rows.evaluateAll(elements => elements.map(el => el.getAttribute('data-scan-check'))))
    .toEqual(['701', '702', '703'])
  await page.screenshot({ path: `${SHOTS}/${project}-scan-check-scan-order.png`, fullPage: true })

  // Fix a wrong card through the existing Find the card flow.
  await first.getByRole('button', { name: 'Fix card' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Find the card')
  await dialog.getByLabel('Card number').fill('077')
  await expect(dialog.getByRole('button', { name: 'Use this card' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Use this card' }).click()
  await expect(dialog).toHaveCount(0)
  expect(fixture.candidateWrites).toEqual([{ card_id: 'card-found_en' }])
  await expect(page.locator('[data-scan-check="701"]')).toContainText('Found Card')
  await expect(page.locator('[data-scan-check="701"]')).toContainText('ME05 · #077 · Holo · NM')
  await page.screenshot({ path: `${SHOTS}/${project}-scan-check-fixed.png`, fullPage: true })

  // The check never blocks progression.
  const next = page.getByRole('button', { name: 'Continue' })
  await expect(next).toBeEnabled()

  // A missed card is scanned into the same scan job from this step.
  await page.locator('[data-scan-missed-card="true"]').click()
  const missedDialog = page.locator('[data-scan-missed-dialog="true"]')
  await expect(missedDialog).toBeVisible()
  await page.locator('[data-scan-missed-gallery="true"]').setInputFiles({
    name: 'missed.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
  })
  await missedDialog.getByRole('button', { name: 'Add to this scan' }).click()
  await expect.poll(() => fixture.missedUploads.length).toBe(1)
  await expect.poll(() => fixture.missedUploads[0]).toContain('name="files"')
  await expect(page.locator('[data-scan-check="704"]')).toContainText('Missed Card')
  await expect(page.locator('[data-scan-check]')).toHaveCount(4)
  await page.screenshot({ path: `${SHOTS}/${project}-scan-check-rescan.png`, fullPage: true })
})

test('saved sorts still open at their stage and a finish-complete sort lands on scan check', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-scan-check-flow-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const view = {
    job_id: 161,
    status: 'open',
    rev: 1,
    choices: { _stage: 'finish' },
    items: ITEMS.map(item => ({ ...item })),
    verdicts: { ...VERDICTS },
    questions: [],
    places: {},
    plan: null,
    ticks: {},
  }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return json({ multi_user: true })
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
    if (path.startsWith('/api/images/card/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CARD_SVG })
    }
    if (/^\/api\/cards\/recognize\/jobs\/161\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG })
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
    if (path === '/api/sort/jobs/161' && request.method() === 'GET') return json(view)
    if (path === '/api/sort/jobs/161/begin' && request.method() === 'POST') return json(view)
    if (path === '/api/sort/jobs/161/choices' && request.method() === 'PUT') {
      const body = request.postDataJSON()
      view.choices = { ...view.choices, ...(body.choices || {}) }
      view.rev += 1
      return json(view)
    }
    return json([])
  })
  await page.goto('/sort/161')
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await expect(page.getByText('Step 3 of 8')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-scan-check-flow.png`, fullPage: true })
})

test('scan check removes an extra scan and puts it back', async ({ page }, testInfo) => {
  const fixture = installScanCheck(page)
  await fixture.mount(page)
  await page.goto('/sort/160')
  const summary = page.locator('[data-scan-check-summary]')
  const third = page.locator('[data-scan-check="703"]')
  await third.getByRole('button', { name: 'Remove' }).click()
  await expect(third).toContainText('Removed from this sort')
  await expect(summary).toHaveText('3 photos · 1 cards detected · 0 without a card · 2 removed')
  await expect(third.getByRole('button', { name: 'Remove' })).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${testInfo.project.name}-scan-check-removed.png`, fullPage: true })
  await third.getByRole('button', { name: 'Put back' }).click()
  await expect(third).toContainText('Third Found')
  await expect(summary).toHaveText('3 photos · 2 cards detected · 0 without a card · 1 removed')
})
