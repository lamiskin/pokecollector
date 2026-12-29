// Guards Live scan's setup answers (src/utils/liveScanSetup.js) and how the
// scanner, the Live scan page and the capture page use them.
// Run with: node scripts/check-live-scan-setup.mjs
import { readFileSync } from 'node:fs'
import {
  DEFAULT_DUPLICATE_LEVEL,
  DEFAULT_LIVE_SCAN_LANGUAGE,
  DUPLICATE_LEVELS,
  LIVE_SCAN_SETUP_KEY,
  duplicateLevelIsLoose,
  identityAllowedFor,
  initialSheetValues,
  isDefaultLiveScanSetup,
  normalizeLiveScanSetup,
  normalizeOwnedSetup,
  readLiveScanSetup,
  scanDefaultsForSession,
  syncLiveScanSetup,
  writeLiveScanSetup,
} from '../src/utils/liveScanSetup.js'
import {
  AUTO_SEND_AFTER_MS,
  AUTO_SEND_BATCH,
  DETECTOR_MODEL,
  TRAY_KEEP_SENT,
  autoSendDelay,
  buildCaptureGeometry,
  frameBlock,
  latestSentItem,
  sentOverflow,
} from '../src/utils/captureTray.js'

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

// The owned cue, off: no level chosen.
const OFF = { levels: [], scope: 'collection', binderIds: [] }
// The set-aside rules, off: no value and no artists.
const SET_ASIDE_OFF = { minValue: null, artists: [] }
const DUPLICATES = DEFAULT_DUPLICATE_LEVEL

// ── remembered answers ───────────────────────────────────────────────────
{
  equal('nothing remembered: no destination, English', normalizeLiveScanSetup(null), { binderId: '', lang: 'en', owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES })
  equal('a numeric destination is kept as a string', normalizeLiveScanSetup({ binderId: 12, lang: 'ja' }), { binderId: '12', lang: 'ja', owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES })
  equal('junk is dropped', normalizeLiveScanSetup({ binderId: 'x; drop', lang: 'klingon' }), { binderId: '', lang: DEFAULT_LIVE_SCAN_LANGUAGE, owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES })
  const store = new Map()
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  writeLiveScanSetup({ binderId: '7', lang: 'mixed' }, storage)
  equal('answers are read back', readLiveScanSetup(storage), { binderId: '7', lang: 'mixed', owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES })
  check('under the Live scan key', store.has(LIVE_SCAN_SETUP_KEY))
  equal('a throwing storage means the defaults', readLiveScanSetup({ getItem: () => { throw new Error('x') } }), { binderId: '', lang: 'en', owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES })
  equal('the duplicate level defaults to exact and keeps each value',
    [undefined, 'junk', ...DUPLICATE_LEVELS].map(value => normalizeLiveScanSetup({ duplicates: value }).duplicates),
    [DUPLICATES, DUPLICATES, ...DUPLICATE_LEVELS])
  equal('the duplicate level round-trips through storage',
    (() => {
      const local = new Map()
      const localStore = { getItem: k => local.get(k) ?? null, setItem: (k, v) => local.set(k, v) }
      writeLiveScanSetup({ duplicates: 'species' }, localStore)
      return [readLiveScanSetup(localStore).duplicates, JSON.parse(local.get(LIVE_SCAN_SETUP_KEY)).duplicates]
    })(),
    ['species', 'species'])
  equal('only reprint and species choose mapped cards',
    ['off', 'exact', 'reprint', 'species', 'junk'].map(duplicateLevelIsLoose),
    [false, false, true, true, false])
}

