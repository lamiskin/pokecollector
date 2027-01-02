// Evaluate the Live scan card-detection gate against a saved scan data directory.
//
// Usage (from frontend/):
//   npm run fetch-detector-assets        # once; the model/runtime are not committed
//   node scripts/evaluate-live-scan-captures.mjs <data-dir>
//
// <data-dir> is a local, readable copy of the private saved data with:
//   live-scan/witnesses/<user>/<attempt>-<frame>.jpg (+ .jpg.json)
//   scan-uploads/<bucket>/<id>.jpg, <id>.geometry.json, <id>.straighten.json
// Copy it yourself (for example with `podman unshare cp`) into a private
// directory; never put it in the repository or publish the output of this
// script. The script only reads the directory and prints a report.
//
// It runs the production detector worker (the real worker module in Chromium
// with onnxruntime-web and the Cornelius model), the production classifier
// (`classifyDetection` from cardDetector.worker.js) and the production frozen
// verification (`captureVerify.js`), then compares the removed 0.02 sharpness
// floor with the current gate. Labels come from the saved recognition outcome:
// the server's straighten identification score < 0.5 (or none) is "card-less",
// otherwise "card". This dataset's card-less captures scored 0.38-0.47 and its
// recognised captures 0.53-0.95, so the split is clean. Witnesses whose upload
// is not in scan-uploads are reported as "unlinked" (unlabelled).
//
// Limits of the data: only captured frames have witnesses, so frames the live
// gate refused are not present and this cannot measure false-negative rate on
// the full video; witnesses are 1600 px JPEGs rather than the lossless camera
// frame; labels come from recognition, not ground truth.

import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { basename, extname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from '@playwright/test'

import { DETECTOR_INPUT_SIZE, RETAINED_FRAME_MAX_EDGE } from '../src/utils/detectorFrame.js'
import { minEdgeMargin } from '../src/utils/cornerTracker.js'
import { quadArea, settleVerification } from '../src/utils/captureVerify.js'

const FRONTEND_ROOT = fileURLToPath(new URL('..', import.meta.url))
const WORKER_PATH = join(FRONTEND_ROOT, 'src/workers/cardDetector.worker.js')
const DETECTOR_DIR = join(FRONTEND_ROOT, 'public/detector')
const OLD_MIN_SHARPNESS = 0.02
const LABEL_RECOGNITION_MIN = 0.5
const MIN_CARD_AREA = Number(readFileSync(join(FRONTEND_ROOT, 'src/pages/LiveScanCapture.jsx'), 'utf8').match(/const MIN_CARD_AREA = ([0-9.]+)/)[1])
const CAPTURE_EDGE_MIN = Number(readFileSync(join(FRONTEND_ROOT, 'src/pages/LiveScanCapture.jsx'), 'utf8').match(/const CAPTURE_EDGE_MIN = ([0-9.]+)/)[1])

globalThis.self = { onmessage: null }
const { classifyDetection, MIN_SHARPNESS } = await import('../src/workers/cardDetector.worker.js')

const dataDir = process.argv[2]
if (!dataDir) {
  console.error('usage: node scripts/evaluate-live-scan-captures.mjs <data-dir>')
  process.exit(2)
}
if (!existsSync(join(DETECTOR_DIR, 'cornelius-2.12.onnx'))) {
  console.error('Detector assets are missing; run `npm run fetch-detector-assets` first.')
  process.exit(2)
}

function walk(dir, suffix, predicate = () => true) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...walk(path, suffix, predicate))
    else if (entry.endsWith(suffix) && predicate(path)) out.push(path)
  }
  return out.sort()
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

// ── Upload metadata and labels ─────────────────────────────────────────────
const uploadRoot = join(dataDir, 'scan-uploads')
const uploadJpgs = walk(uploadRoot, '.jpg', path => !basename(path).includes('.straight-'))
const uploads = new Map()
for (const jpg of uploadJpgs) {
  const stem = jpg.slice(0, -4)
  const geometry = readJson(stem + '.geometry.json')
  const straighten = readJson(stem + '.straighten.json')
  const ident = straighten?.identification || null
  const score = typeof ident?.score === 'number' ? ident.score : null
  const label = score != null && score >= LABEL_RECOGNITION_MIN ? 'card' : 'cardless'
  uploads.set(stem, {
    path: jpg,
    name: basename(jpg),
    label,
    score,
    attemptId: geometry?.attemptId ?? null,
  })
}

