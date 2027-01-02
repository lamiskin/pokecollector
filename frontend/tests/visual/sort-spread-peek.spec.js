import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#2563eb"/></svg>'
mkdirSync(SHOTS, { recursive: true })

function card(id, name) {
  return {
    id, card_id: id, tcg_card_id: id, name, lang: 'en', rarity: 'Rare',
    variant: 'Normal', condition: 'NM',
    images_small: `/api/images/card/${id}/small`,
    images_large: `/api/images/card/${id}/large`,
  }
}

function task(id, cardId, name, page, slot) {
  const record = card(cardId, name)
  return {
    id, unit_key: `card:${cardId}`, kind: 'put', item_id: null,
    card_id: cardId, card: record,
    to: { kind: 'pocket', binder_id: 4, page, slot },
    section: 'fire', shape: 1, changed: false, changed_reason: null,
  }
}

const MOVED = card('card-moved', 'Moved In')
const LANDMARK = card('card-landmark', 'Landmark Card')
const WANTED = card('card-wanted', 'Wanted One')
const FAR = card('card-far', 'Far Card')
const NEXT = card('card-next', 'Page Three Card')
const TICKED = card('card-ticks', 'Tick Card')
const TASKS = [
  task('put:t0', MOVED.card_id, MOVED.name, 1, 1),
  task('put:t1', NEXT.card_id, NEXT.name, 3, 1),
  task('put:t2', TICKED.card_id, TICKED.name, 5, 1),
]

async function installPeek(page) {
  let rev = 1
  const ticks = { 'put:t0': { task_id: 'put:t0' } }
  const jobView = () => ({
    job_id: 190,
    status: 'open',
    rev,
    choices: { _stage: 'list' },
    items: [],
    verdicts: {},
    questions: [],
    places: {},
    sections: ['fire'],
    holos: [],
    plan: { v: 1, holdBinderId: 3, boxBinderId: 5, tasks: TASKS },
    ticks: { ...ticks },
  })
  const layoutView = () => {
    const placements = [
      { id: 'p-landmark', binder_card_id: 201, card_id: LANDMARK.card_id, page: 1, slot: 2 },
      { id: 'p-far', binder_card_id: 202, card_id: FAR.card_id, page: 5, slot: 2 },
    ]
    const entries = [
      { binder_card_id: 201, card_id: LANDMARK.card_id, name: LANDMARK.name, images_small: LANDMARK.images_small, images_large: LANDMARK.images_large, collection_item_id: 201, has_scan_photo: false },
      { binder_card_id: 202, card_id: FAR.card_id, name: FAR.name, images_small: FAR.images_small, images_large: FAR.images_large, collection_item_id: 202, has_scan_photo: false },
    ]
    if (ticks['put:t0']) {
      placements.push({ id: 'p-moved', binder_card_id: 203, card_id: MOVED.card_id, page: 1, slot: 1 })
      entries.push({ binder_card_id: 203, card_id: MOVED.card_id, name: MOVED.name, images_small: MOVED.images_small, images_large: MOVED.images_large, collection_item_id: 203, has_scan_photo: false })
    }
    if (ticks['put:t2']) {
      placements.push({ id: 'p-ticked', binder_card_id: 204, card_id: TICKED.card_id, page: 5, slot: 1 })
      entries.push({ binder_card_id: 204, card_id: TICKED.card_id, name: TICKED.name, images_small: TICKED.images_small, images_large: TICKED.images_large, collection_item_id: 204, has_scan_photo: false })
    }
    return {
      binder_id: 4,
      layout: { page_count: 6, rows: 2, columns: 3, first_page_single: false },
      placements,
      entries,
      wishes: [{
        id: 'wish-1', page: 1, slot: 3, card_id: WANTED.card_id,
        name: WANTED.name, images_small: WANTED.images_small,
        images_large: WANTED.images_large, dex_id: null, rule: 'name',
      }],
    }
  }

  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-peek-token')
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
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
    }
    if (path === '/api/sort/binders') {
      return json({
        binders: [
          { id: 3, name: 'Hold Binder', color: '#22C55E', layout: null, protected: false, pages: [] },
          { id: 5, name: 'Singles Box', color: '#EAB308', layout: null, protected: false, pages: [] },
          {
            id: 4, name: 'Red Binder', color: '#EF1515', protected: false,
            layout: { page_count: 6, rows: 2, columns: 3 },
            pages: [1, 2, 3, 4, 5, 6].map(page => ({ page, section: 'fire', placed: 0, wished: 0 })),
          },
        ],
        room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box',
      })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/binders/4/layout' && method === 'GET') return json(layoutView())
    if (/^\/api\/binders\/\d+\/layout$/.test(path) && method === 'GET') {
      return json({ binder_id: Number(path.split('/')[3]), layout: null, placements: [], entries: [], wishes: [] })
    }
    if (path === '/api/sort/jobs/190' && method === 'GET') return json(jobView())
    if (path === '/api/sort/jobs/190/begin' && method === 'POST') return json(jobView())
    if (path === '/api/sort/jobs/190/ticks' && method === 'POST') {
      const body = request.postDataJSON() || {}
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', message: 'Sort changed.' } }, 409)
      if (body.on) ticks[body.task_id] = { task_id: body.task_id }
      else delete ticks[body.task_id]
      rev += 1
      return json(jobView())
    }
    if (path === '/api/sort/jobs/190/ticks/bulk' && method === 'POST') {
      const body = request.postDataJSON() || {}
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', message: 'Sort changed.' } }, 409)
      for (const taskId of body.task_ids || []) {
        if (body.on) ticks[taskId] = { task_id: taskId }
        else delete ticks[taskId]
      }
      rev += 1
      return json(jobView())
    }
    if (path === '/api/sort/jobs/190/choices' && method === 'PUT') {
      const body = request.postDataJSON() || {}
      rev += 1
      return json(jobView())
    }
    return json([])
  })
}