// ── the owned cue's remembered settings ─────────────────────────────────
{
  equal('levels keep a fixed order and drop junk',
    normalizeOwnedSetup({ levels: ['species', 'nope', 'exact', 'exact'], scope: 'lists', binderIds: [7, '3', 'x', 7] }),
    { levels: ['exact', 'species'], scope: 'lists', binderIds: ['7', '3'] })
  equal('an unknown scope means the whole collection', normalizeOwnedSetup({ scope: 'friends' }).scope, 'collection')
  equal('the set-aside rules round-trip through storage',
    (() => {
      const store = new Map()
      const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
      writeLiveScanSetup({ setAside: { minValue: 20, artists: ['Mitsuhiro Arita', ' MITSUHIRO arita '] } }, storage)
      return readLiveScanSetup(storage).setAside
    })(),
    { minValue: 20, artists: ['Mitsuhiro Arita'] })
  equal('set-aside defaults to off, and junk rules are dropped',
    normalizeLiveScanSetup({ setAside: { minValue: 'lots', artists: 'Arita' } }).setAside, SET_ASIDE_OFF)
  equal('the sheet starts with the remembered set-aside rules',
    initialSheetValues({ setup: { setAside: { minValue: 15, artists: ['Ken Sugimori'] } } }).setAside,
    { minValue: 15, artists: ['Ken Sugimori'] })
  equal('... and the remembered duplicate level',
    initialSheetValues({ setup: { duplicates: 'reprint' } }).duplicates, 'reprint')
  equal('lists that no longer exist leave the scope',
    initialSheetValues({ setup: { owned: { levels: ['exact'], scope: 'lists', binderIds: ['3', '9'] } }, binderIds: [3, 7] }).owned,
    { levels: ['exact'], scope: 'lists', binderIds: ['3'] })
}

// ── the sheet's starting values ──────────────────────────────────────────
{
  const start = initialSheetValues({
    setup: { binderId: '7', lang: 'ja' },
    scanDefaults: { condition: 'LP', variant: 'Holo', lang: 'en' },
    binderIds: [3, 7],
  })
  equal('the last session and the review page defaults', start, { binderId: '7', lang: 'ja', owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES, condition: 'LP', variant: 'Holo' })
  equal('a destination that no longer exists starts as none',
    initialSheetValues({ setup: { binderId: '9' }, binderIds: [3, 7] }).binderId, '')
  equal('while the lists are loading the remembered one is kept',
    initialSheetValues({ setup: { binderId: '9' }, binderIds: null }).binderId, '9')
  equal('unset defaults start as mixed', initialSheetValues({ scanDefaults: {} }), { binderId: '', lang: 'en', owned: OFF, setAside: SET_ASIDE_OFF, duplicates: DUPLICATES, condition: '', variant: '' })
}

// ── what Start writes to the review page's defaults ─────────────────────
{
  const current = { revision: 4, condition: 'NM', variant: 'Normal', printingDetails: ['Stamped'], lang: 'ja' }
  equal('finish, condition and language are set; printing details kept; revision left to the writer',
    scanDefaultsForSession(current, { condition: 'LP', variant: 'Reverse Holo', lang: 'en' }),
    { condition: 'LP', variant: 'Reverse Holo', printingDetails: ['Stamped'], lang: 'en' })
  equal('mixed answers remove the defaults, leaving the cards to review',
    scanDefaultsForSession(current, { condition: '', variant: '', lang: 'mixed' }),
    { printingDetails: ['Stamped'] })
  equal('unknown values are not invented', scanDefaultsForSession({}, { condition: 'Great', variant: 'Shiny' }), { lang: 'en' })
}

// ── identity only for languages its catalogue knows ──────────────────────
// The server says which languages it can name (synced languages with a
// CollectorVision catalogue): English and Japanese on Dev since 2026-12-03.
check('English cards are named where English can be', identityAllowedFor('en', ['en']))
check('Japanese cards are named where the Japanese catalogue is loaded', identityAllowedFor('ja', ['en', 'ja']))
check('... and never by the English one', !identityAllowedFor('ja', ['en']))
check('a mixed session is named when any catalogue is there', identityAllowedFor('mixed', ['ja']))
check('nothing is named without a catalogue', !identityAllowedFor('mixed', []) && !identityAllowedFor('en'))

// ── the labelled corpus: where the card sits in the full frame ──────────
{
  const quad = [[0.2, 0.1], [0.6, 0.1], [0.6, 0.9], [0.2, 0.9]]
  const rect = { x: 300.4, y: 40, width: 1400, height: 1000 }
  equal('the frame block keeps the frame, the crop\'s place and the card\'s corners',
    frameBlock(quad, rect, { width: 1920, height: 1080 }),
    { width: 1920, height: 1080, cropRect: { x: 300, y: 40, width: 1400, height: 1000 }, quad })
  equal('a card past the frame edge has no frame block', frameBlock([[-0.1, 0], [1, 0], [1, 1], [0, 1]], rect, { width: 10, height: 10 }), null)
  const geometry = buildCaptureGeometry({
    quad, cropRect: { x: 300, y: 40, width: 1400, height: 1000 }, frame: { width: 1920, height: 1080 },
    encodedWidth: 1400, encodedHeight: 1000, source: 'same-frame-track', capture: { trigger: 'auto' },
  })
  check('the geometry sent with a photo carries both', geometry.frame?.width === 1920 && geometry.capture?.trigger === 'auto')
  const plain = buildCaptureGeometry({
    quad, cropRect: { x: 300, y: 40, width: 1400, height: 1000 }, frame: { width: 1920, height: 1080 },
    encodedWidth: 1400, encodedHeight: 1000, source: 'same-frame-track', capture: null, keepFrameBlock: false,
  })
  check('without Debug Mode it carries neither, and still has its quad',
    plain && !('frame' in plain) && !('capture' in plain) && plain.quad.length === 4)
}

