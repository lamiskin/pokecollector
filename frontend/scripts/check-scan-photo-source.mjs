// Checks for the scan-review photo source rule and the comparison's view state.
//
// The review page shows the rectified CollectorVision crop by default, with the
// raw upload one toggle away, and this helper is the only thing that decides
// that — so a failure here means review silently started showing the wrong
// picture, or a label that claims a processed crop is the collector's photo.
import {
  SCAN_PANEL_BOTH,
  SCAN_PANEL_CARD,
  SCAN_PANEL_PHOTO,
  SCAN_PHOTO_COLLECTORVISION,
  SCAN_PHOTO_DOWNLOAD_LABEL_KEYS,
  SCAN_PHOTO_EDGE_CLEAR,
  SCAN_PHOTO_EDGE_FLUSH,
  SCAN_PHOTO_EDGE_UNKNOWN,
  SCAN_PHOTO_PHONE,
  SCAN_PHOTO_VIEW_CROP,
  SCAN_PHOTO_VIEW_ORIGINAL,
  cropCutOffFromHeaders,
  cropEdgeIsMeasured,
  cropSourceFromHeader,
  cropSourceFromHeaders,
  cycleScanPhotoPanel,
  initialScanPhotoDisplay,
  resolveScanPhotoDisplay,
  rotateScanPhotoDisplay,
  scanPhotoDownloadName,
  scanPhotoShownView,
  toggleScanPhotoDisplay,
} from '../src/utils/scanPhotoSource.js'

