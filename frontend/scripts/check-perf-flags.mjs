// Guards how Live scan's capture runs on each device (src/utils/perfFlags.js):
// the winners of the interleaved A/B runs (2026-12-02), which are now fixed.
// Run with: node scripts/check-perf-flags.mjs
import { readFileSync } from 'node:fs'
import {
  DESKTOP_PERF,
  PHONE_PERF,
  cameraConstraints,
  devicePerf,
  frameGapStats,
  isPhoneLike,
} from '../src/utils/perfFlags.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const equal = (name, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `${a} !== ${e}`)
}

const ANDROID = 'Mozilla/5.0 (Android 17; Mobile; rv:160.0) Gecko/160.0 Firefox/160.0'
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:160.0) Gecko/20100101 Firefox/160.0'

// ── per device ───────────────────────────────────────────────────────────
{
  equal('a phone runs all three', devicePerf({ userAgent: ANDROID }), ['cam5mp', 'encodeWorker', 'detFromRetained'])
  equal('a desktop keeps the camera at full size (5 MP shrank webcam cards to ~1,030 px)',
    devicePerf({ matchMedia: () => ({ matches: false }), userAgent: LINUX }), ['encodeWorker', 'detFromRetained'])
  check('the lists are frozen', Object.isFrozen(PHONE_PERF) && Object.isFrozen(DESKTOP_PERF))
  check('a fresh list each time', devicePerf() !== devicePerf())
  check('a touch-first screen is a phone', isPhoneLike({ matchMedia: q => ({ matches: q === '(pointer: coarse)' }) }))
  check('a desktop browser is not', !isPhoneLike({ matchMedia: () => ({ matches: false }), userAgent: LINUX }))
  check('an iPhone is a phone', isPhoneLike({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)' }))
  check('a throwing media query falls back to the browser name', isPhoneLike({ matchMedia: () => { throw new Error('x') }, userAgent: 'Android' }))
}

// ── camera constraints ───────────────────────────────────────────────────
{
  const phone = cameraConstraints({ maxWidth: 4000, maxHeight: 3000, phone: true })
  const pixels = phone.width.ideal * phone.height.ideal
  check('a 12 MP phone is asked for about 5 MP', pixels > 4.8e6 && pixels < 5.2e6, String(pixels))
  check('... keeping its 4:3 aspect', Math.abs(phone.width.ideal / phone.height.ideal - 4 / 3) < 0.01)
  check('... so a card still comes out above 1,400 px', 0.6 * phone.width.ideal > 1400, String(phone.width.ideal))
  equal('a phone camera already under 5 MP keeps its maximum',
    cameraConstraints({ maxWidth: 1920, maxHeight: 1080, phone: true }), { width: { ideal: 1920 }, height: { ideal: 1080 } })
  equal('a desktop camera keeps its maximum', cameraConstraints({ maxWidth: 4096, maxHeight: 2160 }),
    { width: { ideal: 4096 }, height: { ideal: 2160 } })
  check('no frame-rate request', !('frameRate' in cameraConstraints({ maxWidth: 4000, maxHeight: 3000, phone: true })))
}

// ── main-thread stalls ───────────────────────────────────────────────────
{
  const gaps = [...Array(95).fill(16.7), 40, 60, 80, 120, 300]
  const stats = frameGapStats(gaps)
  equal('the median gap is a smooth frame', stats.p50, 16.7)
  check('the 95th percentile and the worst stall are reported', stats.p95 >= 40 && stats.max === 300, JSON.stringify(stats))
  equal('stalls over 50 ms are counted', stats.over50, 4)
  equal('no frames means no reading', frameGapStats([]), null)
}

// ── the page uses them ───────────────────────────────────────────────────
{
  const page = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  check('the camera size follows the device', page.includes("cameraConstraints({ maxWidth, maxHeight, phone: perfFlagsRef.current.includes('cam5mp') })"))
  check('the page takes this device\'s settings, not saved ones', page.includes('perfFlagsRef.current = devicePerf({')
    && !page.includes('readPerfFlags') && !page.includes('localStorage.getItem(PERF'))
  check('the identity crop is always encoded in a worker first', !page.includes("includes('encodeWorker')")
    && page.includes('const worker = jpegWorker()'))
  check('the detector always reads the retained copy', !page.includes("includes('detFromRetained')")
    && page.includes('return { canvas: null, source: video, fromRetained: true'))
  check('every diagnostics sample carries the perf readings', page.includes('perf: takePerfSample(),'))
  check('the detector grant is recorded', page.includes("recordDiagEvent('detector-ready', detectorGrantRef.current)"))
}

if (failures) {
  console.error(`${failures} perf check(s) failed`)
  process.exit(1)
}
console.log(`capture perf sanity check passed (${checks} checks)`)
