import { expect, test } from '@playwright/test'
import { compareQuickAdd, isPhone, openFirstCompare } from './fixtures/phoneReview.js'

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

// The photo's display rotation is written to the <img>, so the shared zoom is
// written to the wrapper around it. Read that wrapper explicitly rather than
// picking the first descendant that happens to carry a transform: the check has
// to prove the zoom landed on this photo, not that some element in the frame
// did.
const photoZoomStyleOf = image => image.evaluate(node => {
  const wrapper = node.parentElement
  return { transform: wrapper.style.transform, origin: wrapper.style.transformOrigin }
})

async function installScanReviewApi(page, { failAtomic = false, cropHeaders = null } = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'scan-review-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)

  const items = [
    {
      id: 11,
      position: 0,
      status: 'done',
      resolved: false,
      has_image: true,
      recognized: {
        name: 'Bill',
        number: '74',
        language: 'en',
        _gemini_fallback_used: true,
      },
      matches: [match('base1-074', 'Bill', '74', 'ja'), match('base1-075', 'Professor Oak', '75')],
    },
    {
      id: 12,
      position: 1,
      status: 'done',
      resolved: false,
      has_image: true,
      recognized: { name: 'Machop', number: '52', language: 'en' },
      // Holo-only print: the quick add must offer Holo, not an impossible Normal.
      matches: [{ ...match('base1-052', 'Machop', '52'), variants_normal: false, variants_holo: true }],
    },
    {
      id: 13,
      position: 2,
      status: 'done',
      resolved: true,
      has_image: false,
      recognized: { name: 'Potion Energy', number: '63', language: 'en' },
      matches: [match('base4-063', 'Potion Energy', '63')],
    },
    {
      id: 14,
      position: 3,
      status: 'failed',
      resolved: true,
      has_image: false,
      error: 'Provider unavailable',
      recognized: { name: 'Failed card', language: 'en' },
      matches: [],
    },
  ]
  // A crop is only requested for an item with a stored image stem.
  if (cropHeaders) for (const item of items) if (item.has_image) item.imageStem = `stem-${item.id}`
  const resolvedCards = []
  const addedPayloads = []
  const cropRequests = []

  const job = () => ({
    id: 7,
    total: items.length,
    processed: items.length,
    pending: 0,
    processing: 0,
    retrying: 0,
    failed: 0,
    active: 0,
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
    // The Live scan crop route, only when a test asks for it: its headers say
    // which picture review shows and whether the photo cut the card.
    if (cropHeaders && /^\/api\/live-scan\/proposals\/[^/]+\/crop$/.test(path)) {
      const url = new URL(request.url())
      cropRequests.push({
        stem: path.split('/')[4],
        size: url.searchParams.get('size') || 'full',
        tone: url.searchParams.get('tone') || 'photo',
      })
      return route.fulfill({ body: pixel, contentType: 'image/jpeg', headers: cropHeaders })
    }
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
    const catalogueMatch = path.match(/^\/api\/cards\/([^/]+)$/)
    if (catalogueMatch && request.method() === 'GET') {
      const card = items.flatMap(item => item.matches || []).find(card => card.id === catalogueMatch[1])
      if (card) return route.fulfill({ json: { ...card, variants_normal: card.variants_normal ?? true } })
    }
    if (path === '/api/cards/recognize/jobs') return route.fulfill({ json: { jobs: [job()] } })
    if (path === '/api/cards/recognize/jobs/7') return route.fulfill({ json: job() })
    if (/\/api\/cards\/recognize\/jobs\/7\/items\/\d+\/(image|candidates\/\d+\/image)$/.test(path)) {
      return route.fulfill({ body: pixel, contentType: 'image/png' })
    }
    const resolveMatch = path.match(/^\/api\/cards\/recognize\/jobs\/7\/items\/(\d+)\/resolve$/)
    if (resolveMatch && request.method() === 'POST') {
      const item = items.find(candidate => candidate.id === Number(resolveMatch[1]))
      if (item.resolved) return route.fulfill({ status: 409, json: { detail: 'This scan has already been handled.' } })
      item.resolved = true
      item.has_image = false
      resolvedCards.push(request.postDataJSON().card_id)
      return route.fulfill({ json: item })
    }
    const atomicMatch = path.match(/^\/api\/cards\/recognize\/jobs\/7\/items\/(\d+)\/resolve-and-add$/)
    if (atomicMatch && request.method() === 'POST') {
      if (failAtomic) return route.fulfill({ status: 503, json: { detail: 'Temporary failure' } })
      const item = items.find(candidate => candidate.id === Number(atomicMatch[1]))
      if (item.resolved) return route.fulfill({ status: 409, json: { detail: 'This scan has already been handled.' } })
      item.resolved = true
      item.has_image = false
      const payload = request.postDataJSON()
      addedPayloads.push(payload)
      resolvedCards.push(payload.confirmed_card_id)
      return route.fulfill({ json: {
        item,
        collection_item: {
          id: 99,
          card_id: payload.card_id,
          quantity: payload.quantity,
          condition: payload.condition,
          variant: payload.variant,
          lang: payload.lang,
          purchase_price: payload.purchase_price,
          has_scan_photo: true,
          card: { id: payload.card_id, images_small: 'cached' },
        },
      } })
    }
    if (path === '/api/collection/' && request.method() === 'POST') {
      return route.fulfill({ json: {
        id: 99,
        has_scan_photo: true,
        card: { id: request.postDataJSON().card_id, images_small: 'cached' },
      } })
    }
    if (path === '/api/sync/status') {
      return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
    }
    return route.fulfill({ json: {} })
  })

  return { items, resolvedCards, addedPayloads, cropRequests }
}

