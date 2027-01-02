// Checks the stored-photo hook's ownership rules, render by render.
//
// Two things the review called out cannot be proved from the outside by reading
// code: that a newly selected item never shows the previous item's original for
// a frame, and that a lazy original whose item has been left — even if the
// reviewer has come back to it — is revoked rather than accepted. The harness
// mounts the real hook with a stubbed API, logs every render, and the check
// drives the sequence: ask, leave, return, then settle the stale request.
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hookPath = resolve(frontendRoot, 'src/hooks/useScanItemPhoto.js')
const stubPath = resolve(frontendRoot, 'tests/fixtures/scan-photo-api-stub.js')

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// The hook's reported state, straight from the DOM node the harness renders.
const readState = () => {
  const node = document.getElementById('state')
  return {
    itemId: Number(node.dataset.item),
    status: node.dataset.status,
    source: node.dataset.source,
    cutOff: node.dataset.cutOff,
    originalStatus: node.dataset.originalStatus,
    originalUrl: node.dataset.originalUrl,
    fullStatus: node.dataset.fullStatus,
    fullUrl: node.dataset.fullUrl,
  }
}

const server = await createServer({
  root: frontendRoot,
  configFile: resolve(frontendRoot, 'vite.config.js'),
  logLevel: 'error',
  plugins: [{
    // The harness needs the real hook and a controllable photo API. Only this
    // one import is redirected; nothing else in the app is affected.
    name: 'scan-photo-api-stub',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '../api/client' && importer && resolve(importer) === hookPath) return stubPath
      return null
    },
  }],
  server: { host: '127.0.0.1', port: 4399, strictPort: false },
})
await server.listen()
const base = server.resolvedUrls.local[0].replace(/\/$/, '')

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(`${base}/tests/fixtures/scan-photo-lifecycle.html`)

  const waitItem = (id, condition = "d.status === 'ready'") => page.waitForFunction(
    ({ itemId, expression }) => {
      const node = document.getElementById('state')
      if (!node || Number(node.dataset.item) !== itemId) return false
      return new Function('d', `return ${expression}`)(node.dataset)
    },
    { itemId: id, expression: condition },
    { timeout: 10000, polling: 20 },
  )

  await waitItem(1, "d.status === 'ready' && d.source === 'collectorvision'")
  const start = await page.evaluate(readState)
  check('the default picture is the processed crop', start.source === 'collectorvision', start.source)
  check('no original is fetched for a thumbnail', (await page.evaluate(() => window.__photoApi.requests.length)) === 0,
    'a request was made before it was asked for')
  check('the original starts idle', start.originalStatus === 'idle', start.originalStatus)
  check('the thumbnail asks for the small crop',
    await page.evaluate(() => window.__photoApi.cropRequests[0]?.size === 'thumb'),
    JSON.stringify(await page.evaluate(() => window.__photoApi.cropRequests)))
  check('the full crop starts idle', start.fullStatus === 'idle' && start.fullUrl === '',
    JSON.stringify(start))

  // ── Ask for the full crop: one request, then reused ─────────────────────
  await page.evaluate(() => window.__photo.loadFull())
  await waitItem(1, "d.fullStatus === 'ready'")
  const full = await page.evaluate(readState)
  check('the full crop loads on demand at full size',
    full.fullStatus === 'ready' && full.fullUrl !== ''
      && await page.evaluate(() => window.__photoApi.cropRequests.some(request => request.stem === 'stem-1' && request.size === 'full')),
    JSON.stringify(await page.evaluate(() => window.__photoApi.cropRequests)))
  await page.evaluate(() => window.__photo.loadFull())
  const fullRequests = await page.evaluate(() => window.__photoApi.cropRequests.filter(request => request.stem === 'stem-1' && request.size === 'full').length)
  check('asking again reuses the loaded full crop', fullRequests === 1, String(fullRequests))

  // ── Ask for the original, but leave the request pending ─────────────────
  await page.evaluate(() => window.__photo.loadOriginal())
  await waitItem(1, "d.originalStatus === 'loading'")
  const requested = await page.evaluate(() => window.__photoApi.requests.map(request => request.itemId))
  check('one original request goes out for the shown item',
    requested.length === 1 && requested[0] === 1, JSON.stringify(requested))

  // ── Move to another item while it is in flight ─────────────────────────
  await page.evaluate(() => window.__setItem(2))
  await waitItem(2)
  const firstRenderOfTwo = await page.evaluate(() => window.__log.find(entry => entry.itemId === 2))
  check('a newly selected item starts with no original', firstRenderOfTwo.originalUrl === null
    && firstRenderOfTwo.originalStatus === 'idle', JSON.stringify(firstRenderOfTwo))

  // ── Return to the first item: same key, a newer visit ──────────────────
  await page.evaluate(() => window.__setItem(1))
  await waitItem(1)
  const firstRenderBack = await page.evaluate(() => [...window.__log].reverse().find(entry => entry.itemId === 1))
  check('returning to an item starts with no original', firstRenderBack.originalUrl === null
    && firstRenderBack.originalStatus === 'idle', JSON.stringify(firstRenderBack))

  // ── The stale request now lands ────────────────────────────────────────
  const staleUrl = await page.evaluate(() => {
    const request = window.__photoApi.requests.find(entry => entry.itemId === 1)
    const url = URL.createObjectURL(new Blob(['original-1'], { type: 'image/jpeg' }))
    request.resolve(url)
    return url
  })
  await page.waitForTimeout(200)
  const afterStale = await page.evaluate(readState)
  check('a request from a visit that is over is not accepted',
    afterStale.originalStatus !== 'ready' && afterStale.originalUrl === '',
    JSON.stringify(afterStale))
  const staleRevoked = await page.evaluate(url => window.__photoApi.revoked.includes(url), staleUrl)
  check('its object URL is revoked', staleRevoked, 'the stale URL was kept')

  // ── A fresh request for the current visit is accepted ──────────────────
  await page.evaluate(() => window.__photo.loadOriginal())
  const liveUrl = await page.evaluate(() => {
    const requests = window.__photoApi.requests.filter(entry => entry.itemId === 1)
    const url = URL.createObjectURL(new Blob(['original-1b'], { type: 'image/jpeg' }))
    requests[requests.length - 1].resolve(url)
    return url
  })
  await waitItem(1, "d.originalStatus === 'ready'")
  const accepted = await page.evaluate(readState)
  check('a request for the current visit is accepted', accepted.originalUrl === liveUrl,
    JSON.stringify(accepted))
  const liveRevoked = await page.evaluate(url => window.__photoApi.revoked.includes(url), liveUrl)
  check('the accepted URL stays alive while its item is shown', !liveRevoked,
    'the live URL was revoked')

  // ── An explicit retry after a failed fetch ─────────────────────────────
  await page.evaluate(() => window.__setItem(3))
  await waitItem(3)
  await page.evaluate(() => window.__photo.loadOriginal())
  await page.evaluate(() => {
    const requests = window.__photoApi.requests.filter(entry => entry.itemId === 3)
    requests[requests.length - 1].reject(new Error('offline'))
  })
  await waitItem(3, "d.originalStatus === 'failed'")
  const failedCount = await page.evaluate(() =>
    window.__photoApi.requests.filter(entry => entry.itemId === 3).length)
  await page.evaluate(() => window.__photo.loadOriginal())
  const retryCount = await page.evaluate(() =>
    window.__photoApi.requests.filter(entry => entry.itemId === 3).length)
  check('a failed original can be retried', failedCount === 1 && retryCount === 2,
    `${failedCount} then ${retryCount}`)
  await page.evaluate(() => {
    const requests = window.__photoApi.requests.filter(entry => entry.itemId === 3)
    requests[requests.length - 1].resolve(URL.createObjectURL(new Blob(['original-3'])))
  })
  await waitItem(3, "d.originalStatus === 'ready'")
  const retried = await page.evaluate(readState)
  check('the retried original is shown', retried.originalStatus === 'ready' && retried.originalUrl !== '',
    JSON.stringify(retried))

  const ownedUrl = retried.originalUrl
  await page.evaluate(() => window.__setItem(4))
  await waitItem(4)
  const ownedRevoked = await page.evaluate(url => window.__photoApi.revoked.includes(url), ownedUrl)
  check('leaving an item revokes the original it owned', ownedRevoked,
    'the previous item\'s original was kept')

  // ── A card the photo cut off ───────────────────────────────────────────
  // The crop route measured the card touching the photo's edge, so review keeps
  // the upload (the edge is not clear) and still carries the warning with it.
  check('a complete card carries no cut-off warning', (await page.evaluate(readState)).cutOff === 'no')
  await page.evaluate(() => {
    window.__photoApi.crops['stem-5'] = { source: 'collectorvision', edge: 'flush', cutOff: '1' }
  })
  await page.evaluate(() => window.__setItem(5))
  await waitItem(5, "d.status === 'loading'")
  const loadingCut = await page.evaluate(readState)
  check('the warning waits for the picture', loadingCut.cutOff === 'no', JSON.stringify(loadingCut))
  await page.evaluate(() => {
    const requests = window.__photoApi.requests.filter(entry => entry.itemId === 5)
    requests[requests.length - 1].resolve(URL.createObjectURL(new Blob(['upload-5'])))
  })
  await waitItem(5)
  const cut = await page.evaluate(readState)
  check('a cut-off card shows the upload with the warning', cut.source === 'phone' && cut.cutOff === 'yes',
    JSON.stringify(cut))
  await page.evaluate(() => window.__setItem(6))
  await waitItem(6)
  const next = await page.evaluate(readState)
  check('the warning does not follow onto the next item', next.cutOff === 'no', JSON.stringify(next))

  check('no page errors', pageErrors.length === 0, pageErrors.join('; '))
  await page.close()
} finally {
  await browser.close()
  await server.close()
}

if (failures) {
  console.error(`\n${failures} of ${checks} scan photo lifecycle checks failed`)
  process.exit(1)
}
console.log(`\nAll ${checks} scan photo lifecycle checks passed`)
