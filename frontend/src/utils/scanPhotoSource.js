// Which stored image the scan review shows for one item, and how the reviewer
// switches between them.
//
// A stored scan has two possible pictures: the raw upload the phone sent, and —
// where Live scan is enabled — the rectified, upright crop CollectorVision
// derives from it. The crop route names the path that actually produced its
// bytes in `X-Crop-Source` and reports whether the source photo cut the card in
// `X-Crop-Edge`, so choosing between them is a header check rather than a guess
// about the image.

export const SCAN_PHOTO_COLLECTORVISION = 'collectorvision'
// The raw uploaded photo. The server's fallback path also calls this "phone".
export const SCAN_PHOTO_PHONE = 'phone'

// The crop route's `X-Crop-Edge` values. The server measures the card's own
// detected quad against the source photo: `clear` means the whole card is
// comfortably inside the photo, `flush` means the detected quad is close to
// the photo's edge (a complete card can be flush and still cropped cleanly),
// and `unknown` means the server had no quad to measure, so neither clearance
// nor cut-off was verified.
export const SCAN_PHOTO_EDGE_CLEAR = 'clear'
export const SCAN_PHOTO_EDGE_FLUSH = 'flush'
export const SCAN_PHOTO_EDGE_UNKNOWN = 'unknown'

// Only an explicit CollectorVision header may replace the upload. A `phone`
// header, a missing header, or any unknown value keeps today's raw photo — the
// phone fallback crop is still a different image, and review must not change
// meaning on deployments that never had the lab.
export function cropSourceFromHeader(header) {
  return String(header ?? '').trim().toLowerCase() === SCAN_PHOTO_COLLECTORVISION
    ? SCAN_PHOTO_COLLECTORVISION
    : SCAN_PHOTO_PHONE
}

// Whether `X-Crop-Edge` carries a measured verdict (`clear` or `flush`).
//
// `unknown`, a missing header, or any other value is not a verdict: the server
// had no measurable quad, so neither clearance nor cut-off was verified and the
// raw upload is the only picture that is always the truth.
export function cropEdgeIsMeasured(header) {
  const value = String(header ?? '').trim().toLowerCase()
  return value === SCAN_PHOTO_EDGE_CLEAR || value === SCAN_PHOTO_EDGE_FLUSH
}

// The source review should show by default, from the crop route's headers.
//
// `source` is `X-Crop-Source`, `edge` is `X-Crop-Edge` and `cutOff` is
// `X-Crop-Cut-Off`; any extra headers are ignored. A CollectorVision crop
// replaces the upload unless the card actually runs off the photo
// (`X-Crop-Cut-Off: 1`): a complete card whose corner is a percent or two from
// the photo's edge reports `flush`, and hiding that crop sent review back to
// the raw upload for no reason. `unknown` and a missing edge still keep the
// raw upload because neither verdict was measured. The identification score
// deliberately plays no part: the collector compares set and collector numbers
// while zoomed, and an upright rectified crop is what makes that comparison
// usable even for a card CollectorVision could not name confidently. The
// displayed crop is labelled as a processed view and the original is one
// toggle away, which is that risk's mitigation.
export function cropSourceFromHeaders({ source, edge, cutOff } = {}) {
  if (cropSourceFromHeader(source) !== SCAN_PHOTO_COLLECTORVISION) return SCAN_PHOTO_PHONE
  if (!cropEdgeIsMeasured(edge)) return SCAN_PHOTO_PHONE
  if (String(cutOff ?? '').trim() === '1') return SCAN_PHOTO_PHONE
  return SCAN_PHOTO_COLLECTORVISION
}

// Whether the server measured the card running off the edge of the photo
// (`X-Crop-Cut-Off: 1`). Only a CollectorVision answer counts: its quad is the
// detected card, while the phone fallback's quad is the phone's own outline.
// Anything else — `0`, a missing header, another source — is no warning. The
// stored photo is then missing part of the card, so no crop can recover it and
// review suggests a rescan instead.
export function cropCutOffFromHeaders({ source, cutOff } = {}) {
  return cropSourceFromHeader(source) === SCAN_PHOTO_COLLECTORVISION
    && String(cutOff ?? '').trim() === '1'
}

// ─── Which picture the comparison is showing ────────────────────────────────
// The viewer's display state: the chosen view and a display-only rotation. It
// is keyed by item so a state object left over from the previous card cannot
// leak its toggle or rotation onto the next one.

export const SCAN_PHOTO_VIEW_CROP = 'crop'
export const SCAN_PHOTO_VIEW_ORIGINAL = 'original'

// A crop is a processed view of the upload, not "your photo"; the raw upload
// keeps that label. The note beside a shown crop already says which is which.
export const SCAN_PHOTO_LABEL_KEYS = {
  [SCAN_PHOTO_VIEW_CROP]: 'scanner.processedCrop',
  [SCAN_PHOTO_VIEW_ORIGINAL]: 'scanner.yourPhoto',
}

// ─── How the pair is laid out ───────────────────────────────────────────────
// The comparison normally shows both pictures at one height. A wide photo then
// makes the pair short, and on a phone the card beside it can end up too narrow
// to read a collector number from. These are the single-panel inspections that
// let either picture take the full width instead; `both` is the default.
export const SCAN_PANEL_BOTH = 'both'
export const SCAN_PANEL_PHOTO = 'photo'
export const SCAN_PANEL_CARD = 'card'

