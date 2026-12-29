// The scan review list (`/scans/:jobId`) inside its modal.
//
// Two regressions this pins down, both reported from the collector's own use:
//
//   1. Expanding a row threw the list back to its top. A freshly mounted
//      candidate grid told the virtualizer to use the modal as its scroller
//      *after* the virtualizer had already recorded the (body-locked, so 0)
//      window offset, and attaching wrote that 0 back to the modal's scroller.
//      The fix holds the virtualizer back until its first measurement, so this
//      asserts the offset rather than the implementation: scroll into the
//      middle of a batch, expand a row, keep the explorer where it was — with
//      the job still polling, which is when the collector saw it happen
//      "randomly" too.
//
//   2. The photo thumbnail showed a camera icon while the photo was loading,
//      which read as "this scan has no photo" next to candidate tiles that
//      were shimmering. It now shimmers, and the camera icon is only for an
//      item that genuinely has no stored photo.
import { expect, test } from '@playwright/test'
import { isPhone } from './fixtures/phoneReview.js'

const USER = {
  id: 1,
  username: 'admin',
  role: 'admin',
  is_active: true,
  must_change_password: false,
}

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const match = (id, name, number, lang = 'en') => ({
  id: `${id}_${lang}`,
  tcg_card_id: id,
  name,
  number,
  set: 'Base Set',
  set_abbreviation: 'BS',
  rarity: 'Common',
  lang,
  image: `https://assets.tcgdex.net/${lang}/base/${id}/${number}/low.webp`,
  image_hd: `https://assets.tcgdex.net/${lang}/base/${id}/${number}/high.webp`,
})

// A batch long enough that a middle row needs real scrolling, with every third
// row already resolved — resolved rows are the ones that collapse, so they are
// what the reviewer expands to check what a photo became.
function batchItems(count) {
  return Array.from({ length: count }, (_unused, position) => {
    const resolved = position % 3 === 2
    return {
      id: 200 + position,
      position,
      status: 'done',
      resolved,
      has_image: !resolved,
      recognized: { name: `Scan ${position}`, number: String(position), language: 'en' },
      matches: [match(`base1-${200 + position}`, `Candidate ${position}`, String(position))],
    }
  })
}

async function installJobApi(page, { rows = 14, active = 0, imageDelayMs = 0, imageStatus = 200 } = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'scan-review-scroll-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)

  const items = batchItems(rows)
  const evidence = { jobRequests: 0, imageRequests: 0 }

  const job = () => ({
    id: 7,
    total: items.length,
    processed: items.length,
    pending: 0,
    processing: 0,
    retrying: 0,
    failed: 0,
    // Anything still in flight keeps the 3s poll running.
    active,
    attention: items.filter(item => !item.resolved).length,
    expires_at: '2030-01-01T00:00:00Z',
    items,
  })

  await page.route('https://assets.tcgdex.net/**', route => route.fulfill({
    body: pixel,
    contentType: 'image/png',
  }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') return route.fulfill({ json: {
      language: 'en', currency: 'EUR', exchange_rate: 1,
      price_primary: 'trend', price_display: '["trend"]',
    } })
    if (path === '/api/settings/exchange-rate') return route.fulfill({ json: { rate: 1 } })
    if (path === '/api/settings/tcgdex-filter-languages') {
      return route.fulfill({ json: { languages: [{ code: 'en', name: 'English' }] } })
    }
    if (path === '/api/cards/recognize/jobs') return route.fulfill({ json: { jobs: [job()] } })
    if (path === '/api/cards/recognize/jobs/7') {
      evidence.jobRequests += 1
      return route.fulfill({ json: job() })
    }
    if (/\/api\/cards\/recognize\/jobs\/7\/items\/\d+\/(image|candidates\/\d+\/image)$/.test(path)) {
      evidence.imageRequests += 1
      if (imageDelayMs) await new Promise(resolve => setTimeout(resolve, imageDelayMs))
      if (imageStatus !== 200) return route.fulfill({ status: imageStatus, json: { detail: 'Unavailable' } })
      return route.fulfill({ body: pixel, contentType: 'image/png' })
    }
    if (path === '/api/sync/status') {
      return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
    }
    return route.fulfill({ json: {} })
  })

  return evidence
}

// The modal and the mobile sheet both scroll their own content box, not the
// document, so this is the element whose offset must survive.
function reviewScroller(page) {
  return page.locator('[role="dialog"] > div.overflow-y-auto')
}

async function scrollOffset(scroller) {
  return scroller.evaluate(node => node.scrollTop)
}

