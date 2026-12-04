// Layout checks for the scan comparison: how big the two panels render, and
// whether either picture is cropped.
//
// The defect this guards is geometric, so it needs a real browser with a real
// stylesheet: the comparison used to put both pictures in one fixed card-shaped
// window and draw them with object-cover, which sliced the edges off any photo
// that was not 5:7 — a rectified crop survived it, a 4:3 upload and an upside
// down landscape photo did not. The rule now is:
//
//   * neither picture is ever cropped: the panel takes the picture's own aspect;
//   * the two panels share one height, so the eye can travel across;
//   * the pair fits the width the modal has, on a phone held in portrait;
//   * the picture fills its panel exactly, so the linked zoom's frame-fraction
//     maths (../src/utils/linkedZoom.js) has no letterbox to drift in.
//
// Every assertion below is one of those four, measured in Chromium at three
// phone viewports for the four photo shapes a scan produces.
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
  { width: 430, height: 932 },
  // The pair is side by side from the smallest phone to the desktop, so the
  // tablet/desktop half of the height budget gets a case too.
  { width: 1280, height: 1000 },
]
const SHAPES = ['63:88', '4:3', '16:9', '1:1']

const ASPECT_TOLERANCE = 0.01 // 1 % of the picture's own aspect
const PIXEL_TOLERANCE = 1 // 1 px: sub-pixel border radii and rounding

let failures = 0
let checks = 0
const fail = (name, detail) => {
  failures += 1
  console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) fail(name, detail)
}
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance

async function waitFor(page, predicate, { timeout = 10000, label = 'condition' } = {}) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeout) {
    last = await page.evaluate(predicate)
    if (last?.ok) return last.value
    await page.waitForTimeout(50)
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`)
}

// Wait until both pictures have decoded, the candidate's full-size image has
// replaced its blurred stand-in and the photo's shimmer is gone: only then is
// the layout the reader actually sees on screen.
const settle = async page => {
  await waitFor(page, () => {
    const frames = [...document.querySelectorAll('[data-zoom-frame]')]
    const images = frames.map(frame => frame.querySelector('img'))
    const complete = images.every(img => img && img.complete && img.naturalWidth > 0)
    const only = frames.length > 0 && frames.length <= 2
    const loaded = !document.querySelector('.unified-card-skeleton')
    const sharp = !document.querySelector('[data-zoom-frame] .blur-md')
    return { ok: only && complete && loaded && sharp, value: { frames: frames.length, complete, loaded, sharp } }
  }, { label: 'the pictures to decode' })

  // The candidate's blurred stand-in is drawn at 105 % and animates down to the
  // panel over 300 ms. Measuring mid-transition would report a letterbox that
  // is not there, so wait for the geometry to stop moving.
  await page.waitForFunction(() => {
    const snapshot = () => [...document.querySelectorAll('[data-zoom-frame]')]
      .map(frame => {
        const r = frame.getBoundingClientRect()
        const i = frame.querySelector('img')?.getBoundingClientRect()
        return `${r.x},${r.y},${r.width},${r.height}|${i?.x},${i?.y},${i?.width},${i?.height}`
      })
      .join('|')
    const key = snapshot()
    if (window.__lastGeometry !== key) {
      window.__lastGeometry = key
      window.__geometrySince = Date.now()
      return false
    }
    return Date.now() - window.__geometrySince > 200
  }, null, { timeout: 10000, polling: 50 })
}

const measure = page => page.evaluate(() => {
  const rect = node => {
    const r = node.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }
  }
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    documentScrollWidth: document.documentElement.scrollWidth,
    dialogScrollWidth: document.querySelector('[role="dialog"]')?.scrollWidth ?? 0,
    dialogClientWidth: document.querySelector('[role="dialog"]')?.clientWidth ?? 0,
    frames: [...document.querySelectorAll('[data-zoom-frame]')].map(frame => {
      const image = frame.querySelector('img')
      return {
        frame: rect(frame),
        image: rect(image),
        natural: { width: image.naturalWidth, height: image.naturalHeight },
      }
    }),
  }
})

const aspectOf = size => size.natural ? size.natural.width / size.natural.height : size.width / size.height

function describe(c) {
  const [first, second] = c.frames
  const parts = c.frames.map((entry, index) => {
    const naturalAspect = aspectOf(entry)
    const frameAspect = aspectOf(entry.frame)
    const drift = Math.abs(frameAspect - naturalAspect) / naturalAspect
    return `${index === 0 ? 'photo' : 'card '} ${entry.frame.width.toFixed(1)}x${entry.frame.height.toFixed(1)}`
      + ` (a ${frameAspect.toFixed(3)} vs ${naturalAspect.toFixed(3)}, ${(drift * 100).toFixed(2)}%)`
  })
  const heights = c.frames.map(entry => entry.frame.height.toFixed(1)).join(' / ')
  return `${parts.join('  ')}  heights ${heights}`
}

function assertGeometry(label, state, { pair }) {
  const { viewport } = state
  check(`${label}: nothing overflows the page width`,
    state.documentScrollWidth <= viewport.width + 0.5,
    `document scrollWidth ${state.documentScrollWidth} > viewport ${viewport.width}`)
  check(`${label}: the dialog does not scroll sideways`,
    state.dialogScrollWidth <= state.dialogClientWidth + 1,
    `scrollWidth ${state.dialogScrollWidth} > clientWidth ${state.dialogClientWidth}`)

  state.frames.forEach(({ frame, image, natural }, index) => {
    const what = index === 0 ? 'photo' : 'card'
    const naturalAspect = natural.width / natural.height
    const frameAspect = frame.width / frame.height
    const imageAspect = image.width / image.height
    check(`${label}: ${what} panel keeps its picture's aspect`,
      near(frameAspect, naturalAspect, naturalAspect * ASPECT_TOLERANCE),
      `panel ${frameAspect.toFixed(4)} vs picture ${naturalAspect.toFixed(4)}`)
    check(`${label}: ${what} picture is drawn at its own aspect`,
      near(imageAspect, naturalAspect, naturalAspect * ASPECT_TOLERANCE),
      `drawn ${imageAspect.toFixed(4)} vs picture ${naturalAspect.toFixed(4)}`)
    // Filling the panel is what makes the zoom's frame fraction equal the image
    // point: a letterboxed picture would put the wrong pixel under the finger.
    check(`${label}: ${what} picture fills its panel`,
      near(image.x, frame.x, PIXEL_TOLERANCE) && near(image.y, frame.y, PIXEL_TOLERANCE)
      && near(image.width, frame.width, PIXEL_TOLERANCE)
      && near(image.height, frame.height, PIXEL_TOLERANCE),
      `image ${JSON.stringify(image)} frame ${JSON.stringify(frame)}`)
    check(`${label}: ${what} panel stays inside the viewport`,
      frame.x >= -PIXEL_TOLERANCE && frame.right <= viewport.width + PIXEL_TOLERANCE
      && frame.y >= -PIXEL_TOLERANCE && frame.bottom <= viewport.height + PIXEL_TOLERANCE,
      `panel ${JSON.stringify(frame)} viewport ${JSON.stringify(viewport)}`)
  })

  if (pair) {
    const [first, second] = state.frames
    check(`${label}: both panels are the same height`,
      near(first.frame.height, second.frame.height, PIXEL_TOLERANCE),
      `${first.frame.height} vs ${second.frame.height}`)
    check(`${label}: both panels start on the same line`,
      near(first.frame.y, second.frame.y, PIXEL_TOLERANCE),
      `${first.frame.y} vs ${second.frame.y}`)
    check(`${label}: the two panels sit side by side`,
      second.frame.x >= first.frame.right - PIXEL_TOLERANCE,
      `photo right ${first.frame.right}, card left ${second.frame.x}`)
  }
}