const uploadByAttempt = new Map()
for (const [stem, meta] of uploads) {
  if (meta.attemptId) uploadByAttempt.set(meta.attemptId, { stem, ...meta })
}

// ── Witness frames and labels ──────────────────────────────────────────────
const witnessRoot = join(dataDir, 'live-scan/witnesses')
const witnessJpgs = walk(witnessRoot, '.jpg')
const witnesses = witnessJpgs.map(path => {
  const sidecar = readJson(path + '.json')
  const attemptId = sidecar?.attemptId ?? null
  const upload = attemptId ? uploadByAttempt.get(attemptId) : null
  return {
    path,
    name: basename(path),
    label: upload ? upload.label : 'unlinked',
    attemptId,
    score: upload?.score ?? null,
    frameKey: sidecar?.frameKey ?? null,
  }
})

// ── Production worker in Chromium over a local HTTP server ─────────────────
const mime = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.mjs': 'text/javascript', '.js': 'text/javascript',
  '.wasm': 'application/wasm', '.onnx': 'application/octet-stream',
}

async function detectAll(images) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x')
      if (url.pathname === '/worker.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' })
        res.end(await readFile(WORKER_PATH))
        return
      }
      if (url.pathname.startsWith('/detector/')) {
        const rel = normalize(url.pathname.slice('/detector/'.length)).replace(/^(\.\.[/\\])+/, '')
        const path = join(DETECTOR_DIR, rel)
        if (!existsSync(path)) { res.writeHead(404); res.end('not found'); return }
        res.writeHead(200, { 'content-type': mime[extname(path)] || 'application/octet-stream' })
        createReadStream(path).pipe(res)
        return
      }
      if (url.pathname.startsWith('/img/')) {
        const path = images[Number(url.pathname.slice(5))]
        if (!path || !existsSync(path)) { res.writeHead(404); res.end('not found'); return }
        res.writeHead(200, { 'content-type': mime[extname(path)] || 'application/octet-stream' })
        createReadStream(path).pipe(res)
        return
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<!doctype html><html><body></body></html>')
        return
      }
      res.writeHead(404); res.end('not found')
    } catch (error) {
      res.writeHead(500); res.end(String(error))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.goto(origin + '/')
    await page.evaluate(async ({ origin, inputSize, preScale }) => {
      const worker = new Worker(new URL('/worker.js', origin), { type: 'module' })
      const pending = new Map()
      let seq = 0
      const ready = new Promise((resolve, reject) => {
        worker.onmessage = event => {
          const msg = event.data
          if (msg.type === 'ready') resolve()
          else if (msg.type === 'result' || msg.type === 'error') {
            const finish = pending.get(msg.seq)
            if (finish) { pending.delete(msg.seq); finish(msg) }
          }
        }
        worker.onerror = error => reject(new Error(error.message || 'worker error'))
        worker.postMessage({ type: 'init', assetBase: origin, numThreads: 1 })
      })
      await ready
      window.__detect = async index => {
        const img = new Image()
        img.src = origin + '/img/' + index
        await img.decode()
        let source = img
        const w = img.naturalWidth
        const h = img.naturalHeight
        const scale = Math.min(1, preScale / Math.max(w, h))
        const retained = document.createElement('canvas')
        retained.width = Math.max(1, Math.round(w * scale))
        retained.height = Math.max(1, Math.round(h * scale))
        retained.getContext('2d').drawImage(img, 0, 0, retained.width, retained.height)
        source = retained
        const input = document.createElement('canvas')
        input.width = inputSize
        input.height = inputSize
        input.getContext('2d').drawImage(source, 0, 0, inputSize, inputSize)
        const bitmap = await createImageBitmap(input)
        const mySeq = ++seq
        const result = await new Promise(resolve => {
          pending.set(mySeq, resolve)
          worker.postMessage({ type: 'detect', bitmap, seq: mySeq }, [bitmap])
        })
        return { width: w, height: h, result }
      }
    }, { origin, inputSize: DETECTOR_INPUT_SIZE, preScale: RETAINED_FRAME_MAX_EDGE })

    const out = []
    const total = images.length
    for (let i = 0; i < total; i += 1) {
      const detection = await page.evaluate(index => window.__detect(index), i)
      out.push({ path: images[i], ...detection })
      if ((i + 1) % 50 === 0 || i + 1 === total) {
        process.stderr.write(`  detected ${i + 1}/${total}\r`)
      }
    }
    process.stderr.write('\n')
    return out
  } finally {
    await browser.close()
    server.close()
  }
}