test('spread tick page peeks at same-binder neighbours read-only and reflects ticks', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  await installPeek(page)
  await page.goto('/sort/190')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 3–4' })).toBeVisible()
  await expect(page.getByText('1 of 3 moved')).toBeVisible()
  await expect(page.locator('[data-fill-spread="true"]')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  // Small neighbour previews show real pockets: ticked card, landmark and a dimmed wish.
  const prevPreview = page.locator('[data-spread-peek="prev"]')
  const nextPreview = page.locator('[data-spread-peek="next"]')
  await expect(prevPreview).toContainText('Pages 1–2')
  await expect(nextPreview).toContainText('Pages 5–6')
  await expect(prevPreview.locator('[data-peek-pocket="there"]')).toHaveCount(2)
  await expect(prevPreview.locator('[data-peek-pocket="wanted"]')).toHaveCount(1)
  await expect(prevPreview.locator('[data-peek-pocket="there"]').first())
    .toHaveAttribute('aria-label', /Moved In is already here/)
  await expect(nextPreview.locator('[data-peek-pocket="there"]')).toHaveCount(1)

  // Sticky fill button stays in the viewport while the page is scrolled.
  await page.evaluate(() => {
    const scrollers = [...document.querySelectorAll('*')].filter(element => (
      element.scrollHeight > element.clientHeight + 80
      && /(auto|scroll|hidden)/.test(getComputedStyle(element).overflowY)
    ))
    for (const element of scrollers) element.scrollTop = 500
  })
  await expect.poll(async () => {
    const box = await page.locator('[data-fill-spread="true"]').boundingBox()
    const viewport = page.viewportSize()
    return Boolean(box && box.y >= -1 && box.y + box.height <= viewport.height + 2)
  }).toBe(true)
  await page.evaluate(() => {
    const scrollers = [...document.querySelectorAll('*')].filter(element => (
      element.scrollHeight > element.clientHeight + 80
      && /(auto|scroll|hidden)/.test(getComputedStyle(element).overflowY)
    ))
    for (const element of scrollers) element.scrollTop = 0
  })

  await page.screenshot({ path: `${SHOTS}/${project}-spread-peek-strip.png`, fullPage: true })

  // Tap the previous preview to view larger; step both ways; come back.
  await prevPreview.click()
  const dialog = page.locator('[data-spread-peek-dialog="true"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Red Binder, pages 1–2')
  await expect(dialog.locator('[data-peek-pocket="there"]')).toHaveCount(2)
  await expect(dialog.locator('[data-peek-pocket="wanted"]')).toHaveCount(1)
  await expect(dialog.locator('[data-peek-pocket="wanted"]')).toHaveAttribute('role', 'img')
  await expect(dialog.locator('[data-peek-pocket="wanted"] .sort-pocket-art')).toHaveCSS('filter', /grayscale/)
  await expect(dialog.locator('button[aria-pressed]')).toHaveCount(0)
  await expect(dialog.locator('[data-peek-step="prev"]')).toBeDisabled()
  await dialog.locator('[data-peek-step="next"]').click()
  await expect(dialog).toContainText('Red Binder, pages 3–4')
  await dialog.locator('[data-peek-step="next"]').click()
  await expect(dialog).toContainText('Red Binder, pages 5–6')
  await expect(dialog.locator('[data-peek-step="next"]')).toBeDisabled()
  // The dialog must hide the page behind it.
  await expect(page.locator('[data-spread-peek-dialog]')).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.screenshot({ path: `${SHOTS}/${project}-spread-peek-dialog.png`, fullPage: true })
  await dialog.locator('[data-peek-back="true"]').click()
  await expect(page.locator('[data-spread-peek-dialog="true"]')).toHaveCount(0)

  // Peeking never ticked anything or changed progress.
  await expect(page.getByText('1 of 3 moved')).toBeVisible()
  await expect(page.locator('[data-sort-task="put:t1"]')).toHaveAttribute('data-sort-ticked', 'false')

  // Tick on page 5–6, go back to page 3–4 and the neighbouring peek reflects it.
  await page.locator('[data-step-key="spread:4:5"]').click()
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 5–6' })).toBeVisible()
  await page.locator('[data-sort-task="put:t2"] button[aria-pressed]').first().click()
  await expect(page.getByText('2 of 3 moved')).toBeVisible()
  await page.locator('[data-step-key="spread:4:3"]').click()
  const nextAfter = page.locator('[data-spread-peek="next"]')
  await expect(nextAfter.locator('[data-peek-pocket="there"]')).toHaveCount(2)
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