// The zoom's contract, in one sentence: the picture under your finger stays
// under your finger. With the picture filling the panel exactly, that is
// equivalent to the transform origin landing on the fraction you clicked.
async function assertZoomAnchors(label, page) {
  const point = await page.evaluate(() => {
    const frame = document.querySelectorAll('[data-zoom-frame]')[0]
    const r = frame.getBoundingClientRect()
    return { x: r.x + r.width * 0.72, y: r.y + r.height * 0.28, r: { x: r.x, y: r.y, width: r.width, height: r.height } }
  })
  await page.mouse.click(point.x, point.y)

  const zoom = await waitFor(page, () => {
    const frame = document.querySelectorAll('[data-zoom-frame]')[0]
    const target = [...frame.querySelectorAll('*')]
      .find(node => getComputedStyle(node).transform !== 'none')
    if (!target) return { ok: false, value: null }
    const matrix = new DOMMatrixReadOnly(getComputedStyle(target).transform)
    const [originX, originY] = getComputedStyle(target).transformOrigin.split(' ').map(parseFloat)
    return {
      ok: true,
      value: {
        scale: Math.hypot(matrix.a, matrix.b),
        x: originX / target.offsetWidth,
        y: originY / target.offsetHeight,
      },
    }
  }, { label: 'the zoom transform' })

  const clicked = {
    x: (point.x - point.r.x) / point.r.width,
    y: (point.y - point.r.y) / point.r.height,
  }
  check(`${label}: a tap zooms to 2x`,
    near(zoom.scale, 2, 0.01), `scale ${zoom.scale}`)
  check(`${label}: the tapped point stays under the pointer`,
    near(zoom.x, clicked.x, 0.02) && near(zoom.y, clicked.y, 0.02),
    `origin ${zoom.x.toFixed(3)},${zoom.y.toFixed(3)} vs tap ${clicked.x.toFixed(3)},${clicked.y.toFixed(3)}`)

  // A second tap returns to the whole picture rather than dismissing the modal.
  await page.mouse.click(point.x, point.y)
  const reset = await waitFor(page, () => {
    const frame = document.querySelectorAll('[data-zoom-frame]')[0]
    const zoomed = [...frame.querySelectorAll('*')]
      .some(node => getComputedStyle(node).transform !== 'none')
    return { ok: !zoomed, value: { zoomed, dialog: Boolean(document.querySelector('[role="dialog"]')) } }
  }, { label: 'the zoom to reset' })
  check(`${label}: a second tap returns to the whole picture`,
    reset.dialog && !reset.zoomed, JSON.stringify(reset))
}