// ── Production gate decision (before vs after) ─────────────────────────────
function admission(corners, sharpness, minSharpness) {
  const verdict = classifyDetection({ corners, sharpness, minSharpness })
  const area = quadArea(corners)
  const usable = verdict.usable && area != null && area >= MIN_CARD_AREA
  const edgeOk = minEdgeMargin(corners) >= CAPTURE_EDGE_MIN
  if (!usable || !edgeOk) return { accepted: false, verdict, area, edgeOk }
  // Same protocol the page runs on the frozen frame: the detected quad agrees
  // with itself and is not partial.
  const run = {
    generation: 'eval',
    session: 'eval',
    frameId: 'f',
    acquisitionFrameId: 'f',
    intendedCorners: corners,
    stableCandidate: true,
    startedAt: 0,
  }
  const settled = settleVerification({
    run,
    result: { usable: true, corners, verifiedQuads: [corners] },
    now: 1,
    currentGeneration: 'eval',
    currentSession: 'eval',
  })
  return { accepted: settled.stage, verdict, area, edgeOk }
}

function summarize(title, items, detections, extra = {}) {
  const rows = items.map((item, i) => {
    const detection = detections[i]
    const sharpness = detection.result.sharpness
    const corners = detection.result.corners
    const before = admission(corners, sharpness, OLD_MIN_SHARPNESS)
    const after = admission(corners, sharpness, MIN_SHARPNESS)
    const workerVerdict = classifyDetection({ corners, sharpness })
    if (workerVerdict.usable !== detection.result.usable) {
      throw new Error(`production gate mismatch on ${item.name}: worker said ${detection.result.usable}`)
    }
    return { item: { ...item, ...extra }, detection, sharpness, before, after }
  })
  const labels = ['card', 'cardless', 'unlinked']
  console.log(`\n== ${title} (n=${rows.length}) ==`)
  for (const label of labels) {
    const group = rows.filter(row => row.item.label === label)
    if (!group.length) continue
    const before = group.filter(row => row.before.accepted).length
    const after = group.filter(row => row.after.accepted).length
    console.log(`  ${label.padEnd(9)} n=${String(group.length).padStart(4)}  before(0.02)=${String(before).padStart(4)}  after(${MIN_SHARPNESS})=${String(after).padStart(4)}`)
  }
  const newlyRejectedCards = rows.filter(row => row.item.label === 'card' && row.before.accepted && !row.after.accepted)
  const newlyAccepted = rows.filter(row => !row.before.accepted && row.after.accepted)
  const stillCardless = rows.filter(row => row.item.label === 'cardless' && row.after.accepted)
  const changed = rows.filter(row => row.before.accepted !== row.after.accepted)
  console.log(`  changed decisions: ${changed.length}`)
  for (const row of changed) {
    console.log(`    ${row.before.accepted ? 'ACCEPTED->REJECTED' : 'REJECTED->ACCEPTED'}  ${row.item.label.padEnd(9)} sharp=${row.sharpness.toFixed(4)} area=${row.before.area.toFixed(3)}  ${row.item.name}`)
  }
  console.log(`  card captures newly rejected: ${newlyRejectedCards.length}`)
  for (const row of newlyRejectedCards) {
    console.log(`    sharp=${row.sharpness.toFixed(4)} area=${row.before.area.toFixed(3)}  ${row.item.name}`)
  }
  console.log(`  card-less captures still accepted after fix: ${stillCardless.length}`)
  for (const row of stillCardless) {
    console.log(`    sharp=${row.sharpness.toFixed(4)} area=${row.before.area.toFixed(3)}  ${row.item.name}`)
  }
  if (newlyAccepted.length) console.log(`  newly accepted: ${newlyAccepted.length}`)
  return rows
}

const witnessDetections = await detectAll(witnesses.map(item => item.path))
summarize('witness full frames (the frames the detector gates on)', witnesses, witnessDetections)

const uploadItems = [...uploads].map(([stem, meta]) => ({ ...meta, stem }))
const uploadDetections = await detectAll(uploadItems.map(item => item.path))
summarize('stored capture crops', uploadItems, uploadDetections)

console.log(`\nGate: sharpness >= ${MIN_SHARPNESS} (was ${OLD_MIN_SHARPNESS}), area >= ${MIN_CARD_AREA}, edge >= ${CAPTURE_EDGE_MIN}.`)
console.log(`Root: ${relative(process.cwd(), dataDir) || dataDir}`)