// ── sending as it goes ───────────────────────────────────────────────────
{
  const waiting = (n, at = 1000) => Array.from({ length: n }, (_, i) => ({ id: i, sequence: i, scanStatus: 'idle', stagedAt: at }))
  equal('nothing waiting, nothing to send', autoSendDelay([{ scanStatus: 'done' }, { scanStatus: 'uploading' }], 5000), null)
  equal('a capture goes up once it is old enough to be past Undo', autoSendDelay(waiting(1, 1000), 1000), AUTO_SEND_AFTER_MS)
  equal('... counting from the oldest waiting', autoSendDelay(waiting(2, 1000), 1000 + AUTO_SEND_AFTER_MS + 50), 0)
  equal('... or straight away once several wait', autoSendDelay(waiting(AUTO_SEND_BATCH, 1000), 1000), 0)
  equal('a failed send waits for the collector', autoSendDelay([{ scanStatus: 'error', stagedAt: 0 }], 99999), null)
  const sent = Array.from({ length: TRAY_KEEP_SENT + 2 }, (_, i) => ({ id: i, sequence: i, scanStatus: 'done', scanJobId: 7 }))
  equal('the tray keeps only the newest sent captures', sentOverflow([...sent].reverse()).map(item => item.id), [0, 1])
  equal('the latest sent capture is the one Undo takes back', latestSentItem(sent)?.id, TRAY_KEEP_SENT + 1)
}