// What a fresh item starts as: the crop, upright, no rotation, both panels.
//
// `defaultView` is the review-study arm: a study build can open the comparison
// on the raw upload instead. It is a parameter rather than a module-level
// switch so the arm can be changed while a session is open, and so the default
// stays the processed crop for every ordinary caller.
export function initialScanPhotoDisplay(itemKey, defaultView = SCAN_PHOTO_VIEW_CROP) {
  return {
    itemKey,
    view: defaultView === SCAN_PHOTO_VIEW_ORIGINAL ? SCAN_PHOTO_VIEW_ORIGINAL : SCAN_PHOTO_VIEW_CROP,
    rotation: 0,
    panel: SCAN_PANEL_BOTH,
  }
}

// The state for `itemKey`, discarding anything stored for a different item.
// Every transition below goes through this, so "reset per item" holds even if a
// handler fires after the viewer has already walked on.
export function scanPhotoDisplayFor(itemKey, display, defaultView = SCAN_PHOTO_VIEW_CROP) {
  if (!display || display.itemKey !== itemKey) return initialScanPhotoDisplay(itemKey, defaultView)
  return display
}

export function toggleScanPhotoDisplay(itemKey, display, defaultView = SCAN_PHOTO_VIEW_CROP) {
  const current = scanPhotoDisplayFor(itemKey, display, defaultView)
  return {
    ...current,
    view: current.view === SCAN_PHOTO_VIEW_CROP ? SCAN_PHOTO_VIEW_ORIGINAL : SCAN_PHOTO_VIEW_CROP,
  }
}

// A 180° turn is display-only and survives toggling between crop and original:
// the same bytes cannot be rotated on the server and there is nothing to save.
export function rotateScanPhotoDisplay(itemKey, display, defaultView = SCAN_PHOTO_VIEW_CROP) {
  const current = scanPhotoDisplayFor(itemKey, display, defaultView)
  return { ...current, rotation: (current.rotation + 180) % 360 }
}

// The single-panel inspection cycle: both → photo → card → both, skipping a
// panel that is not on screen. A single button cycles it, so the reviewer never
// has to find one control per state.
export function cycleScanPhotoPanel(itemKey, display, {
  hasPhoto = true, hasCard = true, defaultView = SCAN_PHOTO_VIEW_CROP,
} = {}) {
  const current = scanPhotoDisplayFor(itemKey, display, defaultView)
  const order = [
    SCAN_PANEL_BOTH,
    ...(hasPhoto ? [SCAN_PANEL_PHOTO] : []),
    ...(hasCard ? [SCAN_PANEL_CARD] : []),
  ]
  const index = order.indexOf(current.panel)
  return { ...current, panel: order[(index + 1) % order.length] }
}

// What the comparison should render right now. `hasCrop` is false when the
// hook had no crop to offer (or chose the upload), and the original is then the
// only picture — the toggle is disabled rather than pretending otherwise.
//
// `panel` is clamped to what is actually on screen: an inspection left over from
// a fuller item must not hide the only picture the next item has.
export function resolveScanPhotoDisplay(itemKey, display, {
  hasCrop = false, hasPhoto = true, hasCard = true, defaultView = SCAN_PHOTO_VIEW_CROP,
} = {}) {
  const current = scanPhotoDisplayFor(itemKey, display, defaultView)
  const view = hasCrop ? current.view : SCAN_PHOTO_VIEW_ORIGINAL
  const panel = (current.panel === SCAN_PANEL_PHOTO && !hasPhoto)
    || (current.panel === SCAN_PANEL_CARD && !hasCard)
    ? SCAN_PANEL_BOTH
    : current.panel
  return {
    ...current,
    view,
    panel,
    labelKey: SCAN_PHOTO_LABEL_KEYS[view],
    canToggle: Boolean(hasCrop),
  }
}

// ─── The search-by-photo download ───────────────────────────────────────────
// The browser downloads one of the two stored pictures and the reviewer drops it
// into Google Lens. Which picture it is has to be visible before the click and
// in the file they end up with, or two downloads from the same queue are
// indistinguishable afterwards.
export const SCAN_PHOTO_DOWNLOAD_LABEL_KEYS = {
  [SCAN_PHOTO_VIEW_CROP]: 'scanner.downloadProcessedCropForSearch',
  [SCAN_PHOTO_VIEW_ORIGINAL]: 'scanner.downloadOriginalForSearch',
}

// `photo-3-crop`, `photo-3-original` (the search helper appends `.jpg`). Keyed by
// position rather than item id so the name is recognisable in a downloads list,
// and by source so the file says what it holds.
export function scanPhotoDownloadName(position, view) {
  const suffix = view === SCAN_PHOTO_VIEW_CROP ? SCAN_PHOTO_VIEW_CROP : SCAN_PHOTO_VIEW_ORIGINAL
  return `photo-${Number(position) + 1}-${suffix}`
}

// The picture the panel's default download uses: the processed crop when one is
// shown, and otherwise the upload (which is also what `original` means).
export function scanPhotoShownView(source) {
  return source === SCAN_PHOTO_COLLECTORVISION ? SCAN_PHOTO_VIEW_CROP : SCAN_PHOTO_VIEW_ORIGINAL
}
