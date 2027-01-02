import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="16" y="16" width="218" height="318" rx="12" fill="#b45309"/></svg>'
const USER = {
  id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false,
}

mkdirSync(SHOTS, { recursive: true })

const SOURCE_COPY = {
  copy_id: 'placement:src-1',
  item_id: 11,
  card_id: 'card-demo',
  name: 'Demo Buddy',
  lang: 'en',
  rarity: 'Common',
  variant: 'Normal',
  condition: 'NM',
  images_small: '/api/images/card/card-demo/small',
  images_large: '/api/images/card/card-demo/large',
  has_scan_photo: false,
  location: {
    kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 1, slot: 2,
  },
}

const OLD_COPY = {
  copy_id: 'placement:old-1',
  item_id: 22,
  card_id: 'card-demo',
  name: 'Demo Buddy',
  lang: 'en',
  rarity: 'Common',
  variant: 'Normal',
  condition: 'LP',
  images_small: '/api/images/card/card-demo/small',
  images_large: '/api/images/card/card-demo/large',
  has_scan_photo: false,
  location: {
    kind: 'pocket', binder_id: 7, binder_name: 'Black Binder',
    page: 1, slot: 10, reason: 'ordered',
  },
}

const OFFER = {
  copy_id: SOURCE_COPY.copy_id,
  card_id: 'card-demo',
  name: 'Demo Buddy',
  lang: 'en',
  rarity: 'Common',
  variant: 'Normal',
  condition: 'NM',
  card: SOURCE_COPY,
  copy: OLD_COPY,
  from: SOURCE_COPY.location,
  to: { kind: 'pocket', binder_id: 7, page: 1, slot: 10 },
  binder_name: 'Black Binder',
  ordered: { dex: 10, label: 'Kanto 1–151' },
  choice: null,
}

const SOURCE_COPY_B = {
  ...SOURCE_COPY,
  copy_id: 'placement:src-2',
  item_id: 12,
  condition: 'Mint',
  location: {
    kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 2, slot: 1,
  },
}

function optionPayload(copy, set, number) {
  return {
    copy_id: copy.copy_id,
    card_id: copy.card_id,
    name: copy.name,
    lang: copy.lang,
    rarity: copy.rarity,
    variant: copy.variant,
    condition: copy.condition,
    set_id: set,
    number,
    card: copy,
    from: copy.location,
  }
}

function multiOffer(orderedSwaps, recommendedCopyId = null) {
  const options = [
    optionPayload(SOURCE_COPY, 'ME05', '043'),
    optionPayload(SOURCE_COPY_B, 'SV10', '091'),
  ]
  const swapOption = options.find(option => orderedSwaps[option.copy_id] === 'swap')
  const keepOption = options.find(option => orderedSwaps[option.copy_id] === 'keep')
  const choice = swapOption ? 'swap' : keepOption ? 'keep' : null
  const chosen = swapOption || keepOption || options.find(option => (
    recommendedCopyId && option.copy_id === recommendedCopyId
  )) || null
  return {
    ...OFFER,
    copy_id: options[0].copy_id,
    condition: options[0].condition,
    card: options[0].card,
    from: options[0].from,
    options,
    recommended_copy_id: recommendedCopyId,
    chosen_copy_id: swapOption ? swapOption.copy_id : null,
    choice,
    _chosen: chosen,
  }
}

const SWAP_TASK = {
  id: 'organise:placement:src-1',
  unit_key: 'card:card-demo',
  kind: 'swap',
  item_id: null,
  card_id: 'card-demo',
  card: SOURCE_COPY,
  copy: OLD_COPY,
  from: OLD_COPY.location,
  to: OFFER.to,
  old_to: { kind: 'hold', binder_id: 5 },
  section: 'ordered',
  shape: 1,
  reason: null,
  member_key: '10',
  ordered: { dex: 10, label: 'Kanto 1–151', upgrade: true },
  after: [],
  changed: false,
  changed_reason: null,
}