const cases = []
for (const viewport of VIEWPORTS) {
  for (const shape of SHAPES) cases.push({ viewport, shape, mode: 'review' })
}
// The read-only comparison and the photo-only viewer share the rule but not the
// height budget, so each gets one look per shape at the commonest phone size.
for (const shape of SHAPES) {
  cases.push({ viewport: { width: 390, height: 844 }, shape, mode: 'compare' })
  cases.push({ viewport: { width: 390, height: 844 }, shape, mode: 'solo' })
}

const server = await createServer({
  root: frontendRoot,
  configFile: resolve(frontendRoot, 'vite.config.js'),
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 4397, strictPort: false },
})
await server.listen()
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const browser = await chromium.launch()
try {
  for (const viewport of VIEWPORTS) {
    const context = await browser.newContext({ viewport, hasTouch: true })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    for (const shape of SHAPES) {
      const label = `${viewport.width}x${viewport.height} review ${shape}`
      await page.goto(`${base}/tests/fixtures/scan-review.html?photo=${encodeURIComponent(shape)}&mode=review`)
      await settle(page)
      const state = await measure(page)
      console.log(label.padEnd(30), describe(state))
      assertGeometry(label, state, { pair: true })
      if (pageErrors.length) fail(`${label}: page errors`, pageErrors.join('; '))
    }
    await context.close()
  }

  // The zoom contract only needs checking where the geometry is most
  // constrained, but it must hold for every shape, because that is where a
  // letterboxed panel would show up as a drifting anchor.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
  const page = await context.newPage()
  for (const shape of SHAPES) {
    await page.goto(`${base}/tests/fixtures/scan-review.html?photo=${encodeURIComponent(shape)}&mode=review`)
    await settle(page)
    await assertZoomAnchors(`390x844 ${shape}`, page)
  }
  for (const shape of SHAPES) {
    for (const mode of ['compare', 'solo']) {
      const label = `390x844 ${mode} ${shape}`
      await page.goto(`${base}/tests/fixtures/scan-review.html?photo=${encodeURIComponent(shape)}&mode=${mode}`)
      await settle(page)
      const state = await measure(page)
      console.log(label.padEnd(30), describe(state))
      assertGeometry(label, state, { pair: mode !== 'solo' })
    }
  }

  // ── Single-panel inspection ──
  // The case it exists for is the reviewer's: a wide photo at 360 px leaves the
  // card about 91 px wide, too small to read its number from. The inspection
  // must give either picture the modal's full width, keep its aspect and stay on
  // screen — and the original must already be on its way when the comparison
  // opens, not only after the toggle.
  await page.setViewportSize({ width: 360, height: 640 })
  for (const shape of ['16:9', '4:3', '63:88']) {
    const url = `${base}/tests/fixtures/scan-review.html?photo=${encodeURIComponent(shape)}&mode=review`
    await page.goto(url)
    await settle(page)
    const prefetched = await page.evaluate(() => window.__originalRequests)
    check(`360x640 ${shape}: the original is requested when the comparison opens`,
      prefetched >= 1, `requests ${prefetched}`)

    for (const panel of ['photo', 'card']) {
      const label = `360x640 focus ${panel} ${shape}`
      // Both → photo → card. The button's label names where the next tap goes.
      await page.getByRole('button', { name: 'Show only the scan photo' }).click()
      if (panel === 'card') await page.getByRole('button', { name: 'Show only the catalogue picture' }).click()
      await settle(page)
      const state = await measure(page)
      console.log(label.padEnd(32), describe(state))
      check(`${label}: exactly one panel is shown`, state.frames.length === 1,
        `${state.frames.length} panels`)
      assertGeometry(label, state, { pair: false })
      const [entry] = state.frames
      check(`${label}: the panel takes the modal's full width`,
        entry.frame.width >= state.viewport.width - 35,
        `panel ${entry.frame.width.toFixed(1)} of ${state.viewport.width}`)
      // Back to the pair so the next panel starts from a known state.
      await page.goto(url)
      await settle(page)
    }
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await context.close()
} finally {
  await browser.close()
  await server.close()
}

if (failures) {
  console.error(`\n${failures} of ${checks} checks failed`)
  process.exit(1)
}
console.log(`\nAll ${checks} scan review layout checks passed`)