// ── wiring ───────────────────────────────────────────────────────────────
{
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const app = read('../src/App.jsx')
  const scanner = read('../src/components/UnifiedCardScanner.jsx')
  const livePage = read('../src/pages/LiveScan.jsx')
  const capture = read('../src/pages/LiveScanCapture.jsx')
  const en = JSON.parse(read('../src/i18n/locales/en.json'))
  check('Live scan has its own route', app.includes('<Route path="scan/live" element={lazyRoute(<LiveScan />)} />'))
  check('the scanner offers it only where the instance enables it',
    scanner.includes('{liveScan.available && webcamSupported && (') && scanner.includes("navigate('/scan/live')"))
  check('... on the scanner\'s first screen too, not only under Take photos',
    scanner.includes("{mode === 'staging' && liveScan.available && webcamSupported && ("))
  check('the page writes the answers as the review defaults',
    livePage.includes('writeScanDefaults(scanDefaultsForSession(readScanDefaults(), values))'))
  check('the page runs the capture implementation', livePage.includes('<LiveScanCapture'))
  check('identity needs a catalogue for the session language',
    livePage.includes('identityAllowed: identityAllowedFor(session.lang, status.identityLanguages)'))
  check('each identification asks for the session language and, for loose duplicates, mapped cards',
    capture.includes('identifyLiveScanCrop(blob, {')
      && capture.includes('lang: liveSessionRef.current?.lang,')
      && capture.includes('cards: duplicateLevelIsLoose(liveSessionRef.current?.duplicates),'))
  check('the batch is filed into the destination',
    (capture.match(/liveSessionRef\.current\?\.binderId \?\? null/g) || []).length === 1)
  check('sending ends the sitting in review (the queue when several batches went up)',
    capture.includes("navigate(sittingJobsRef.current.length > 1 ? '/scans' : `/scans/${job.id}`)"))
  check('a tray full of unsent captures means sending is failing: capture waits',
    capture.includes('const trayBlocked = () => trayUnsentCount() >= TRAY_CAPACITY\n'))
  check('... and offers to try sending again, failed ones included',
    capture.includes('onClick={() => scanAllPending({ auto: true, retryFailed: true })}')
      && capture.includes("&& !(auto && !retryFailed && item.scanStatus === 'error')"))
  check('... no separate keep-going path', !/keepGoing|sittingUploadRef|sendAndKeepGoing/.test(capture))
  const dock = read('../src/components/CaptureDock.jsx')
  const sheet = read('../src/components/TrayItemSheet.jsx')
  check('each capture asks the server for its corrected crop, after the capture animation',
    capture.includes('staged.forEach(item => serverPreviewRef.current?.(item))')
      && capture.includes('}, SERVER_PREVIEW_DELAY_MS)'))
  check('... a restored tray too', capture.includes('additions.forEach(item => serverPreviewRef.current?.(item))'))
  check('... one at a time, from a smaller copy', capture.includes('serverPreviewChainRef.current = serverPreviewChainRef.current.then(')
    && capture.includes('downscaleImageFile(item.file, SERVER_PREVIEW_EDGE)'))
  check('the photo stands in blurred until it arrives, and un-blurs if none comes',
    dock.includes("item.previewPending && item.previewSource !== 'cv' ? 'blur(3px)")
      && capture.includes('{ ...entry, previewPending: false }'))
  check('no CV label on the tray or in the sheet', !dock.includes('>\n          CV\n') && !sheet.includes('>CV</span>') && !capture.includes('>\n              CV\n'))
  check('the tray can be cleared, after asking', capture.includes('onClick={clearTray}') && capture.includes("title: t('liveScan.clearTrayTitle')"))
  check('... which also forgets the last few cards', capture.includes('identityShadowRef.current?.reset()\n    publishIdentityStatus()'))
  check('with Debug Mode on, each batch sends its captures\' full frames (the scan corpus files them)',
    capture.includes('const framesSent = debugCaptureRef.current ? sendWitnesses() : null'))
  check('Debug Mode is the admin setting', capture.includes("const debugCapture = settings?.debug_mode === 'true'"))
  check('... and gates the capture context and the frame block',
    capture.includes('if (!debugCaptureRef.current) return null') && capture.includes('keepFrameBlock: debugCaptureRef.current,'))
  check('the capture records the browser\'s detector and identity rule',
    capture.includes('versions: { detector: DETECTOR_MODEL, identityRule: IDENTITY_RULE },'))
  check('... and the detector name is the model the worker loads',
    read('../src/workers/cardDetector.worker.js').includes(`const MODEL_URL = '/detector/${DETECTOR_MODEL}.onnx'`))
  check('the sitting is one job: the first send creates it, later ones append',
    capture.includes('job = await appendScanJobItems(sessionJobRef.current, files, options)')
      && capture.includes('sessionJobRef.current = job.id'))
  check('... sent captures stay in the tray, marked, and can be taken back',
    capture.includes('scanItemId: itemIds[index] ?? null,') && capture.includes('await withdrawScanJobItem(item.scanJobId, itemId)'))
  check('... Undo last takes back the last sent capture', capture.includes('if (sent) void withdrawSentRef.current?.(sent)'))
  check('... sending pauses while a capture is open in the sheet', capture.includes('if (inspectedId != null || !online) return undefined'))
  check('offline, nothing is sent, the page says so, and back online it all goes up',
    capture.includes("window.addEventListener('offline', down)")
      && capture.includes('void scanAllPendingRef.current?.({ auto: true, retryFailed: true })')
      && capture.includes("{t('liveScan.offline')}"))
  check('... Finish & review waits for a send in flight', capture.includes('if (!auto) finishAfterSendRef.current = true'))
  check('finish and condition can change mid-sitting from the header',
    livePage.includes("onChange={event => changeQuick({ variant: event.target.value })}")
      && livePage.includes("onChange={event => changeQuick({ condition: event.target.value })}")
      && capture.includes('{liveSession?.controls || null}'))
  check('... each capture records the values in force when it was taken',
    capture.includes('captureDefaults: captureDefaultsNow(),') && capture.includes('captureDefaults: submission.captureDefaults,')
      && read('../src/utils/captureTrayStore.js').includes('captureDefaults:')
      && read('../src/api/client.js').includes("formData.append('capture_defaults'"))
  check('... and review stages each scan with them',
    read('../src/pages/ScanQueue.jsx').includes('recordItemSnapshot(next, item.id, defaultsForScanItem(scanDefaults, item.captureDefaults))'))
  check('Live scan captures automatically', capture.includes('const [autoCapture, setAutoCapture] = useState(true)'))
  check('live mode opens the camera itself, once', capture.includes('liveAutoStartRef.current = true'))
  check('each capture sends how it was taken', capture.includes('capture: captureContextFor({ auto }),')
    && capture.includes("trigger: auto ? 'auto' : 'manual'") && capture.includes("mode: 'live',"))
  check('... with the session\'s finish and condition', livePage.includes('finish: session.variant || null,'))
  check('every Live scan string exists in English', ['option', 'optionDescription', 'title', 'setupTitle', 'start', 'unavailable',
    'duplicatesLabel', 'duplicatesOff', 'duplicatesExact', 'duplicatesReprint', 'duplicatesSpecies', 'duplicatesHint',
    'setAsideReasonDuplicate', 'setAsideReasonReprint', 'setAsideReasonSpecies']
    .every(key => typeof en.liveScan?.[key] === 'string' && en.liveScan[key].length > 0))
}