const SORT_BINDERS = [
  {
    id: 3, name: 'Red Binder', color: '#EE1515',
    layout: { page_count: 2, rows: 3, columns: 4 },
    protected: false,
    pages: [1, 2].map(page => ({ page, section: null, placed: 0, wished: 0 })),
  },
  {
    id: 5, name: 'Starting Binder', color: '#EAB308', layout: null,
    protected: false, pages: [],
  },
  {
    id: 7, name: 'Black Binder', color: '#111111',
    layout: { page_count: 4, rows: 3, columns: 4 },
    protected: false,
    pages: [
      { page: 1, section: 'ordered', placed: 1, wished: 0 },
      { page: 2, section: 'ordered', placed: 0, wished: 0 },
      { page: 3, section: null, placed: 0, wished: 0 },
      { page: 4, section: 'grass', placed: 0, wished: 0 },
    ],
  },
]

function buildPreview(orderedSwaps = {}, options = {}) {
  if (options.multi) {
    const offer = multiOffer(orderedSwaps, options.recommendedCopyId || null)
    const chosen = offer._chosen
    const cleanOffer = { ...offer }
    delete cleanOffer._chosen
    if (offer.choice === 'swap' && chosen) {
      return {
        counts: { place: 1, box: 0, hold: 0, left: 0 },
        sections: [{
          section: 'ordered',
          cards: 1,
          pages: [{
            binder_id: 7,
            binder_name: 'Black Binder',
            page: 1,
            rows: 3,
            columns: 4,
            slots: [{
              slot: 10,
              card_id: chosen.card_id,
              name: chosen.name,
              images_small: chosen.card.images_small,
              state: 'new',
            }],
          }],
        }],
        left: [],
        holos: [],
        colours: [],
        ordered_offers: [cleanOffer],
        moves_others: [],
      }
    }
    return {
      counts: { place: 0, box: 0, hold: 0, left: 2 },
      sections: [],
      left: [{
        reason: 'ordered',
        cards: cleanOffer.options.map(option => ({
          card_id: option.card_id,
          name: option.name,
          copy_id: option.copy_id,
          location: option.from,
        })),
      }],
      holos: [],
      colours: [],
      ordered_offers: [cleanOffer],
      moves_others: [],
    }
  }
  const raw = orderedSwaps[OFFER.copy_id]
  const choice = raw === 'swap' || raw === 'keep' ? raw : null
  if (choice === 'swap') {
    return {
      counts: { place: 1, box: 0, hold: 0, left: 0 },
      sections: [{
        section: 'ordered',
        cards: 1,
        pages: [{
          binder_id: 7,
          binder_name: 'Black Binder',
          page: 1,
          rows: 3,
          columns: 4,
          slots: [{
            slot: 10,
            card_id: 'card-demo',
            name: 'Demo Buddy',
            images_small: '/api/images/card/card-demo/small',
            state: 'new',
          }],
        }],
      }],
      left: [],
      holos: [],
      colours: [],
      ordered_offers: [{ ...OFFER, choice }],
      moves_others: [],
    }
  }
  return {
    counts: { place: 0, box: 0, hold: 0, left: 1 },
    sections: [],
    left: [{
      reason: 'ordered',
      cards: [{ card_id: 'card-demo', name: 'Demo Buddy', location: { kind: 'none' } }],
    }],
    holos: [],
    colours: [],
    ordered_offers: [{ ...OFFER, choice }],
    moves_others: [],
  }
}