test('linked review is accessible, advances through a batch, and keeps resolved rows read-only', async ({ page }, testInfo) => {
  const api = await installScanReviewApi(page)
  await page.goto('/scans/7')

  await expect(page.getByText('Bill', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Resolved via Gemini fallback', { exact: true })).toBeVisible()
  await expect(
    page.locator('article').filter({ hasText: 'Machop' })
      .getByText('Resolved via Gemini fallback', { exact: true }),
  ).toHaveCount(0)
  if (isPhone(testInfo)) {
    const billRow = page.locator('article').filter({ hasText: 'Bill' })
    await expect(billRow.getByText('🇯🇵 JA', { exact: true })).toHaveCount(0)
    await billRow.getByRole('button', { name: /^Compare and review Bill/ }).click()
    let sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await expect(sheet).toBeVisible()
    await expect(sheet.locator('figure')).toHaveCount(2)
    const figures = await sheet.locator('figure').evaluateAll(nodes => nodes.map(node => {
      const frame = node.firstElementChild.getBoundingClientRect()
      const image = node.querySelector('img')
      return { x: frame.x, y: frame.y, width: frame.width, height: frame.height, fit: image ? getComputedStyle(image).objectFit : null }
    }))
    expect(Math.abs(figures[0].height - figures[1].height)).toBeLessThan(1)
    expect(Math.abs(figures[0].y - figures[1].y)).toBeLessThan(1)
    expect(figures[1].x).toBeGreaterThanOrEqual(figures[0].x + figures[0].width - 1)
    for (const frame of figures) {
      expect(frame.fit).toBe('contain')
      expect(frame.x).toBeGreaterThanOrEqual(0)
      expect(frame.x + frame.width).toBeLessThanOrEqual(page.viewportSize().width + 1)
    }
    // Tapping each picture opens the existing full-screen zoom and returns here.
    await sheet.getByRole('button', { name: /^Zoom / }).first().click()
    let zoom = page.getByRole('dialog', { name: /Zoom/ })
    await expect(zoom).toBeVisible()
    const zoomedImage = zoom.locator('img').first()
    await zoom.getByRole('button', { name: 'Zoom in' }).click()
    await expect.poll(() => zoomedImage.evaluate(node => node.closest('[data-holo-artwork]').parentElement.parentElement.style.transform)).toContain('scale(')
    await page.keyboard.press('Escape')
    await expect(zoom).toHaveCount(0)
    await expect(sheet).toBeVisible()
    await sheet.getByRole('button', { name: /^Zoom / }).nth(1).click()
    zoom = page.getByRole('dialog', { name: /Zoom/ })
    await expect(zoom).toBeVisible()
    await zoom.getByRole('button', { name: 'Close' }).click()
    await expect(zoom).toHaveCount(0)
    await expect(sheet).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('hidden')
    await expect.poll(() => sheet.evaluate(node => node.contains(document.activeElement))).toBe(true)
    await page.keyboard.press('ArrowRight')
    await expect(sheet.getByText('Professor Oak', { exact: true }).first()).toBeVisible()
    await page.keyboard.press('ArrowLeft')
    await expect(sheet.getByText('Bill', { exact: true }).first()).toBeVisible()
    // Adding from the sheet files the match and walks on to the next photo.
    await compareQuickAdd(sheet, testInfo).click()
    await expect.poll(() => api.addedPayloads.length).toBe(1)
    await expect.poll(() => api.resolvedCards).toEqual(['base1-074'])
    expect(api.addedPayloads[0]?.lang).toBe('ja')
    await expect(sheet.getByText('Machop', { exact: true }).first()).toBeVisible()
    await sheet.getByRole('button', { name: 'Close' }).click()
    await expect(sheet).toHaveCount(0)
    // Resolved captures are read-only in the Not added list; no add or retry.
    const notAdded = page.getByText(/Not added this scan/)
    await expect(notAdded).toBeVisible()
    await notAdded.click()
    const resolvedBillRow = page.locator('[data-scan-not-added-id]').filter({ hasText: 'Bill' })
    await expect(resolvedBillRow).toBeVisible()
    await expect(page.locator('article').filter({ hasText: 'Bill' })).toHaveCount(0)
    await expect(resolvedBillRow.getByRole('button', { name: /Add|Compare|Retry/ })).toHaveCount(0)
    const failedNotAdded = page.locator('[data-scan-not-added-id]').filter({ hasText: 'Failed card' })
    await expect(failedNotAdded).toBeVisible()
    await expect(failedNotAdded.getByRole('button', { name: 'Retry' })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    return
  }
  const firstCandidate = page.getByRole('button', { name: 'Compare with your photo' }).first()
  await expect(firstCandidate.locator('..').getByText('🇯🇵 JA', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Expand photo' }).first().click()
  let dialog = page.getByRole('dialog', { name: 'Compare with your photo' })
  const photoOnlyImage = dialog.getByAltText('Your photo')
  const photoOnlyFrame = await photoOnlyImage.evaluate(node => {
    const frame = node.closest('[data-zoom-frame]').getBoundingClientRect()
    return { width: frame.width, height: frame.height }
  })
  await photoOnlyImage.click()
  await expect.poll(async () => (await photoZoomStyleOf(photoOnlyImage)).transform).toContain('scale(2)')
  await photoOnlyImage.click()
  await expect(dialog).toBeVisible()
  await expect.poll(async () => (await photoZoomStyleOf(photoOnlyImage)).transform).toBe('')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)

  await page.getByRole('button', { name: 'Compare with your photo' }).first().click()

  dialog = page.getByRole('dialog', { name: 'Compare with your photo' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Bill', { exact: true })).toBeVisible()
  await expect.poll(() => dialog.evaluate(node => getComputedStyle(node).cursor)).toBe('default')
  await expect(dialog.locator('figure')).toHaveCount(2)
  const frameSizes = await dialog.locator('figure').evaluateAll(figures => figures.map(figure => {
    const frameNode = figure.firstElementChild
    const frame = frameNode.getBoundingClientRect()
    const image = frameNode.querySelector('img')
    return {
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
      naturalAspect: image.naturalWidth / image.naturalHeight,
    }
  }))
  const viewport = page.viewportSize()
  // Equal height, side by side, each panel the shape of its own picture. The
  // comparison is read across, so the panels line up; and a photo of any shape
  // must be shown whole rather than cropped to a card's outline. The rules are
  // measured shape by shape in scripts/check-scan-review-layout.mjs; this is the
  // app wiring them up.
  expect(Math.abs(frameSizes[0].height - frameSizes[1].height)).toBeLessThan(1)
  expect(Math.abs(frameSizes[0].y - frameSizes[1].y)).toBeLessThan(1)
  expect(frameSizes[1].x).toBeGreaterThanOrEqual(frameSizes[0].x + frameSizes[0].width - 1)
  for (const frame of frameSizes) {
    expect(frame.width / frame.height).toBeCloseTo(frame.naturalAspect, 2)
    expect(frame.x).toBeGreaterThanOrEqual(0)
    expect(frame.x + frame.width).toBeLessThanOrEqual(viewport.width + 1)
  }
  // Both panels and their captions still fit the surface without scrolling,
  // which is the whole point of the height bound.
  const surfaceSize = await dialog.locator('figure').first().evaluate(figure => {
    const surface = figure.parentElement.parentElement
    return { clientHeight: surface.clientHeight, scrollHeight: surface.scrollHeight }
  })
  expect(surfaceSize.scrollHeight).toBeLessThanOrEqual(surfaceSize.clientHeight + 1)
  expect(photoOnlyFrame.width).toBeGreaterThan(frameSizes[0].width)
  await expect.poll(() => dialog.locator('figcaption').first().evaluate(
    node => getComputedStyle(node).fontSize,
  )).toBe('14px')
  await expect.poll(() => dialog.getByText('Base Set · Common · JA').evaluate(
    node => getComputedStyle(node).fontSize,
  )).toBe('14px')
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('hidden')
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('dialog')

  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByText('Professor Oak', { exact: true })).toBeVisible()
  await page.keyboard.press('ArrowLeft')

  const candidateImage = dialog.getByAltText('Bill')
  await expect.poll(() => candidateImage.evaluate(node => getComputedStyle(node.parentElement).cursor)).toBe('zoom-in')
  await candidateImage.click()
  await expect.poll(() => candidateImage.evaluate(node => node.style.transform)).toContain('scale(')
  await expect.poll(() => candidateImage.evaluate(node => getComputedStyle(node.parentElement).cursor)).toBe('grab')
  const photoImage = dialog.getByAltText('Your photo')
  const originBeforeDrag = await candidateImage.evaluate(node => node.style.transformOrigin)
  const cardBox = await candidateImage.boundingBox()
  const startX = cardBox.x + cardBox.width / 2
  const startY = cardBox.y + cardBox.height / 2
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  for (let offset = 1; offset <= 10; offset += 1) {
    await page.mouse.move(startX + offset, startY)
  }
  await page.mouse.up()
  await expect(dialog).toBeVisible()
  await expect.poll(() => candidateImage.evaluate(node => node.style.transform)).toContain('scale(2)')
  await expect.poll(() => candidateImage.evaluate(node => node.style.transformOrigin)).not.toBe(originBeforeDrag)
  const originAfterDrag = await candidateImage.evaluate(node => node.style.transformOrigin)
  await expect.poll(async () => (await photoZoomStyleOf(photoImage)).origin).toBe(originAfterDrag)
  await candidateImage.click()
  await expect(dialog).toBeVisible()
  await expect.poll(() => candidateImage.evaluate(node => node.style.transform)).toBe('')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  // The queue itself is a modal and keeps the page locked after the nested
  // comparison closes; the comparison must preserve that existing lock.
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('hidden')

  await page.getByRole('button', { name: 'Compare with your photo' }).first().click()
  await dialog.getByRole('button', { name: 'Accept match' }).click()
  const addDialog = page.getByRole('dialog', { name: 'Add to collection' })
  await expect(addDialog).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('dialog')
  await page.keyboard.press('Shift+Tab')
  expect(await addDialog.evaluate(dialogNode => dialogNode.contains(document.activeElement))).toBe(true)
  await addDialog.getByRole('button', { name: 'Add to collection' }).click()

  await expect(dialog.getByText('Machop', { exact: true })).toBeVisible()
  await expect.poll(() => api.resolvedCards).toEqual(['base1-074'])
  await expect.poll(() => api.addedPayloads[0]?.lang).toBe('ja')
  await dialog.getByRole('button', { name: 'Close' }).click()

  const resolvedBill = page.getByRole('button', { name: /Bill/ })
  await expect(resolvedBill).toBeVisible()
  await resolvedBill.click()
  const resolvedPanel = page.locator('article').filter({ hasText: 'Bill' })
  await expect(resolvedPanel.getByRole('button', { name: 'Add to collection' })).toHaveCount(0)
  await resolvedPanel.getByRole('button', { name: 'Compare with your photo' }).first().click()
  await expect(dialog.getByRole('button', { name: 'Accept match' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close' }).click()

  const failedRow = page.getByRole('button', { name: /Failed card/ })
  await failedRow.click()
  await expect(page.locator('article').filter({ hasText: 'Failed card' }).getByRole('button', { name: 'Retry' })).toHaveCount(0)

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('a failed atomic add keeps the current review open and does not advance', async ({ page }, testInfo) => {
  const api = await installScanReviewApi(page, { failAtomic: true })
  await page.goto('/scans/7')

  const compareDialog = await openFirstCompare(page, testInfo)
  if (isPhone(testInfo)) {
    await compareQuickAdd(compareDialog, testInfo).click()
    await expect(compareDialog).toBeVisible()
    await expect(compareDialog.getByText('Bill', { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Add to collection' })).toHaveCount(0)
  } else {
    await compareDialog.getByRole('button', { name: 'Accept match' }).click()
    const addDialog = page.getByRole('dialog', { name: 'Add to collection' })
    await addDialog.getByRole('button', { name: 'Add to collection' }).click()
    await expect(addDialog).toBeVisible()
    await expect(addDialog.getByText('Bill', { exact: true })).toBeVisible()
  }
  expect(api.resolvedCards).toEqual([])
  expect(api.items.find(item => item.id === 11).resolved).toBe(false)
})


test('quick add waits for language-specific catalogue finish instead of trusting the scan', async ({ page }, testInfo) => {
  const api = await installScanReviewApi(page)
  let releaseCatalogue
  const gate = new Promise(resolve => { releaseCatalogue = resolve })
  await page.route('**/api/cards/base1-074_ja', async route => {
    await gate
    await route.fulfill({ json: {
      id: 'base1-074_ja', lang: 'ja', variants_normal: false, variants_holo: true,
      data_source_lang: 'ja',
    } })
  })
  await page.goto('/scans/7')
  const dialog = await openFirstCompare(page, testInfo)
  try {
    await expect(dialog.getByRole('button', { name: isPhone(testInfo) ? /Add \d+ · NM/ : /Add as NM/ })).toBeDisabled()
  } finally {
    releaseCatalogue()
  }
  await compareQuickAdd(dialog, testInfo).click()
  await expect.poll(() => api.addedPayloads[0]).toMatchObject({
    card_id: 'base1-074_ja', lang: 'ja', variant: 'Holo', quantity: 1,
  })
})

// The quick add sits beside Accept match and deliberately skips the add form:
// one NM copy of the candidate on screen in the finish the add form would
// preselect, with the match's own language. It must not open the form, must send exactly those defaults, and
// must leave the resolved item without the action (that view is read-only).
test('quick add files the card as NM in its default finish without opening the add form', async ({ page }, testInfo) => {
  const api = await installScanReviewApi(page)
  await page.goto('/scans/7')

  const dialog = await openFirstCompare(page, testInfo)
  const quickAdd = compareQuickAdd(dialog, testInfo)
  await expect(quickAdd).toBeVisible()
  if (isPhone(testInfo)) await expect(quickAdd).toHaveAccessibleName('Add 1 · NM · Normal')
  else await expect(quickAdd).toHaveAccessibleName('Add as NM · Normal')
  await expect(quickAdd).toHaveAttribute(
    'title',
    'Add this card now as one Near Mint copy in its default finish — no details to fill in.',
  )

  await quickAdd.click()

  // No form at any point, and no second review of the same card.
  await expect(page.getByRole('dialog', { name: 'Add to collection' })).toHaveCount(0)
  await expect.poll(() => api.addedPayloads.length).toBe(1)
  await expect.poll(() => api.addedPayloads[0]).toMatchObject({
    card_id: 'base1-074_ja',
    confirmed_card_id: 'base1-074',
    quantity: 1,
    condition: 'NM',
    variant: 'Normal',
    printing_details: [],
    lang: 'ja',
  })
  expect(api.addedPayloads[0].purchase_price).toBeUndefined()
  await expect(page.getByText('Bill added to collection!')).toBeVisible()

  // The walk continues on to the next photo still needing a decision. Machop
  // has no Normal print, so its quick add offers the Holo finish instead.
  await expect(dialog.getByText('Machop', { exact: true }).first()).toBeVisible()
  const nextQuickAdd = compareQuickAdd(dialog, testInfo)
  if (isPhone(testInfo)) await expect(nextQuickAdd).toHaveAccessibleName('Add 1 · NM · Holo')
  else await expect(nextQuickAdd).toHaveAccessibleName('Add as NM · Holo')
  await dialog.getByRole('button', { name: 'Close' }).click()

  // Resolved items stay read-only: neither add action comes back.
  if (isPhone(testInfo)) {
    await page.getByText(/Not added this scan/).click()
    const resolvedBill = page.locator('[data-scan-not-added-id]').filter({ hasText: 'Bill' })
    await expect(resolvedBill).toBeVisible()
    await expect(resolvedBill.getByRole('button', { name: /Add|Compare/ })).toHaveCount(0)
    await expect(page.locator('article').filter({ hasText: 'Bill' })).toHaveCount(0)
  } else {
    const resolvedBill = page.getByRole('button', { name: /Bill/ })
    await expect(resolvedBill).toBeVisible()
    await resolvedBill.click()
    await page.locator('article').filter({ hasText: 'Bill' })
      .getByRole('button', { name: 'Compare with your photo' }).first().click()
    await expect(dialog.getByRole('button', { name: 'Add as NM · Normal' })).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: 'Accept match' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close' }).click()
  }

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})
test('the comparison keeps the photo panel while the photo is still loading', async ({ page }, testInfo) => {
  await installScanReviewApi(page)
  // Routes registered later win: hold the stored photo until the check is done.
  let releasePhoto
  const photoHeld = new Promise(resolve => { releasePhoto = resolve })
  await page.route(/\/api\/cards\/recognize\/jobs\/7\/items\/\d+\/image$/, async route => {
    await photoHeld
    await route.fulfill({ body: pixel, contentType: 'image/png' })
  })
  await page.goto('/scans/7')

  const dialog = await openFirstCompare(page, testInfo)
  await expect(dialog.getByText('Bill', { exact: true }).first()).toBeVisible()

  // Both panels from the first frame, the photo's showing the loading shimmer
  // where the picture will land, at the same height as the card beside it.
  const figures = dialog.locator('figure')
  await expect(figures).toHaveCount(2)
  await expect(figures.first().locator('.unified-card-skeleton')).toHaveCount(1)
  await expect(figures.first().getByAltText('Your photo')).toHaveCount(0)
  const [photoFrame, cardFrame] = await figures.evaluateAll(nodes => nodes.map(
    node => node.firstElementChild.getBoundingClientRect().height,
  ))
  expect(photoFrame).toBeGreaterThan(0)
  expect(Math.abs(photoFrame - cardFrame)).toBeLessThan(1)

  releasePhoto()
  await expect(figures.first().getByAltText('Your photo')).toBeVisible()
  await expect(figures.first().locator('.unified-card-skeleton')).toHaveCount(0)
  await expect(figures).toHaveCount(2)
})

test('a card the photo cut off is flagged on the thumbnail and in the comparison', async ({ page }, testInfo) => {
  await installScanReviewApi(page, {
    cropHeaders: { 'X-Crop-Source': 'collectorvision', 'X-Crop-Edge': 'flush', 'X-Crop-Cut-Off': '1' },
  })
  await page.goto('/scans/7')

  const hint = 'Part of the card is cut off at the edge of this photo. If the name or number is missing, dismiss it and scan the card again.'
  // Both stored photos are cut off; each thumbnail carries the badge.
  const badges = page.getByText('Cut off', { exact: true })
  await expect(badges.first()).toBeVisible()
  await expect(badges.first()).toHaveAttribute('title', hint)

  const dialog = await openFirstCompare(page, testInfo)
  const note = dialog.getByRole('note').filter({ hasText: hint })
  await expect(note).toBeVisible()
  // The card runs off the photo, so the comparison shows the upload, not the
  // crop, even though the edge rule alone would also reject it.
  await expect(dialog.getByAltText('Your photo').first()).toBeVisible()
})

test('a complete card carries no cut-off flag', async ({ page }, testInfo) => {
  await installScanReviewApi(page, {
    cropHeaders: { 'X-Crop-Source': 'collectorvision', 'X-Crop-Edge': 'clear', 'X-Crop-Cut-Off': '0' },
  })
  await page.goto('/scans/7')
  const dialog = await openFirstCompare(page, testInfo)
  await expect(dialog.getByAltText('Processed crop').first()).toBeVisible()
  await expect(page.getByText('Cut off', { exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('note')).toHaveCount(0)
})

test('a complete card flush with the photo edge still shows the crop', async ({ page }, testInfo) => {
  await installScanReviewApi(page, {
    cropHeaders: { 'X-Crop-Source': 'collectorvision', 'X-Crop-Edge': 'flush', 'X-Crop-Cut-Off': '0' },
  })
  await page.goto('/scans/7')
  const dialog = await openFirstCompare(page, testInfo)
  await expect(dialog.getByAltText('Processed crop').first()).toBeVisible()
  await expect(page.getByText('Cut off', { exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('note')).toHaveCount(0)
})

test('list thumbnails ask for the small crop and the comparison loads full size while showing the thumbnail', async ({ page }, testInfo) => {
  const cropHeaders = { 'X-Crop-Source': 'collectorvision', 'X-Crop-Edge': 'clear', 'X-Crop-Cut-Off': '0' }
  await installScanReviewApi(page, { cropHeaders })
  const sizes = []
  let releaseFull
  const fullHeld = new Promise(resolve => { releaseFull = resolve })
  await page.route(/\/api\/live-scan\/proposals\/[^/]+\/crop(\?|$)/, async route => {
    const url = new URL(route.request().url())
    const size = url.searchParams.get('size') || 'full'
    sizes.push(size)
    if (size === 'full') await fullHeld
    await route.fulfill({ body: pixel, contentType: 'image/jpeg', headers: cropHeaders })
  })
  try {
    await page.goto('/scans/7')
    await expect.poll(() => sizes.filter(size => size === 'thumb').length).toBeGreaterThanOrEqual(2)
    expect(sizes.every(size => size === 'thumb')).toBe(true)
    const dialog = await openFirstCompare(page, testInfo)
    await expect.poll(() => sizes.filter(size => size === 'full').length).toBeGreaterThanOrEqual(1)
    // The thumbnail is already on screen while the full-size crop is held.
    await expect(dialog.getByAltText('Processed crop').first()).toBeVisible()
    releaseFull()
    await expect(dialog.getByAltText('Processed crop').first()).toBeVisible()
  } finally {
    releaseFull()
  }
})