test('expanding a resolved row keeps the review list where it was', async ({ page }, testInfo) => {
  // Dev-server module compilation under parallel workers can put the first
  // paint well past the default 5s; the assertions below are about scrolling,
  // not about how fast vite is.
  test.setTimeout(90_000)
  const evidence = await installJobApi(page, { active: 1 })
  await page.goto('/scans/7')
  if (isPhone(testInfo)) {
    // On the phone the compact row opens the compare sheet instead of
    // expanding in place; the list behind must stay where it was on both the
    // sheet open/close and a polling refresh.
    await expect(page.locator('article').filter({ hasText: 'Candidate 0' }).first()).toBeVisible({ timeout: 20_000 })
    const scroller = page.locator('#scan-phone-panel-needsReview')
    const target = page.locator('article').filter({ hasText: 'Candidate 7' }).first()
    await target.evaluate(element => element.scrollIntoView({ block: 'start' }))
    const openButton = target.getByRole('button', { name: /^Compare and review / })
    await openButton.focus()
    const before = await scrollOffset(scroller)
    expect(before).toBeGreaterThan(200)
    await openButton.press('Enter')
    const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await expect(sheet).toBeVisible()
    await expect.poll(async () => Math.abs(await scrollOffset(scroller) - before)).toBeLessThanOrEqual(4)
    await sheet.getByRole('button', { name: 'Close' }).click()
    await expect(sheet).toHaveCount(0)
    await expect.poll(async () => Math.abs(await scrollOffset(scroller) - before)).toBeLessThanOrEqual(4)
    await page.bringToFront()
    const requestsAtOpen = evidence.jobRequests
    await expect.poll(() => evidence.jobRequests, { timeout: 30_000 }).toBeGreaterThanOrEqual(requestsAtOpen + 1)
    expect(Math.abs(await scrollOffset(scroller) - before)).toBeLessThanOrEqual(4)
    return
  }
  await expect(page.getByText('Scan 0', { exact: true })).toBeVisible({ timeout: 20_000 })

  const scroller = reviewScroller(page)
  await expect(scroller).toHaveCount(1)
  const scrollable = await scroller.evaluate(node => node.scrollHeight > node.clientHeight + 200)
  expect(scrollable).toBe(true)

  // A middle row, well past the top of the batch.
  const row = page.getByRole('button', { name: /Scan 8/ })
  await row.scrollIntoViewIfNeeded()
  const before = await scrollOffset(scroller)
  expect(before).toBeGreaterThan(200)

  await row.click()
  const expanded = page.locator('article').filter({ hasText: 'Scan 8' })
  await expect(expanded.getByRole('button', { name: 'Compare with your photo' }).first()).toBeVisible()
  await expect.poll(async () => Math.abs(await scrollOffset(scroller) - before)).toBeLessThanOrEqual(4)

  // Collapsing it again must not move the list either.
  const collapsedAt = await scrollOffset(scroller)
  await expanded.getByRole('button', { name: 'Hide details' }).click()
  await expect(page.getByRole('button', { name: /Scan 8/ })).toBeVisible()
  await expect.poll(async () => Math.abs(await scrollOffset(scroller) - collapsedAt)).toBeLessThanOrEqual(4)

  // And the same while the job is polling: a refresh that re-renders every row
  // must not re-anchor the list. Wait for a real refetch rather than sleeping;
  // the page has to be in front for react-query's interval to keep running.
  await page.bringToFront()
  const requestsAtExpand = evidence.jobRequests
  await expect.poll(() => evidence.jobRequests, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(requestsAtExpand + 1)
  expect(Math.abs(await scrollOffset(scroller) - collapsedAt)).toBeLessThanOrEqual(4)
})

test('the photo thumbnail shimmers until the stored photo arrives', async ({ page }, testInfo) => {
  test.setTimeout(60_000)
  await installJobApi(page, { rows: 3, imageDelayMs: 1500 })
  await page.goto('/scans/7')

  const thumb = isPhone(testInfo)
    ? page.locator('[data-scan-photo-thumb]').first()
    : page.getByRole('button', { name: 'Expand photo' }).first()
  await expect(thumb).toBeVisible({ timeout: 20_000 })

  // Before the blob has been fetched there is no <img> at all, and the frame
  // carries the same shimmer as the candidate tiles beside it.
  await expect(thumb.locator('img')).toHaveCount(0)
  await expect(thumb.locator('.unified-card-skeleton')).toHaveCount(1)
  await expect(thumb.locator('.unified-card-skeleton')).toBeVisible()

  // The photo lands, the shimmer goes, and the frame is otherwise unchanged.
  await expect(thumb.locator('img')).toBeVisible({ timeout: 15000 })
  await expect(thumb.locator('.unified-card-skeleton')).toHaveCount(0)
  const frame = await thumb.evaluate(node => ({
    ratio: node.clientHeight / node.clientWidth,
    fit: getComputedStyle(node.querySelector('img')).objectFit,
  }))
  expect(frame.ratio).toBeCloseTo(3.5 / 2.5, 1)
  expect(frame.fit).toBe('contain')
})

// A shimmer that never resolves is worse than saying so. When the stored bytes
// cannot be fetched, the frame states that quietly instead of pulsing forever.
test('the photo thumbnail says unavailable when the photo cannot be fetched', async ({ page }, testInfo) => {
  test.setTimeout(60_000)
  await installJobApi(page, { rows: 1, imageStatus: 500 })
  await page.goto('/scans/7')

  const thumb = isPhone(testInfo)
    ? page.locator('[data-scan-photo-thumb]').first()
    : page.getByRole('button', { name: 'Expand photo' }).first()
  if (isPhone(testInfo)) {
    await expect(page.locator('article').first().getByText('Photo unavailable')).toBeVisible({ timeout: 20_000 })
  } else {
    await expect(thumb.getByText('Photo unavailable')).toBeVisible({ timeout: 20_000 })
  }
  await expect(thumb.locator('.unified-card-skeleton')).toHaveCount(0)
  await expect(thumb.locator('img')).toHaveCount(0)
})
