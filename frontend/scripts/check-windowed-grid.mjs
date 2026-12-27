// Bootstrap checks for WindowedCardGrid: does it find the right scroller and
// keep the number of mounted cards bounded when it is not the reason its
// container scrolls?
//
// The fix under review holds the virtualizer back until the first measurement
// (`enabled: metrics.width > 0`) and reads `getVirtualItems()` in the browser.
// The reviewer accepted that, but pointed out that scroller discovery only
// chooses an ancestor that already overflows — so a grid that is the only
// content of a constrained container is the case worth pinning. Each scenario
// below fails if the grid picks `window` (scrolling the container then moves
// nothing), if it mounts the whole set at startup, or if it never lays out
// after being hidden or filled.
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VIEWPORT = { width: 360, height: 640 }
const MOUNT_LIMIT = 150

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function waitFor(page, predicate, { timeout = 10000, label = 'condition' } = {}) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeout) {
    last = await page.evaluate(predicate)
    if (last?.ok) return last.value
    await page.waitForTimeout(25)
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`)
}

// The item numbers whose boxes are inside the scroller's own visible band. The
// mounted window includes overscan off-screen, so counting DOM children says
// nothing about whether the element offset reached the virtualizer. Inlined in
// every page.evaluate below, because the browser side cannot close over this
// module.
const snapshot = () => {
  const grid = document.querySelector('[data-windowed-grid]')
  const scroller = document.querySelector('[data-scroller]')
  const items = grid ? [...grid.querySelectorAll('[data-window-item]')] : []
  const first = items[0]
  const box = scroller ? scroller.getBoundingClientRect() : null
  const visible = box
    ? items.filter(item => {
      const rect = item.getBoundingClientRect()
      return rect.bottom > box.top && rect.top < box.bottom
    }).map(item => Number(item.getAttribute('aria-posinset')))
    : []
  return {
    grid: Boolean(grid),
    mounted: items.length,
    firstPos: first ? Number(first.getAttribute('aria-posinset')) : 0,
    setsize: first ? Number(first.getAttribute('aria-setsize')) : 0,
    visible,
    gridHeight: grid ? grid.getBoundingClientRect().height : 0,
    gridWidth: grid ? grid.getBoundingClientRect().width : 0,
    scrollerHeight: scroller ? scroller.clientHeight : 0,
    scrollerTop: scroller ? scroller.scrollTop : 0,
    windowY: window.scrollY,
    insideScroller: Boolean(grid && scroller && scroller.contains(grid)),
  }
}

// Poll until the grid has mounted rows, recording the largest mounted count
// seen on the way: a build that renders the whole set before measuring shows up
// here even if it settles later.
async function mountPeak(page) {
  let peak = 0
  const started = Date.now()
  while (Date.now() - started < 10000) {
    const mounted = await page.evaluate(() => document.querySelectorAll('[data-window-item]').length)
    peak = Math.max(peak, mounted)
    if (mounted > 0) return peak
    await page.waitForTimeout(16)
  }
  return peak
}

async function scrollScroller(page, top) {
  await page.evaluate(next => { document.querySelector('[data-scroller]').scrollTop = next }, top)
}

// After scrolling the element, a row that was not rendered before has to be
// rendered now, and it has to be inside the scroller's visible band. Both are
// only true if the virtualizer read this element's offset.
async function expectElementScroll(page, label) {
  await scrollScroller(page, 2400)
  const state = await waitFor(page, () => {
    const scroller = document.querySelector('[data-scroller]')
    const box = scroller.getBoundingClientRect()
    const visible = [...document.querySelectorAll('[data-window-item]')]
      .filter(item => {
        const rect = item.getBoundingClientRect()
        return rect.bottom > box.top && rect.top < box.bottom
      })
      .map(item => Number(item.getAttribute('aria-posinset')))
    return {
      ok: visible.length > 0 && visible[0] > 20,
      value: { visible, mounted: document.querySelectorAll('[data-window-item]').length, windowY: window.scrollY },
    }
  }, { label: `${label} to scroll` })
  check(`${label}: scrolling the container shows later rows`, state.visible[0] > 20,
    `visible ${state.visible[0]}..${state.visible.at(-1)}`)
  check(`${label}: scrolling the container does not scroll the page`, state.windowY === 0,
    `window.scrollY ${state.windowY}`)
  check(`${label}: row count stays bounded after scrolling`, state.mounted <= MOUNT_LIMIT,
    `${state.mounted} mounted`)
}

const server = await createServer({
  root: frontendRoot,
  configFile: resolve(frontendRoot, 'vite.config.js'),
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 4398, strictPort: false },
})
await server.listen()
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const browser = await chromium.launch()
try {
  const context = await browser.newContext({ viewport: VIEWPORT })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))

  // ── A grid alone in a height-constrained modal ──────────────────────────
  await page.goto(`${base}/tests/fixtures/windowed-grid.html?mode=modal`)
  const modalPeak = await mountPeak(page)
  const modalStart = await page.evaluate(snapshot)
  console.log('modal startup', JSON.stringify(modalStart))
  check('the grid alone in a modal picks that modal as its scroller', modalStart.insideScroller,
    JSON.stringify(modalStart))
  check('the modal scenario reserves content taller than its scroller',
    modalStart.gridHeight > modalStart.scrollerHeight,
    `grid ${modalStart.gridHeight} scroller ${modalStart.scrollerHeight}`)
  check('startup mounts a bounded number of cards', modalPeak > 0 && modalPeak <= MOUNT_LIMIT,
    `peak ${modalPeak}`)
  check('startup shows the first rows', modalStart.visible[0] === 1,
    `visible ${modalStart.visible.slice(0, 3)}`)
  await expectElementScroll(page, 'the grid alone in a modal')

  // ── Hidden → visible mounting ───────────────────────────────────────────
  await page.goto(`${base}/tests/fixtures/windowed-grid.html?mode=hidden`)
  const hiddenStart = await page.evaluate(snapshot)
  check('a hidden grid has no layout box', hiddenStart.gridWidth === 0,
    `width ${hiddenStart.gridWidth}`)
  await page.evaluate(() => window.__show())
  await page.evaluate(() => window.__show())
  const revealStart = await waitFor(page, () => {
    const grid = document.querySelector('[data-windowed-grid]')
    const items = grid ? [...grid.querySelectorAll('[data-window-item]')] : []
    return {
      ok: Boolean(grid) && grid.getBoundingClientRect().width > 0 && items.length > 0,
      value: { width: grid?.getBoundingClientRect().width ?? 0, mounted: items.length },
    }
  }, { label: 'the revealed grid to lay out' }).then(() => page.evaluate(snapshot))
  console.log('hidden revealed', JSON.stringify(revealStart))
  check('revealing a hidden grid lays it out and mounts rows',
    revealStart.gridWidth > 0 && revealStart.mounted > 0, JSON.stringify(revealStart))
  check('a revealed grid still picks the modal scroller', revealStart.insideScroller,
    JSON.stringify(revealStart))
  check('a revealed grid mounts a bounded set', revealStart.mounted <= MOUNT_LIMIT,
    `${revealStart.mounted} mounted`)
  check('a revealed grid starts its window at the first row', revealStart.visible[0] === 1,
    `visible ${revealStart.visible.slice(0, 3)}`)
  await expectElementScroll(page, 'a revealed grid')

  // ── Empty → large result set ────────────────────────────────────────────
  await page.goto(`${base}/tests/fixtures/windowed-grid.html?mode=empty`)
  const emptyState = await page.evaluate(snapshot)
  check('an empty grid mounts nothing', emptyState.grid && emptyState.mounted === 0,
    JSON.stringify(emptyState))
  await page.evaluate(() => window.__fill())
  const filledPeak = await mountPeak(page)
  const filled = await waitFor(page, () => {
    const item = document.querySelector('[data-window-item]')
    return {
      ok: Boolean(item) && Number(item.getAttribute('aria-setsize')) === 500,
      value: { setsize: item ? Number(item.getAttribute('aria-setsize')) : 0 },
    }
  }, { label: 'the filled grid' }).then(() => page.evaluate(snapshot))
  console.log('empty filled', JSON.stringify({ ...filled, filledPeak }))
  check('filling an empty grid mounts rows for the whole set', filled.setsize === 500,
    `aria-setsize ${filled.setsize}`)
  check('filling an empty grid mounts a bounded set at once', filledPeak <= MOUNT_LIMIT,
    `peak ${filledPeak}`)
  check('a filled grid reserves scrollable height', filled.gridHeight > filled.scrollerHeight,
    `grid ${filled.gridHeight} scroller ${filled.scrollerHeight}`)
  check('a filled grid keeps the modal as its scroller', filled.insideScroller,
    JSON.stringify(filled))
  await expectElementScroll(page, 'a filled grid')

  // ── Bounded mounted count at startup for a large set ────────────────────
  await page.goto(`${base}/tests/fixtures/windowed-grid.html?mode=large`)
  const largePeak = await mountPeak(page)
  const largeStart = await page.evaluate(snapshot)
  console.log('large startup', JSON.stringify({ ...largeStart, largePeak }))
  check('a large grid mounts at most the window at startup', largePeak > 0 && largePeak <= MOUNT_LIMIT,
    `peak ${largePeak}`)
  check('a large grid reports the full set size', largeStart.setsize === 500,
    `aria-setsize ${largeStart.setsize}`)
  check('a large grid keeps the modal as its scroller', largeStart.insideScroller,
    JSON.stringify(largeStart))
  await expectElementScroll(page, 'a large grid')

  // ── Scrolling before the grid has settled on its scroller ───────────────
  // The scroll lands in the same task that mounts the first rows, which is the
  // moment a late attachment to the scroller used to throw it back to the top.
  const early = await context.newPage()
  early.on('pageerror', error => pageErrors.push(error.message))
  await early.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('[data-window-item]')) return
      observer.disconnect()
      document.querySelector('[data-scroller]').scrollTop = 2400
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  for (const mode of ['modal', 'hidden', 'empty', 'large']) {
    await early.goto(`${base}/tests/fixtures/windowed-grid.html?mode=${mode}`)
    if (mode === 'hidden') await early.evaluate(() => window.__show())
    if (mode === 'empty') await early.evaluate(() => window.__fill())
    await mountPeak(early)
    await early.waitForTimeout(300)
    const state = await early.evaluate(snapshot)
    check(`${mode}: a scroll during startup is kept`, state.scrollerTop === 2400 && state.visible[0] > 20,
      `scrollTop ${state.scrollerTop}, visible ${state.visible[0]}`)
  }

  check('no page errors in any scenario', pageErrors.length === 0, pageErrors.join('; '))
  await context.close()
} finally {
  await browser.close()
  await server.close()
}

if (failures) {
  console.error(`\n${failures} of ${checks} windowed-grid checks failed`)
  process.exit(1)
}
console.log(`\nAll ${checks} windowed-grid checks passed`)