async function install(page, options = {}) {
  const previewWrites = []
  const startWrites = []
  const tickWrites = []
  let openList = false
  let rev = 1
  let swapTicked = false
  let openTasks = []
  let openLeft = []
  let serverTicks = []

  function listView() {
    return {
      status: 'open',
      rev,
      source: { binder_ids: [3], sections: ['grass'], ordered_swaps: {} },
      tasks: openTasks,
      left: openLeft,
      ticks: [...serverTicks],
    }
  }

  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-ordered-swap-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)

  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    const body = method === 'GET' || method === 'HEAD' ? null : request.postDataJSON()
    if (path === '/api/auth/mode') return json({ multi_user: true })
    if (path === '/api/auth/me') return json(USER)
    if (path === '/api/settings/' || path === '/api/settings') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: 'true', holo_effects_enabled: 'false',
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/collection/unfiled-summary') return json({ copies: 0, value: 0 })
    if (path.startsWith('/api/images/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
    }
    if (path === '/api/sort/binders') {
      return json({
        binders: SORT_BINDERS, room: {}, spares: {}, roomTarget: 4,
        boxBinderName: 'Singles Box',
      })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 5, boxBinderId: 6, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/sort/organise' && method === 'GET') {
      return json({
        setup_ready: true,
        binders: [{ id: 3, name: 'Red Binder', color: '#EE1515', cards: 1 }],
        sections: [{ section: 'grass', pages: 1 }],
        open: openList ? listView() : null,
      })
    }
    if (path === '/api/sort/organise/preview' && method === 'POST') {
      previewWrites.push(body)
      return json(buildPreview(body?.ordered_swaps || {}, options))
    }
    if (path === '/api/sort/organise/start' && method === 'POST') {
      startWrites.push(body)
      const preview = buildPreview(body?.ordered_swaps || {}, options)
      const chosenOffer = preview.ordered_offers?.[0]
      const chosenOption = chosenOffer?.options?.find(
        option => option.copy_id === chosenOffer?.chosen_copy_id,
      )
      const chosenCard = chosenOption?.card
      const task = chosenCard
        ? {
          ...SWAP_TASK,
          id: `organise:${chosenCard.copy_id}`,
          card_id: chosenCard.card_id,
          card: chosenCard,
          from: chosenCard.location,
        }
        : SWAP_TASK
      openList = true
      openTasks = preview.counts.place > 0 ? [task] : []
      openLeft = preview.left
      serverTicks = []
      swapTicked = false
      return json(listView())
    }
    if (path === '/api/sort/organise/finish' && method === 'POST') {
      openList = false
      openTasks = []
      openLeft = []
      serverTicks = []
      return json({ ok: true })
    }
    if (path === '/api/sort/organise/ticks' && method === 'POST') {
      tickWrites.push(body)
      if (body?.rev !== rev) {
        return json({ detail: { code: 'stale_rev', message: 'List changed.' } }, 409)
      }
      if (body.on) {
        serverTicks = Array.from(new Set([...serverTicks, String(body.task_id)]))
      } else {
        serverTicks = serverTicks.filter(id => id !== String(body.task_id))
      }
      swapTicked = serverTicks.includes(String(openTasks[0]?.id || SWAP_TASK.id))
      rev += 1
      return json({ rev, ticks: serverTicks, changed: {} })
    }
    if (/^\/api\/binders\/7\/layout$/.test(path) && method === 'GET') {
      return json({
        binder_id: 7,
        layout: { page_count: 4, rows: 3, columns: 4, first_page_single: false },
        placements: [{
          id: swapTicked ? 'placement-new' : 'placement-old',
          binder_card_id: swapTicked ? 101 : 102,
          card_id: 'card-demo',
          page: 1,
          slot: 10,
        }],
        entries: [{
          binder_card_id: swapTicked ? 101 : 102,
          card_id: 'card-demo',
          name: 'Demo Buddy',
          images_small: '/api/images/card/card-demo/small',
          collection_item_id: swapTicked ? 11 : 22,
          has_scan_photo: false,
        }],
        wishes: [],
      })
    }
    if (/^\/api\/binders\/\d+\/layout$/.test(path) && method === 'GET') {
      return json({ binder_id: Number(path.split('/')[3]), layout: null, placements: [], entries: [], wishes: [] })
    }
    return json([])
  })
  return { previewWrites, startWrites, tickWrites }
}

async function openPreview(page, fixture) {
  await page.goto('/sort/organise')
  await expect(page.getByRole('heading', { name: 'Organise my cards' })).toBeVisible()
  await page.getByRole('button', { name: /Red Binder/ }).click()
  await page.getByRole('button', { name: 'Show me the plan' }).click()
  await expect(page.getByText('Nothing has moved yet.')).toBeVisible()
  return fixture
}

const offer = page => page.locator('[data-ordered-offer]').first()