// ── kept per user on the server (syncLiveScanSetup) ──────────────────────
{
  const memory = (initial = {}) => {
    const data = { ...initial }
    return { getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value } }
  }
  const RULES = { setAside: { minValue: 20, artists: ['Mitsuhiro Arita'] } }
  check('the default setup is recognised', isDefaultLiveScanSetup({}) && !isDefaultLiveScanSetup(RULES))

  // The server's copy wins, and is cached in this browser.
  const desktop = memory()
  const saved = []
  const fromServer = await syncLiveScanSetup({
    fetchSetup: async () => ({ setup: { lang: 'en', ...RULES } }),
    saveSetup: async setup => { saved.push(setup) },
    storage: desktop,
  })
  equal('the server copy is used', fromServer.setAside, { minValue: 20, artists: ['Mitsuhiro Arita'] })
  equal('... cached in this browser', readLiveScanSetup(desktop).setAside, fromServer.setAside)
  equal('... and nothing is uploaded', saved, [])

  // A phone's rules saved before the server kept them are uploaded once.
  const phone = memory()
  writeLiveScanSetup(RULES, phone)
  const uploaded = []
  const fromPhone = await syncLiveScanSetup({
    fetchSetup: async () => ({ setup: null }),
    saveSetup: async setup => { uploaded.push(setup) },
    storage: phone,
  })
  equal('a browser-only setup is kept', fromPhone.setAside, { minValue: 20, artists: ['Mitsuhiro Arita'] })
  equal('... and uploaded when the server has none', uploaded.map(setup => setup.setAside), [fromPhone.setAside])

  const untouched = []
  await syncLiveScanSetup({ fetchSetup: async () => ({ setup: null }), saveSetup: async setup => { untouched.push(setup) }, storage: memory() })
  equal('the default is never uploaded', untouched, [])

  const offline = await syncLiveScanSetup({
    fetchSetup: async () => { throw new Error('offline') },
    saveSetup: async () => { throw new Error('unreachable') },
    storage: phone,
  })
  equal('without the server, this browser\'s copy', offline.setAside, fromPhone.setAside)
  const failedUpload = await syncLiveScanSetup({
    fetchSetup: async () => ({ setup: null }),
    saveSetup: async () => { throw new Error('offline') },
    storage: phone,
  })
  equal('a failed upload still answers', failedUpload.setAside, fromPhone.setAside)

  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const livePage = read('../src/pages/LiveScan.jsx')
  check('Start saves the setup on the server', livePage.includes('saveLiveScanSetup(saved).catch(')
    && livePage.includes('queryClient.setQueryData(LIVE_SCAN_SETUP_QUERY_KEY, saved)'))
  check('Start carries the duplicate level through saving, the session and the capture',
    livePage.includes('duplicates: values.duplicates }') && livePage.includes('duplicates: saved.duplicates')
      && livePage.includes('duplicates: session.duplicates,'))
  check('the sheet offers the duplicate dropdown with its hint',
    read('../src/components/LiveScanSetup.jsx').includes("id=\"live-scan-set-aside-duplicates\"")
      && read('../src/components/LiveScanSetup.jsx').includes("t('liveScan.duplicatesHint')")
      && read('../src/components/LiveScanSetup.jsx').includes("'liveScan.duplicatesReprint'"))
  check('the sheet starts from the server copy', livePage.includes('setup: remembered.setup || readLiveScanSetup(),'))
  check('review uses the server copy', read('../src/pages/ScanQueue.jsx').includes('useLiveScanSetup(liveScan.available)'))
}

if (failures) {
  console.error(`${failures} live scan setup check(s) failed`)
  process.exit(1)
}
console.log(`live scan setup sanity check passed (${checks} checks)`)