let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const equal = (name, actual, expected) => {
  check(name, actual === expected, `${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}

equal('the two source values are distinct', SCAN_PHOTO_COLLECTORVISION === SCAN_PHOTO_PHONE, false)

// ── Only a CollectorVision header replaces the upload ─────────────────────
equal('an exact collectorvision header wins', cropSourceFromHeader('collectorvision'), SCAN_PHOTO_COLLECTORVISION)
equal('header matching is case-insensitive', cropSourceFromHeader('CollectorVision'), SCAN_PHOTO_COLLECTORVISION)
equal('surrounding whitespace is ignored', cropSourceFromHeader(' collectorvision '), SCAN_PHOTO_COLLECTORVISION)

// ── Every fallback stays the raw uploaded photo ───────────────────────────
equal('the server phone fallback stays the upload', cropSourceFromHeader('phone'), SCAN_PHOTO_PHONE)
equal('a missing header stays the upload', cropSourceFromHeader(undefined), SCAN_PHOTO_PHONE)
equal('a null header stays the upload', cropSourceFromHeader(null), SCAN_PHOTO_PHONE)
equal('an empty header stays the upload', cropSourceFromHeader(''), SCAN_PHOTO_PHONE)
equal('an unknown value stays the upload', cropSourceFromHeader('cv'), SCAN_PHOTO_PHONE)
equal('a near-miss value stays the upload', cropSourceFromHeader('collectorvision-phone'), SCAN_PHOTO_PHONE)
equal('a phone header cannot be mistaken for a crop', cropSourceFromHeader('phone') === SCAN_PHOTO_COLLECTORVISION, false)

// ── A clear CollectorVision crop wins, whatever its score ────────────────
// The score gate was dropped: the collector compares set and collector numbers
// while zoomed, and an upright crop is what makes that possible even for a card
// CollectorVision could not name confidently (a Landorus stayed at 0.50 and
// upside down). The label and the original toggle are the mitigation.
equal('a low-scoring crop is still shown', cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', identified: '1', score: '0.30' }), SCAN_PHOTO_COLLECTORVISION)
equal('an unidentified crop is still shown', cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', identified: '0', score: '0.4640' }), SCAN_PHOTO_COLLECTORVISION)
equal('a crop with no score at all is still shown', cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear' }), SCAN_PHOTO_COLLECTORVISION)
equal('a confident crop is shown', cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', identified: '1', score: '0.75' }), SCAN_PHOTO_COLLECTORVISION)
equal('the source is matched case-insensitively', cropSourceFromHeaders({ source: 'CollectorVision', edge: 'clear', identified: '1', score: '0.9' }), SCAN_PHOTO_COLLECTORVISION)
equal('an upper-case clear edge is accepted', cropSourceFromHeaders({ source: 'collectorvision', edge: 'CLEAR', identified: '1', score: '0.9' }), SCAN_PHOTO_COLLECTORVISION)
equal('edge whitespace is ignored', cropSourceFromHeaders({ source: 'collectorvision', edge: ' clear ', identified: '1', score: '0.9' }), SCAN_PHOTO_COLLECTORVISION)

// ── A flush edge is still a complete card unless cut off ────────────────
// A card 1.5% from the photo's edge reported `flush` and review fell back to
// the raw upload even though the card was whole. Only the stricter cut-off
// verdict (`X-Crop-Cut-Off: 1`) sends review back to the upload now.
equal('a flush edge shows the crop', cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '0', identified: '1', score: '0.75' }), SCAN_PHOTO_COLLECTORVISION)
equal('a flush edge shows the crop even with a high score', cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '0', identified: '1', score: '0.99' }), SCAN_PHOTO_COLLECTORVISION)
equal('a flush edge shows the crop with a low score too', cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '0', identified: '1', score: '0.30' }), SCAN_PHOTO_COLLECTORVISION)
equal('a flush edge with no cut-off header shows the crop', cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', identified: '1', score: '0.99' }), SCAN_PHOTO_COLLECTORVISION)
equal('a clean edge shows the crop', cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', cutOff: '0' }), SCAN_PHOTO_COLLECTORVISION)

// ── A cut card still keeps the raw upload ───────────────────────────────
// The observed defect: the crop's bottom edge was card content, so the
// collector saw a cut card. `X-Crop-Cut-Off: 1` must reject the crop no
// matter how sure the identification is, or what `flush`/`clear` says.
equal('a cut-off crop is rejected', cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', cutOff: '1', identified: '1', score: '0.75' }), SCAN_PHOTO_PHONE)
equal('a cut-off crop is rejected even with a high score', cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '1', identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('a cut-off crop is rejected with a low score too', cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '1', identified: '1', score: '0.30' }), SCAN_PHOTO_PHONE)
equal('a missing edge is rejected', cropSourceFromHeaders({ source: 'collectorvision', identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('an empty edge is rejected', cropSourceFromHeaders({ source: 'collectorvision', edge: '', identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('an unknown edge value is rejected', cropSourceFromHeaders({ source: 'collectorvision', edge: 'touching', identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
// `unknown` is the server saying it had no quad to measure, so clearance and
// cut-off were not verified. It is not a weaker `clear`: the crop must not be
// shown even when a cut-off header is absent or zero.
equal('an unknown edge constant is distinct from flush', SCAN_PHOTO_EDGE_UNKNOWN === SCAN_PHOTO_EDGE_FLUSH, false)
equal('an unknown edge keeps the upload', cropSourceFromHeaders({ source: 'collectorvision', edge: 'unknown', identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('an unknown edge keeps the upload even with cut-off zero', cropSourceFromHeaders({ source: 'collectorvision', edge: 'unknown', cutOff: '0' }), SCAN_PHOTO_PHONE)
equal('an unknown edge is rejected even with no identification', cropSourceFromHeaders({ source: 'collectorvision', edge: 'unknown', identified: '0', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('an upper-case unknown edge keeps the upload', cropSourceFromHeaders({ source: 'collectorvision', edge: 'UNKNOWN' }), SCAN_PHOTO_PHONE)
equal('only a measured edge passes, not unknown', cropEdgeIsMeasured(SCAN_PHOTO_EDGE_UNKNOWN), false)
equal('a null edge is rejected', cropSourceFromHeaders({ source: 'collectorvision', edge: null, identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('the exact clear value is a measured edge', cropEdgeIsMeasured('clear'), true)
equal('the exact flush value is a measured edge', cropEdgeIsMeasured('flush'), true)
equal('a near-miss edge value fails the edge check', cropEdgeIsMeasured('clear-ish'), false)
equal('a missing edge fails the edge check', cropEdgeIsMeasured(undefined), false)
equal('an unknown edge fails the edge check', cropEdgeIsMeasured('unknown'), false)

// ── A non-CollectorVision source falls back regardless of score ──────────
equal('a phone source is rejected regardless of score', cropSourceFromHeaders({ source: 'phone', edge: 'clear', identified: '1', score: '0.99' }), SCAN_PHOTO_PHONE)
equal('a missing source is rejected regardless of score', cropSourceFromHeaders({ edge: 'clear', identified: '1', score: '0.30' }), SCAN_PHOTO_PHONE)
equal('a null source is rejected', cropSourceFromHeaders({ source: null, edge: 'clear' }), SCAN_PHOTO_PHONE)
equal('no headers at all stay the upload', cropSourceFromHeaders(), SCAN_PHOTO_PHONE)
equal('no arguments stay the upload', cropSourceFromHeaders(undefined), SCAN_PHOTO_PHONE)

// ── The comparison's display state ───────────────────────────────────────
const itemA = 'job:1'
const itemB = 'job:2'
const fresh = initialScanPhotoDisplay(itemA)

const first = resolveScanPhotoDisplay(itemA, fresh, { hasCrop: true })
equal('a crop is shown by default', first.view, SCAN_PHOTO_VIEW_CROP)
equal('a shown crop is labelled as processed', first.labelKey, 'scanner.processedCrop')
equal('a crop can be toggled', first.canToggle, true)
equal('a fresh item is upright', first.rotation, 0)

const original = toggleScanPhotoDisplay(itemA, fresh)
const onOriginal = resolveScanPhotoDisplay(itemA, original, { hasCrop: true })
equal('toggling shows the original', onOriginal.view, SCAN_PHOTO_VIEW_ORIGINAL)
equal('the original keeps the raw-photo label', onOriginal.labelKey, 'scanner.yourPhoto')

const rotated = rotateScanPhotoDisplay(itemA, original)
equal('rotation is 180 degrees', resolveScanPhotoDisplay(itemA, rotated, { hasCrop: true }).rotation, 180)
const rotatedBack = toggleScanPhotoDisplay(itemA, rotated)
equal('rotation persists across a toggle', resolveScanPhotoDisplay(itemA, rotatedBack, { hasCrop: true }).rotation, 180)
equal('the toggle returns to the crop', resolveScanPhotoDisplay(itemA, rotatedBack, { hasCrop: true }).view, SCAN_PHOTO_VIEW_CROP)
equal('a second rotation returns to upright', rotateScanPhotoDisplay(itemA, rotatedBack).rotation, 0)

// A new item starts clean even though the component stays mounted and the
// previous item's state object is what the handlers still hold.
const nextItem = resolveScanPhotoDisplay(itemB, rotatedBack, { hasCrop: true })
equal('a new item resets to its crop', nextItem.view, SCAN_PHOTO_VIEW_CROP)
equal('a new item resets rotation', nextItem.rotation, 0)
equal('a new item is keyed to itself', nextItem.itemKey, itemB)
const staleToggle = toggleScanPhotoDisplay(itemB, rotatedBack)
equal('a stale toggle applies to the new item', staleToggle.view, SCAN_PHOTO_VIEW_ORIGINAL)
equal('a stale toggle carries no rotation', staleToggle.rotation, 0)

// No crop to show: the upload is the only picture and the toggle is inert.
const solo = resolveScanPhotoDisplay(itemA, fresh, { hasCrop: false })
equal('without a crop the upload is shown', solo.view, SCAN_PHOTO_VIEW_ORIGINAL)
equal('without a crop the upload is labelled as your photo', solo.labelKey, 'scanner.yourPhoto')
equal('without a crop the toggle is disabled', solo.canToggle, false)

// ── Single-panel inspection ──────────────────────────────────────────────
// Both pictures at one height is what makes the comparison readable, but a
// wide photo can leave the card too narrow for its number on a phone. These
// pin the toggle that gives one picture the full width.
const both = resolveScanPhotoDisplay(itemA, fresh, { hasCrop: true, hasPhoto: true, hasCard: true })
equal('a fresh comparison shows both panels', both.panel, SCAN_PANEL_BOTH)

const photoOnly = cycleScanPhotoPanel(itemA, both, { hasPhoto: true, hasCard: true })
equal('the first cycle shows the photo alone', photoOnly.panel, SCAN_PANEL_PHOTO)
const cardOnly = cycleScanPhotoPanel(itemA, photoOnly, { hasPhoto: true, hasCard: true })
equal('the second cycle shows the card alone', cardOnly.panel, SCAN_PANEL_CARD)
const backToBoth = cycleScanPhotoPanel(itemA, cardOnly, { hasPhoto: true, hasCard: true })
equal('the third cycle returns to both', backToBoth.panel, SCAN_PANEL_BOTH)
// A panel that is not on screen would otherwise be an empty inspection.
const photoSkipped = cycleScanPhotoPanel(itemA, both, { hasPhoto: false, hasCard: true })
equal('a missing photo is skipped', photoSkipped.panel, SCAN_PANEL_CARD)
const cardSkipped = cycleScanPhotoPanel(itemA, both, { hasPhoto: true, hasCard: false })
equal('a missing card is skipped', cardSkipped.panel, SCAN_PANEL_PHOTO)
// A single-panel inspection left over from a fuller item must not hide the
// only picture the next one has.
equal('a card-only inspection is dropped when the next item has no card',
  resolveScanPhotoDisplay(itemB, cardOnly, { hasCrop: true, hasPhoto: true, hasCard: false }).panel,
  SCAN_PANEL_BOTH)
equal('a photo-only inspection is dropped when the next item has no photo',
  resolveScanPhotoDisplay(itemB, photoOnly, { hasCrop: false, hasPhoto: false, hasCard: true }).panel,
  SCAN_PANEL_BOTH)
// The inspection is display state like rotation, so it also resets per item.
equal('a new item starts with both panels', resolveScanPhotoDisplay(itemB, cardOnly, { hasCrop: true }).panel, SCAN_PANEL_BOTH)

// ── The search download names its source ─────────────────────────────────
equal('the processed crop downloads as a crop', scanPhotoDownloadName(2, SCAN_PHOTO_VIEW_CROP), 'photo-3-crop')
equal('the upload downloads as the original', scanPhotoDownloadName(0, SCAN_PHOTO_VIEW_ORIGINAL), 'photo-1-original')
equal('an unknown view is treated as the original', scanPhotoDownloadName(0, 'anything'), 'photo-1-original')
equal('a CollectorVision photo downloads as the crop', scanPhotoShownView(SCAN_PHOTO_COLLECTORVISION), SCAN_PHOTO_VIEW_CROP)
equal('an upload downloads as the original', scanPhotoShownView(SCAN_PHOTO_PHONE), SCAN_PHOTO_VIEW_ORIGINAL)
equal('a photo still loading downloads as the original', scanPhotoShownView(null), SCAN_PHOTO_VIEW_ORIGINAL)
equal('the crop download label names the crop',
  SCAN_PHOTO_DOWNLOAD_LABEL_KEYS[SCAN_PHOTO_VIEW_CROP], 'scanner.downloadProcessedCropForSearch')
equal('the original download label names the original',
  SCAN_PHOTO_DOWNLOAD_LABEL_KEYS[SCAN_PHOTO_VIEW_ORIGINAL], 'scanner.downloadOriginalForSearch')

// ─── The cut-off warning ────────────────────────────────────────────────────
equal('a CollectorVision cut-off verdict warns', cropCutOffFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '1' }), true)
equal('a complete card does not warn', cropCutOffFromHeaders({ source: 'collectorvision', edge: 'clear', cutOff: '0' }), false)
equal('no verdict does not warn', cropCutOffFromHeaders({ source: 'collectorvision', edge: 'unknown', cutOff: '' }), false)
equal('the phone fallback never warns', cropCutOffFromHeaders({ source: 'phone', edge: 'flush', cutOff: '1' }), false)
equal('a missing header object does not warn', cropCutOffFromHeaders(), false)

if (failures > 0) {
  console.error(`\n${failures} scan photo source check(s) failed.`)
  process.exit(1)
}
console.log('Scan photo source checks passed.')