test('organise ordered swap compares, collapses, updates the plan and ticks on the spread', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = await install(page)
  await openPreview(page, fixture)

  expect(fixture.previewWrites).toHaveLength(1)
  expect(fixture.previewWrites[0].ordered_swaps).toEqual({})
  const offerCard = offer(page)
  await expect(offerCard).toContainText('Demo Buddy')
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  await expect(offerCard).toContainText('From Red Binder')
  await expect(offerCard).toContainText('In your ordered section')
  await expect(offerCard).toContainText('Kanto 1–151 · Black Binder · Page 1, pocket 10')
  await expect(offerCard).toContainText('NM')
  await expect(offerCard).toContainText('LP')
  // Both card images are zoomable thumbnails and do not answer the question.
  const zoomButtons = offerCard.locator('button[aria-label^="Zoom"]')
  await expect(zoomButtons).toHaveCount(2)
  await zoomButtons.first().click()
  const zoomDialog = page.getByRole('dialog')
  await expect(zoomDialog).toBeVisible()
  await expect(zoomDialog).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(offerCard).toBeVisible()
  const swapOfferButton = page.getByRole('button', { name: /Swap it in/ })
  await expect(swapOfferButton).toBeVisible()
  await expect(swapOfferButton).toContainText('Recommended')
  await expect(swapOfferButton).toHaveAttribute('data-recommended', 'true')
  await expect(swapOfferButton).toHaveAccessibleName(/Recommended/)
  await expect(page.getByRole('button', { name: /Keep mine/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Keep mine/ })).not.toHaveAttribute('data-recommended', 'true')
  await expect(page.getByText('Staying put')).toBeVisible()
  await expect(page.getByText('Staying put').locator('..').getByText('1', { exact: true })).toBeVisible()
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-offer-open.png`, fullPage: true })

  // Answering collapses the comparison to a compact summary.
  await page.getByRole('button', { name: 'Swap it in' }).click()
  await expect(page.locator('[data-ordered-offer-state="swap"]')).toContainText('Swap it in')
  await expect(page.getByRole('button', { name: 'Change answer' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Update plan' })).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-offer-collapsed.png`, fullPage: true })
  await page.getByRole('button', { name: 'Change answer' }).click()
  await expect(page.getByRole('button', { name: 'Swap it in' })).toBeVisible()
  await page.getByRole('button', { name: 'Keep mine' }).click()
  await expect(page.locator('[data-ordered-offer-state="keep"]')).toContainText('Keep mine')
  await page.getByRole('button', { name: 'Update plan' }).click()
  await expect.poll(() => fixture.previewWrites.at(-1)?.ordered_swaps).toEqual({
    [OFFER.copy_id]: 'keep',
  })
  await expect(page.locator('[data-ordered-offer-state="keep"]')).toContainText('Keep mine')
  await page.screenshot({ path: `${SHOTS}/${project}-offer-keep.png`, fullPage: true })

  // Change the answer to swap and update the plan so the preview shows a move.
  await page.getByRole('button', { name: 'Change answer' }).click()
  await page.getByRole('button', { name: 'Swap it in' }).click()
  await page.getByRole('button', { name: 'Update plan' }).click()
  await expect.poll(() => fixture.previewWrites.at(-1)?.ordered_swaps).toEqual({
    [OFFER.copy_id]: 'swap',
  })
  await expect(page.getByRole('button', { name: /^Ordered 1 cards/ })).toBeVisible()
  await expect(page.locator('[data-ordered-offer-state="swap"]')).toContainText('Swap it in')

  await page.getByRole('button', { name: /^Start with 1 cards/ }).click()
  await expect(page.getByText('You can leave and come back. Your place is saved.')).toBeVisible()
  expect(fixture.startWrites[0].ordered_swaps).toEqual({ [OFFER.copy_id]: 'swap' })
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 1–2' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Take from Red Binder' })).toBeVisible()
  const taskRow = page.locator(`[data-sort-task="${SWAP_TASK.id}"]`)
  await expect(taskRow).toContainText('Demo Buddy')
  await expect(taskRow).toContainText('leaves')
  await expect(taskRow).toContainText('Black Binder · Page 1, pocket 10')
  await expect(page.locator('[data-pocket-state="incoming"]')).toHaveCount(1)
  await expect(page.locator('.sort-pocket-leaving-chip')).toHaveText('Leaves')
  await page.screenshot({ path: `${SHOTS}/${project}-tick-swap.png`, fullPage: true })

  // Tick and untick the swap through the existing tick endpoint.
  await taskRow.locator('button[aria-pressed]').first().click()
  await expect.poll(() => fixture.tickWrites.at(-1)).toMatchObject({
    task_id: SWAP_TASK.id, on: true,
  })
  await expect(page.locator('.sort-pocket-leaving-chip')).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${project}-tick-swap-ticked.png`, fullPage: true })
  await taskRow.locator('button[aria-pressed]').first().click()
  await expect.poll(() => fixture.tickWrites.at(-1)).toMatchObject({
    task_id: SWAP_TASK.id, on: false,
  })
  await expect(page.locator('.sort-pocket-leaving-chip')).toHaveText('Leaves')
})

test('unanswered and kept ordered swaps stay in the source binder and create no task', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = await install(page)
  await openPreview(page, fixture)
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  await expect(offer(page)).toContainText('Demo Buddy')
  await expect(page.getByText('Staying where they are')).toBeVisible()
  await expect(page.locator('li').filter({ hasText: 'Demo Buddy' })).toBeVisible()
  // Unanswered: start moves nothing; no ordered_swaps answer is sent.
  await page.getByRole('button', { name: /^Start with 0 cards/ }).click()
  await expect(page.getByText('Nothing to move.')).toBeVisible()
  expect(fixture.startWrites[0].ordered_swaps).toEqual({})
  await page.screenshot({ path: `${SHOTS}/${project}-unanswered-staying.png`, fullPage: true })

  // Finish the empty list so a kept answer can be started from a fresh list.
  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  const finishDialog = page.getByRole('dialog')
  await finishDialog.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Organise list finished. Your cards are filed.').first()).toBeVisible()

  await openPreview(page, fixture)
  await page.getByRole('button', { name: 'Keep mine' }).click()
  await page.getByRole('button', { name: 'Update plan' }).click()
  await expect.poll(() => fixture.previewWrites.at(-1)?.ordered_swaps).toEqual({
    [OFFER.copy_id]: 'keep',
  })
  await page.getByRole('button', { name: /^Start with 0 cards/ }).click()
  await expect(page.getByText('Nothing to move.')).toBeVisible()
  expect(fixture.startWrites[1].ordered_swaps).toEqual({ [OFFER.copy_id]: 'keep' })
})

test('organise ordered offer lists multiple distinguishable copies and sends the picked one', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const fixture = await install(page, { multi: true })
  await openPreview(page, fixture)
  const card = offer(page)
  const optionA = card.locator('[data-ordered-option="placement:src-1"]')
  const optionB = card.locator('[data-ordered-option="placement:src-2"]')
  await expect(optionA).toContainText('ME05 · 043')
  await expect(optionB).toContainText('SV10 · 091')
  await expect(optionA).not.toHaveAttribute('data-recommended', 'true')
  await expect(optionB).not.toHaveAttribute('data-recommended', 'true')
  const swapButton = card.locator('[data-ordered-offer-choice="swap"]')
  // Equal-rank copies wait for a pick instead of choosing one silently.
  await expect(swapButton).toBeDisabled()
  await optionB.locator('button[aria-pressed]').click()
  await expect(optionB).toHaveAttribute('data-selected', 'true')
  await expect(swapButton).toBeEnabled()
  await page.screenshot({ path: `${SHOTS}/${project}-offer-multi-open.png`, fullPage: true })
  await swapButton.click()
  await page.getByRole('button', { name: 'Update plan' }).click()
  await expect.poll(() => fixture.previewWrites.at(-1)?.ordered_swaps).toEqual({
    'placement:src-2': 'swap',
  })
  await expect(page.locator('[data-ordered-offer-state="swap"]'))
    .toContainText('SV10 · 091')
  await page.screenshot({ path: `${SHOTS}/${project}-offer-multi-collapsed.png`, fullPage: true })
})

test('organise ordered offer marks the strictly better copy as Recommended', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = await install(page, {
    multi: true, recommendedCopyId: 'placement:src-2',
  })
  await openPreview(page, fixture)
  const card = offer(page)
  const optionA = card.locator('[data-ordered-option="placement:src-1"]')
  const optionB = card.locator('[data-ordered-option="placement:src-2"]')
  await expect(optionB).toHaveAttribute('data-recommended', 'true')
  await expect(optionA).not.toHaveAttribute('data-recommended', 'true')
  await expect(optionB).toHaveAttribute('data-selected', 'true')
  await expect(optionB.locator('button[aria-pressed]')).toHaveAccessibleName(/Recommended/)
  await expect(optionB).toContainText('Recommended')
  await expect(card.locator('[data-ordered-offer-choice="swap"]')).toBeEnabled()
  await page.screenshot({ path: `${SHOTS}/${project}-offer-multi-recommended.png`, fullPage: true })
})
