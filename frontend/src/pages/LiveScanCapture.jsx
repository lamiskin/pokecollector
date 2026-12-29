import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  Camera,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  Undo2,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react'
import api, {
  appendScanJobItems,
  enqueueScanJob,
  getScanJob,
  identifyLiveScanCrop,
  getLiveScanQueueCards,
  getCapturePreviewCrop,
  checkOwnedCard,
  uploadLiveScanWitnesses,
  withdrawScanJobItem,
} from '../api/client'
import { useAuth } from '../contexts/AuthContext'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { useSettings } from '../contexts/SettingsContext'
import CaptureOverlay from '../components/CaptureOverlay'
import CaptureDock from '../components/CaptureDock'
import TrayItemSheet from '../components/TrayItemSheet'
import {
  TRAY_CAPACITY,
  buildCaptureGeometry,
  buildTraySubmission,
  latestUnsentItem,
  nextPreview,
  nextRotationCW,
  normalizeRotation,
  autoPortraitRotation,
  sortTrayItems,
  DETECTOR_MODEL,
  autoSendDelay,
  latestSentItem,
  sentOverflow,
} from '../utils/captureTray'
import { createTrayStore, trayRecordForItem } from '../utils/captureTrayStore'
import { createLanguageChooser } from '../utils/identityLanguage'
import {
  createEdgeAdvisoryLog,
  EDGE_ADVISORY_BAND,
  EDGE_ADVISORY_CAPTURED_COPY,
  edgeAdvisoryBand,
  edgeRefusalCue,
  verifyRefusalNamesEdge,
} from '../utils/edgeAdvisory'
import {
  createCardMotionShadow,
} from '../utils/cardMotionShadow'
import { CARD_MOTION_RULE } from '../utils/cardMotion'
import jpegWorkerUrl from '../workers/jpegEncode.worker.js?worker&url'
import {
  cameraConstraints,
  devicePerf,
  frameGapStats,
  isPhoneLike,
} from '../utils/perfFlags'
import {
  IDENTITY_CROP_QUALITY,
  IDENTITY_IDLE_MS,
  IDENTITY_RULE,
  alreadyCapturedDecision,
  cardDisplayLabel,
  cardKey,
  namedCaptureDuplicate,
  createIdentityShadow,
  identityCorners,
  identityCropRect,
  nextIdentifyDelay,
  shouldSendIdentify,
} from '../utils/cardIdentity'
import {
  OWNED_CUE_SHOW_MS,
  ownedCue,
  ownedAskMode,
  ownedCueText,
  ownedRequestBody,
} from '../utils/ownedCue'
import {
  cardDuplicateInfo,
  duplicateCaptureReason,
  duplicateLevelIsLoose,
  duplicateReasonKey,
  findDuplicateMatch,
  normalizeDuplicateLevel,
  setAsideCueText,
  setAsideReasons,
} from '../utils/setAside'
import { formatSelectedCurrency } from '../utils/currencyFormatting'
import {
  STALL_FALLBACK_MS,
  createStallFallback,
  retakeDecision,
  retakeRefusalCopy,
  retakeReplacement,
} from '../utils/captureRecovery'
import {
  captureAudioState,
  isCaptureSoundEnabled,
  playCaptureSuccess,
  primeCaptureAudio,
  playOwnedCue,
  playSetAsideCue,
  OWNED_VIBRATION_PATTERN,
  SET_ASIDE_AFTER_OWNED,
  setCaptureSoundEnabled,
  vibrateCaptureSuccess,
} from '../utils/captureSound'
import { quadAreaFraction } from '../utils/perspectiveWarp'
import {
  cornerAgreement,
  createTracker,
  derivePhase,
  evaluateTentative,
  FIRST_TRACK_RADIUS,
  framingPresence,
  isCorroborated,
  CAPTURE_QUAD_MAX_AGE_MS,
  isContainableQuad,
  MAX_AREA_RATIO,
  MAX_FRAME_MOVE,
  MAX_PATCH_MSE_FLOOR,
  MIN_AREA_RATIO,
  minEdgeMargin,
  PATCH_RADIUS,
  PATCH_VARIANCE_RATIO,
  SEARCH_RADIUS,
  shouldAcceptCapture,
  shouldKeepTracking,
  trackerFallbackEligible,
  TENTATIVE_CONFIRM_TRACKS,
  TENTATIVE_MAX_MISSES,
  TRACKER_FALLBACK_HITS,
  TRACK_AGREE_MAX,
  TRACK_KEEP_MS,
  TRACK_LOST_AFTER,
  TRACK_MAX_EDGE,
  TRACK_MAX_MISSES,
  TRACK_PHASE_MAX_AGE_MS,
} from '../utils/cornerTracker'
import {
  TRACKING_ADVANCE_NOTICE_COPY,
  autoFireDecision,
  autoHoldDecision,
  AUTO_STABLE_GAP_MS,
  AUTO_STEP_DT_MAX_MS,
  AUTO_STEP_SPEED,
  AUTO_STEP_STRIKES,
  AUTO_TOTAL_MOVE,
  CAPTURE_BUSY,
  createExposureClock,
  DEFAULT_HOLD_DURATION_MS,
  exposureAgeMs,
  holdArm,
  manualCaptureDisposition,
  maxCornerMovement,
  noteExposure,
  rebaseHoldAnchor,
  retainedFrameDecision,
  softModelHoldDecision,
  trackerFrameDecision,
} from '../utils/autoHold'
import {
  VERIFY_TIMEOUT_MS,
  alreadyStaged as stageLedgerHas,
  createStageLedger,
  generationDecision,
  markStaged as markStageLedger,
  paddedRegionQuad,
  settleVerification,
} from '../utils/captureVerify'
import {
  createAutoState as newAutoState,
  disarmedAfterCapture,
  rearmedAfterRefusal,
  resumeAutoState,
} from '../utils/autoCaptureResume'
import { computeMotionScore, toGrayscale } from '../utils/webcamStability'
import { edgeVariance, isLowDetail, toGrayscale as toFocusGrayscale } from '../utils/focusScore'
import {
  REJECTED_LIMIT,
  WITNESS_EDGE,
  WITNESS_LIMIT,
  WITNESS_QUALITY,
  addRejectedFrame,
  addWitnessFrame,
  buildWitnessRequests,
  createWitnessStore,
  encodeWitnessJpeg,
  summarizeWitnesses,
  witnessKey,
} from '../utils/captureWitness'
import { recognitionFromJobItem, sha256Hex } from '../utils/captureAttemptLog'
import { buildDiagEvent } from '../utils/diagEvent'
import {
  detectorCornersToFrame,
  detectorPlacement,
  drawDetectorInput,
  drawRetainedFrame,
} from '../utils/detectorFrame'
import {
  explicitRearmDecision,
  identityAdvanceDecision,
  motionAdvanceDecision,
} from '../utils/captureHandoff'
import { advanceIntent } from '../utils/advanceKeys'

// Dev-only tool: lab-specific strings stay in English on purpose, while shared
// actions reuse the existing translated keys. It is never shown in navigation.
const CONDITIONS = ['Bare card', 'Penny sleeve', 'Top loader', 'Holo or foil', 'Dark art', 'Dim room']
const ROUTES = ['Phone browser', 'Phone native', 'Other']

// Live-detection recording: two seconds per sample, three minutes of ring
// buffer, and a small JPEG every fifth sample for a visual cross-check.
const DIAG_SAMPLE_MS = 2000
// Enough for the 5-minute perf A/B run (25 s x 12 steps) with room either side.
const DIAG_MAX_SAMPLES = 240
const DIAG_SNAPSHOT_EVERY = 5
const DIAG_MAX_EVENTS = 400
// Keep the POST comfortably inside the backend's 8 MiB limit.
const DIAG_MAX_PAYLOAD_BYTES = 6 * 1024 * 1024
const DIAG_SNAPSHOT_EDGE = 320

// Full-frame live detection is downscaled to this long edge before the model's
// own 384×384 squash; full-resolution bitmaps are expensive on phones.
const LIVE_MAX_EDGE = 640
const LIVE_MIN_INTERVAL_MS = 120
// When hunting for a new card there is no tracker to carry the outline, so run
// the next detection as soon as inference finishes plus a small gap.
const HUNT_GAP_MS = 120
// While no card is found and the scene is still, stop hammering the detector.
// This is a load/heat reduction, not a fix for the phone's thermal limits.
const HUNT_BACKOFF_MS = 8000
const HUNT_BACKOFF_GAP_MS = 1200
// After a capture, look for the next card while the user is still panning.
const CAPTURE_HUNT_DELAY_MS = 150
const LIVE_SEQ_BASE = 1_000_000
// Verification requests use their own sequence range so the worker's result
// router can send them to the frozen-frame handler instead of the live loop.
const VERIFY_SEQ_BASE = 2_000_000
// Capture waits at most this long for a video frame newer than the last one it
// used; a frozen feed must not be captured twice or reported as success.
const CAPTURE_FRAME_WAIT_MS = 200
// The crop is taken from the native frame around the card, not the whole frame.
// Bound staging memory while retaining high-resolution card photos.
const CAPTURE_SOURCE_MAX_EDGE = 3200
// Shared by capture and the re-arm signature so both compare the same region.
const CAPTURE_BOX_PAD_FRACTION = 0.12
// One bounded retry after a stale geometry result: request a fresh detection
// and try the capture again when it lands.
const CAPTURE_RETRY_MS = 900
// A tracker fallback must be backed by a recent agreeing detector result and no
// recent dispute; these are deliberately tighter than "last usable".
const CAPTURE_DISAGREE_MS = 1500
const CAPTURE_AGREE_MS = 3000
// Candidate validation for automatic captures.
const CAPTURE_EDGE_MIN = 0.015
// Advisory, not a gate. The hard minimum above only refuses a card whose border
// is already at the frame edge; a card between the two thresholds is captured,
// and its crop may cut the border. In the 2026-12-01 fixed-camera session ten
// staged cards measured 0.0914, 0.1279, 0.1201, 0.2427, 0.1227, 0.0914, 0.0679,
// 0.1986, 0.2245, 0.201 and the collector reported one card too close to the
// edge with no warning. The lowest margin they were happy with was 0.0914; the
// flagged card is the 0.0679 one, so 0.08 separates those two observations. See
// src/utils/edgeAdvisory.js: nothing below changes a gate, a capture or a hold.
const CAPTURE_EDGE_ADVISORY = 0.08
// How often the scan queue's cards are re-read for "Already got this one".
const QUEUE_KEYS_REFRESH_MS = 60_000
// The tray's corrected thumbnail: asked for this long after a capture (the pop
// and the flight into the tray run first), from a copy this size.
const SERVER_PREVIEW_DELAY_MS = 1000
const SERVER_PREVIEW_EDGE = 1024

// A smaller JPEG copy of a photo, or null where the browser cannot decode it.
async function downscaleImageFile(file, longEdge) {
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, longEdge / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close?.()
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  } catch {
    return null
  }
}
const CAPTURE_ASPECT_MIN = 0.55
const CAPTURE_ASPECT_MAX = 0.85
const CAPTURE_LOW_DETAIL = 200
// Confidence pulse after an accepted model result. The overlay turns the pulse
// into one eased lock strength for the ring, so this only has to be long enough
// for consecutive detections to overlap, not a visible state of its own.
const CONFIRM_PULSE_MS = 300
// A tracker whose last success is older than this is treated as gone when a
// usable model result arrives, so it cannot block the model capture path.
const TRACK_STALE_RESET_MS = 2000

// Inference costs ~0.3 s on the target phone, so the loop skips it while the
// scene is static and no card is tracked. This is about battery and heat, not
// latency: motion is sampled cheaply at 128 px, with a heartbeat detection so a
// slowly appearing card is still found.
const MOTION_SAMPLE_SIZE = 128
// A frame read is reused for the same video frame time, but never past this
// age, in case a browser stops advancing currentTime on a live stream.
const TRACK_READ_REUSE_MAX_MS = 250
const MOTION_SAMPLE_INTERVAL_MS = 100
// Mean grayscale delta (0-255) below which the scene counts as static, matching
// the scanner's existing stability default.
const IDLE_MOTION_THRESHOLD = 10
const IDLE_HEARTBEAT_MS = 2000

// 63:88 card aspect at a 1600 px long edge.

// Automatic capture must never send the scanner a card that occupies less of
// the frame than a deliberate phone photo would.
const MIN_CARD_AREA = 0.12

// Auto-capture stability heuristic. Detection rate is device-dependent (~1 fps
// on the target Android phone), so a frame count would mean very different waits
// on different phones; this is wall-clock. The window must stay open for the
// selected hold — 400 ms by default, or the 700 ms trial arm that also says
// "Hands clear — hold still" (see the hold experiment in autoHold.js) — then
// auto-capture disarms until the detector reports sustained non-detection
// (ABSENCE_MIN_MS and ABSENCE_MODEL_MISSES in autoHold.js). Whether the window
// stays open is decided per observation in autoHold.js: tremor and single
// tracker corrections are normal, sustained movement cancels. The arm is
// persisted, recorded on every attempt and named in the recording meta, so the
// two runs stay separable.
// The hold window is wall-clock, but the capture must not wait for the next
// model result: detection is device-dependent (~1 s here), so that would add
// up to a second of dead time after the user has already held long enough.
const AUTO_FIRE_CHECK_MS = 100
// Auto-capture stability may follow the tracker for up to this long between
// model results. Separate from capture geometry freshness so changing capture
// rules cannot silently change the hold rule.
const AUTO_TRACK_OBS_MAX_AGE_MS = 1500
// How long the overlay's success beat stays on screen; the overlay itself fades
// the ring inside this window, so it only needs to outlive that animation.
// How long the overlay keeps the green 'captured' ring: it holds 700 ms and
// fades over 300 ms (CaptureOverlay.jsx). It was 230 ms, too brief to register
// (collector, 2026-12-02). Presentation only: nothing waits on it.
const CAPTURE_BEAT_MS = 1000

// Every capture attempt (automatic fire or manual tap) is kept in memory for the
// session outcome panel and the POSTed session report. Oldest go first.
const ATTEMPT_LOG_LIMIT = 200

// One recording/session identity and one attempt identity, so a report can join
// an event, a witness and an attempt without guessing. UUIDs when available;
// the fallback is still a valid server-side witness key.
function newSessionToken() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // Fall through to the timestamp form.
  }
  return `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function newAttemptId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // Fall through to the timestamp form.
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// Recognition is read back from the scan job the tray item was enqueued into.
// The queue is provider-bound (seconds to minutes), so the first poll is cheap
// and the cadence slows once the item is terminal, where the only remaining
// change is the reviewer resolving it.
const RECOGNITION_POLL_MS = 1500
const RECOGNITION_POLL_SLOW_MS = 5000
// Bound the watcher: ~8 minutes of fast polls, then slow until the cap. An
// attempt that is still unresolved after this is reported with the status it
// had, never dropped.
const RECOGNITION_MAX_POLLS = 320

// Which gates each policy actually applies. The quad policy keeps the historical
// full set; the framing policy keeps freshness, presence, edge containment, size
// and the stability hold, and drops only the aspect heuristic and the separate
// detector-corroboration requirement. Manual capture keeps the quad geometry
// gates but never requires corroboration, area or a hold.
const POLICY_GATES = {
  quad: [
    'fresh-geometry',
    'edge-containment',
    'aspect',
    'corroboration',
    'min-area',
    'stability-hold',
  ],
  framing: [
    'fresh-geometry',
    'presence',
    'edge-containment',
    'min-area',
    'stability-hold',
  ],
}

function gatesAppliedFor(policy, trigger) {
  // Manual capture keeps today's behaviour: it only enforces fresh geometry and
  // falls back to the full frame when that refuses, so it never claims the
  // automatic policy's gates.
  if (trigger === 'manual') return ['fresh-geometry']
  return [...(POLICY_GATES[policy] || POLICY_GATES.quad)]
}

// The pill owns the copy for the two containment causes; every other refusal is
// an internal reason with no dedicated pill string, so it is recorded as-is.
const REFUSAL_PILL_TEXT = {
  aspect: 'Show the whole card',
  edge: 'Move the card away from the edge',
  rechecking: 'Checking the card…',
  'partial-card': 'Only part of the card was found — trying again',
}

function refusalReasonText(reason) {
  return REFUSAL_PILL_TEXT[reason] || reason
}

// The low-detail metric on a 512 px copy of the canvas it is given. Same
// computation the gate uses, extracted so the rectified and full-frame paths
// report the same number. Null when the canvas cannot be read.
function measureDetailScore(canvas) {
  if (!canvas || !canvas.width || !canvas.height) return null
  try {
    const scale = Math.min(1, 512 / Math.max(canvas.width, canvas.height))
    const width = Math.max(1, Math.round(canvas.width * scale))
    const height = Math.max(1, Math.round(canvas.height * scale))
    const copy = document.createElement('canvas')
    copy.width = width
    copy.height = height
    const context = copy.getContext('2d', { willReadFrequently: true })
    context.drawImage(canvas, 0, 0, width, height)
    const gray = toFocusGrayscale(context.getImageData(0, 0, width, height))
    return Math.round(edgeVariance(gray.data, gray.width, gray.height))
  } catch {
    return null
  }
}

// Share of the video frame the measured region covers. A score over a padded
// card crop and one over the whole frame are not comparable, so every sample
// carries this alongside the region kind.
function detailRegionAreaOf(sourceRect, frameWidth, frameHeight) {
  if (!sourceRect || !frameWidth || !frameHeight) return null
  const area = (sourceRect.width * sourceRect.height) / (frameWidth * frameHeight)
  return Number(Math.min(1, area).toFixed(4))
}


// Per-side padding actually left around the card in the delivered crop, plus
// whether the padded box was large enough to contain every corner unclipped.
function regionCheckFor(corners, acquisition) {
  const frameWidth = acquisition?.frameWidth
  const frameHeight = acquisition?.frameHeight
  const box = acquisition?.sourceRect
  if (!corners || corners.length !== 4 || !box || !frameWidth || !frameHeight) return null
  const xs = corners.map(([x]) => x * frameWidth)
  const ys = corners.map(([, y]) => y * frameHeight)
  const quadMinX = Math.min(...xs)
  const quadMaxX = Math.max(...xs)
  const quadMinY = Math.min(...ys)
  const quadMaxY = Math.max(...ys)
  const boxWidth = Math.max(1, quadMaxX - quadMinX)
  const boxHeight = Math.max(1, quadMaxY - quadMinY)
  return {
    quadInsideBox: quadMinX >= box.x && quadMaxX <= box.x + box.width
      && quadMinY >= box.y && quadMaxY <= box.y + box.height,
    boxPaddingFraction: {
      left: Number(((quadMinX - box.x) / boxWidth).toFixed(4)),
      top: Number(((quadMinY - box.y) / boxHeight).toFixed(4)),
      right: Number(((box.x + box.width - quadMaxX) / boxWidth).toFixed(4)),
      bottom: Number(((box.y + box.height - quadMaxY) / boxHeight).toFixed(4)),
    },
  }
}

// One crop plan shared by both acquisition sources. The corners are frame
// fractions; `frameWidth`/`frameHeight` are the native pixels of the exact
// frame the corners describe. Keeping the arithmetic in one place is what makes
// "retained" and "live" crops directly comparable.
function planCaptureCrop(corners, frameWidth, frameHeight) {
  const nativeQuad = corners.map(([x, y]) => [x * frameWidth, y * frameHeight])
  const xs = nativeQuad.map(point => point[0])
  const ys = nativeQuad.map(point => point[1])
  const boxWidth = Math.max(1, Math.max(...xs) - Math.min(...xs))
  const boxHeight = Math.max(1, Math.max(...ys) - Math.min(...ys))
  // Generous 12 % region around the card: how a person frames a hand-held
  // photo, and enough slack that recognisers see the whole card even when the
  // tracker is slightly tight. No rotation or rectification is applied.
  const padX = Math.round(boxWidth * CAPTURE_BOX_PAD_FRACTION)
  const padY = Math.round(boxHeight * CAPTURE_BOX_PAD_FRACTION)
  const rawMinX = Math.min(...xs) - padX
  const rawMaxX = Math.max(...xs) + padX
  const rawMinY = Math.min(...ys) - padY
  const rawMaxY = Math.max(...ys) + padY
  const minX = Math.max(0, Math.floor(rawMinX))
  const maxX = Math.min(frameWidth, Math.ceil(rawMaxX))
  const minY = Math.max(0, Math.floor(rawMinY))
  const maxY = Math.min(frameHeight, Math.ceil(rawMaxY))
  const sourceWidth = Math.max(1, maxX - minX)
  const sourceHeight = Math.max(1, maxY - minY)
  // Whether the frame edge cut the padded box. Provenance, not a decision.
  const paddingClipped = rawMinX < 0 || rawMaxX > frameWidth
    || rawMinY < 0 || rawMaxY > frameHeight
  // The box is a fraction of the frame and is capped only as a memory guard.
  const scale = Math.min(1, CAPTURE_SOURCE_MAX_EDGE / Math.max(sourceWidth, sourceHeight))
  const width = Math.max(1, Math.round(sourceWidth * scale))
  const height = Math.max(1, Math.round(sourceHeight * scale))
  let cardLongEdge = 0
  for (let i = 0; i < 4; i += 1) {
    const [x1, y1] = nativeQuad[i]
    const [x2, y2] = nativeQuad[(i + 1) % 4]
    cardLongEdge = Math.max(cardLongEdge, Math.hypot(x2 - x1, y2 - y1))
  }
  return {
    minX,
    minY,
    sourceWidth,
    sourceHeight,
    width,
    height,
    paddingClipped,
    cardLongEdge: Math.round(cardLongEdge),
    sourceRect: { x: minX, y: minY, width: sourceWidth, height: sourceHeight },
  }
}



function scanUploadPercent(progress) {
  if (progress?.phase === 'upload' && progress.total) {
    return Math.round((progress.loaded / progress.total) * 100)
  }
  return 0
}

function scanErrorMessage(error) {
  const detail = error?.response?.data?.detail
  if (typeof detail === 'string' && detail) return detail
  if (detail != null) {
    try {
      return JSON.stringify(detail)
    } catch {
      return String(detail)
    }
  }
  return error?.message || 'Scan job could not be submitted.'
}

// The detector build the live loop runs (see loadDetector).
const DETECTOR_RUNTIME = 'asyncify'

const LIVE_STATE_LABELS = {
  tracking: 'tracking',
  moving: 'moving',
  idle: 'idle — no card',
}

function readDimensions(previewUrl, onSize) {
  const probe = new Image()
  probe.onload = () => onSize(probe.naturalWidth, probe.naturalHeight)
  probe.onerror = () => onSize(null, null)
  probe.src = previewUrl
}

// One item can hold two live object URLs after a preview upgrade: the current
// preview (the rectified crop) and the staged phone capture kept for the
// inspection sheet's "Show upload" toggle. Revoke both together.
function revokeItemPreviews(item) {
  if (!item) return
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
  if (item.uploadPreviewUrl && item.uploadPreviewUrl !== item.previewUrl) {
    URL.revokeObjectURL(item.uploadPreviewUrl)
  }
}

// One record is one tray slot. Restoring rebuilds the item the page stages:
// the JPEG as a File again (the upload path reads `item.file`), a fresh object
// URL for the phone preview, and the frozen geometry that must survive with the
// photo. Recognition, upload and scan state are not persisted: an unsent item is
// idle by definition, and a sent one has already left the device.
function trayItemFromRecord(record) {
  if (!record || !record.id || !record.fileBlob) return null
  const file = new File(
    [record.fileBlob],
    record.fileName || `capture-${record.stagedAt || record.id}.jpg`,
    { type: record.fileType || 'image/jpeg' },
  )
  const previewBlob = record.previewBlob || record.fileBlob
  return {
    id: record.id,
    sequence: Number(record.sequence) || 0,
    // `ptr` is the presentation snapshot the record was written with; the
    // top-level rotation is authoritative for the submission.
    rotationCW: normalizeRotation(record.rotationCW ?? record.ptr?.rotationCW),
    geometry: record.geometry ?? null,
    captureDefaults: record.captureDefaults ?? null,
    file,
    previewUrl: URL.createObjectURL(previewBlob),
    previewSource: 'phone',
    width: Number(record.width) || null,
    height: Number(record.height) || null,
    condition: '',
    card_label: '',
    route: 'Phone browser',
    note: '',
    stagedAt: Number.isFinite(record.stagedAt) ? record.stagedAt : null,
    attemptId: typeof record.attemptId === 'string' ? record.attemptId : null,
    cardKey: typeof record.cardKey === 'string' ? record.cardKey : null,
    status: 'pending',
    progress: 0,
    error: '',
    savedName: '',
    scanStatus: 'idle',
    scanProgress: 0,
    scanError: '',
    scanJobId: '',
  }
}


// The identity status line ("card: …"). It changes with every identity answer,
// about 2.5 times a second, and nothing else on the page reads it, so it
// subscribes to its own small store instead of re-rendering the whole page each
// time: a page render cost ~24 ms on the lab phone (2026-12-03).
function createIdentityStatusStore() {
  let value = null
  const listeners = new Set()
  return {
    get: () => value,
    set(next) {
      value = next
      listeners.forEach(listener => listener())
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function IdentityStatusText({ store, identityOn, liveDetection }) {
  const status = useSyncExternalStore(store.subscribe, store.get)
  return (
    <>
      {!identityOn
        ? 'off'
        : status?.unavailable
          ? 'matcher unavailable'
          : status?.offline
            ? 'offline (no answers) — Next card still works'
            : status?.accepted
              ? `${status.accepted.name ?? '?'} ${status.accepted.number ?? ''}`.trim()
              : liveDetection ? 'looking…' : '—'}
      {identityOn && status?.last?.score != null
        ? ` · last ${status.last.score.toFixed(2)}`
        : null}
      {identityOn && status?.wouldRearm
        && status.wouldRearm.attemptId === status.captured?.attemptId
        ? ' · new card'
        : null}
    </>
  )
}

// Live scan's capture page (/scan/live, pages/LiveScan.jsx): automatic capture
// into a tray, sent to review with the session's destination. `liveSession`: { binderId,
// summary, identityAllowed, onChange, lang, finish, condition, owned, setAside }.
export default function LiveScanCapture({ liveSession = null } = {}) {
  const liveSessionRef = useRef(liveSession)
  liveSessionRef.current = liveSession
  // The session's finish and condition as one capture's defaults; a "mixed"
  // value is left out, so review decides it.
  const captureDefaultsNow = () => {
    const session = liveSessionRef.current
    // The duplicate flag belongs to the capture the check just let through: the
    // same arming, and the card identity still names.
    const duplicate = duplicateCaptureRef.current
    duplicateCaptureRef.current = null
    const level = normalizeDuplicateLevel(session?.duplicates)
    const duplicateOf = duplicate
      && level !== 'off'
      && duplicate.armedAt === armedAtRef.current
      && identityShadow().status.lastConfident?.key === duplicate.key
      ? duplicate.where
      : null
    const duplicateLevel = duplicateOf && duplicate.level && duplicate.level !== 'exact'
      ? duplicate.level
      : null
    if (!session) return null
    return {
      ...(session.condition ? { condition: session.condition } : {}),
      ...(session.finish ? { variant: session.finish } : {}),
      ...(session.setHint ? { setId: session.setHint } : {}),
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(duplicateOf && duplicateLevel ? { duplicateLevel } : {}),
    }
  }
  const navigate = useNavigate()
  // Render timing for the perf measurements: from the start of this render to
  // its layout effects, i.e. render plus commit, counted per diagnostics sample.
  const renderStartedAt = performance.now()
  const renderStatsRef = useRef({ count: 0, ms: 0 })
  // Animation-frame gaps (main-thread stalls) and detector-input preparation
  // times since the last diagnostics sample.
  const frameGapsRef = useRef([])
  const detectorPrepRef = useRef([])
  const detectorGrantRef = useRef(null)
  const confirm = useConfirmDialog()
  const { t, settings, pricePrimary, currency, exchangeRate, language } = useSettings()
  // The set-aside rules' price settings (utils/setAside.js), read when an answer
  // lands, so a settings change mid-session is judged with the new values.
  const priceSettingsRef = useRef(null)
  priceSettingsRef.current = { pricePrimary, currency, exchangeRate }
  // The admin's Debug Mode (Settings) turns on the debug data a capture carries
  // for the scan corpus: its capture context, its place in the full frame and,
  // in Live scan, the full frames sent with each batch. Off, a capture sends
  // only what scanning needs.
  const debugCapture = settings?.debug_mode === 'true'
  const debugCaptureRef = useRef(debugCapture)
  debugCaptureRef.current = debugCapture
  const { user } = useAuth()
  const queryClient = useQueryClient()
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const mountedRef = useRef(true)
  const pendingRef = useRef([])
  // The current requestServerPreview, for callbacks created before it.
  const serverPreviewRef = useRef(null)
  const batchScanRef = useRef(false)
  const detectorWorkerRef = useRef(null)
  const detectorWorkerUrlRef = useRef('')
  const liveCanvasRef = useRef(null)
  const liveTimerRef = useRef(null)
  const liveInFlightRef = useRef(false)
  const liveSeqRef = useRef(0)
  const liveLastTsRef = useRef(null)
  const liveIntervalRef = useRef(null)
  const liveDetectionRef = useRef(false)
  const liveResultRef = useRef(null)
  const liveLoopRef = useRef(null)
  const liveScheduleRef = useRef(null)
  const liveScheduleMsRef = useRef(null)
  const liveResultHandlerRef = useRef(null)
  const liveErrorHandlerRef = useRef(null)
  const motionCanvasRef = useRef(null)
  const motionLastGrayRef = useRef(null)
  const motionScoreRef = useRef(Infinity)
  const motionTimerRef = useRef(null)
  const motionBusyRef = useRef(false)
  // One advance path since 2026-12-02: after a capture, the latch is released by
  // Next card, by card motion (the captured card has gone or a new one is in
  // view) or by live identity naming a new card, whichever comes first. The
  // explicit / fixed-camera / tracking modes, the fixed-camera absence rule and
  // its camera-motion pause are gone.
  const liveParkedRef = useRef(false)
  const lastDetectionAtRef = useRef(null)
  const lastModelFrameAtRef = useRef(null)
  const lastUsableAtRef = useRef(null)
  const trackerRef = useRef(null)
  if (!trackerRef.current) trackerRef.current = createTracker()
  const trackerCanvasRef = useRef(null)
  // The last frame read (see readTrackerGray) and read counters for diagnostics.
  const trackerReadRef = useRef(null)
  const trackerReadStatsRef = useRef({ reads: 0, reuses: 0, readMsTotal: 0, readMsMax: 0 })
  // One canonical tracker size for every source; see trackerTargetSize().
  const trackerSizeRef = useRef({ width: 0, height: 0 })
  const trackerGrayRef = useRef(null)
  const detectionGrayRef = useRef(null)
  const detectionFrameRef = useRef(null)
  // Source-frame size of the exposure behind each live detection request. The
  // detector sees a squashed copy, so its normalised corners are mapped back
  // through this (see handleLiveResult).
  const liveFrameDimsRef = useRef(null)
  // The frame the detector saw is retained here at a 640 px long edge, on the
  // same decoded exposure drawn into the detector input and only when a
  // detection request is dispatched. A model-driven capture crops exactly these
  // pixels, so its corners and its image are one moment. One reused canvas holds
  // the only retained frame; the next request overwrites it. Native-resolution
  // work happens only when a capture freezes.
  const retainedFrameRef = useRef(null)
  const retainedFrameCanvasRef = useRef(null)
  // Downscaled full-frame witnesses for the most recent staged captures, held
  // as JPEG base64 rather than canvases so a long session stays bounded. The
  // same store holds the smaller ring of rejected detector frames.
  const witnessStoreRef = useRef(createWitnessStore())
  const witnessSendingRef = useRef(false)
  // One reused offscreen canvas holding the whole decoded frame a capture is
  // taken from. The padded crop and the witness are both drawn from this one
  // snapshot, so no camera frame transition can pair a witness with pixels the
  // crop does not describe.
  const snapshotCanvasRef = useRef(null)
  const snapshotSeqRef = useRef(0)
  // Bumped on every camera stream (re)start and setting change; the attempt and
  // its events carry it so a resolution or lens change is visible in the data.
  const streamGenerationRef = useRef(0)
  const trackerFrameIntervalRef = useRef(null)
  const trackerRafRef = useRef(null)
  const trackerLoopRef = useRef(null)
  const trackedQuadRef = useRef(null)
  const trackerFailuresRef = useRef(0)
  const tentativeRef = useRef(null)
  const lastCapturedFrameTimeRef = useRef(null)
  const captureInFlightRef = useRef(false)
  const pendingCaptureRetryRef = useRef(null)
  const lastConfirmTsRef = useRef(null)
  const lastConfirmCornersRef = useRef(null)
  const lastConfirmSharpnessRef = useRef(null)
  const lastDisagreementAtRef = useRef(null)
  const lastAgreementAtRef = useRef(null)
  const lastAgreementRef = useRef(null)
  const lastDecisionRef = useRef(null)
  const lastAttemptFieldsRef = useRef(null)
  const trackerStatsRef = useRef({ hits: 0, attempts: 0, reason: 'frame' })
  // The last *distinct* camera exposure the tracker saw, as
  // `{ frameTime, at }` (see autoHold.js). The loop runs on animation frames,
  // which is not the camera's clock: a frozen feed re-delivers one decoded frame
  // on every callback, so freshness has to follow exposures or a stalled sensor
  // keeps looking live. `frameTime` is also the identity the capture path binds
  // tracked corners to their pixels with.
  const exposureClockRef = useRef(createExposureClock())
  const lastUsableModelAtRef = useRef(null)
  // Monotonic ownership token for the presentation. Every boundary that clears
  // `lastModelConfirmRef` also advances it, so a record that somehow survived a
  // clear can never satisfy a later fire or verification, and a frozen run from
  // an old presentation cannot stage.
  const autoPresentationRef = useRef(0)
  // The last usable model result, kept for admission diagnostics and tracker
  // re-anchoring. It is deliberately *not* a presence lease: a usable result
  // admits a candidate region, and presence is established later by verifying
  // the frozen acquisition frame (src/utils/captureVerify.js).
  const lastModelConfirmRef = useRef(null)
  // The camera exposure (video frame time) of the last tracked observation the
  // hold consumed, and the exposure that produced the last counted strike. The
  // tracker runs on animation frames, which are faster than the camera, so
  // these keep one exposure from being counted or cleared several times.
  const autoExposureKeyRef = useRef(null)
  const strikeFrameKeyRef = useRef(null)
  const fireWaitLogRef = useRef('')
  // Frozen-frame verification owns the moment between a completed hold and a
  // staged capture. One run in flight, no queued candidates. The ledger is a
  // second, explicit guard that one presentation stages once even if a hold
  // completes twice before the disarm lands.
  const verifyInFlightRef = useRef(null)
  const verifyResultHandlerRef = useRef(null)
  const verifySeqRef = useRef(0)
  const verifyLedgerRef = useRef(createStageLedger())
  const [verifyPhase, setVerifyPhase] = useState(null)
  const diagRef = useRef({
    startedAt: null,
    samples: [],
    events: [],
    meta: null,
    frames: 0,
    taken: 0,
    // Protocol bookkeeping: IDs are monotonic for the session and never reused,
    // while the event buffer is bounded. The dropped counter makes the gap
    // explicit instead of letting a wrapped buffer look complete.
    nextEventId: 1,
    droppedEvents: 0,
    sessionToken: null,
  })
  const diagTimerRef = useRef(null)
  const diagSnapshotCanvasRef = useRef(null)
  const diagPhaseRef = useRef('none')
  const diagSampleRef = useRef(null)
  const lastHoldDriftRef = useRef(null)
  const trackerFrameMsRef = useRef(null)
  const modelIntervalMsRef = useRef(null)
  const trackInLostRef = useRef(false)
  const phaseReasonRef = useRef('no-quad')
  const lastPhaseRef = useRef(null)
  const trackerFpsRef = useRef(null)
  // The tracker loop's own callback cadence, used only to report its FPS.
  // Freshness is never derived from it: a stalled camera re-delivers the same
  // frame to every callback, so recency comes from the exposure clock instead.
  const trackerLoopTsRef = useRef(null)
  const trackerLastFpsPushRef = useRef(0)
  const overlayRef = useRef(null)
  const quadSourceRef = useRef(null)
  const autoCaptureRef = useRef(false)
  // Constant since 2026-12-02 (see the note on the automatic capture rule).
  const capturePolicyRef = useRef('framing')
  const autoFireTimerRef = useRef(null)
  const autoFireRef = useRef(null)
  const autoStateRef = useRef(newAutoState())
  // First observation of the card currently in view, for time-to-stage.
  const presenceSincePerfRef = useRef(null)
  // First moment the policy's gates all passed for that presentation. Kept
  // apart from presence: a card can be present for seconds before it is
  // eligible, and an attempt refused early still belongs to a presentation
  // that became eligible.
  const presentationEligibleWallRef = useRef(null)
  // When the camera stream first delivered a frame, once per session.
  const cameraReadyAtRef = useRef(null)
  const recognitionJobsRef = useRef(new Map())
  // Rectified-preview upgrades are presentation only: one request per stored
  // stem, at most one in flight per tray item, and no retry. See
  // upgradeTrayPreviews.
  const cropPreviewInFlightRef = useRef(new Set())
  const cropPreviewFetchedRef = useRef(new Set())
  const attemptLogRef = useRef([])
  const attemptByItemIdRef = useRef(new Map())
  // The two anchors the acceptance test measures against: when the last capture
  // was actually staged, and when the collector marked the card physically
  // removed. Both are `performance.now()` so the intervals are one clock.
  const lastCaptureAtRef = useRef(null)

  // A presentation boundary invalidates any verification still in flight: a
  // late result from the old presentation must never stage into the new one.
  // The timer is cleared here too, so an abandoned run cannot fire a timeout
  // into a session that has moved on.
  function invalidateFrozenVerification(reason = 'presentation-changed') {
    const pending = verifyInFlightRef.current
    if (!pending) return
    window.clearTimeout(pending.timer)
    verifyInFlightRef.current = null
    verifyResultHandlerRef.current = null
    setVerifyPhase(null)
    recordDiagEvent('verify-refused', {
      reason,
      verifyId: pending.id,
      frameId: pending.frameId,
      generation: pending.generation,
    })
    finalizeVerifyRefusal(pending, reason)
  }

  // Presence evidence belongs to one presentation and one detection session.
  // Clearing it also advances the ownership token, so a stale record can never
  // satisfy a fire or verification boundary even if a caller forgets to null it.
  const clearModelConfirm = () => {
    lastModelConfirmRef.current = null
    autoPresentationRef.current += 1
    invalidateFrozenVerification('presentation-changed')
  }

  // How old the tracker's last *distinct camera exposure* is. A tracker that
  // keeps succeeding on one frozen frame is not fresh, however many animation
  // frames it has cost; null means no exposure was ever seen, which is not
  // evidence of presence either.
  const trackerExposureAgeMs = now => exposureAgeMs(exposureClockRef.current, now)

  // The source-frame age of the last usable detector confirmation. Presence is
  // measured from the frame the detector saw, never from result arrival.
  const confirmAgeMsNow = () => {
    const frameAt = lastModelConfirmRef.current?.frameAt
    if (frameAt == null || !Number.isFinite(frameAt)) return null
    return Math.max(0, Math.round(performance.now() - frameAt))
  }

  // A camera stream/setting boundary: resolution, lens or a new stream. The
  // generation lets an attempt say which stream produced its pixels, so a
  // mid-session renegotiation is not silently averaged with the previous one.
  const noteStreamChange = (reason, { bump = true } = {}) => {
    const track = streamRef.current?.getVideoTracks?.()[0]
    const settings = track?.getSettings?.() || {}
    if (bump) streamGenerationRef.current += 1
    // A new stream is a new camera: the previous frame is not a valid
    // comparison, and a standing stillness report must not survive it. Any
    // absence window describes pixels from the old stream, so it is dropped;
    // the presentation latch itself is not a new presentation and survives.
    autoStateRef.current.absenceCandidate = null
    autoStateRef.current.absenceLastFrameAt = null
    autoStateRef.current.lastUsableFrameAt = null
    autoStateRef.current.lastUsableStream = null
    autoStateRef.current.absentSince = null
    recordDiagEvent('stream', {
      reason,
      generation: streamGenerationRef.current,
      width: settings.width ?? null,
      height: settings.height ?? null,
      frameRate: settings.frameRate ?? null,
      facingMode: settings.facingMode ?? null,
      resizeMode: settings.resizeMode ?? null,
      hasDeviceId: Boolean(settings.deviceId),
    })
  }

  // Downscale an acquisition source into a full-frame witness. `source` is the
  // capture's snapshot, so the witness and the crop describe one moment.
  const drawWitnessCanvas = (source, width, height) => {
    if (!source || !width || !height) return null
    try {
      const scale = Math.min(1, WITNESS_EDGE / Math.max(width, height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height)
      return canvas
    } catch {
      return null
    }
  }

  // One immutable copy of the decoded video frame: a single drawImage, which
  // cannot straddle two camera frames. The padded crop and the witness are then
  // both drawn from this canvas instead of twice from the live element, so a
  // camera frame arriving between the two draws can no longer leave a witness
  // that describes a different moment than the stored crop. The buffer is
  // reused by the next capture; the crop and the downscaled witness are their
  // own copies, made before that overwrite.
  const snapshotVideoFrame = video => {
    if (!video?.videoWidth || !video?.videoHeight) return null
    try {
      const width = video.videoWidth
      const height = video.videoHeight
      let canvas = snapshotCanvasRef.current
      if (!canvas) {
        canvas = document.createElement('canvas')
        snapshotCanvasRef.current = canvas
      }
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) return null
      context.drawImage(video, 0, 0, width, height)
      snapshotSeqRef.current += 1
      return {
        canvas,
        width,
        height,
        // Unique within this page session, so the attempt record names the
        // exact snapshot both derived images came from.
        id: `sn-${snapshotSeqRef.current}`,
        frameTime: video.currentTime,
      }
    } catch {
      return null
    }
  }

  // What the attempt record states about the capture's pixels: which snapshot
  // the crop and the witness were both drawn from, and that they share it. A
  // report can then show that the pairing was structural, not assumed.
  const snapshotRecord = (snapshot, source) => ({
    id: snapshot.id,
    source,
    width: snapshot.width,
    height: snapshot.height,
    frameTime: snapshot.frameTime ?? null,
    shared: true,
  })

  // Encode and keep a witness only for a capture that actually staged. The
  // attempt id and frame identity are carried verbatim so the server's filename
  // can never pair the witness with another capture.
  const commitWitness = (canvas, { attemptId, frameKey, capturedAt }) => {
    const key = witnessKey(frameKey)
    if (!canvas || !attemptId || !key) return
    encodeWitnessJpeg(canvas, WITNESS_QUALITY).then(jpegBase64 => {
      if (!jpegBase64 || !mountedRef.current) return
      const added = addWitnessFrame(witnessStoreRef.current, {
        attemptId,
        frameKey: key,
        capturedAt,
        jpegBase64,
      })
      if (added) setWitnessCount(summarizeWitnesses(witnessStoreRef.current).frames)
    }).catch(() => {})
  }

  // Keep the detector's own input frame for a refused automatic attempt whose
  // detector result was unusable (`soft`, `no-quad`, ...). The frame is the
  // retained copy of the exact pixels the detector saw — never a fresh video
  // grab, which would show a newer scene than the corners were measured on —
  // and it is filed under `rej-{session}-{seq}`, distinct from every staged
  // capture's key. Nothing is uploaded here: Send witnesses is the opt-in.
  const retainRejectedFrame = reason => {
    const result = liveResultRef.current
    if (!result || result.usable) return
    const retained = retainedFrameRef.current
    if (!retained) return
    const decision = retainedFrameDecision({
      retainedSeq: retained.seq ?? null,
      resultSeq: result.seq ?? null,
    })
    if (!decision.ok) return
    const canvas = drawWitnessCanvas(retained.canvas, retained.width, retained.height)
    if (!canvas) return
    const session = diagRef.current.sessionToken
      || (diagRef.current.sessionToken = newSessionToken())
    encodeWitnessJpeg(canvas, WITNESS_QUALITY).then(jpegBase64 => {
      if (!jpegBase64 || !mountedRef.current) return
      // Read the ring at resolution time: a Send completed while this encode
      // was in flight would otherwise file the frame into a discarded store.
      const added = addRejectedFrame(witnessStoreRef.current, {
        session,
        seq: result.seq,
        reason,
        detectorReason: result.unusableReason ?? null,
        capturedAt: new Date().toISOString(),
        jpegBase64,
      })
      if (added) setRejectedCount(summarizeWitnesses(witnessStoreRef.current).rejected)
    }).catch(() => {})
  }

  const [status, setStatus] = useState('idle')
  const [cameraError, setCameraError] = useState('')
  const [largeUploadWarning, setLargeUploadWarning] = useState(false)
  const [detectorStatus, setDetectorStatus] = useState('idle')
  const [detectorRuntimeActive, setDetectorRuntimeActive] = useState('')
  const [liveDetection, setLiveDetection] = useState(false)
  const [liveResult, setLiveResult] = useState(null)
  const [confirmPulseUntil, setConfirmPulseUntil] = useState(0)
  const [witnessCount, setWitnessCount] = useState(0)
  // Refused automatic attempts whose detector frame is held for review; sent by
  // the same Send witnesses action, never on their own.
  const [rejectedCount, setRejectedCount] = useState(0)
  const [attempts, setAttempts] = useState([])
  // The execution inventory the attempts were logged under. Browser facts are
  // read at mount; the detector's thread grant is filled by its first `ready`.
  const [detectAgeMs, setDetectAgeMs] = useState(null)
  // Auto-capture is the mode this page exists for; forgetting it on every reload
  // costs the user a step they will not always remember. Persisted like the other
  // preferences, and only applied once live detection actually starts.
  // Live scan is automatic capture.
  const [autoCapture, setAutoCapture] = useState(true)
  // Automatic capture always uses the 'framing' rule: fresh geometry, presence,
  // edge containment, size and the stability hold. The historical 'quad' rule
  // (adding the aspect heuristic and detector corroboration) still gates a
  // manual tap. The choice was a setting until 2026-12-02; framing won the
  // 2026-11-27 outcome test. Same eleven cards under both policies on the collector's phone: quad staged 13 of 24 attempts (54%) and
  // refused 7 times on the aspect heuristic; framing staged 15 of 18 (83%) with
  // refusals only for staleness and corroboration. Median time to stage was the same
  // within noise. Both runs were then scanned and the 22 captures that survived to the
  // tray all identified the right card, including a top loader and a card held upside
  // down. That is one operator, one phone, one session: enough to make framing the Dev
  // default, not enough to call it generally safer. Freshness and containment stay
  // enforced in both.
  // The stability hold is 400 ms. A 700 ms trial arm was a setting until
  // 2026-12-02 and was used in 3 of 32 sessions.
  const holdDurationRef = useRef(DEFAULT_HOLD_DURATION_MS)
  const [autoDisarmed, setAutoDisarmed] = useState(false)
  const [autoHoldStartTs, setAutoHoldStartTs] = useState(null)
  const [quadSource, setQuadSource] = useState(null)
  const [captureBeatAt, setCaptureBeatAt] = useState(null)
  // The busy flag's render-side mirror: the "Next card" action must be shown
  // disabled while a capture still owns the camera, so the collector can see why
  // it is unavailable instead of pressing a button that silently does nothing.
  const [captureInFlight, setCaptureInFlight] = useState(false)
  const [captureNote, setCaptureNote] = useState('')
  // Pill copy the ring cannot explain on its own: the cause of the last
  // automatic refusal, and whether a fresh detection is being requested. The
  // overlay owns the 900 ms persistence; the page only owns these states.
  const [captureRefusal, setCaptureRefusal] = useState(null)
  const [captureRechecking, setCaptureRechecking] = useState(false)
  // One throttle for the `edge-advisory` recording, shared by the live hint and
  // the captured samples so a recording can count how often the advisory fired.
  // Created lazily: its thresholds are the module constants above.
  const edgeAdvisoryLogRef = useRef(null)
  const edgeAdvisoryLog = () => {
    if (!edgeAdvisoryLogRef.current) {
      edgeAdvisoryLogRef.current = createEdgeAdvisoryLog({
        minEdge: CAPTURE_EDGE_MIN,
        advisory: CAPTURE_EDGE_ADVISORY,
      })
    }
    return edgeAdvisoryLogRef.current
  }
  const [soundOn, setSoundOn] = useState(isCaptureSoundEnabled)
  // Paused: the camera stays on but nothing is tracked, named or captured;
  // the preview is greyed under a pause icon until the collector resumes.
  const [scanPaused, setScanPaused] = useState(false)
  const scanPausedRef = useRef(false)
  const [receiptCorners, setReceiptCorners] = useState(null)
  const [dockAnnouncement, setDockAnnouncement] = useState('')
  const [flight, setFlight] = useState(null)
  const flightTokenRef = useRef(0)
  // Sequence is assigned once when an item is staged and never recomputed from
  // recognition, upload or decode completion. Rotation is snapshotted from the
  // session default at the same moment, so changing the default later leaves
  // existing items exactly as they are.
  const sequenceRef = useRef(0)
  const [sessionRotation, setSessionRotation] = useState(null)
  const sessionRotationRef = useRef(sessionRotation)
  sessionRotationRef.current = sessionRotation
  // Unsent captures outlive the route: the tray store mirrors them into
  // IndexedDB and the mount effect rebuilds them before the camera can start.
  // `retakeSlotRef` names the one slot the next staged photo replaces; the stall
  // watch is the 2 s fallback's clock.
  const trayStoreRef = useRef(null)
  const retakeSlotRef = useRef(null)
  const stallWatchRef = useRef(null)
  const [trayMessage, setTrayMessage] = useState(null)
  const [restoringTray, setRestoringTray] = useState(true)
  const [stallFallback, setStallFallback] = useState(null)
  // A stall cancelled by the collector disarms the same latch a capture does, but
  // nothing was captured: the standing notice must not claim one.
  const [latchCancelled, setLatchCancelled] = useState(false)
  const [inspectedId, setInspectedId] = useState(null)
  const sheetOpenRef = useRef(false)
  const [removedNotice, setRemovedNotice] = useState(null)
  const removedNoticeRef = useRef(null)
  removedNoticeRef.current = removedNotice
  const removedTimerRef = useRef(null)
  // A detected card has been captured and the latch has not been released since:
  // settings changes and a detector restart must keep such a card latched.
  const capturedCardRef = useRef(false)
  const lastStagedAtRef = useRef(0)
  const [pending, setPending] = useState([])
  const [batchScanning, setBatchScanning] = useState(false)
  const [batchScanMessage, setBatchScanMessage] = useState('')
  const [batchScanError, setBatchScanError] = useState('')

  pendingRef.current = pending
  liveDetectionRef.current = liveDetection
  autoCaptureRef.current = autoCapture
  const inspectedItem = inspectedId
    ? pending.find(item => item.id === inspectedId) || null
    : null
  const sheetOpen = inspectedItem != null

  // Inspecting a capture pauses auto-capture without touching the user's mode
  // or re-arming anything. Closing drops any hold window that elapsed while the
  // sheet covered the preview, so the same unchanged card is not captured again.
  useEffect(() => {
    sheetOpenRef.current = sheetOpen
    const state = autoStateRef.current
    // Inspecting a capture is a mid-hold pause, not an unnamed disappearance:
    // record the reset with its cause like every other end of a hold.
    if (sheetOpen && state.anchorTs != null) {
      recordDiagEvent('hold-reset', {
        reason: 'inspect-sheet',
        heldMs: Math.max(0, Math.round(performance.now() - state.anchorTs)),
        step: null,
        total: null,
      })
    }
    state.anchorCorners = null
    state.anchorTs = null
    state.lastCorners = null
    state.lastQualifyingTs = null
    state.smoothedCorners = null
    setAutoHoldStartTs(null)
    // The card the notice was about is no longer being held.
    showDuplicateNotice(null)
    if (autoFireTimerRef.current != null) {
      window.clearInterval(autoFireTimerRef.current)
      autoFireTimerRef.current = null
    }
  }, [sheetOpen])


  // Any tap on the page re-wakes the capture sounds. The phone can suspend
  // the audio (screen lock, a call, another app's sound) and only a gesture
  // may resume it; the capture itself is usually automatic, so without this
  // the blip could stay silent for the rest of the sitting.
  useEffect(() => {
    if (!soundOn) return undefined
    const wake = () => primeCaptureAudio()
    document.addEventListener('pointerdown', wake, { passive: true })
    return () => document.removeEventListener('pointerdown', wake)
  }, [soundOn])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const stream = streamRef.current
      streamRef.current = null
      stream?.getTracks().forEach(track => track.stop())
      pendingRef.current.forEach(revokeItemPreviews)
      const removed = removedNoticeRef.current
      revokeItemPreviews(removed?.item)
      window.clearTimeout(removedTimerRef.current)
      window.clearTimeout(liveTimerRef.current)
      window.clearInterval(motionTimerRef.current)
      window.clearInterval(autoFireTimerRef.current)
      window.clearInterval(diagTimerRef.current)
      pendingCaptureRetryRef.current?.(false)
      if (trackerRafRef.current != null) window.cancelAnimationFrame(trackerRafRef.current)
      trackerRef.current?.reset()
      liveDetectionRef.current = false
      detectorWorkerRef.current?.terminate()
      detectorWorkerRef.current = null
      // Recognition polls outlive the tray item's scan request; stop them with
      // the page so a closed tab leaves no timers behind.
      recognitionJobsRef.current.forEach(watch => {
        if (watch?.timer != null) window.clearTimeout(watch.timer)
      })
      recognitionJobsRef.current.clear()
    }
  }, [])

  // Leaving Live scan must not throw away photos that were never sent. The
  // tray is mirrored into IndexedDB and rebuilt here, before the camera can
  // start, with the same ids and staging order it was left in. A store that
  // cannot be opened or written leaves the page on the in-memory tray and says
  // so once — the collector can still capture, they just cannot leave.
  useEffect(() => {
    const store = createTrayStore({
      userId: user?.id ?? null,
      onUnavailable: copy => {
        if (mountedRef.current) setTrayMessage({ kind: 'storage', copy })
      },
    })
    trayStoreRef.current = store
    let cancelled = false

    const restore = async () => {
      const records = await store.restore()
      if (cancelled || !mountedRef.current) return
      const items = []
      for (const record of records) {
        const item = trayItemFromRecord(record)
        if (!item) continue
        items.push(item)
        // Staging persists before the image probe resolves, so a restored item
        // usually has no dimensions yet. Measure them from its own preview so the
        // inspection sheet shows the same contained card it did before the reload.
        if (!item.width || !item.height) {
          readDimensions(item.previewUrl, (width, height) => {
            if (!width || !height || cancelled || !mountedRef.current) return
            setPending(prev => prev.map(entry => (
              entry.id === item.id ? { ...entry, width, height } : entry
            )))
          })
        }
      }
      if (items.length === 0) return
      // A capture staged while the read was in flight keeps its slot. Sequence is
      // the tray's ordering key, so a restored item can never reuse a number that
      // is already in the tray: a colliding item is moved above the current
      // counter, preserving the restored order among themselves.
      const existing = pendingRef.current
      const known = new Set(existing.map(item => item.id))
      const taken = new Set(existing.map(item => item.sequence))
      let next = Math.max(
        sequenceRef.current,
        items.reduce((max, item) => Math.max(max, item.sequence), 0),
      )
      const additions = []
      for (const item of items) {
        if (known.has(item.id)) continue
        let sequence = item.sequence
        if (taken.has(sequence)) {
          next += 1
          sequence = next
        }
        taken.add(sequence)
        additions.push(sequence === item.sequence ? item : { ...item, sequence })
      }
      if (additions.length === 0) return
      setPending(prev => {
        const liveIds = new Set(prev.map(item => item.id))
        const liveSequences = new Set(prev.map(item => item.sequence))
        const fresh = additions.filter(item => (
          !liveIds.has(item.id) && !liveSequences.has(item.sequence)
        ))
        return fresh.length === 0 ? prev : [...prev, ...fresh]
      })
      sequenceRef.current = Math.max(sequenceRef.current, next)
      // A restored tray shows corrected thumbnails too.
      additions.forEach(item => serverPreviewRef.current?.(item))
      setTrayMessage({
        kind: 'restored',
        copy: `Restored ${additions.length} unsent capture${additions.length === 1 ? '' : 's'}`,
      })
    }

    restore()
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setRestoringTray(false)
      })

    return () => {
      cancelled = true
      if (trayStoreRef.current === store) trayStoreRef.current = null
    }
  }, [user?.id])

  // Tick the detect-age readout while live. The overlay animates its own hold
  // progress, so this is the only thing that needs a clock here.
  useEffect(() => {
    if (!liveDetection) return undefined
    const tick = () => {
      setDetectAgeMs(
        lastDetectionAtRef.current == null
          ? null
          : performance.now() - lastDetectionAtRef.current,
      )
    }
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [liveDetection])

  const stopTrackerLoop = useCallback(() => {
    if (trackerRafRef.current != null) {
      window.cancelAnimationFrame(trackerRafRef.current)
      trackerRafRef.current = null
    }
    trackerRef.current?.reset()
    tentativeRef.current = null
    trackInLostRef.current = false
    trackedQuadRef.current = null
    trackerFailuresRef.current = 0
    trackerFpsRef.current = null
    trackerLoopTsRef.current = null
    exposureClockRef.current = createExposureClock()
    trackerStatsRef.current = { hits: 0, attempts: 0, reason: 'frame' }
    setDetectAgeMs(null)
  }, [])

  // Draw each fresh model quad; the tracker takes over imperatively afterwards.
  // An unusable result no longer clears the outline outright: the tracker is the
  // better authority on whether a card is there, and blanking on every unusable
  // detection made the box blink about once a second. Clear only when the tracker
  // has nothing either, and let the tracker's own loss grace do the rest.
  useEffect(() => {
    if (!liveResult) return
    if (liveResult.usable) {
      if (!trackedQuadRef.current) applyQuadToPolygon(liveResult.corners)
      return
    }
    if (!trackedQuadRef.current) applyQuadToPolygon(null)
  }, [liveResult])

  // A phone browser freezes timers and animation frames while the page is hidden:
  // switching apps or locking the screen for a minute returns a page whose loop is
  // parked, whose motion baseline is minutes stale and whose hold is mid-window.
  // On return, drop that state and ask for a look immediately.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      if (!liveDetectionRef.current) return
      if (autoStateRef.current.anchorTs != null) {
        recordDiagEvent('hold-reset', {
          reason: 'visibility-resume',
          heldMs: Math.max(0, Math.round(performance.now() - autoStateRef.current.anchorTs)),
          step: null,
          total: null,
        })
      }
      lastDetectionAtRef.current = null
      lastUsableAtRef.current = performance.now()
      motionLastGrayRef.current = null
      motionScoreRef.current = Infinity
      liveParkedRef.current = false
      liveInFlightRef.current = false
      // Resuming is not a new presentation. Clearing the hold window is right —
      // its clock and motion baseline are stale — but re-arming is not: a card
      // that was already captured must stay disarmed until the card leaves the
      // frame (appearance re-arming is off by default), or a background/resume
      // would stage it again.
      const resume = resumeAutoState(autoStateRef.current, {
        captured: capturedCardRef.current,
      })
      autoStateRef.current = resume.state
      // The hold was judged on frames from before the pause, and the presence
      // record describes one of them. Neither may outlive the pause: the next
      // capture must be justified by a fresh detector result.
      clearModelConfirm()
      autoExposureKeyRef.current = null
      strikeFrameKeyRef.current = null
      fireWaitLogRef.current = ''
      if (resume.ignored) {
        recordDiagEvent('resume-disarmed', { reason: 'presentation-unchanged' })
      }
      setAutoHoldStartTs(null)
      liveScheduleRef.current?.(0)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  // The overlay fades its own success beat; this only bounds how long the
  // 'captured' phase can stay on the page's books.
  useEffect(() => {
    if (captureBeatAt == null) return undefined
    const timer = window.setTimeout(() => setCaptureBeatAt(null), CAPTURE_BEAT_MS)
    return () => window.clearTimeout(timer)
  }, [captureBeatAt])

  // ── live-detection recording ────────────────────────────────────────────
  // Ring buffer of what the detector and tracker are doing, plus a small JPEG
  // every tenth second. Nothing leaves the phone until Send diagnostics.
  function buildDiagMeta() {
    const video = videoRef.current
    const track = streamRef.current?.getVideoTracks?.()[0]
    const settings = track?.getSettings?.() || {}
    const capabilities = track?.getCapabilities?.() || {}
    const pick = (source, keys) => Object.fromEntries(
      keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]),
    )
    return {
      recorded_at: new Date().toISOString(),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      video: { width: video?.videoWidth ?? null, height: video?.videoHeight ?? null },
      track: {
        settings: pick(settings, ['width', 'height', 'frameRate', 'facingMode', 'resizeMode']),
        capabilities: pick(capabilities, ['width', 'height', 'frameRate']),
      },
      user_agent: navigator.userAgent,
      device_pixel_ratio: window.devicePixelRatio,
      screen: { width: window.screen?.width ?? null, height: window.screen?.height ?? null },
      detector_runtime: detectorRuntimeActive || DETECTOR_RUNTIME,
      detector_grant: detectorGrantRef.current,
      perf_flags: perfFlagsRef.current,
      min_card_area: MIN_CARD_AREA,
      capture_policy: capturePolicyRef.current,
      advance_mode: 'next-motion-identity',
      session_token: diagRef.current.sessionToken,
      stream_generation: streamGenerationRef.current,
      witness: {
        edge: WITNESS_EDGE,
        quality: WITNESS_QUALITY,
        limit: WITNESS_LIMIT,
        // Refused automatic attempts keep the detector's input frame under
        // `rej-{session}-{seq}`, newest this many only.
        rejected_limit: REJECTED_LIMIT,
      },
      // Consecutive tracked frames that satisfy the framing policy's presence
      // guard when no recent detector quad is available.
      framing_presence_hits: TRACKER_FALLBACK_HITS,
      // The quad policy's automatic-capture gate, including that its aspect
      // band is compared against min(r, 1/r). Under 'framing' only edge_min is
      // enforced; the aspect band and detector corroboration are dropped.
      capture_gate: {
        edge_min: CAPTURE_EDGE_MIN,
        aspect_min: CAPTURE_ASPECT_MIN,
        aspect_max: CAPTURE_ASPECT_MAX,
        aspect_orientation_normalised: true,
      },
      // Exactly which gates each policy applies, so a recording cannot be read
      // against the wrong rule.
      policy_gates: POLICY_GATES,
      // Hold-window thresholds, so a recording can be read against the rule that
      // produced its hold-reset events.
      auto_hold: {
        // The arm this recording ran under, plus the thresholds that never vary
        // between arms.
        stable_ms: holdDurationRef.current,
        hold_arm: holdArm(holdDurationRef.current),
        step_speed: AUTO_STEP_SPEED,
        step_dt_max_ms: AUTO_STEP_DT_MAX_MS,
        total_move: AUTO_TOTAL_MOVE,
        gap_ms: AUTO_STABLE_GAP_MS,
      },
      // What may release the latch after a capture (one path since 2026-12-02).
      auto_rearm: {
        policy: 'next-motion-identity',
        motion_rule: CARD_MOTION_RULE,
        identity_rule: IDENTITY_RULE,
      },
      tracker: {
        TRACK_MAX_EDGE,
        PATCH_RADIUS,
        SEARCH_RADIUS,
        FIRST_TRACK_RADIUS,
        TRACK_MAX_MISSES,
        TRACK_LOST_AFTER,
        TRACK_KEEP_MS,
        TRACK_AGREE_MAX,
        TRACK_PHASE_MAX_AGE_MS,
        TENTATIVE_CONFIRM_TRACKS,
        TENTATIVE_MAX_MISSES,
        MAX_FRAME_MOVE,
        MAX_PATCH_MSE_FLOOR,
        PATCH_VARIANCE_RATIO,
        MIN_AREA_RATIO,
        MAX_AREA_RATIO,
      },
    }
  }

  function captureDiagFrame() {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return null
    const scale = Math.min(1, DIAG_SNAPSHOT_EDGE / Math.max(video.videoWidth, video.videoHeight))
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    let canvas = diagSnapshotCanvasRef.current
    if (!canvas) canvas = document.createElement('canvas')
    diagSnapshotCanvasRef.current = canvas
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    canvas.getContext('2d').drawImage(video, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', 0.6)
  }

  function trimDiagPayload(diag) {
    const estimate = () => JSON.stringify({
      meta: diag.meta,
      samples: diag.samples,
      events: diag.events,
    }).length
    // Oldest frames go first, then the oldest events; meta and the sample
    // timeline are the last things to lose detail.
    while (estimate() > DIAG_MAX_PAYLOAD_BYTES) {
      const oldestFrame = diag.samples.find(sample => sample.frame)
      if (oldestFrame) {
        delete oldestFrame.frame
        diag.frames = Math.max(0, diag.frames - 1)
        continue
      }
      if (diag.events.length > 0) {
        diag.events.shift()
        diag.droppedEvents += 1
        continue
      }
      break
    }
  }


  function recordDiagEvent(type, payload = {}) {
    try {
      const diag = diagRef.current
      if (diag.startedAt == null) return
      if (diag.sessionToken == null) diag.sessionToken = newSessionToken()
      // Capture events must always say which policy produced them, so the
      // policy is attached here instead of at every call site.
      const policyFields = type === 'capture' || type === 'capture-attempt'
        ? { policy: capturePolicyRef.current }
        : {}
      const seq = diag.nextEventId++
      // `id`/`seq` are monotonic for the recording: a wrapped buffer keeps a
      // gap in the ID sequence, which `droppedEvents` explains instead of
      // hiding. `seq` is the same counter under the name the chunk transport
      // dedupes by, so it must never come from a payload — a detector frame in
      // a payload is `frameSeq` (see `buildDiagEvent`).
      const event = buildDiagEvent({
        seq,
        t: Math.round(performance.now() - diag.startedAt),
        type,
        session: diag.sessionToken,
        presentation: autoPresentationRef.current,
        // Which re-arm rule produced this event stream. Stamped on every event
        // (not just the re-arm ones) because a recording must never be read
        // against a rule it was not collected under.
        rearmPolicy: 'next-motion-identity',
        policy: policyFields.policy ?? null,
        payload,
      })
      diag.events.push(event)
      while (diag.events.length > DIAG_MAX_EVENTS) {
        diag.events.shift()
        diag.droppedEvents += 1
      }
      trimDiagPayload(diag)
    } catch {
      // Diagnostics must never break the live path.
    }
  }

  function takeDiagSample() {
    try {
      const diag = diagRef.current
      const now = performance.now()
      if (diag.startedAt == null) diag.startedAt = now
      if (!diag.meta) diag.meta = buildDiagMeta()

      const model = liveResultRef.current
      const tracked = trackedQuadRef.current
      const quad = tracked || (model?.usable ? model.corners : null)
      const stats = trackerStatsRef.current
      const holdTs = autoStateRef.current.anchorTs
      const sample = {
        t: Math.round(now - diag.startedAt),
        detectMs: model?.ms ?? null,
        sharpness: Number.isFinite(model?.sharpness) ? Number(model.sharpness.toFixed(4)) : null,
        area: Number.isFinite(model?.area) ? Number(model.area.toFixed(4)) : null,
        source: quad ? (quadSourceRef.current || 'none') : 'none',
        trackFps: trackerFpsRef.current ? Math.round(1000 / trackerFpsRef.current) : 0,
        trackHits: stats.hits,
        trackAttempts: stats.attempts,
        trackReason: stats.reason,
        phase: diagPhaseRef.current,
        phaseReason: phaseReasonRef.current,
        modelUnusableReason: model?.unusableReason ?? null,
        detectAgeMs: lastDetectionAtRef.current == null
          ? null
          : Math.round(now - lastDetectionAtRef.current),
        detectParts: model?.detectParts ?? null,
        trackMs: trackerFrameMsRef.current,
        frameReads: takeTrackerReadStats(),
        perf: takePerfSample(),
        modelIntervalMs: modelIntervalMsRef.current,
        parked: liveParkedRef.current,
        hunting: !model?.usable,
        liveScheduleMs: liveScheduleMsRef.current,
        quad: quad ? quad.map(([x, y]) => [Number(x.toFixed(4)), Number(y.toFixed(4))]) : null,
        holdMs: holdTs == null ? null : Math.round(now - holdTs),
        holdElapsedMs: holdTs == null ? null : Math.round(now - holdTs),
        holdDrift: lastHoldDriftRef.current,
        holdSource: autoStateRef.current.lastSource || 'tracked',
        trackMisses: trackerFailuresRef.current,
        confirmAgeMs: lastConfirmTsRef.current == null
          ? null
          : Math.round(now - lastConfirmTsRef.current),
        motionScore: Number.isFinite(motionScoreRef.current)
          ? Math.round(motionScoreRef.current * 10) / 10
          : null,
        trackerIntervalMs: trackerFpsRef.current == null
          ? null
          : Math.round(trackerFpsRef.current),
      }

      // Monotonic cadence: an array-length modulo freezes once the sample
      // ring is full, which silently stopped snapshots halfway through.
      diag.taken = (diag.taken || 0) + 1
      if (diag.taken % DIAG_SNAPSHOT_EVERY === 0) {
        const frame = captureDiagFrame()
        if (frame) {
          sample.frame = frame
          diag.frames += 1
        }
      }

      diag.samples.push(sample)
      while (diag.samples.length > DIAG_MAX_SAMPLES) {
        const dropped = diag.samples.shift()
        if (dropped?.frame) diag.frames = Math.max(0, diag.frames - 1)
      }
      trimDiagPayload(diag)
    } catch {
      // A broken sample must never break the live loop.
    }
  }

  function startDiagRecorder() {
    if (diagTimerRef.current != null) return
    diagSampleRef.current = takeDiagSample
    const diag = diagRef.current
    if (diag.startedAt == null) diag.startedAt = performance.now()
    if (diag.sessionToken == null) diag.sessionToken = newSessionToken()
    // The settings the recording starts under, without claiming a change.
    noteStreamChange('session-start', { bump: false })
    lastPhaseRef.current = null
    recordDiagEvent('phase', {
      phase: diagPhaseRef.current,
      reason: phaseReasonRef.current,
    })
    diagTimerRef.current = window.setInterval(() => diagSampleRef.current?.(), DIAG_SAMPLE_MS)
  }

  function stopDiagRecorder() {
    if (diagTimerRef.current != null) {
      window.clearInterval(diagTimerRef.current)
      diagTimerRef.current = null
    }
  }



  // Witnesses are sent deliberately, beside the diagnostics recording, not
  // bundled into the session report: the images cost their own request and the
  // collector should see that upload happen. This action is also the opt-in for
  // the rejected detector frames, which are never uploaded on their own.
  async function sendWitnesses() {
    const store = witnessStoreRef.current
    if ((!store.frames.length && !store.rejected.length) || witnessSendingRef.current) return
    witnessSendingRef.current = true
    try {
      const requests = buildWitnessRequests(store, { includeRejected: true })
      if (!requests.length) {
        return
      }
      let accepted = 0
      let rejectedSent = 0
      for (const request of requests) {
        rejectedSent += request.captures.filter(entry => entry.kind === 'rejected').length
        const result = await uploadLiveScanWitnesses(request)
        // The server accepts an identical re-upload as a no-op and refuses a
        // different frame for the same key, so a retried send is safe.
        accepted += Number(result?.accepted ?? result?.saved) || 0
      }
      // Sent witnesses are durable on the server; drop the in-memory copies so
      // a second click sends only what has been staged since, and the count is
      // an honest "pending" rather than a history.
      witnessStoreRef.current = createWitnessStore()
      setWitnessCount(0)
      setRejectedCount(0)
    } catch (error) {
    } finally {
      witnessSendingRef.current = false
    }
  }

  const toggleCaptureSound = () => {
    const next = !soundOn
    setSoundOn(next)
    setCaptureSoundEnabled(next)
    // Unmuting is a user gesture, so it may also lift a parked AudioContext.
    if (next) primeCaptureAudio()
  }

  // Card motion (utils/cardMotionShadow.js). After each capture it follows the
  // captured card's own texture and releases the latch when the card has gone,
  // or a detected card is somewhere the captured one is not (tryMotionAdvance).
  // Always on since 2026-12-02: it is one of the three ways to the next card.
  const motionShadowOnRef = useRef(true)
  const motionShadowRef = useRef(null)
  const motionShadowLoopRef = useRef(null)
  const motionShadowStatusKeyRef = useRef('')

  const motionShadow = () => {
    if (!motionShadowRef.current) {
      motionShadowRef.current = createCardMotionShadow({
        onEvent: (type, payload) => {
          recordDiagEvent(type, payload)
          // A camera renegotiation (the perf A/B run switching size) changes the
          // frame size under the shadow, which then stops. While the card is
          // still latched it is re-seeded on the card in view under the same
          // capture; left stopped, card motion could never advance again
          // (2026-12-02 phone run: latched for good once identity was offline).
          if (type === 'motion-stop' && payload?.reason === 'frame-size') {
            const attemptId = payload.attemptId ?? null
            window.setTimeout(() => reseedMotionShadowRef.current?.(attemptId), 0)
          }
        },
      })
    }
    return motionShadowRef.current
  }

  // Re-render only when the readout would change, not on every step.
  const publishMotionShadowStatus = () => {
    const current = motionShadowRef.current?.status ?? null
    const key = current?.active
      ? `${current.state}|${current.mode}|${current.wouldRearm?.by ?? ''}|${Math.round((current.visible ?? 0) * 10)}`
      : 'off'
    if (key === motionShadowStatusKeyRef.current) return
    motionShadowStatusKeyRef.current = key
  }

  const stopMotionShadowLoop = () => {
    const handle = motionShadowLoopRef.current
    motionShadowLoopRef.current = null
    if (!handle) return
    if (handle.kind === 'video') videoRef.current?.cancelVideoFrameCallback?.(handle.id)
    else window.cancelAnimationFrame(handle.id)
  }

  const stopMotionShadow = reason => {
    stopMotionShadowLoop()
    motionShadowRef.current?.stop(reason)
    publishMotionShadowStatus()
  }

  // Its own loop: the box tracker's loop stops after repeated misses, which is
  // exactly when a panned-away card needs following.
  const scheduleMotionShadow = () => {
    if (motionShadowLoopRef.current) return
    const video = videoRef.current
    const tick = () => {
      motionShadowLoopRef.current = null
      const shadow = motionShadowRef.current
      if (!shadow?.active || !motionShadowOnRef.current || !liveDetectionRef.current) return
      try {
        const sample = readTrackerGray(videoRef.current)
        if (sample) shadow.observe(sample)
      } catch {
        // A failed frame read is skipped; the next frame is judged instead.
      }
      publishMotionShadowStatus()
      tryMotionAdvance()
      scheduleMotionShadow()
    }
    // One callback per decoded frame where the browser offers it (not Firefox
    // for Android); otherwise animation frames, deduplicated by frame time.
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      motionShadowLoopRef.current = { kind: 'video', id: video.requestVideoFrameCallback(tick) }
    } else {
      motionShadowLoopRef.current = { kind: 'raf', id: window.requestAnimationFrame(tick) }
    }
  }

  const reseedMotionShadowRef = useRef(null)
  reseedMotionShadowRef.current = attemptId => {
    if (!autoStateRef.current.disarmed || motionShadowRef.current?.active) return
    const corners = trackedQuadRef.current ?? (liveResultRef.current?.usable ? liveResultRef.current.corners : null)
    if (!corners) return
    recordDiagEvent('motion-reseed', { attemptId, reason: 'frame-size' })
    seedMotionShadow(corners, attemptId)
  }

  const seedMotionShadow = (corners, attemptId) => {
    if (!motionShadowOnRef.current || !liveDetectionRef.current || !Array.isArray(corners)) return
    try {
      const sample = readTrackerGray(videoRef.current)
      if (!sample) return
      if (motionShadow().seed({ ...sample, quad: corners, attemptId })) scheduleMotionShadow()
      publishMotionShadowStatus()
    } catch {
      // Measurement only: a failed seed leaves the capture untouched.
    }
  }

  // A detector result describes the frame posted at `postedAt`, ~300 ms ago.
  const judgeMotionShadow = (result, resultFrame, seq) => {
    const shadow = motionShadowRef.current
    if (!shadow?.active || !result?.usable || !resultFrame || resultFrame.seq !== seq) return
    try {
      shadow.judge({ corners: result.corners, sourceAt: resultFrame.postedAt, usable: true })
      publishMotionShadowStatus()
      tryMotionAdvance()
    } catch {
      // Measurement only.
    }
  }

  // In the card-tracking advance mode, the tracker's "would advance" is the
  // collector's Next press made for them: same guards, same re-arm, recorded as
  // `auto-rearm` with reason `card-motion`. Polled from the shadow's own loop
  // and after each judged detection, so an advance that had to wait (a capture
  // still staging, the review sheet open) happens as soon as it is allowed.
  const motionAdvanceAppliedRef = useRef(null)
  const tryMotionAdvance = () => {
    const current = motionShadowRef.current?.status
    if (!current?.active) return
    const decision = motionAdvanceDecision({
      wouldRearm: current.wouldRearm,
      attemptId: current.attemptId,
      appliedFor: motionAdvanceAppliedRef.current,
      autoCapture: autoCaptureRef.current,
      sheetOpen: sheetOpenRef.current,
      disarmed: autoStateRef.current.disarmed,
      captureInFlight: captureInFlightRef.current,
      trayFull: trayBlocked(),
    })
    if (decision.markApplied) motionAdvanceAppliedRef.current = current.attemptId
    if (!decision.rearm) return
    rearmAutoCapture()
    // As with Next card: the collector has moved on, so an armed retake of the
    // previous card is abandoned.
    retakeSlotRef.current = null
    setCaptureNote('')
    recordDiagEvent('auto-rearm', {
      reason: 'card-motion',
      by: current.wouldRearm.by,
      sinceSeedMs: current.wouldRearm.sinceSeedMs,
      attemptId: current.attemptId,
    })
  }

  // Live card identity in shadow (utils/cardIdentity.js). While a card is in
  // view, a padded crop of it from the full-resolution video goes to the
  // server's CollectorVision matcher on the identity's own clock: one request
  // at a time, at most every IDENTITY_INTERVAL_MS, and the next one as soon as
  // an answer is back. It does not wait for the detector, which runs about once
  // a second on a phone; the crop follows the tracker's quad, else the latest
  // detector result. The answer is shown above the preview and recorded
  // (`identity-result`, `identity-change`, `identity-would-rearm`). When an
  // accepted card differs from the one just captured, it releases the latch
  // (tryIdentityAdvance), alongside card motion: whichever sees the new card
  // first. It never captures. Frames are not stored on the server.
  const [identityOn, setIdentityOn] = useState(() => Boolean(liveSession?.identityAllowed))
  const identityOnRef = useRef(identityOn)
  const identityStatusStoreRef = useRef(null)
  if (!identityStatusStoreRef.current) identityStatusStoreRef.current = createIdentityStatusStore()
  const identityShadowRef = useRef(null)
  // Mixed sessions: which catalogue's answer to believe, by a vote of recent
  // answers (utils/identityLanguage.js). One per page; a new session starts a
  // new page.
  const languageChooserRef = useRef(null)
  if (!languageChooserRef.current) languageChooserRef.current = createLanguageChooser()
  const identityRequestRef = useRef({ inFlight: false, lastSentAt: null, unavailable: false, seq: 0 })
  const identityCanvasRef = useRef(null)
  const jpegWorkerRef = useRef(null)
  const identityTimerRef = useRef(null)
  const identityTickRef = useRef(null)
  const identityAdvanceRef = useRef(null)
  const [captureLabel, setCaptureLabel] = useState(null)
  // "Already got this one": the card in view is one identity names as a recent
  // capture, so automatic capture holds back (cardIdentity.alreadyCapturedDecision).
  const [duplicateNotice, setDuplicateNotice] = useState(null)
  const duplicateNoticeRef = useRef(null)
  // When automatic capture was last armed, and whether Next card asked for the
  // next capture explicitly (which may then take a card already captured).
  const armedAtRef = useRef(0)
  const duplicateOverrideRef = useRef(false)
  // A card identity names as already in the tray or the scan queue: captured,
  // but flagged as a duplicate to set aside. Set by the check before an
  // automatic capture fires, consumed by that capture's defaults.
  const duplicateCaptureRef = useRef(null)
  const showDuplicateNotice = notice => {
    if ((duplicateNoticeRef.current?.key ?? null) === (notice?.key ?? null)) return
    duplicateNoticeRef.current = notice
    setDuplicateNotice(notice)
  }
  const captureLabelRef = useRef(null)
  // "Already own it": the violet cue on screen, when each capture was taken,
  // and each capture's card already asked about (capture id → card id).
  const [ownedNotice, setOwnedNotice] = useState(null)
  const ownedNoticeTimerRef = useRef(null)
  const captureTimesRef = useRef(new Map())
  const ownedAskedRef = useRef(new Map())
  // What became known about each capture after its shutter, for the labelled
  // corpus (Debug Mode): the name live identity gave it and the alerts that
  // fired. Added to the capture context when the capture is sent.
  const captureLateFactsRef = useRef(new Map())
  const showOwnedNotice = notice => {
    window.clearTimeout(ownedNoticeTimerRef.current)
    setOwnedNotice(notice)
    if (notice) ownedNoticeTimerRef.current = window.setTimeout(() => setOwnedNotice(null), OWNED_CUE_SHOW_MS)
  }
  useEffect(() => () => window.clearTimeout(ownedNoticeTimerRef.current), [])
  // "Set aside" (utils/setAside.js): the teal cue, on its own timer so the two
  // cues never hide one another.
  const [setAsideNotice, setSetAsideNotice] = useState(null)
  const setAsideNoticeTimerRef = useRef(null)
  const showSetAsideNotice = notice => {
    window.clearTimeout(setAsideNoticeTimerRef.current)
    setSetAsideNotice(notice)
    if (notice) setAsideNoticeTimerRef.current = window.setTimeout(() => setSetAsideNotice(null), OWNED_CUE_SHOW_MS)
  }
  useEffect(() => () => window.clearTimeout(setAsideNoticeTimerRef.current), [])
  // A capture flagged as a duplicate (already in the tray or the scan queue):
  // the teal set-aside cue says so, with its chime, and the tray marks it.
  // Review lists it under Set aside from its capture defaults.
  const announceDuplicateCapture = (item, record) => {
    const duplicate = duplicateCaptureReason(item)
    if (!duplicate) return
    const text = setAsideCueText(
      [duplicate],
      undefined,
      undefined,
      level => t(duplicateReasonKey(level)),
    )
    updatePending(item.id, { setAside: { text, card: null, source: 'duplicate' } })
    recordDiagEvent('duplicate-flagged', { attemptId: record?.attemptId ?? null, where: duplicate.where, level: duplicate.level })
    showSetAsideNotice({ token: record?.attemptId ?? item.id, title: t('liveScan.setAsideCue'), detail: text })
    playSetAsideCue()
  }
  // An identity advance that had to wait (a capture still staging, the review
  // sheet open, a full tray). Card motion retries every frame; identity speaks
  // once per capture, so the waiting advance is retried with each answer.
  const identityPendingAdvanceRef = useRef(null)

  // A new card named by identity releases the latch, exactly as card motion
  // does (the same guards and the same once-per-capture marker).
  const tryIdentityAdvance = wouldRearm => {
    const decision = identityAdvanceDecision({
      wouldRearm,
      attemptId: wouldRearm?.attemptId ?? null,
      appliedFor: motionAdvanceAppliedRef.current,
      autoCapture: autoCaptureRef.current,
      sheetOpen: sheetOpenRef.current,
      disarmed: autoStateRef.current.disarmed,
      captureInFlight: captureInFlightRef.current,
      trayFull: trayBlocked(),
    })
    if (decision.markApplied) motionAdvanceAppliedRef.current = wouldRearm.attemptId
    const waiting = ['capture-in-flight', 'tray-full', 'sheet-open'].includes(decision.reason)
    if (!decision.rearm) {
      const pending = identityPendingAdvanceRef.current
      identityPendingAdvanceRef.current = waiting ? wouldRearm : null
      if (decision.reason !== 'next-capture' && pending !== wouldRearm) {
        recordDiagEvent('identity-advance-held', { reason: decision.reason, attemptId: wouldRearm?.attemptId ?? null })
      }
      return
    }
    identityPendingAdvanceRef.current = null
    rearmAutoCapture()
    retakeSlotRef.current = null
    setCaptureNote('')
    recordDiagEvent('auto-rearm', {
      reason: 'card-identity',
      from: wouldRearm.from,
      to: wouldRearm.to,
      attemptId: wouldRearm.attemptId,
    })
  }
  identityAdvanceRef.current = tryIdentityAdvance

  const identityShadow = () => {
    if (!identityShadowRef.current) {
      identityShadowRef.current = createIdentityShadow({
        onEvent: (type, payload) => {
          recordDiagEvent(type, { ...payload, rule: IDENTITY_RULE })
          if (type === 'identity-would-rearm') identityAdvanceRef.current?.(payload)
        },
      })
    }
    return identityShadowRef.current
  }

  const publishIdentityStatus = () => {
    const current = identityShadowRef.current?.status ?? null
    identityStatusStoreRef.current.set(current
      ? {
        ...current,
        unavailable: identityRequestRef.current.unavailable,
        // Three failed requests in a row (a timeout or a network drop): say so,
        // so a latched card is not a mystery. A good answer clears it.
        offline: (identityRequestRef.current.failures ?? 0) >= 3,
      }
      : null)
    // A capture that identity names a moment later still gets its name shown
    // while the capture pop is on screen.
    const label = captureLabelRef.current
    if (label && !label.title) {
      const named = captureLabelFor(label.attemptId)
      if (named) {
        captureLabelRef.current = named
        setCaptureLabel(named)
      }
    }
    // The owned cue follows the naming of the last capture, whenever it lands.
    if (label?.attemptId) {
      noteCapturedCard(label.attemptId)
      maybeCheckOwned(label.attemptId)
    }
  }

  // The identity answer that names the card just captured: the accepted card,
  // or the latest answer when that is the captured one.
  const capturedMatchFor = attemptId => {
    const status = identityShadowRef.current?.status
    const captured = status?.captured
    if (!captured || captured.attemptId !== attemptId || !captured.key || captured.doubtful) return null
    return status.accepted?.key === captured.key
      ? status.accepted
      : (status.last?.key === captured.key ? status.last : null)
  }

  // The card name shown with the capture pop.
  const captureLabelFor = attemptId => {
    const label = cardDisplayLabel(capturedMatchFor(attemptId))
    return label ? { attemptId, ...label } : null
  }

  // How a capture was taken, sent with its geometry for the labelled scan
  // corpus: trigger and hold, what CollectorVision said at that moment, the
  // Live scan session's choices, and the device. Nothing here changes a capture.
  const captureContextFor = ({ auto }) => {
    if (!debugCaptureRef.current) return null
    const status = identityOnRef.current ? identityShadowRef.current?.status : null
    const confident = status?.lastConfident || null
    const session = liveSessionRef.current
    let settings = {}
    try {
      settings = streamRef.current?.getVideoTracks?.()[0]?.getSettings?.() || {}
    } catch {
      settings = {}
    }
    const video = videoRef.current
    return {
      trigger: auto ? 'auto' : 'manual',
      ...(auto ? { holdMs: Math.round(holdDurationRef.current) } : {}),
      ...(confident ? {
        identity: {
          key: confident.key ?? null,
          name: confident.name ?? null,
          set: confident.set ?? null,
          number: confident.number ?? null,
          lang: confident.lang ?? null,
          score: Number.isFinite(confident.score) ? confident.score : null,
          margin: Number.isFinite(confident.margin) ? confident.margin : null,
          accepted: status?.accepted?.key === confident.key,
          // An old answer can name the card before this one.
          ageMs: Number.isFinite(confident.at) ? Math.max(0, Math.round(performance.now() - confident.at)) : null,
        },
      } : {}),
      session: {
        mode: 'live',
        lang: session?.lang ?? null,
        finish: session?.finish || null,
        condition: session?.condition || null,
        listId: Number.isInteger(session?.binderId) ? session.binderId : null,
      },
      device: {
        phone: isPhoneLike({
          matchMedia: typeof window !== 'undefined' ? window.matchMedia?.bind(window) : null,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        }),
        facing: typeof settings.facingMode === 'string' ? settings.facingMode : null,
        cameraWidth: video?.videoWidth || null,
        cameraHeight: video?.videoHeight || null,
      },
      perf: [...(perfFlagsRef.current || [])],
      // What ran in the browser, so a corpus result can be tied to it.
      versions: { detector: DETECTOR_MODEL, identityRule: IDENTITY_RULE },
    }
  }

  // Every card taken this sitting is remembered on its tray item (and in the
  // restored tray), so "Already got this one" covers the whole unsent tray,
  // not only the last few captures.
  const noteCapturedCard = attemptId => {
    const match = capturedMatchFor(attemptId)
    const key = cardKey(match)
    if (!key) return
    if (debugCaptureRef.current) {
      const facts = captureLateFactsRef.current.get(attemptId) || {}
      if (!facts.named) {
        const capturedAt = captureTimesRef.current.get(attemptId)
        captureLateFactsRef.current.set(attemptId, {
          ...facts,
          named: {
            key,
            name: match.name ?? null,
            set: match.set ?? null,
            number: match.number ?? null,
            lang: match.lang ?? null,
            score: Number.isFinite(match.score) ? match.score : null,
            afterMs: Number.isFinite(capturedAt) ? Math.max(0, Math.round(performance.now() - capturedAt)) : null,
          },
        })
      }
    }
    const matchCard = cardDuplicateInfo(match?.card)
    const duplicateLevel = normalizeDuplicateLevel(liveSessionRef.current?.duplicates)
    const looseDuplicates = duplicateLevelIsLoose(duplicateLevel)
    for (const [itemId, record] of attemptByItemIdRef.current) {
      if (record?.attemptId !== attemptId) continue
      const item = pendingRef.current.find(entry => entry.id === itemId)
      if (!item) continue
      if (item.cardKey === key) {
        if (matchCard && !item.cardFacts) updatePending(itemId, { cardFacts: matchCard })
        continue
      }
      const patch = { cardKey: key, ...(matchCard ? { cardFacts: matchCard } : {}) }
      let duplicate = null
      if (item.captureDefaults) {
        // The check before the shutter may not have had a sure name yet.
        const flagged = Boolean(duplicateCaptureReason(item))
        const auto = record.trigger === 'auto'
        const override = record.duplicateOverride === true
        const sent = item.scanStatus === 'uploading' || item.scanStatus === 'done'
        const exactWhere = duplicateLevel !== 'off' ? namedCaptureDuplicate({
          key,
          otherKeys: takenCardKeys({ exceptId: itemId }),
          auto,
          override,
          sent,
          flagged,
        }) : null
        if (exactWhere) {
          duplicate = { where: exactWhere, level: 'exact' }
        } else if (looseDuplicates && matchCard) {
          const found = findDuplicateMatch(matchCard, otherCardFacts({ exceptId: itemId }), duplicateLevel)
          duplicate = namedCaptureDuplicate({ duplicate: found, auto, override, sent, flagged })
        }
      }
      if (duplicate) {
        patch.captureDefaults = {
          ...item.captureDefaults,
          duplicateOf: duplicate.where,
          ...(duplicate.level && duplicate.level !== 'exact' ? { duplicateLevel: duplicate.level } : {}),
        }
      }
      updatePending(itemId, patch)
      if (duplicate) announceDuplicateCapture({ ...item, ...patch }, record)
    }
  }

  // Cards already in the scan queue, waiting for review (the scanner's top
  // pick for each), refreshed while the camera runs. Keyed like identity's
  // answers; the mapped fields let the loose duplicate levels compare them.
  const queueKeysRef = useRef(new Map())
  const queueFactsRef = useRef([])
  // This sitting's batches already sent (full trays), and their cards.
  const sittingJobsRef = useRef([])
  // Live scan: the sitting's one scan job. The first capture sent creates it;
  // each later one is appended (POST …/jobs/{id}/items), so recognition runs
  // while the collector scans. A full or expired job starts another.
  const sessionJobRef = useRef(null)
  // "Finish & review" tapped while a capture was going up: finish after it.
  const finishAfterSendRef = useRef(false)
  const scanAllPendingRef = useRef(null)
  const withdrawSentRef = useRef(null)
  const sentKeysRef = useRef(new Map())
  const sentFactsRef = useRef(new Map())
  const refreshQueueKeys = () => {
    getLiveScanQueueCards()
      .then(data => {
        const keys = new Map()
        const facts = []
        for (const card of Array.isArray(data?.cards) ? data.cards : []) {
          const key = cardKey(card)
          if (key) keys.set(key, 'queue')
          const info = cardDuplicateInfo({
            id: card.card ?? card.id ?? null,
            playable_fingerprint: card.playable_fingerprint,
            dex_ids: card.dex_ids,
          })
          if (info) facts.push({ ...info, key, where: 'queue' })
        }
        queueKeysRef.current = keys
        queueFactsRef.current = facts
      })
      .catch(() => {
        // A missing queue list only narrows the check to the tray.
      })
  }

  // The cards "Already got this one" checks besides the last few captures: the
  // unsent tray first, then the scan queue.
  const takenCardKeys = ({ exceptId = null } = {}) => {
    const keys = new Map([...queueKeysRef.current, ...sentKeysRef.current])
    for (const item of pendingRef.current) {
      if (item.id === exceptId) continue
      // A capture Live scan already sent is waiting in the scan queue.
      if (item.cardKey) keys.set(item.cardKey, item.scanStatus === 'done' ? 'queue' : 'tray')
    }
    return keys
  }

  // The mapped fields of the other cards a capture could repeat: the rest of
  // the tray, sent cards that left it, and the scan queue.
  const otherCardFacts = ({ exceptId = null } = {}) => {
    const cards = []
    for (const item of pendingRef.current) {
      if (item.id === exceptId || !item.cardFacts) continue
      cards.push({ ...item.cardFacts, where: item.scanStatus === 'done' ? 'queue' : 'tray' })
    }
    for (const facts of sentFactsRef.current.values()) {
      if (facts) cards.push({ ...facts, where: 'queue' })
    }
    for (const facts of queueFactsRef.current) {
      if (facts) cards.push({ ...facts, where: 'queue' })
    }
    return cards
  }

  // "Already own it" (utils/ownedCue.js): once a capture is named, ask whether
  // the collector owns the card at the levels chosen on the setup sheet. A hit
  // is a violet cue, its own chime and a badge on the tray thumbnail; the
  // capture already happened either way.
  //
  // "Set aside" (utils/setAside.js) rides the same question: with its rules on,
  // the request asks for the card's facts too (price and artist), even with the
  // own-it cue off. A match is a teal cue beside the violet one, with its own
  // chime and tray badge; both can show together.
  //
  // Named within OWNED_CUE_WINDOW_MS of the capture, the cue is shown and heard.
  // Named later, or answered by the scanner (`scannerMatch`, once recognition
  // finishes) with a different card than live identity named, the answer only
  // marks the tray item, replacing what an earlier answer marked.
  const maybeCheckOwned = (attemptId, { scannerMatch = null } = {}) => {
    const session = liveSessionRef.current
    const owned = session?.owned ?? null
    const setAside = session?.setAside ?? null
    const duplicateLevel = normalizeDuplicateLevel(session?.duplicates)
    const looseDuplicates = duplicateLevelIsLoose(duplicateLevel)
    if (!owned && !setAside && !looseDuplicates) return
    const match = scannerMatch ?? capturedMatchFor(attemptId)
    if (!match) return
    // The identity answer may already carry the mapped card; only a match
    // without it needs the server's facts to answer the loose levels.
    const identityCard = cardDuplicateInfo(capturedMatchFor(attemptId)?.card)
    const needsDuplicateFacts = looseDuplicates && !identityCard
    if (!owned && !setAside && !needsDuplicateFacts) return
    const mode = ownedAskMode({
      attemptId,
      capturedAt: captureTimesRef.current.get(attemptId),
      now: performance.now(),
      asked: ownedAskedRef.current,
      cardId: scannerMatch ? (scannerMatch.id ?? null) : null,
    })
    if (!mode) return
    const body = ownedRequestBody(match, owned, {
      facts: Boolean(setAside) || needsDuplicateFacts,
      cardId: scannerMatch ? scannerMatch.id : null,
    })
    if (!body) return
    ownedAskedRef.current.set(attemptId, match.id ?? null)
    const quiet = mode === 'quiet'
    const source = scannerMatch ? 'scanner' : 'live'
    const askedAt = performance.now()
    checkOwnedCard(body)
      .then(result => {
        if (!mountedRef.current) return
        const cue = owned ? ownedCue(result) : null
        const reasons = setAside ? setAsideReasons(result?.facts, setAside, priceSettingsRef.current) : []
        const mappedInfo = cardDuplicateInfo(result?.facts && result?.card
          ? {
            id: result.card.id ?? result.facts.id,
            playable_fingerprint: result.facts.playable_fingerprint,
            dex_ids: result.facts.dex_ids,
          }
          : identityCard)
        const ms = Math.round(performance.now() - askedAt)
        if (owned) {
          recordDiagEvent('already-owned', {
            attemptId,
            mapped: Boolean(result?.card),
            card: result?.card?.id ?? null,
            level: result?.level ?? null,
            ms,
            quiet,
            source,
          })
        }
        if (setAside) {
          recordDiagEvent('set-aside', {
            attemptId,
            mapped: Boolean(result?.card),
            card: result?.card?.id ?? null,
            matched: reasons.length > 0,
            kinds: [...new Set(reasons.map(reason => reason.kind))].join(',') || null,
            ms,
            quiet,
            source,
          })
        }
        if (debugCaptureRef.current) {
          const facts = captureLateFactsRef.current.get(attemptId) || {}
          captureLateFactsRef.current.set(attemptId, {
            ...facts,
            alerts: {
              asked: true,
              owned: cue?.level ?? null,
              setAside: reasons.length ? [...new Set(reasons.map(reason => reason.kind))].join(',') : null,
              card: result?.card?.id ?? null,
              quiet,
              source,
            },
          })
        }
        // The card the answer was worked out for, shown in the tray sheet.
        const matchedCard = result?.card
          ? [result.card.name, [result.card.set, result.card.number].filter(Boolean).join(' ')].filter(Boolean).join(' · ')
          : null
        const formatAmount = (amount, code) => formatSelectedCurrency(amount, code, 1, language)
        const valueReason = value => t('liveScan.setAsideReasonValue').replace('{amount}', value)
        const duplicateReason = level => t(duplicateReasonKey(level))
        const setAsideText = reasons.length
          ? setAsideCueText(reasons, formatAmount, valueReason, duplicateReason)
          : null
        // A later answer (another card) replaces the tray marks of an earlier
        // one; the first answer only adds marks.
        const replacing = source === 'scanner'
        for (const [itemId, record] of attemptByItemIdRef.current) {
          if (record?.attemptId !== attemptId) continue
          const currentItem = pendingRef.current.find(entry => entry.id === itemId)
          const patch = {}
          if (cue) patch.owned = { level: cue.level, text: ownedCueText(cue), card: matchedCard, source }
          else if (replacing && owned) patch.owned = null
          if (mappedInfo) patch.cardFacts = mappedInfo
          // A duplicate flag is the capture's own and survives any answer.
          const duplicate = duplicateCaptureReason(currentItem)
          const itemReasons = duplicate ? [...reasons, duplicate] : reasons
          const itemSetAsideText = itemReasons.length
            ? setAsideCueText(itemReasons, formatAmount, valueReason, duplicateReason)
            : null
          if (itemSetAsideText) patch.setAside = { text: itemSetAsideText, card: matchedCard, source }
          else if (replacing && setAside) patch.setAside = null
          let flagged = null
          if (needsDuplicateFacts && mappedInfo && currentItem && !duplicate) {
            const found = findDuplicateMatch(mappedInfo, otherCardFacts({ exceptId: itemId }), duplicateLevel)
            const allowed = namedCaptureDuplicate({
              duplicate: found,
              auto: record?.trigger === 'auto',
              override: record?.duplicateOverride === true,
              sent: currentItem.scanStatus === 'uploading' || currentItem.scanStatus === 'done',
              flagged: false,
            })
            if (allowed) {
              patch.captureDefaults = {
                ...currentItem.captureDefaults,
                duplicateOf: allowed.where,
                ...(allowed.level && allowed.level !== 'exact' ? { duplicateLevel: allowed.level } : {}),
              }
              flagged = { ...currentItem, ...patch }
            }
          }
          if (Object.keys(patch).length) updatePending(itemId, patch)
          if (flagged) announceDuplicateCapture(flagged, record)
        }
        if (quiet) return
        if (cue) showOwnedNotice({ ...cue, token: attemptId })
        if (setAsideText) showSetAsideNotice({ token: attemptId, title: t('liveScan.setAsideCue'), detail: setAsideText })
        if (cue) {
          playOwnedCue(cue.level)
          try {
            navigator.vibrate?.([...OWNED_VIBRATION_PATTERN])
          } catch {
            // Vibration is a nicety.
          }
        }
        // Two chimes at once would blur: the set-aside one follows the owned one.
        if (setAsideText) playSetAsideCue({ after: cue ? SET_ASIDE_AFTER_OWNED : 0 })
      })
      .catch(error => {
        const failure = String(error?.message || error).slice(0, 120)
        if (owned) recordDiagEvent('already-owned', { attemptId, error: failure, source })
        if (setAside) recordDiagEvent('set-aside', { attemptId, error: failure, source })
      })
  }

  const clearIdentityTimer = () => {
    if (identityTimerRef.current != null) window.clearTimeout(identityTimerRef.current)
    identityTimerRef.current = null
  }

  const scheduleIdentify = delayMs => {
    clearIdentityTimer()
    if (!identityOnRef.current || !liveDetectionRef.current) return
    identityTimerRef.current = window.setTimeout(() => identityTickRef.current?.(), Math.max(0, delayMs))
  }

  const stopIdentity = () => {
    const request = identityRequestRef.current
    clearIdentityTimer()
    // A response still on its way is for a session that has ended.
    request.seq += 1
    request.inFlight = false
    request.lastSentAt = null
    identityShadowRef.current?.reset()
    publishIdentityStatus()
  }

  // Sends one crop if a card's corners are known; returns whether it did.
  const sendIdentify = () => {
    const request = identityRequestRef.current
    const video = videoRef.current
    const now = performance.now()
    const place = identityCorners({
      tracked: trackedQuadRef.current,
      trackerLost: trackInLostRef.current,
      model: liveResultRef.current,
      modelAgeMs: lastDetectionAtRef.current == null ? null : now - lastDetectionAtRef.current,
    })
    if (!shouldSendIdentify({
      on: identityOnRef.current,
      live: liveDetectionRef.current,
      usable: Boolean(place),
      inFlight: request.inFlight,
      now,
      lastSentAt: request.lastSentAt,
      unavailable: request.unavailable,
    })) return false
    const rect = identityCropRect(place.corners, video?.videoWidth, video?.videoHeight)
    if (!rect) return false
    request.inFlight = true
    request.lastSentAt = now
    request.seq += 1
    const seq = request.seq
    const finish = () => {
      if (seq !== request.seq) return
      request.inFlight = false
      scheduleIdentify(nextIdentifyDelay({ now: performance.now(), lastSentAt: request.lastSentAt }))
    }
    encodeIdentityCrop(video, rect).then(encoded => {
      if (!encoded?.blob || seq !== request.seq) {
        finish()
        return
      }
      const { blob } = encoded
      const postStarted = performance.now()
      const timings = {
        drawMs: Math.round(encoded.drawMs),
        encodeMs: Math.round(encoded.encodeMs),
        encodeVia: encoded.via,
      }
      identifyLiveScanCrop(blob, {
        lang: liveSessionRef.current?.lang,
        cards: duplicateLevelIsLoose(liveSessionRef.current?.duplicates),
      })
        .then(rawResponse => {
          if (seq !== request.seq) return
          request.failures = 0
          if (rawResponse?.status === 'unavailable') request.unavailable = true
          // Both catalogues searched (a Mixed session, or the lab): the same
          // artwork scores almost alike in English and Japanese, so the session's
          // vote decides which language's answer this is (utils/identityLanguage.js).
          const languagePick = rawResponse?.byLanguage
            ? languageChooserRef.current.choose(rawResponse.byLanguage)
            : null
          const response = languagePick ? { ...rawResponse, matches: languagePick.matches } : rawResponse
          const [top, second] = Array.isArray(response?.matches) ? response.matches : []
          recordDiagEvent('identity-result', {
            status: response?.status ?? 'error',
            key: cardKey(top),
            name: top?.name ?? null,
            number: top?.number ?? null,
            set: top?.set ?? null,
            score: top?.score ?? null,
            margin: Number.isFinite(top?.score) && Number.isFinite(second?.score)
              ? Number((top.score - second.score).toFixed(3))
              : null,
            serverMs: response?.ms ?? null,
            rttMs: Math.round(performance.now() - now),
            ...timings,
            postMs: Math.round(performance.now() - postStarted),
            source: place.source,
            crop: [rect.dw, rect.dh],
            bytes: blob.size,
            chosenLang: languagePick?.lang ?? null,
            ...(languagePick ? {
              rawWinner: languagePick.rawWinner,
              languagePrior: languagePick.prior,
              languageLead: languagePick.lead == null ? null : Number(languagePick.lead.toFixed(4)),
            } : {}),
          })
          identityShadow().observe(response, now)
          const waitingAdvance = identityPendingAdvanceRef.current
          if (waitingAdvance) {
            // Only for the capture it was about; a newer capture replaced it.
            if (waitingAdvance.attemptId === identityShadow().status.captured?.attemptId) tryIdentityAdvance(waitingAdvance)
            else identityPendingAdvanceRef.current = null
          }
          publishIdentityStatus()
        })
        .catch(error => {
          if (seq !== request.seq) return
          const http = error?.response?.status ?? null
          // 503: the server was busy with the previous crop; just skip this one.
          if (http !== 503) {
            recordDiagEvent('identity-result', { status: 'error', http, rttMs: Math.round(performance.now() - now), ...timings, source: place.source })
            request.failures = (request.failures ?? 0) + 1
            publishIdentityStatus()
          }
        })
        .finally(finish)
    })
    return true
  }

  // The identity crop as a JPEG Blob, with where the time went. The crop is
  // cut by createImageBitmap (the browser may do it off the page's thread) and
  // encoded in a worker; a browser that cannot do either falls back to drawing
  // on the page and toBlob. Resolves null when nothing could be encoded.
  const encodeIdentityCrop = async (video, rect) => {
    const started = performance.now()
    const worker = jpegWorker()
    if (worker && typeof createImageBitmap === 'function') {
      try {
        let bitmap
        let via = 'worker-bitmap'
        try {
          bitmap = await createImageBitmap(video, rect.sx, rect.sy, rect.sw, rect.sh, {
            resizeWidth: rect.dw,
            resizeHeight: rect.dh,
          })
        } catch {
          const canvas = identityCrop(video, rect)
          if (!canvas) return null
          bitmap = await createImageBitmap(canvas)
          via = 'worker-canvas'
        }
        const drawMs = performance.now() - started
        const result = await jpegEncode(worker, bitmap, IDENTITY_CROP_QUALITY)
        if (result?.blob) return { blob: result.blob, drawMs, encodeMs: result.encodeMs, via }
      } catch {
        // Fall through to the page path.
      }
    }
    const canvas = identityCrop(video, rect)
    if (!canvas) return null
    const drawMs = performance.now() - started
    const encodeStarted = performance.now()
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', IDENTITY_CROP_QUALITY))
    return blob ? { blob, drawMs, encodeMs: performance.now() - encodeStarted, via: 'page' } : null
  }

  // The crop drawn on the page, into one reused canvas.
  const identityCrop = (video, rect) => {
    let canvas = identityCanvasRef.current
    if (!canvas) {
      canvas = document.createElement('canvas')
      identityCanvasRef.current = canvas
    }
    canvas.width = rect.dw
    canvas.height = rect.dh
    try {
      canvas.getContext('2d').drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.dw, rect.dh)
      return canvas
    } catch {
      return null
    }
  }

  // The JPEG worker, started once from a blob like the detector (see
  // loadDetector for why a blob), and a promise per request.
  const jpegWorker = () => {
    if (jpegWorkerRef.current) return jpegWorkerRef.current.worker
    if (jpegWorkerRef.current === false) return null
    try {
      // `?worker&url`: built as its own worker file; a plain new URL() of a file
      // this small is inlined as a data: URL, which the CSP need not allow.
      const moduleUrl = new URL(jpegWorkerUrl, window.location.href)
      const bootstrap = URL.createObjectURL(new Blob([`import ${JSON.stringify(moduleUrl.href)}`], { type: 'text/javascript' }))
      const worker = new Worker(bootstrap, { type: 'module' })
      const pending = new Map()
      worker.onmessage = event => {
        const { id } = event.data || {}
        const entry = pending.get(id)
        if (!entry) return
        pending.delete(id)
        entry(event.data)
      }
      worker.onerror = () => {
        pending.forEach(resolve => resolve(null))
        pending.clear()
      }
      jpegWorkerRef.current = { worker, pending, nextId: 1 }
      return worker
    } catch {
      jpegWorkerRef.current = false
      return null
    }
  }

  const jpegEncode = (worker, bitmap, quality) => new Promise(resolve => {
    const state = jpegWorkerRef.current
    const id = state.nextId++
    const timer = window.setTimeout(() => {
      state.pending.delete(id)
      resolve(null)
    }, 3000)
    state.pending.set(id, message => {
      window.clearTimeout(timer)
      resolve(message?.blob ? message : null)
    })
    worker.postMessage({ id, bitmap, quality }, [bitmap])
  })

  identityTickRef.current = () => {
    identityTimerRef.current = null
    // Without a matcher on the server there is nothing to ask until restart.
    if (identityRequestRef.current.unavailable) return
    // A sent crop reschedules the clock when its answer is back.
    if (!sendIdentify() && !identityRequestRef.current.inFlight) scheduleIdentify(IDENTITY_IDLE_MS)
  }

  // The clock runs while the camera is live and identity is on.
  useEffect(() => {
    if (!liveDetection || !identityOn) return undefined
    scheduleIdentify(0)
    return clearIdentityTimer
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveDetection, identityOn])


  // The confirmation pulse is a render-time state change: expire it so the
  // ring falls back to dashed tracking even if no new frame arrives.
  useEffect(() => {
    if (!confirmPulseUntil) return undefined
    const timer = window.setTimeout(
      () => setConfirmPulseUntil(0),
      Math.max(0, confirmPulseUntil - performance.now()),
    )
    return () => window.clearTimeout(timer)
  }, [confirmPulseUntil])

  const stopLiveDetection = useCallback(() => {
    // Before the recorder stops, so the shadow's summary is in the recording.
    stopMotionShadow('live-stopped')
    stopIdentity()
    stopDiagRecorder()
    stopTrackerLoop()
    liveDetectionRef.current = false
    setLiveDetection(false)
    window.clearTimeout(liveTimerRef.current)
    liveTimerRef.current = null
    window.clearInterval(motionTimerRef.current)
    motionTimerRef.current = null
    motionLastGrayRef.current = null
    motionScoreRef.current = Infinity
    motionBusyRef.current = false
    liveParkedRef.current = false
    lastDetectionAtRef.current = null
    lastModelFrameAtRef.current = null
    lastUsableAtRef.current = null
    presenceSincePerfRef.current = null
    presentationEligibleWallRef.current = null
    liveInFlightRef.current = false
    liveLastTsRef.current = null
    liveIntervalRef.current = null
    liveResultRef.current = null
    setLiveResult(null)
    // Stopping detection (or the camera) is not a new presentation. A card that
    // was already captured must stay disarmed, or turning the detector off and
    // on would stage it again. The deliberate reset boundaries are an explicit
    // a new sitting only.
    const stopped = resumeAutoState(autoStateRef.current, {
      captured: capturedCardRef.current,
    })
    autoStateRef.current = stopped.state
    setAutoDisarmed(stopped.state.disarmed)
    setAutoHoldStartTs(null)
    setConfirmPulseUntil(0)
    setCaptureBeatAt(null)
    setCaptureNote('')
    pendingCaptureRetryRef.current?.(false)
    lastConfirmTsRef.current = null
    lastConfirmCornersRef.current = null
    lastConfirmSharpnessRef.current = null
    // Detector stop/start is a new detection session: the previous session's
    // presence evidence (and the strike run it was judged in) cannot carry over.
    clearModelConfirm()
    autoExposureKeyRef.current = null
    strikeFrameKeyRef.current = null
    fireWaitLogRef.current = ''
    lastDisagreementAtRef.current = null
    lastAgreementAtRef.current = null
    lastAgreementRef.current = null
    lastDecisionRef.current = null
    lastHoldDriftRef.current = null
    stopAutoFireTimer()
    quadSourceRef.current = null
    detectionFrameRef.current = null
    retainedFrameRef.current = null
    liveFrameDimsRef.current = null
    trackerFrameIntervalRef.current = null
    setQuadSource(null)
    overlayRef.current?.setQuad(null)
  }, [stopTrackerLoop])

  // Start camera is the one action that gets to live capture: it loads the
  // detector if none is running and switches live detection on once both the
  // stream and the detector are ready (the effect below). Once per start, so
  // unticking Live detection afterwards stays unticked.
  const autoLiveRef = useRef(false)

  // How the capture runs on this device (utils/perfFlags.js): fixed since the
  // lab's A/B runs, and recorded with each capture and diagnostics sample.
  const perfFlagsRef = useRef(null)
  if (perfFlagsRef.current == null) {
    perfFlagsRef.current = devicePerf({
      matchMedia: typeof window === 'undefined' ? null : window.matchMedia?.bind(window),
      userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
    })
  }
  const cameraMaxRef = useRef(null)



  const stopCamera = useCallback(() => {
    // Stopping the camera ends a pause: starting it again starts scanning.
    scanPausedRef.current = false
    setScanPaused(false)
    autoLiveRef.current = false
    stopLiveDetection()
    const stream = streamRef.current
    streamRef.current = null
    stream?.getTracks().forEach(track => track.stop())
    if (videoRef.current) videoRef.current.srcObject = null
    setStatus('idle')
  }, [stopLiveDetection])

  // "Once per session, when the stream first delivers a frame": a decoded frame
  // is the honest start of the camera, not permission or play() resolving.
  const noteCameraReady = () => {
    if (cameraReadyAtRef.current != null) return
    cameraReadyAtRef.current = new Date().toISOString()
  }

  const startCamera = async () => {
    // Opening the camera is the user gesture that unlocks WebAudio for the
    // capture cues; the context must exist before the async capture path runs.
    primeCaptureAudio()
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('error')
      setCameraError('getUserMedia is unavailable in this browser.')
      return
    }
    stopCamera()
    setStatus('requesting')
    setCameraError('')
    cameraReadyAtRef.current = null
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'environment',
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      })
      if (!mountedRef.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        try {
          await videoRef.current.play()
        } catch {
          // Autoplay can be refused; the stream is still attached to the element.
        }
        // requestVideoFrameCallback fires with the first decoded frame; the
        // fallback event fires when the first frame is available to draw.
        if (typeof videoRef.current.requestVideoFrameCallback === 'function') {
          videoRef.current.requestVideoFrameCallback(() => noteCameraReady())
        } else {
          videoRef.current.addEventListener('loadeddata', noteCameraReady, { once: true })
        }
      }
      const track = stream.getVideoTracks()[0]
      let capabilities = {}
      try { capabilities = track?.getCapabilities?.() || {} } catch { capabilities = {} }
      const widths = capabilities.width
      const heights = capabilities.height
      const maxWidth = typeof widths?.max === 'number' ? widths.max : Array.isArray(widths) ? Math.max(...widths) : null
      const maxHeight = typeof heights?.max === 'number' ? heights.max : Array.isArray(heights) ? Math.max(...heights) : null
      cameraMaxRef.current = maxWidth && maxHeight ? { maxWidth, maxHeight } : null
      if (maxWidth && maxHeight && track?.applyConstraints) {
        try {
          // The camera's maximum, or ~5 MP on a phone.
          await track.applyConstraints(cameraConstraints({ maxWidth, maxHeight, phone: perfFlagsRef.current.includes('cam5mp') }))
        } catch {
          // Keep the browser's initial 1920×1080 request when maximum is rejected.
        }
      }
      const settings = track?.getSettings?.() || {}
      try { capabilities = track?.getCapabilities?.() || capabilities } catch { /* retain earlier capabilities */ }
      if (track) {
        track.onended = () => {
          if (!mountedRef.current) return
          noteStreamChange('ended')
          setStatus('error')
          setCameraError('The camera stream ended.')
        }
      }
      // A new stream is a new pixel source and a new generation, recorded before
      // the live loop can produce a capture on it.
      noteStreamChange('start')
      setStatus('live')
      autoLiveRef.current = true
      if (!detectorWorkerRef.current) loadDetector()
    } catch (error) {
      const name = error?.name || ''
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setStatus('denied')
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setStatus('no-camera')
      } else {
        setStatus('error')
      }
      setCameraError(error?.message || String(error))
    }
  }

  // The live loop's detector: a worker keeps the ONNX runtime and inference off
  // the main thread. It always runs the asyncify build (the only runtime the
  // lab used; plain SIMD and WebGPU were experiments).
  const loadDetector = () => {
    const runtime = DETECTOR_RUNTIME
    stopLiveDetection()
    detectorWorkerRef.current?.terminate()
    detectorWorkerRef.current = null
    setDetectorStatus('loading')
    setDetectorRuntimeActive('')
    let worker
    let bootstrapUrl = ''
    try {
      // Start the worker from a blob that imports the real module. A worker
      // started from its own URL is governed by that script's response headers,
      // and a content-hashed asset can keep a stale Content-Security-Policy for
      // as long as the browser caches it - which blocked the detector's wasm
      // even after the policy was fixed on the server. A blob worker inherits the
      // document's policy instead, and the document is always revalidated.
      const moduleUrl = new URL('../workers/cardDetector.worker.js', import.meta.url)
      detectorWorkerUrlRef.current = moduleUrl.href
      bootstrapUrl = URL.createObjectURL(
        new Blob([`import ${JSON.stringify(moduleUrl.href)}`], { type: 'text/javascript' }),
      )
      worker = new Worker(bootstrapUrl, {
        type: 'module',
      })
    } catch (error) {
      setDetectorStatus('error')
      return
    }
    detectorWorkerRef.current = worker
    worker.onmessage = event => {
      if (detectorWorkerRef.current !== worker) return
      const message = event.data || {}
      if (message.type === 'ready') {
        setDetectorStatus('ready')
        setDetectorRuntimeActive(message.runtime || runtime)
        // What the detector was granted: whether more threads would even be
        // possible on this device (needs cross-origin isolation and
        // SharedArrayBuffer). Measurement only; it still asks for one thread.
        detectorGrantRef.current = {
          runtime: message.runtime ?? null,
          threads: message.threads ?? null,
          requested: message.requested ?? null,
          isolated: message.isolated ?? null,
          hasSAB: message.hasSAB ?? null,
          hardwareConcurrency: message.hardwareConcurrency ?? null,
        }
        recordDiagEvent('detector-ready', detectorGrantRef.current)
        return
      }
      if (message.type === 'result') {
        if (message.seq >= VERIFY_SEQ_BASE) {
          verifyResultHandlerRef.current?.(message)
          return
        }
        if (message.seq >= LIVE_SEQ_BASE) {
          liveResultHandlerRef.current?.(message)
          return
        }
        return
      }
      if (message.type === 'error') {
        recordDiagEvent('worker-error', {
          message: message.message || 'Detector failed',
          workerUrl: detectorWorkerUrlRef.current,
        })
        if (message.seq >= VERIFY_SEQ_BASE) {
          verifyResultHandlerRef.current?.(message)
          return
        }
        if (message.seq >= LIVE_SEQ_BASE) {
          liveErrorHandlerRef.current?.(message)
          return
        }
        if (message.seq != null) return
        setDetectorStatus('error')
      }
    }
    worker.onerror = event => {
      if (detectorWorkerRef.current !== worker) return
      recordDiagEvent('worker-error', {
        message: event.message || 'The detector worker crashed.',
        workerUrl: detectorWorkerUrlRef.current,
      })
      setDetectorStatus('error')
      stopLiveDetection()
    }
    // The worker runs from a blob, where root-relative URLs cannot be resolved;
    // tell it the page's origin so its detector URLs stay absolute.
    worker.postMessage({ type: 'init', assetBase: window.location.origin })
  }

  // Mirrors one staged item into the tray store. Called once per staging, and
  // again only when that item's rotation changes: the store keys by the slot id,
  // so a repeated write updates the record instead of duplicating it. Sent items
  // are never written back — submitting deleted their record on purpose, and a
  // later rotation must not resurrect a capture the server already has.
  const persistTrayItem = item => {
    const store = trayStoreRef.current
    if (!store || !item || !item.file) return
    if (item.scanStatus === 'done' || item.scanStatus === 'uploading') return
    if (item.status === 'saved' || item.status === 'uploading') return
    const record = trayRecordForItem({
      item,
      attemptId: attemptByItemIdRef.current.get(item.id)?.attemptId ?? item.attemptId ?? null,
    })
    if (record) void store.persist(record)
  }

  const addFiles = useCallback((files, defaultRoute = 'Phone browser', { rotationCW = null, geometry = null, persist = true } = {}) => {
    const now = Date.now()
    const items = Array.from(files)
      .filter(file => file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name))
      .map((file, index) => {
        if (file.size > 3.5 * 1024 * 1024 && !largeUploadWarning) {
          setLargeUploadWarning(true)
          setCaptureNote('This photo is over 3.5 MB. It will use a larger upload and may make the scan slower.')
        }
        const id = `${now}-${index}-${Math.random().toString(36).slice(2)}`
        const previewUrl = URL.createObjectURL(file)
        sequenceRef.current += 1
        const item = {
          id,
          sequence: sequenceRef.current,
          rotationCW: normalizeRotation(rotationCW),
          // Frozen at capture alongside the rotation: never rebuilt later from
          // the live overlay or the tray's visible order.
          geometry: geometry || null,
          // The finish and condition in force right now: the sitting can
          // change them mid-way, and review stages this card with these.
          captureDefaults: captureDefaultsNow(),
          file,
          previewUrl,
          // Presentation only: the staged phone capture is authoritative for
          // the upload. A rectified crop may replace this later.
          previewSource: 'phone',
          width: null,
          height: null,
          condition: '',
          card_label: '',
          route: defaultRoute,
          note: '',
          stagedAt: now,
          status: 'pending',
          progress: 0,
          error: '',
          savedName: '',
          scanStatus: 'idle',
          scanProgress: 0,
          scanError: '',
          scanJobId: '',
        }
        readDimensions(previewUrl, (width, height) => {
          setPending(prev => prev.map(entry => (
            entry.id === id ? { ...entry, width, height } : entry
          )))
        })
        return item
      })

    // A retake is armed by the collector, not by this call: only the next single
    // staged photo replaces the slot, and only once. The old photo stays visible
    // while the new one is staged; its object URLs are revoked only after the
    // replacement is in the tray, so the slot never blanks in between.
    const slot = retakeSlotRef.current
    // A batch cannot replace one slot, and a slot whose item has gone cannot be
    // replaced either: abandon the armed retake rather than let it silently
    // swallow an unrelated photo much later.
    if (slot && items.length !== 1) retakeSlotRef.current = null
    const previous = slot && items.length === 1
      ? pendingRef.current.find(entry => entry.id === slot.id) || null
      : null
    if (slot && items.length === 1 && !previous) retakeSlotRef.current = null
    const replacement = previous
      ? retakeReplacement({ previous, staged: items[0] })
      : null
    const staged = replacement ? [replacement.item] : items
    if (replacement) {
      retakeSlotRef.current = null
      setPending(prev => prev.map(entry => (
        entry.id === replacement.item.id ? replacement.item : entry
      )))
      window.setTimeout(() => replacement.revoke.forEach(url => URL.revokeObjectURL(url)), 0)
    } else if (staged.length) {
      setPending(prev => [...staged, ...prev])
    }
    if (persist) staged.forEach(persistTrayItem)
    staged.forEach(item => serverPreviewRef.current?.(item))
    return staged
  }, [])

  const resizeMode = () => streamRef.current?.getVideoTracks?.()[0]?.getSettings?.().resizeMode || 'contain'

  // Capacity is about unsent photos, not everything still listed: once a batch
  // is on its way the tray can accept more.
  const trayUnsentCount = () => pendingRef.current.filter(item => (
    item.scanStatus !== 'done' && item.scanStatus !== 'uploading'
  )).length
  // Captures go up as they are taken, so a tray full of unsent captures means
  // sending is failing: capture waits until they are sent (or removed).
  const trayBlocked = () => trayUnsentCount() >= TRAY_CAPACITY

  const stageDock = (item, corners, sourceRect, count) => {
    lastStagedAtRef.current = performance.now()
    // A retake replaces a slot that is already in the tray, so it does not add
    // one to the count. The state update queued by addFiles is not committed yet,
    // so the current list still holds that slot.
    const inTray = pendingRef.current.some(entry => entry.id === item.id)
    const trayCount = inTray ? pendingRef.current.length : count
    setReceiptCorners(corners || null)
    setDockAnnouncement(`Captured #${item.sequence}${item.geometry ? '' : ' · guide crop'} · ${trayCount} in tray`)
    flightTokenRef.current += 1
    setFlight({
      token: flightTokenRef.current,
      itemId: item.id,
      url: item.previewUrl,
      rotationCW: item.rotationCW,
      sourceRect,
      index: item.sequence,
      resizeMode: resizeMode(),
      committedAt: performance.now(),
    })
    // The capture paths stage with their attempt already recorded, so the
    // persisted record can name the attempt and its witness frame.
    persistTrayItem(item)
    // A retake refusal described the last attempt, and an armed retake is done
    // once a photo stages. The restore and storage notes stay.
    setTrayMessage(prev => (
      prev?.kind === 'refusal' || prev?.kind === 'retake' ? null : prev
    ))
  }

  // An undone capture is no longer "already got this one": the identity
  // tracker's last few cards forget it, so shooting the same card again is not
  // held back. Call before the item leaves the tray (its attempt is looked up).
  const forgetCapturedItem = item => {
    if (!item) return
    const attemptId = attemptByItemIdRef.current.get(item.id)?.attemptId ?? null
    identityShadowRef.current?.forgetCapture({ attemptId, key: item.cardKey ?? null })
    if (item.cardKey && duplicateNoticeRef.current?.key === item.cardKey) showDuplicateNotice(null)
  }

  // Latest unsent capture by sequence — never the card nearest the viewport.
  const undoLastCapture = () => {
    const target = latestUnsentItem(pendingRef.current)
    if (!target) {
      // Live scan sends as it goes: the last capture may already be up, so
      // undoing it takes it back out of the scan queue.
      const sent = latestSentItem(pendingRef.current)
      if (sent) void withdrawSentRef.current?.(sent)
      return
    }
    setFlight(null)
    forgetCapturedItem(target)
    removePending(target.id)
    setReceiptCorners(null)
    setDockAnnouncement(`Removed #${target.sequence} · ${Math.max(0, pendingRef.current.length - 1)} in tray`)
  }

  // Retake replaces the newest unsent capture's photo in the same tray slot: the
  // sequence, the rotation and the card notes stay. It is a request for a second
  // shot, not a removal — "Undo last" is the action that drops the item.
  const retakeLastCapture = () => {
    const decision = retakeDecision({
      items: pendingRef.current,
      captureInFlight: captureInFlightRef.current,
    })
    if (!decision.allowed) {
      const copy = retakeRefusalCopy(decision.reason)
      // The storage warning outranks a transient refusal: losing captures on
      // leaving is the bigger fact.
      setTrayMessage(prev => (prev?.kind === 'storage' ? prev : { kind: 'refusal', copy }))
      setDockAnnouncement(copy)
      return
    }
    if (decision.reason === 'retake-sent') {
      // Already in the scan queue: take it back out, then shoot the card again
      // as a new capture.
      const target = decision.item
      void (async () => {
        const removed = await withdrawSentRef.current?.(target)
        if (!removed || !mountedRef.current) return
        setFlight(null)
        setReceiptCorners(null)
        setTrayMessage(prev => (prev?.kind === 'storage' ? prev : {
          kind: 'retake',
          copy: `#${target.sequence} taken back — shoot the card again.`,
        }))
        setDockAnnouncement(`Retake #${target.sequence} · shoot the same card again`)
        rearmAutoCapture()
      })()
      return
    }
    retakeSlotRef.current = { id: decision.item.id, sequence: decision.item.sequence }
    setFlight(null)
    setReceiptCorners(null)
    setTrayMessage(prev => (prev?.kind === 'storage' ? prev : {
      kind: 'retake',
      copy: `Retake #${decision.item.sequence} armed — the next photo replaces it.`,
    }))
    setDockAnnouncement(`Retake #${decision.item.sequence} · shoot the same card again`)
    // A staged capture owns its presentation, so the latch is disarmed after one;
    // retake releases it through the ordinary re-arm transition so the same card
    // can be shot again. Every capture gate is untouched.
    rearmAutoCapture()
  }

  // ── capture outcome instrumentation ────────────────────────────────────
  // One record per trigger (an automatic fire or a manual tap), not per internal
  // retry: a geometry retry and the manual full-frame fallback belong to the
  // same attempt.
  const createCaptureAttempt = trigger => {
    const nowPerf = performance.now()
    const nowWall = Date.now()
    const presencePerf = presenceSincePerfRef.current
    // Presence and acquisition are the same instant by definition: the first
    // usable quad of this presentation is when the card was acquired. Both
    // names are kept because presenceAt predates the timeline.
    const acquiredAt = presencePerf == null
      ? null
      : new Date(nowWall - (nowPerf - presencePerf)).toISOString()
    const record = {
      at: null,
      // Stable identities for joining: the witness filename, the event stream
      // and the session report all carry these exact values.
      attemptId: newAttemptId(),
      sessionToken: diagRef.current.sessionToken
        || (diagRef.current.sessionToken = newSessionToken()),
      presentation: autoPresentationRef.current,
      streamGeneration: streamGenerationRef.current,
      policy: capturePolicyRef.current,
      // Which hold arm this attempt ran under. Recorded per attempt, not only in
      // the recording meta, so a report can separate the two arms even when
      // the setting changed mid-session.
      holdDurationMs: holdDurationRef.current,
      trigger,
      // Next card asked for this capture, so a second copy is deliberate.
      duplicateOverride: duplicateOverrideRef.current,
      outcome: null,
      refusalReason: null,
      presenceAt: acquiredAt,
      attemptedAt: new Date(nowWall).toISOString(),
      // Once per session, so every attempt is self-describing in the report.
      cameraReadyAt: cameraReadyAtRef.current,
      acquiredAt,
      // Filled when the policy's gates first all passed for this presentation;
      // may already be set by an earlier attempt against the same card.
      eligibleAt: presentationEligibleWallRef.current,
      stagedAt: null,
      stagedSha256: null,
      timeToStageMs: null,
      // Filled asynchronously from the scan job once the staged file is scanned.
      recognition: null,
      quadSource: 'none',
      quadAgeMs: null,
      // Which pixels the corners were applied to. `retained` is the exact frame
      // the model saw; `live` is the current video frame, allowed only for
      // tracker geometry and only within one frame interval. `frameGeometryAgeMs`
      // is how much newer the pixels are than the geometry (0 for retained).
      pixelsSource: null,
      frameGeometryAgeMs: null,
      // The acquisition frame's identity (detector seq or video frame time) and
      // the confirmation age at the shutter decision.
      frameKey: null,
      // Which immutable snapshot the stored crop and its witness were both drawn
      // from, and that they share it. Null when nothing was acquired.
      witnessSnapshot: null,
      confirmAgeMs: null,
      // Monotonic stage milestones, measured on the recording's clock.
      encodeMs: null,
      stageMs: null,
      contained: null,
      quadArea: null,
      stagedBox: null,
      regionCheck: null,
      appearanceSimilarity: null,
      // Low-detail provenance: the computed score, the threshold it was compared
      // against (null when this attempt was never gated), and the region the
      // score was measured over. The metric is advisory only; `lowDetail` records
      // that this automatic attempt fell below the threshold, and nothing is
      // refused on it.
      detailScore: null,
      detailThreshold: null,
      detailRegion: null,
      detailRegionArea: null,
      lowDetail: null,
      // Filled from the scan result once the job item is terminal; null means
      // unknown (not scanned, still running, failed), never "not a repeated
      // printing".
      repeatedPrinting: null,
      upload: null,
      gatesApplied: gatesAppliedFor(capturePolicyRef.current, trigger),
    }
    // Non-enumerable so neither the POST nor the summary carries bookkeeping.
    Object.defineProperty(record, '__meta', {
      value: { presencePerf, attemptPerf: nowPerf, stagedPerf: null, itemId: null },
      enumerable: false,
      writable: true,
    })
    return record
  }

  const pushAttempt = record => {
    const log = attemptLogRef.current
    log.push(record)
    while (log.length > ATTEMPT_LOG_LIMIT) log.shift()
    setAttempts([...log])
  }

  const finalizeCaptureAttempt = (record, fields = {}) => {
    if (!record || record.outcome) return
    Object.assign(record, fields)
    record.at = new Date().toISOString()
    // The presentation may have become eligible during this attempt, or during
    // an earlier one; the record reports the first time it happened.
    if (record.eligibleAt == null) record.eligibleAt = presentationEligibleWallRef.current
    if (record.outcome === 'staged' && record.__meta.stagedPerf != null
      && record.__meta.presencePerf != null) {
      record.timeToStageMs = Math.max(
        0,
        Math.round(record.__meta.stagedPerf - record.__meta.presencePerf),
      )
    }
    pushAttempt(record)
    recordDiagEvent('capture-outcome', { ...record })
  }

  const markAttemptStaged = (record, fields = {}, blob = null) => {
    if (!record) return
    record.__meta.stagedPerf = performance.now()
    record.stagedAt = new Date().toISOString()
    // The acceptance test pairs this with a manual clearance and with the next
    // re-arm, so the capture time must be recorded here, at the one hook every
    // capture path goes through, not inferred from event arrival later.
    lastCaptureAtRef.current = record.__meta.stagedPerf
    // How long the already-encoded blob took to be staged. Encoding is measured
    // separately by the caller, so the two milestones stay distinguishable.
    if (record.__meta.blobPerf != null) {
      record.stageMs = Math.max(0, Math.round(record.__meta.stagedPerf - record.__meta.blobPerf))
    }
    finalizeCaptureAttempt(record, { outcome: 'staged', refusalReason: null, ...fields })
    recordDiagEvent('stage-complete', {
      attemptId: record.attemptId,
      frameKey: record.frameKey ?? null,
      frameId: record.frameId ?? null,
      verifyId: record.verifyId ?? null,
      stageMs: record.stageMs,
      // The staged moment on the page's monotonic clock, and the wall clock the
      // tray record carries.
      stagedAtMs: Math.round(record.__meta.stagedPerf),
      stagedAt: record.stagedAt,
      outcome: 'staged',
    })
    if (!blob) return
    // The digest identifies the exact bytes that were staged, so a report can
    // be matched against the server-side file later without guessing.
    sha256Hex(blob).then(digest => {
      if (!digest || !mountedRef.current) return
      record.stagedSha256 = digest
      setAttempts([...attemptLogRef.current])
    }).catch(() => {})
  }

  const captureFullFrame = ({ mode = 'manual', attemptRecord = null } = {}) => {
    // The stage is asynchronous (toBlob), so a second tap while it runs must not
    // stage another copy of the same frame.
    if (captureInFlightRef.current) return
    captureInFlightRef.current = true
    setCaptureInFlight(true)
    const release = () => {
      captureInFlightRef.current = false
      setCaptureInFlight(false)
    }
    const record = attemptRecord || createCaptureAttempt('manual')
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) {
      release()
      finalizeCaptureAttempt(record, {
        outcome: 'refused',
        refusalReason: refusalReasonText('no-video'),
        quadSource: 'none',
      })
      return
    }
    // No trustworthy geometry: use the centred card guide, with the same
    // generous margin as a detected-card crop. Never silently save the frame.
    const frameWidth = video.videoWidth
    const frameHeight = video.videoHeight
    const guideWidth = frameWidth * 0.6
    const guideHeight = Math.min(frameHeight * 0.8, guideWidth / 0.625)
    const padX = guideWidth * CAPTURE_BOX_PAD_FRACTION
    const padY = guideHeight * CAPTURE_BOX_PAD_FRACTION
    const sourceRect = {
      x: Math.max(0, Math.floor((frameWidth - guideWidth) / 2 - padX)),
      y: Math.max(0, Math.floor((frameHeight - guideHeight) / 2 - padY)),
      width: 0,
      height: 0,
    }
    const maxX = Math.min(frameWidth, Math.ceil((frameWidth + guideWidth) / 2 + padX))
    const maxY = Math.min(frameHeight, Math.ceil((frameHeight + guideHeight) / 2 + padY))
    sourceRect.width = maxX - sourceRect.x
    sourceRect.height = maxY - sourceRect.y
    const scale = Math.min(1, CAPTURE_SOURCE_MAX_EDGE / Math.max(sourceRect.width, sourceRect.height))
    // One snapshot for both: the fallback stages a padded crop of this frame,
    // so its witness has to be the very same pixels. Drawing twice from the
    // live element would let the camera advance between the crop and the
    // witness, which is the pairing this path exists to avoid.
    const snapshot = snapshotVideoFrame(video)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(sourceRect.width * scale))
    canvas.height = Math.max(1, Math.round(sourceRect.height * scale))
    canvas.getContext('2d').drawImage(
      snapshot ? snapshot.canvas : video,
      sourceRect.x, sourceRect.y, sourceRect.width, sourceRect.height,
      0, 0, canvas.width, canvas.height,
    )
    // No snapshot means no witness: pairing a later draw with this crop would be
    // exactly the unprovable pairing the witness is supposed to rule out.
    const witnessCanvas = snapshot
      ? drawWitnessCanvas(snapshot.canvas, snapshot.width, snapshot.height)
      : null
    const witnessSnapshot = snapshot ? snapshotRecord(snapshot, 'video-frame') : null
    const frameKey = snapshot ? snapshot.frameTime : video.currentTime
    const encodeStartedAt = performance.now()
    canvas.toBlob(blob => {
      try {
        if (!blob) {
          setCaptureNote('The capture could not be encoded; nothing captured.')
          finalizeCaptureAttempt(record, {
            outcome: 'refused',
            refusalReason: refusalReasonText('encode'),
            quadSource: 'none',
            stagedBox: { ...sourceRect },
          })
          return
        }
        if (trayBlocked()) {
          setCaptureNote(`Tray full · Finish & review ${TRAY_CAPACITY}`)
          finalizeCaptureAttempt(record, {
            outcome: 'refused',
            refusalReason: refusalReasonText('tray-full'),
            quadSource: 'none',
            stagedBox: { ...sourceRect },
          })
          return
        }
        const file = new File([blob], `capture-${Date.now()}.jpg`, { type: 'image/jpeg' })
        const created = addFiles([file], 'Phone browser', {
          rotationCW: autoPortraitRotation({
            width: canvas.width,
            height: canvas.height,
            sessionRotation: sessionRotationRef.current,
          }),
          // The attempt is recorded immediately below; stageDock persists the
          // record with its attempt id, so this staging must not write first.
          persist: false,
        })
        if (created[0]) {
          attemptByItemIdRef.current.set(created[0].id, record)
          stageDock(created[0], null, null, pendingRef.current.length + 1)
          announceDuplicateCapture(created[0], record)
        }
        // The fallback stages a padded crop around the fixed guide, so it is
        // measured the same way as a detected-card crop: the whole frame is never
        // the region here, and this attempt was never gated.
        const detailScore = measureDetailScore(canvas)
        record.encodeMs = Math.max(0, Math.round(performance.now() - encodeStartedAt))
        record.confirmAgeMs = confirmAgeMsNow()
        record.__meta.blobPerf = performance.now()
        recordDiagEvent('encode-complete', {
          attemptId: record.attemptId,
          frameKey,
          encodeMs: record.encodeMs,
          jpegBytes: blob.size,
        })
        // No card quad to follow: the previous card's shadow must not carry on
        // as if it described this capture.
        stopMotionShadow('capture-without-quad')
        markAttemptStaged(record, {
          quadSource: 'none',
          quadAgeMs: null,
          // The full-frame fallback crops the current video frame; no geometry
          // was applied, so there is no frame-to-geometry age.
          pixelsSource: 'live',
          frameGeometryAgeMs: null,
          frameKey,
          // Both the staged crop and the witness were drawn from this snapshot,
          // or the witness was refused and this is null.
          witnessSnapshot,
          contained: null,
          quadArea: null,
          stagedBox: { ...sourceRect },
          regionCheck: null,
          detailScore,
          detailThreshold: null,
          detailRegion: 'padded-crop',
          detailRegionArea: detailRegionAreaOf(sourceRect, frameWidth, frameHeight),
        }, blob)
        // Keep the witness only once this attempt actually staged, and only when
        // a snapshot stood behind both images.
        if (!witnessSnapshot) {
          setCaptureNote('Captured without a witness: the frame could not be snapshotted.')
        }
        commitWitness(witnessCanvas, {
          attemptId: record.attemptId,
          frameKey,
          capturedAt: record.stagedAt || new Date().toISOString(),
        })
        // A staged capture owns its presentation whichever path produced it.
        // Leaving auto armed here would let a still-open hold fire for the same
        // card while this fallback is being reviewed.
        disarmAutoCapture()
        if (soundOn) playCaptureSuccess()
        vibrateCaptureSuccess()
        recordDiagEvent('capture', {
          mode,
          // Whether the blip could play: 'running' plays at once; anything
          // else waits on a wake (captureSound.js).
          audio: soundOn ? captureAudioState() : 'off',
          // When this capture actually staged, on the same clock the manual
          // clearance marks use, so the report can measure capture 2192 clearance.
          stagedAtMs: lastCaptureAtRef.current == null
            ? null
            : Math.round(lastCaptureAtRef.current),
          stagedAt: record.stagedAt ?? null,
          attemptId: record.attemptId,
          rectified: false,
          corners: null,
          // The whole frame is this capture's crop; no card quad was involved.
          cropRect: sourceRect,
          cropQuad: null,
          frameKey,
          pixelsSource: 'live',
          frameGeometryAgeMs: null,
          // The snapshot both the staged crop and the witness were drawn from.
          witnessSnapshot,
          encodeMs: record.encodeMs,
          stageMs: record.stageMs,
          confirmAgeMs: record.confirmAgeMs,
          gatesApplied: record.gatesApplied,
        })
      } finally {
        release()
      }
    }, 'image/jpeg', 0.92)
  }

  // Acquire a crop from the frame the detector saw. The retained canvas is the
  // exact frame posted with `seq`; the result's corners are normalised against
  // that same frame, so no time has passed between geometry and pixels.
  const acquireRetainedFrame = (corners, retained) => {
    const started = performance.now()
    const plan = planCaptureCrop(corners, retained.width, retained.height)
    const canvas = document.createElement('canvas')
    canvas.width = plan.width
    canvas.height = plan.height
    canvas.getContext('2d').drawImage(
      retained.canvas,
      plan.minX, plan.minY, plan.sourceWidth, plan.sourceHeight,
      0, 0, plan.width, plan.height,
    )
    // The witness comes from the same retained canvas the crop was drawn from.
    // That canvas is the capture's immutable snapshot: one retained frame, no
    // newer draw involved, so the full frame and the crop are one moment by
    // construction.
    const witnessCanvas = drawWitnessCanvas(retained.canvas, retained.width, retained.height)
    return {
      ok: true,
      reason: 'ok',
      canvas,
      witnessCanvas,
      witnessSnapshot: {
        id: `retained-${retained.seq ?? 'unknown'}`,
        source: 'retained-frame',
        width: retained.width,
        height: retained.height,
        frameTime: retained.frameTime ?? null,
        shared: true,
      },
      // The retained frame's own media time; there is no newer frame involved.
      frameTime: retained.frameTime,
      // The detector request sequence is this frame's identity.
      frameKey: retained.seq ?? null,
      waitedMs: Math.round(performance.now() - started),
      pixelsSource: 'retained',
      frameGeometryAgeMs: 0,
      sourceLongEdge: Math.max(plan.width, plan.height),
      cardLongEdge: plan.cardLongEdge,
      encodedWidth: plan.width,
      encodedHeight: plan.height,
      paddingClipped: plan.paddingClipped,
      frameWidth: retained.width,
      frameHeight: retained.height,
      sourceRect: plan.sourceRect,
    }
  }

  // Live acquisition for tracked geometry. The card's native-pixel bounding box
  // is drawn 1:1 from the frame snapshot, never an upscale of a downscaled full
  // frame, and never from the live element.
  // requestVideoFrameCallback is unavailable on Firefox for Android, so
  // currentTime is compared around the snapshot; the same decoded frame time is
  // never captured twice, and a frame transition during the copy is retried
  // rather than accepted. The drawn frame must be the tracker's own frame or at
  // most one camera frame newer; older pixels or a frame further ahead are
  // refused instead of pairing them with these corners.
  const acquireVideoFrame = (corners, { geometryFrameTime = null, frameIntervalMs = null } = {}) => new Promise(resolve => {
    const started = performance.now()
    const attempt = () => {
      const video = videoRef.current
      if (!video || !video.videoWidth || !video.videoHeight) {
        resolve({
          ok: false,
          reason: 'no-video',
          waitedMs: Math.round(performance.now() - started),
          frameTime: null,
          frameKey: null,
          pixelsSource: 'live',
          frameGeometryAgeMs: null,
        })
        return
      }
      const before = video.currentTime
      // The one copy this capture is built from. See snapshotVideoFrame.
      const snapshot = snapshotVideoFrame(video)
      const after = video.currentTime
      const waitedMs = Math.round(performance.now() - started)
      if (!snapshot) {
        // No snapshot means no crop and no witness: a later draw could be a
        // different frame, and pairing it with these corners is what the
        // snapshot exists to prevent.
        resolve({
          ok: false,
          reason: 'no-snapshot',
          waitedMs,
          frameTime: after,
          frameKey: after,
          pixelsSource: 'live',
          frameGeometryAgeMs: null,
        })
        return
      }
      if (after !== before) {
        // The camera presented a new frame while the snapshot was copied, so
        // the copy may describe the previous frame while `after` names the new
        // one. Take the next frame instead of recording an identity that may
        // not describe these pixels.
        if (waitedMs >= CAPTURE_FRAME_WAIT_MS) {
          resolve({
            ok: false,
            reason: 'frame-transition',
            waitedMs,
            frameTime: after,
            frameKey: after,
            pixelsSource: 'live',
            frameGeometryAgeMs: null,
          })
          return
        }
        window.requestAnimationFrame(attempt)
        return
      }
      const frameCheck = trackerFrameDecision({
        geometryFrameTime,
        frameTime: after,
        frameIntervalMs,
      })
      if (!frameCheck.ok) {
        resolve({
          ok: false,
          reason: frameCheck.reason,
          waitedMs,
          frameTime: after,
          frameKey: after,
          pixelsSource: 'live',
          frameGeometryAgeMs: frameCheck.ageMs == null ? null : Math.round(frameCheck.ageMs),
        })
        return
      }
      if (after === lastCapturedFrameTimeRef.current) {
        if (waitedMs >= CAPTURE_FRAME_WAIT_MS) {
          resolve({
            ok: false,
            reason: 'stalled',
            waitedMs,
            frameTime: after,
            frameKey: after,
            pixelsSource: 'live',
            frameGeometryAgeMs: Math.round(frameCheck.ageMs),
          })
          return
        }
        window.requestAnimationFrame(attempt)
        return
      }
      const plan = planCaptureCrop(corners, snapshot.width, snapshot.height)
      const canvas = document.createElement('canvas')
      canvas.width = plan.width
      canvas.height = plan.height
      canvas.getContext('2d').drawImage(
        snapshot.canvas,
        plan.minX, plan.minY, plan.sourceWidth, plan.sourceHeight,
        0, 0, plan.width, plan.height,
      )
      // The crop above and this witness are two draws from one immutable
      // snapshot, so they describe exactly the same pixels however the camera
      // advanced in between.
      const witnessCanvas = drawWitnessCanvas(
        snapshot.canvas,
        snapshot.width,
        snapshot.height,
      )
      // A camera-native still is deliberately not used for the crop. Its field
      // of view can differ from the preview frame, so a quad measured on the
      // preview cannot be mapped onto it by proportion, and a crop stitched from
      // mismatched geometry is worse than a clean video frame. The camera is
      // already asked for its maximum resolution, so the video frame carries the
      // same pixels the still would.
      resolve({
        ok: true,
        reason: 'ok',
        canvas,
        witnessCanvas,
        witnessSnapshot: snapshotRecord(snapshot, 'video-frame'),
        frameTime: after,
        // The decoded camera frame time is this capture's frame identity.
        frameKey: after,
        waitedMs,
        pixelsSource: 'live',
        frameGeometryAgeMs: Math.round(frameCheck.ageMs),
        // The delivered crop's long edge, and the card's own long edge in
        // native source pixels.
        sourceLongEdge: Math.max(plan.width, plan.height),
        cardLongEdge: plan.cardLongEdge,
        encodedWidth: plan.width,
        encodedHeight: plan.height,
        paddingClipped: plan.paddingClipped,
        // The frame the corners were normalised against, in native pixels. The
        // geometry mapping needs it to turn 0..1 corners into frame pixels.
        frameWidth: snapshot.width,
        frameHeight: snapshot.height,
        sourceRect: plan.sourceRect,
      })
    }
    attempt()
  })

  // The frame the detector saw is retained in runLiveDetection, at a 640 px long
  // edge, on the same decoded exposure drawn into the detector input. Native
  // pixels exist only in a frozen capture's snapshot; the retained frame is the
  // binding every model-source consumer uses, and it fails closed when its
  // sequence no longer matches.

  // `retry`: the same card is tried again after a refused attempt. It keeps the
  // arming time (identity answers since then still describe this card) and Next
  // card's one-off override, which a refusal (say, too close to the edge) used
  // to clear, so the deliberate second copy was then held back as a duplicate.
  const rearmAutoCapture = ({ retry = false } = {}) => {
    if (!retry) {
      armedAtRef.current = performance.now()
      duplicateOverrideRef.current = false
      duplicateCaptureRef.current = null
      identityShadowRef.current?.noteRelease(armedAtRef.current)
    }
    showDuplicateNotice(null)
    setLatchCancelled(false)
    autoStateRef.current = rearmedAfterRefusal()
    setAutoDisarmed(false)
    capturedCardRef.current = false
    // A re-arm is a new presentation: it may not inherit the previous card's
    // presence evidence, its exposure bookkeeping or its strike run.
    clearModelConfirm()
    autoExposureKeyRef.current = null
    strikeFrameKeyRef.current = null
    fireWaitLogRef.current = ''
    setAutoHoldStartTs(null)
    setCaptureRefusal(null)
    liveScheduleRef.current?.(0)
  }

  const disarmAutoCapture = () => {
    // Any disarm other than the stall's Cancel follows a real capture (or a stop),
    // so the cancelled copy never survives into a captured presentation.
    setLatchCancelled(false)
    // One capture per presentation, whichever path staged it. The fresh state
    // clears the hold window as well as the guard. The presence record goes too:
    // the next capture must be justified by a new detector confirmation.
    autoStateRef.current = disarmedAfterCapture()
    duplicateOverrideRef.current = false
    showDuplicateNotice(null)
    clearModelConfirm()
    autoExposureKeyRef.current = null
    strikeFrameKeyRef.current = null
    fireWaitLogRef.current = ''
    setAutoDisarmed(true)
    setAutoHoldStartTs(null)
    setCaptureRefusal(null)
  }

  // Which physical input asked for the hand-over. The button's handler is
  // required to take no arguments (React would pass it the click event), so a
  // key press carries its origin here for the one synchronous call it makes.
  const nextCardSourceRef = useRef('button')

  // Is the Next card action available right now? The key press asks this before
  // it consumes a key, and the action itself asks the same helper, so the two
  // cannot disagree about the rule.
  const nextCardAvailable = () => Boolean(
    autoCaptureRef.current
    && !sheetOpenRef.current
    && explicitRearmDecision({
      disarmed: autoStateRef.current.disarmed,
      captureInFlight: captureInFlightRef.current,
      trayFull: trayBlocked(),
    }).rearm,
  )

  // The explicit "Next card" action: release the presentation latch and nothing
  // else. It exists because automatic re-arm by appearance is unsafe (see
  // REARM_BY_APPEARANCE): with a card still in view the only other way out is
  // absence. Releasing the latch only lets the next stable card be *captured* —
  // the hold, presence/confirmation expiry, containment, min-area, pixel binding
  // and the tray limit are gates inside the capture path and none of them is
  // touched here. Refusals are recorded so a recording shows a press that could
  // not be honoured, and the re-arm names itself as `explicit` so it can never be
  // read as a clearance or a changed look.
  const rearmNextCard = () => {
    const source = nextCardSourceRef.current
    // Every press consumes its origin; the next one is the button's unless a key
    // sets it first.
    nextCardSourceRef.current = 'button'
    if (!autoCaptureRef.current) return
    const decision = explicitRearmDecision({
      disarmed: autoStateRef.current.disarmed,
      captureInFlight: captureInFlightRef.current,
      trayFull: trayBlocked(),
    })
    if (!decision.rearm) {
      recordDiagEvent('rearm-refused', { reason: decision.reason, source: 'explicit' })
      return
    }
    rearmAutoCapture()
    // Next card is a deliberate ask, so it may take a card already captured (a
    // second copy, or a retake): "already got this one" stands aside once.
    duplicateOverrideRef.current = true
    // "Next card" is the collector moving on, so an armed retake of the card just
    // captured is abandoned: the next photo must not replace an old slot.
    retakeSlotRef.current = null
    setCaptureNote('')
    recordDiagEvent('rearm-check', {
      distance: null,
      iou: null,
      centreShift: null,
      sizeRatio: null,
      trackHits: trackerStatsRef.current.hits,
      suppressed: false,
      rearmed: true,
      reason: 'explicit',
      source,
    })
    recordDiagEvent('auto-rearm', { reason: 'explicit' })
  }

  // A Bluetooth shutter remote, a page turner, a foot pedal and a keyboard all
  // arrive as ordinary key events, so a physical advance works on a handheld
  // phone as well as beside a fixed webcam. The listener exists only while the
  // camera is live, and inside it the key is ignored exactly where the button is
  // unavailable: an armed page, a capture still finishing, a full tray, or the
  // review drawer covering the preview. Nothing is captured here and no gate is
  // bypassed — the press asks the same decision and runs the same re-arm
  // transition as the button, recording itself as `source: 'key'`.
  useEffect(() => {
    if (status !== 'live') return undefined
    const onKeyDown = event => {
      // Only a mapped key that actually advances is consumed. Every other key —
      // and Space while the lab is not actionable — stays the browser's, so
      // Space still scrolls a page that is not waiting for a card.
      const intent = advanceIntent(event, { live: status === 'live' })
      if (intent !== 'next') return
      if (!nextCardAvailable()) return
      event.preventDefault()
      nextCardSourceRef.current = 'key'
      rearmNextCard()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [status])

  const waitForModelResult = deadline => new Promise(resolve => {
    const remaining = Math.max(0, deadline - performance.now())
    const timer = window.setTimeout(() => {
      pendingCaptureRetryRef.current = null
      resolve(false)
    }, remaining)
    pendingCaptureRetryRef.current = ok => {
      window.clearTimeout(timer)
      pendingCaptureRetryRef.current = null
      resolve(Boolean(ok))
    }
    // No-op when a detection is already running: its result resolves the wait.
    // Otherwise request one immediately.
    liveScheduleRef.current?.(0)
  })

  const captureWithFreshGeometry = async ({ auto = false, attemptRecord = null, frozen = null } = {}) => {
    // Busy is not a refusal: the caller must not treat it as a failed attempt
    // and stage a fallback over the capture that is already running.
    if (captureInFlightRef.current) return CAPTURE_BUSY
    captureInFlightRef.current = true
    setCaptureInFlight(true)
    const mode = auto ? 'auto' : 'manual'
    // The policy only decides when automatic capture fires; a manual tap keeps
    // today's quad gates and fallback behaviour.
    const framing = auto && capturePolicyRef.current === 'framing'
    const record = attemptRecord || createCaptureAttempt(mode)
    // A manual attempt is finalised by its caller after the full-frame fallback
    // has had its turn; only an automatic attempt ends here on refusal.
    const finishRefusal = (reason, extra = {}) => {
      if (record.trigger === 'auto') {
        // The detector returned a result it could not use and the attempt was
        // refused anyway: keep the frame the detector saw, so the seconds this
        // card sat in view can be investigated instead of vanishing. It is held
        // in memory only; Send witnesses is what uploads it.
        retainRejectedFrame(reason)
        finalizeCaptureAttempt(record, {
          outcome: 'refused',
          refusalReason: refusalReasonText(reason),
          ...extra,
        })
      }
      return false
    }
    try {
      // Two passes at most: the first may fail on stale geometry, then a fresh
      // detection is requested and the capture is retried once.
      for (let pass = 0; pass < 2; pass += 1) {
        const retry = pass > 0
        const now = performance.now()
        const sinceDisagreementMs = lastDisagreementAtRef.current == null
          ? null
          : Math.round(now - lastDisagreementAtRef.current)
        const sinceAgreementMs = lastAgreementAtRef.current == null
          ? null
          : Math.round(now - lastAgreementAtRef.current)
        const decisionAt = {
          trackerHits: trackerStatsRef.current.hits,
          trackerFailures: trackerFailuresRef.current,
          agreement: lastAgreementRef.current,
          pendingReanchor: lastDecisionRef.current === 'reanchor'
            || tentativeRef.current != null,
        }
        const attempt = {
          edgeContainment: null,
          quadAspect: null,
          orientationRatio: null,
          edgeVariance: null,
          sinceDisagreementMs,
          sinceAgreementMs,
          decisionAt,
          // Age of the detector confirmation on its source-frame clock. Every
          // attempt event carries it, not only the late-presence refusal.
          confirmAgeMs: confirmAgeMsNow(),
        }
        const attemptFields = () => ({ ...attempt, attemptId: record.attemptId })
        lastAttemptFieldsRef.current = attemptFields()
        const hasTracked = trackedQuadRef.current != null
        // Freshness follows the camera, not the tracker callbacks: a frozen feed
        // re-delivers one exposure, so its age is the age of that exposure.
        const trackedAgeMs = hasTracked ? trackerExposureAgeMs(now) : null
        // Age from the frame the model saw, not from when its result arrived:
        // inference can add a second, and a "fresh" result would otherwise
        // describe a stale frame.
        const modelAgeMs = lastModelFrameAtRef.current != null
          ? now - lastModelFrameAtRef.current
          : null
        const modelUsable = Boolean(liveResultRef.current?.usable)
        // Both policies keep fresh geometry: a tracked quad must be younger than
        // CAPTURE_QUAD_MAX_AGE_MS, otherwise the model quad must be younger than
        // CAPTURE_MODEL_MAX_AGE_MS. This is the freshness gate the framing policy
        // previously dropped.
        const freshness = shouldAcceptCapture({
          hasTracked,
          trackedAgeMs,
          modelAgeMs,
          modelUsable,
        })
        // The framing policy's presence guard names the quad to capture: a proven
        // tracker, else the recent detector quad. It keeps freshness, edge
        // containment, size and the hold, and drops only the aspect heuristic and
        // the separate detector-corroboration requirement.
        const presence = framing
          ? framingPresence({
            hasTrackedQuad: hasTracked,
            modelAgeMs: lastUsableModelAtRef.current == null
              ? null
              : now - lastUsableModelAtRef.current,
            trackerHits: trackerStatsRef.current.hits,
          })
          : null
        let decision
        if (framing) {
          if (!presence.ok) {
            decision = { ok: false, reason: 'no-presence', source: presence.source }
          } else if (!freshness.ok) {
            decision = { ok: false, reason: freshness.reason, source: freshness.source }
          } else {
            decision = { ok: true, reason: 'ok', source: freshness.source }
          }
        } else {
          decision = freshness
        }
        if (frozen) {
          // Frozen-frame verification already decided presence and target
          // agreement on the exact pixels this capture will stage. Freshness,
          // presence and corroboration gates are replaced by that decision, not
          // re-run on a newer frame.
          decision = {
            ok: true,
            reason: 'frozen-verified',
            source: frozen.source === 'model' ? 'model' : 'tracked',
          }
        }
        const quadAgeMs = frozen
          ? null
          : (decision.source === 'tracked'
            ? (trackedAgeMs == null ? null : Math.round(trackedAgeMs))
            : (modelAgeMs == null ? null : Math.round(modelAgeMs)))
        if (!decision.ok) {
          recordDiagEvent('capture-attempt', {
            ok: false,
            retry,
            reason: decision.reason,
            waitedMs: null,
            quadAgeMs,
            frameTime: null,
            sharpness: null,
            corroborateAgeMs: null,
            sourceLongEdge: null,
            cardLongEdge: null,
            corroboration: 'none',
            ...attemptFields(),
          })
          if (!auto) return false
          if (!retry && liveDetectionRef.current) {
            setCaptureRechecking(true)
            const retryStarted = performance.now()
            const landed = await waitForModelResult(performance.now() + CAPTURE_RETRY_MS)
            setCaptureRechecking(false)
            if (landed) continue
            recordDiagEvent('capture-attempt', {
              ok: false,
              retry: true,
              reason: 'retry-timeout',
              waitedMs: Math.round(performance.now() - retryStarted),
              quadAgeMs,
              frameTime: null,
              sharpness: null,
              corroborateAgeMs: null,
              sourceLongEdge: null,
              cardLongEdge: null,
              corroboration: 'none',
              ...attemptFields(),
            })
          }
          if (auto) rearmAutoCapture({ retry: true })
          return finishRefusal(decision.reason, {
            quadSource: decision.source === 'tracked' ? 'tracker' : (decision.source === 'model' ? 'model' : 'none'),
            quadAgeMs,
          })
        }
        const corners = frozen
          ? frozen.corners
          : (decision.source === 'tracked'
            ? trackedQuadRef.current
            : liveResultRef.current?.corners)
        if (!corners) {
          recordDiagEvent('capture-attempt', {
            ok: false,
            retry,
            reason: 'no-quad',
            waitedMs: null,
            quadAgeMs,
            frameTime: null,
            sharpness: null,
            corroborateAgeMs: null,
            sourceLongEdge: null,
            cardLongEdge: null,
            corroboration: 'none',
            ...attemptFields(),
          })
          // The held quad disappeared before the frame could be cropped.
          if (auto) rearmAutoCapture({ retry: true })
          return finishRefusal('no-quad', { quadSource: 'none', quadAgeMs })
        }

        const confirmAgeMs = lastConfirmTsRef.current == null
          ? null
          : performance.now() - lastConfirmTsRef.current
        const captureSharpness = decision.source === 'model'
          ? (liveResultRef.current?.sharpness ?? null)
          : lastConfirmSharpnessRef.current
        const corroborateAgeMs = decision.source === 'model'
          ? 0
          : (confirmAgeMs == null ? null : Math.round(confirmAgeMs))
          const liveVideo = videoRef.current
          const frame = frozen
            ? { width: frozen.acquisition.frameWidth, height: frozen.acquisition.frameHeight }
            : (liveVideo?.videoWidth && liveVideo?.videoHeight
              ? { width: liveVideo.videoWidth, height: liveVideo.videoHeight }
              : null)
          const contain = isContainableQuad(corners, {
            frame,
            minEdge: CAPTURE_EDGE_MIN,
            minAspect: CAPTURE_ASPECT_MIN,
            maxAspect: CAPTURE_ASPECT_MAX,
          })
          attempt.edgeContainment = Number(contain.edgeContainment.toFixed(4))
          attempt.quadAspect = Number(contain.quadAspect.toFixed(4))
          attempt.orientationRatio = Number(contain.orientationRatio.toFixed(4))
          lastAttemptFieldsRef.current = attemptFields()
          // Both policies require the whole card to be inside the frame. The
          // framing policy drops only the aspect band; the quad policy keeps it.
          const edgeOk = contain.edgeContainment >= CAPTURE_EDGE_MIN
          const containedOk = framing ? edgeOk : contain.ok
          const containCheck = framing
            ? (edgeOk ? null : 'edge')
            : (contain.check ?? 'aspect')
          if (auto) {
            // The pill names this cause for as long as the gate keeps refusing;
            // the next passing attempt or a different phase clears it.
            setCaptureRefusal(containedOk ? null : containCheck)
          }
          if (auto && !containedOk) {
            // The gate names the comparison that failed; the aspect band is
            // applied to the orientation-normalised ratio, so a sideways card
            // passes and its log describes the same number the gate compared.
            recordDiagEvent('capture-attempt', {
              ok: false,
              retry,
              reason: 'not-containable',
              check: containCheck,
              waitedMs: null,
              quadAgeMs,
              frameTime: null,
              sharpness: captureSharpness,
              corroborateAgeMs,
              sourceLongEdge: null,
              cardLongEdge: null,
              corroboration: 'none',
              ...attemptFields(),
            })
            liveScheduleRef.current?.(0)
            return finishRefusal(containCheck, {
              quadSource: decision.source === 'tracked' ? 'tracker' : 'model',
              quadAgeMs,
              contained: edgeOk,
              quadArea: Number(quadAreaFraction(corners).toFixed(4)),
            })
          }

        // Frozen verification is the corroboration: the detector found a
        // usable card on the frozen frame and it agreed with the intended
        // region. The framing policy already established presence and drops the
        // separate detector-corroboration requirement; the quad policy keeps it.
        let corroborated = false
        let trackerCorroborated = false
        let corroborationSource = 'none'
        if (frozen) {
          corroborated = true
          corroborationSource = 'frozen'
        } else if (framing) {
          corroborationSource = decision.source === 'tracked' ? 'tracker' : 'model'
        } else {
          corroborated = decision.source === 'model' || isCorroborated({
            lastConfirmTs: lastConfirmTsRef.current,
            now: performance.now(),
            quadAgreement: cornerAgreement({
              trackedCorners: corners,
              modelCorners: lastConfirmCornersRef.current,
            }),
          })
          // A tracker that has followed this quad for a dozen consecutive frames
          // is strong evidence of a card even while the detector's confidence is
          // too soft. It is a fallback, not a replacement for a fresh model result.
          trackerCorroborated = trackerFallbackEligible({
            source: decision.source,
            hits: trackerStatsRef.current.hits,
            failures: trackerFailuresRef.current,
            quadAgeMs,
            sinceDisagreementMs,
            sinceAgreementMs,
            maxQuadAgeMs: CAPTURE_QUAD_MAX_AGE_MS,
            disagreementWindowMs: CAPTURE_DISAGREE_MS,
            agreementWindowMs: CAPTURE_AGREE_MS,
          })
          corroborationSource = corroborated
            ? 'model'
            : (trackerCorroborated ? 'tracker' : 'none')
          if (auto && !corroborated && !trackerCorroborated) {
            recordDiagEvent('capture-attempt', {
              ok: false,
              retry,
              reason: 'uncorroborated',
              waitedMs: null,
              quadAgeMs,
              frameTime: null,
              sharpness: captureSharpness,
              corroborateAgeMs,
              sourceLongEdge: null,
              cardLongEdge: null,
              corroboration: 'none',
              ...attemptFields(),
            })
            if (!retry && liveDetectionRef.current) {
              setCaptureRechecking(true)
              const retryStarted = performance.now()
              const landed = await waitForModelResult(performance.now() + CAPTURE_RETRY_MS)
              setCaptureRechecking(false)
              if (landed) continue
              recordDiagEvent('capture-attempt', {
                ok: false,
                retry: true,
                reason: 'retry-timeout',
                waitedMs: Math.round(performance.now() - retryStarted),
                quadAgeMs,
                frameTime: null,
                sharpness: captureSharpness,
                corroborateAgeMs,
                sourceLongEdge: null,
                cardLongEdge: null,
                corroboration: 'none',
                ...attemptFields(),
              })
            }
            // This block only runs for auto-capture, which only starts after a
            // completed hold, so the refusal cue is never a positioning nudge.
            rearmAutoCapture({ retry: true })
            return finishRefusal('uncorroborated', {
              quadSource: decision.source === 'tracked' ? 'tracker' : 'model',
              quadAgeMs,
              contained: contain.edgeContainment >= CAPTURE_EDGE_MIN,
              quadArea: Number(quadAreaFraction(corners).toFixed(4)),
            })
          }
        }

        // Every gate that this policy applies has now passed for this card:
        // freshness, presence, containment, size, corroboration. The first such
        // moment is the presentation's eligibility, not this attempt's.
        if (presentationEligibleWallRef.current == null) {
          presentationEligibleWallRef.current = new Date().toISOString()
        }

        // The shutter decision: capture and confirmation ages in one event, so
        // the protocol can tell a prompt shutter from one that just scraped
        // under the confirmation expiry.
        const shutterPerf = performance.now()
        const shutterConfirmAgeMs = frozen ? null : confirmAgeMsNow()
        attempt.confirmAgeMs = shutterConfirmAgeMs
        lastAttemptFieldsRef.current = attemptFields()
        recordDiagEvent('shutter', {
          attemptId: record.attemptId,
          quadSource: decision.source,
          quadAgeMs,
          confirmAgeMs: shutterConfirmAgeMs,
          frameSeq: decision.source === 'model' ? (liveResultRef.current?.seq ?? null) : null,
          ...attemptFields(),
        })

        // Bind the geometry to the pixels it describes:
        //   - model: only the retained frame posted with this result's seq. If it
        //     has been released, refuse; cropping a newer frame would apply old
        //     corners to whatever now occupies the region.
        //   - tracked: the live video frame, but only within one camera frame of
        //     the tracker observation. Older pixels or a frame further ahead are
        //     refused by acquireVideoFrame.
        let acquisition
        if (frozen) {
          // The only pixels this capture may use: the frame frozen when the
          // hold completed, already cropped and witnessed at that moment.
          acquisition = frozen.acquisition
        } else if (decision.source === 'model') {
          const retained = retainedFrameRef.current
          const resultSeq = liveResultRef.current?.seq ?? null
          const retainedDecision = retainedFrameDecision({
            retainedSeq: retained?.seq ?? null,
            resultSeq,
          })
          if (!retainedDecision.ok) {
            setCaptureNote('The detector frame is no longer available; nothing captured.')
            recordDiagEvent('capture-attempt', {
              ok: false,
              retry,
              reason: retainedDecision.reason,
              waitedMs: null,
              quadAgeMs,
              frameTime: null,
              sharpness: captureSharpness,
              corroborateAgeMs,
              sourceLongEdge: null,
              cardLongEdge: null,
              corroboration: corroborationSource,
              pixelsSource: null,
              frameGeometryAgeMs: null,
              ...attemptFields(),
            })
            if (auto) rearmAutoCapture({ retry: true })
            return finishRefusal(retainedDecision.reason, {
              quadSource: 'model',
              quadAgeMs,
              pixelsSource: null,
              frameGeometryAgeMs: null,
              contained: contain.edgeContainment >= CAPTURE_EDGE_MIN,
              quadArea: Number(quadAreaFraction(corners).toFixed(4)),
            })
          }
          acquisition = acquireRetainedFrame(corners, retained)
        } else {
          acquisition = await acquireVideoFrame(corners, {
            geometryFrameTime: exposureClockRef.current.frameTime,
            frameIntervalMs: trackerFrameIntervalRef.current,
          })
        }
        // A frozen acquisition is already the exact frame verification judged;
        // there is no newer frame to wait for and no presence lease to re-check.
        // A live acquisition can wait for the camera, but that wait no longer
        // decides presence: the frozen frame did, and the stage decision owns
        // the generation.
        if (!acquisition.ok) {
          const frameRefusalText = {
            stalled: 'The camera did not deliver a new frame; nothing captured.',
            'frame-older-than-geometry': 'The camera frame is older than the tracked card; nothing captured.',
            'frame-ahead-of-geometry': 'The camera moved past the tracked card; nothing captured.',
            'frame-time-unknown': 'The camera frame time is unknown; nothing captured.',
            'no-snapshot': 'The camera frame could not be snapshotted; nothing captured.',
            'frame-transition': 'The camera kept changing frames; nothing captured.',
            'generation-invalid': 'The presentation changed while the capture was being staged; nothing captured.',
          }[acquisition.reason]
          setCaptureNote(frameRefusalText || 'The video frame is not ready; nothing captured.')
          recordDiagEvent('capture-attempt', {
            ok: false,
            retry,
            reason: acquisition.reason,
            waitedMs: acquisition.waitedMs,
            quadAgeMs,
            frameTime: acquisition.frameTime,
            sharpness: captureSharpness,
            corroborateAgeMs,
            sourceLongEdge: null,
            cardLongEdge: null,
            corroboration: corroborationSource,
            pixelsSource: acquisition.pixelsSource ?? null,
            frameGeometryAgeMs: acquisition.frameGeometryAgeMs ?? null,
            ...attemptFields(),
          })
          // A completed hold ended with nothing captured: the camera never
          // produced a frame that matches the geometry, which the user cannot see.
          if (auto) rearmAutoCapture({ retry: true })
          return finishRefusal(acquisition.reason, {
            quadSource: decision.source === 'tracked' ? 'tracker' : 'model',
            quadAgeMs,
            contained: contain.edgeContainment >= CAPTURE_EDGE_MIN,
            quadArea: Number(quadAreaFraction(corners).toFixed(4)),
            pixelsSource: acquisition.pixelsSource ?? null,
            frameGeometryAgeMs: acquisition.frameGeometryAgeMs ?? null,
          })
        }

        // The frame is now committed to this capture attempt; a retry must wait
        // for a different decoded frame.
        lastCapturedFrameTimeRef.current = acquisition.frameTime

        const blob = await new Promise(resolve => {
          acquisition.canvas.toBlob(resolve, 'image/jpeg', 0.92)
        })
        if (blob) {
          const blobAt = performance.now()
          record.encodeMs = Math.max(0, Math.round(blobAt - shutterPerf))
          record.frameKey = acquisition.frameKey ?? null
          record.__meta.blobPerf = blobAt
          recordDiagEvent('encode-complete', {
            attemptId: record.attemptId,
            frameKey: record.frameKey,
            encodeMs: record.encodeMs,
            jpegBytes: blob.size,
          })
        }
        if (!blob) {
          setCaptureNote('The capture could not be encoded; nothing captured.')
          recordDiagEvent('capture-attempt', {
            ok: false,
            retry,
            reason: 'encode',
            waitedMs: acquisition.waitedMs,
            quadAgeMs,
            frameTime: acquisition.frameTime,
            sharpness: captureSharpness,
            corroborateAgeMs,
            sourceLongEdge: acquisition.sourceLongEdge,
            cardLongEdge: acquisition.cardLongEdge,
            corroboration: corroborationSource,
            pixelsSource: acquisition.pixelsSource ?? null,
            frameGeometryAgeMs: acquisition.frameGeometryAgeMs ?? null,
            ...attemptFields(),
          })
          if (auto) rearmAutoCapture({ retry: true })
          return finishRefusal('encode', {
            quadSource: decision.source === 'tracked' ? 'tracker' : 'model',
            quadAgeMs,
            contained: contain.edgeContainment >= CAPTURE_EDGE_MIN,
            quadArea: Number(quadAreaFraction(corners).toFixed(4)),
            stagedBox: { ...acquisition.sourceRect },
            pixelsSource: acquisition.pixelsSource ?? null,
            frameGeometryAgeMs: acquisition.frameGeometryAgeMs ?? null,
          })
        }

        // The frozen run's generation was valid at acceptance; encoding is
        // asynchronous, so re-check it before the bytes are committed. A
        // presentation/session change during the encode must not stage a capture
        // into the new one.
        if (frozen) {
          const generationOk = frozen.generation === autoPresentationRef.current
            && (frozen.session == null
              || diagRef.current.sessionToken == null
              || frozen.session === diagRef.current.sessionToken)
          if (!generationOk) {
            recordDiagEvent('verify-refused', {
              reason: 'generation-invalid',
              verifyId: frozen.verifyId,
              frameId: frozen.frameId,
              generation: frozen.generation,
            })
            return finishRefusal('generation-invalid', {
              quadSource: decision.source === 'tracked' ? 'tracker' : 'model',
              quadAgeMs,
              contained: contain.edgeContainment >= CAPTURE_EDGE_MIN,
              quadArea: Number(quadAreaFraction(corners).toFixed(4)),
              pixelsSource: acquisition.pixelsSource ?? null,
              frameGeometryAgeMs: acquisition.frameGeometryAgeMs ?? null,
            })
          }
          record.frameId = frozen.frameId
          record.verifyId = frozen.verifyId
        }

        // Focus proxy: annotation for every capture. The score is advisory, not a
        // gate: texture variance over the padded crop cannot distinguish blur
        // from glare from fingers from a missing card, so a low value never
        // refuses a capture. It is recorded and counted afterwards instead. The
        // backend's 500 threshold is measured on a 2048 px copy, so this live
        // number is not directly comparable to it.
        const focusVariance = measureDetailScore(acquisition.canvas)
        const detailRegionArea = detailRegionAreaOf(
          acquisition.sourceRect,
          acquisition.frameWidth,
          acquisition.frameHeight,
        )
        attempt.edgeVariance = focusVariance

        if (trayBlocked()) {
          setCaptureNote(`Tray full · Finish & review ${TRAY_CAPACITY}`)
          // Nothing was staged, so the presentation is still owed a capture:
          // re-arm exactly like the other refusals. Disarming here would keep
          // the card locked out after the batch has been sent.
          if (auto) rearmAutoCapture({ retry: true })
          return finishRefusal('tray-full', {
            quadSource: decision.source === 'tracked' ? 'tracker' : 'model',
            quadAgeMs,
            contained: contain.edgeContainment >= CAPTURE_EDGE_MIN,
            quadArea: Number(quadAreaFraction(corners).toFixed(4)),
            stagedBox: { ...acquisition.sourceRect },
            pixelsSource: acquisition.pixelsSource ?? null,
            frameGeometryAgeMs: acquisition.frameGeometryAgeMs ?? null,
          })
        }
        // Geometry provenance for this exact acquisition. The quad is the one
        // this capture used, mapped into the encoded crop's integer, clamped
        // rect; the evidence is the same decision that passed the gates above.
        // The persisted `source` values are the existing wire enum: a model fire
        // crops the retained frame the result saw, while a tracker fire may use a
        // frame up to one camera interval newer. `pixelsSource` and
        // `frameGeometryAgeMs` on the attempt carry that distinction honestly;
        // the enum name is kept for the server contract, not as a claim.
        const geometry = buildCaptureGeometry({
          quad: corners,
          cropRect: acquisition.sourceRect,
          // Corners are frame-normalised; this is the frame they were
          // normalised against, from the same acquisition that cropped them.
          frame: { width: acquisition.frameWidth, height: acquisition.frameHeight },
          // The card's place in that frame is debug data: the corpus is its
          // only reader, so it is kept only with Debug Mode on.
          keepFrameBlock: debugCaptureRef.current,
          encodedWidth: acquisition.encodedWidth,
          encodedHeight: acquisition.encodedHeight,
          source: decision.source === 'tracked' ? 'same-frame-track' : 'same-frame-model',
          // The attempt this crop belongs to. The witness frame for the same
          // attempt is what lets a later corpus tell this card from a
          // neighbour, so the id travels with the geometry, not just the log.
          attemptId: record.attemptId,
          modelScore: captureSharpness,
          modelAgeMs: frozen ? null : (modelAgeMs == null ? null : Math.round(modelAgeMs)),
          agreement: frozen ? null : (decisionAt.agreement ?? null),
          pendingReanchor: decisionAt.pendingReanchor,
          frameEdgeMargin: attempt.edgeContainment,
          quadAspect: attempt.quadAspect,
          paddingClipped: acquisition.paddingClipped,
          capture: captureContextFor({ auto }),
        })
        const file = new File([blob], `card-${Date.now()}.jpg`, { type: 'image/jpeg' })
        const created = addFiles([file], 'Phone browser', {
          // Geometry can settle portrait vs landscape but not which way is up,
          // so the stored capture is turned only far enough to be portrait.
          rotationCW: autoPortraitRotation({
            width: acquisition.canvas.width,
            height: acquisition.canvas.height,
            sessionRotation: sessionRotationRef.current,
          }),
          geometry,
          // See the full-frame path: stageDock persists once the attempt is known.
          persist: false,
        })
        if (created[0]) {
          attemptByItemIdRef.current.set(created[0].id, record)
          stageDock(
            created[0],
            corners,
            acquisition.sourceRect,
            pendingRef.current.length + 1,
          )
          announceDuplicateCapture(created[0], record)
        }
        // A capture resets hunting to full speed for the next card.
        lastUsableAtRef.current = performance.now()
        capturedCardRef.current = true
        record.quadSource = decision.source === 'tracked' ? 'tracker' : 'model'
        record.quadAgeMs = quadAgeMs
        record.pixelsSource = acquisition.pixelsSource
        record.frameGeometryAgeMs = acquisition.frameGeometryAgeMs
        record.frameKey = acquisition.frameKey ?? null
        // The immutable snapshot both the staged crop and its witness were
        // drawn from; `shared: true` states that they came from one canvas.
        record.witnessSnapshot = acquisition.witnessSnapshot ?? null
        record.confirmAgeMs = shutterConfirmAgeMs
        record.contained = contain.edgeContainment >= CAPTURE_EDGE_MIN
        // The advisory is recorded here, never enforced: this attempt has
        // already passed every gate and is staging. One staged attempt is one
        // note, however many frames were observed while the card was held.
        record.edgeAdvisoryMargin = Number(contain.edgeContainment.toFixed(4))
        record.edgeAdvisory = edgeAdvisoryBand({
          margin: contain.edgeContainment,
          minEdge: CAPTURE_EDGE_MIN,
          advisory: CAPTURE_EDGE_ADVISORY,
        }) === EDGE_ADVISORY_BAND.ADVISORY
          ? true
          : null
        if (record.edgeAdvisory) setCaptureNote(EDGE_ADVISORY_CAPTURED_COPY)
        const advisorySample = edgeAdvisoryLog().observe({
          margin: contain.edgeContainment,
          stage: 'captured',
          now: performance.now(),
        })
        if (advisorySample) recordDiagEvent('edge-advisory', advisorySample)
        record.quadArea = Number(quadAreaFraction(corners).toFixed(4))
        record.stagedBox = { ...acquisition.sourceRect }
        record.regionCheck = regionCheckFor(corners, acquisition)
        record.detailScore = focusVariance
        // A manual tap is not gated, so it has no threshold to report; the score
        // is still recorded for the population comparison. An automatic attempt
        // below the threshold is flagged, never refused.
        record.detailThreshold = auto ? CAPTURE_LOW_DETAIL : null
        record.detailRegion = 'padded-crop'
        record.detailRegionArea = detailRegionArea
        record.lowDetail = isLowDetail({
          auto,
          score: focusVariance,
          threshold: CAPTURE_LOW_DETAIL,
        })
          ? true
          : null
        // The success beat starts only once the File exists and is staged.
        setCaptureBeatAt(performance.now())
        if (soundOn) playCaptureSuccess()
        vibrateCaptureSuccess()
        markAttemptStaged(record, {
          frameKey: acquisition.frameKey ?? null,
          witnessSnapshot: acquisition.witnessSnapshot ?? null,
        }, blob)
        // Keep a downscaled full frame only for a capture that actually staged.
        commitWitness(acquisition.witnessCanvas, {
          attemptId: record.attemptId,
          frameKey: acquisition.frameKey,
          capturedAt: record.stagedAt || new Date().toISOString(),
        })
        recordDiagEvent('capture', {
          mode,
          // Whether the blip could play: 'running' plays at once; anything
          // else waits on a wake (captureSound.js).
          audio: soundOn ? captureAudioState() : 'off',
          // When this capture actually staged, on the same clock the manual
          // clearance marks use, so the report can measure capture 2192 clearance.
          stagedAtMs: lastCaptureAtRef.current == null
            ? null
            : Math.round(lastCaptureAtRef.current),
          stagedAt: record.stagedAt ?? null,
          attemptId: record.attemptId,
          rectified: false,
          corners,
          // Enough to reconstruct the encoded crop without the server: the
          // integer source rect and the quad relative to it.
          cropRect: acquisition.sourceRect,
          cropQuad: geometry ? geometry.quad : null,
          areaFraction: Number(quadAreaFraction(corners).toFixed(4)),
          sourceLongEdge: acquisition.sourceLongEdge,
          cardLongEdge: acquisition.cardLongEdge,
          jpegBytes: blob.size,
          quadSource: decision.source,
          pixelsSource: acquisition.pixelsSource,
          frameGeometryAgeMs: acquisition.frameGeometryAgeMs,
          frameKey: acquisition.frameKey ?? null,
          // The one immutable snapshot the stored crop and the witness were
          // drawn from.
          witnessSnapshot: acquisition.witnessSnapshot ?? null,
          encodeMs: record.encodeMs,
          stageMs: record.stageMs,
          confirmAgeMs: shutterConfirmAgeMs,
          edgeVariance: focusVariance,
          // The advisory travels with the capture, not only with the attempt: a
          // recording of the staged cards can be counted without joining logs.
          edgeAdvisory: record.edgeAdvisory === true,
          edgeAdvisoryMargin: record.edgeAdvisoryMargin ?? null,
          lowDetail: record.lowDetail === true,
          corroboration: corroborationSource,
          gatesApplied: record.gatesApplied,
          ...(corroborationSource === 'tracker'
            ? {
              trackerHits: trackerStatsRef.current.hits,
              trackerFailures: trackerFailuresRef.current,
              sinceUsableMs: lastUsableModelAtRef.current == null
                ? null
                : Math.round(performance.now() - lastUsableModelAtRef.current),
            }
            : {}),
        })
        recordDiagEvent('capture-attempt', {
          ok: true,
          retry,
          reason: 'ok',
          waitedMs: acquisition.waitedMs,
          quadAgeMs,
          frameTime: acquisition.frameTime,
          sharpness: captureSharpness,
          corroborateAgeMs,
          sourceLongEdge: acquisition.sourceLongEdge,
          cardLongEdge: acquisition.cardLongEdge,
          corroboration: corroborationSource,
          pixelsSource: acquisition.pixelsSource,
          frameGeometryAgeMs: acquisition.frameGeometryAgeMs,
          frameKey: acquisition.frameKey ?? null,
          encodeMs: record.encodeMs,
          stageMs: record.stageMs,
          confirmAgeMs: shutterConfirmAgeMs,
          ...attemptFields(),
        })
        lastAttemptFieldsRef.current = attemptFields()
        // Measurement only: follow this card from here on (never re-arms).
        seedMotionShadow(corners, record.attemptId)
        if (identityOnRef.current) {
          captureTimesRef.current.set(record.attemptId, performance.now())
          identityShadow().noteCapture(record.attemptId, performance.now())
          const label = captureLabelFor(record.attemptId) ?? { attemptId: record.attemptId, title: null, number: null }
          captureLabelRef.current = label
          setCaptureLabel(label)
          noteCapturedCard(record.attemptId)
          maybeCheckOwned(record.attemptId)
        }
        // Start hunting for the next card while the user is still panning.
          liveScheduleRef.current?.(CAPTURE_HUNT_DELAY_MS)
        // A staged capture owns its presentation whichever path produced it.
        // Leaving the hold open after a manual tap would let auto fire again
        // for the same card a moment later.
        disarmAutoCapture()
        return true
      }
      return false
    } finally {
      captureInFlightRef.current = false
      setCaptureInFlight(false)
    }
  }

  // ── Frozen-frame verification ───────────────────────────────────────────
  //
  // A completed hold no longer stages. It freezes the full acquisition frame
  // and the padded crop, records the frame id and the presentation/session
  // generation, then asks the detector about a downscaled copy of that exact
  // frame. Only a usable card that agrees with the intended region may stage,
  // and it stages from the frozen pixels. The decision is pure
  // (src/utils/captureVerify.js); this code only owns the camera and timers.

  const buildFrozenAcquisition = (snapshot, corners) => {
    const plan = planCaptureCrop(corners, snapshot.width, snapshot.height)
    const canvas = document.createElement('canvas')
    canvas.width = plan.width
    canvas.height = plan.height
    canvas.getContext('2d').drawImage(
      snapshot.canvas,
      plan.minX, plan.minY, plan.sourceWidth, plan.sourceHeight,
      0, 0, plan.width, plan.height,
    )
    const witnessCanvas = drawWitnessCanvas(snapshot.canvas, snapshot.width, snapshot.height)
    return {
      ok: true,
      reason: 'ok',
      canvas,
      witnessCanvas,
      witnessSnapshot: snapshotRecord(snapshot, 'frozen-frame'),
      frameTime: snapshot.frameTime,
      frameKey: snapshot.id,
      waitedMs: 0,
      pixelsSource: 'frozen',
      frameGeometryAgeMs: null,
      sourceLongEdge: Math.max(plan.width, plan.height),
      cardLongEdge: plan.cardLongEdge,
      encodedWidth: plan.width,
      encodedHeight: plan.height,
      paddingClipped: plan.paddingClipped,
      frameWidth: snapshot.width,
      frameHeight: snapshot.height,
      sourceRect: plan.sourceRect,
    }
  }

  const abandonFrozenVerification = (run, reason) => {
    const pending = verifyInFlightRef.current
    if (!pending || pending.id !== run.id) return
    window.clearTimeout(pending.timer)
    verifyInFlightRef.current = null
    verifyResultHandlerRef.current = null
    setVerifyPhase(null)
    setCaptureNote('')
    recordDiagEvent('verify-refused', {
      reason,
      verifyId: pending.id,
      frameId: pending.frameId,
      generation: pending.generation,
    })
    finalizeVerifyRefusal(run, reason)
  }

  function finalizeVerifyRefusal(run, reason) {
    if (!run?.record) return
    finalizeCaptureAttempt(run.record, {
      outcome: 'refused',
      refusalReason: refusalReasonText(reason),
    })
  }

  const handleVerifyResult = (run, message) => {
    const pending = verifyInFlightRef.current
    if (!pending || pending.id !== run.id) return
    window.clearTimeout(pending.timer)
    verifyInFlightRef.current = null
    verifyResultHandlerRef.current = null
    setVerifyPhase(null)
    setCaptureNote('')
    const now = performance.now()
    const currentGeneration = autoPresentationRef.current
    const currentSession = diagRef.current.sessionToken ?? null
    const generation = generationDecision({
      runGeneration: run.generation,
      currentGeneration,
      runSession: run.session,
      currentSession,
    })
    if (message?.type === 'error') {
      recordDiagEvent('verify-refused', {
        reason: 'detector-error',
        verifyId: run.id,
        frameId: run.frameId,
        generation: run.generation,
        message: message.message ?? null,
      })
      finalizeVerifyRefusal(run, 'detector-error')
      if (generation.valid) rearmAutoCapture({ retry: true })
      return
    }
    const result = { ...message, area: quadAreaFraction(message.corners) }
    const usable = Boolean(result.usable) && result.area >= MIN_CARD_AREA
    const settled = settleVerification({
      run,
      result: {
        usable,
        corners: result.corners,
        verifiedQuads: usable ? [result.corners] : [],
      },
      now,
      currentGeneration,
      currentSession,
      alreadyStagedForGeneration: stageLedgerHas(verifyLedgerRef.current, run.generation),
    })
    recordDiagEvent('verify-result', {
      verifyId: run.id,
      frameId: run.frameId,
      generation: run.generation,
      usable,
      usableReason: result.unusableReason ?? null,
      area: Number.isFinite(result.area) ? Number(result.area.toFixed(4)) : null,
      sharpness: result.sharpness ?? null,
      iou: settled.iou == null ? null : Number(settled.iou.toFixed(4)),
      targetAgrees: settled.agreement?.agree ?? false,
      agreementReason: settled.agreement?.reason ?? null,
      areaRatio: settled.areaRatio == null ? null : Number(settled.areaRatio.toFixed(3)),
      stage: settled.stage,
      reason: settled.reason,
      waitedMs: Math.round(now - run.startedAt),
    })
    if (!settled.stage) {
      const edgeMargin = run.intendedCorners ? minEdgeMargin(run.intendedCorners) : null
      recordDiagEvent('verify-refused', {
        reason: settled.reason,
        verifyId: run.id,
        frameId: run.frameId,
        generation: run.generation,
        iou: settled.iou == null ? null : Number(settled.iou.toFixed(4)),
        edgeMargin: edgeMargin == null ? null : Number(edgeMargin.toFixed(4)),
      })
      finalizeVerifyRefusal(run, settled.reason)
      // A late result from an old presentation is discarded; only a still
      // current one may try again.
      if (generation.valid) {
        rearmAutoCapture({ retry: true })
        // A disagreement with the card near the frame edge is the edge's doing:
        // on the 2026-12-03 desktop run 41 of 43 disagreements were within
        // CAPTURE_EDGE_ADVISORY of it, and the pill said only "Card detected".
        if (verifyRefusalNamesEdge({ reason: settled.reason, edgeMargin, advisory: CAPTURE_EDGE_ADVISORY })) {
          setCaptureRefusal('edge')
        }
      }
      return
    }
    markStageLedger(verifyLedgerRef.current, run.generation)
    void captureWithFreshGeometry({
      auto: true,
      attemptRecord: run.record,
      frozen: {
        acquisition: run.acquisition,
        corners: run.intendedCorners,
        frameId: run.frameId,
        verifyId: run.id,
        generation: run.generation,
        session: run.session,
        source: run.source,
      },
    })
  }

  const beginFrozenVerification = async ({ targetCorners, source = 'tracked', record = null }) => {
    if (!targetCorners) return false
    if (verifyInFlightRef.current || captureInFlightRef.current) return false
    if (!autoCaptureRef.current || autoStateRef.current.disarmed) return false
    if (trayBlocked()) return false
    const snapshot = snapshotVideoFrame(videoRef.current)
    if (!snapshot) {
      recordDiagEvent('verify-refused', { reason: 'no-frame', source })
      finalizeVerifyRefusal({ record }, 'no-frame')
      return false
    }
    const now = performance.now()
    const intendedCorners = targetCorners.map(([x, y]) => [x, y])
    const contain = isContainableQuad(intendedCorners, {
      frame: { width: snapshot.width, height: snapshot.height },
      minEdge: CAPTURE_EDGE_MIN,
      minAspect: CAPTURE_ASPECT_MIN,
      maxAspect: CAPTURE_ASPECT_MAX,
    })
    if (contain.edgeContainment < CAPTURE_EDGE_MIN) {
      recordDiagEvent('verify-refused', {
        reason: 'not-containable',
        source,
        edgeMargin: Number(contain.edgeContainment.toFixed(4)),
      })
      finalizeVerifyRefusal({ record }, 'not-containable')
      // Say why. This refusal used to leave the pill on "Card detected": on the
      // 2026-12-03 desktop run 37 holds were refused here with no word at all.
      setCaptureRefusal('edge')
      return false
    }
    const acquisition = buildFrozenAcquisition(snapshot, intendedCorners)
    const geometryFrameAt = source === 'model'
      ? lastModelFrameAtRef.current
      : exposureClockRef.current.at
    acquisition.frameGeometryAgeMs = geometryFrameAt == null
      ? null
      : Math.round(Math.max(0, now - geometryFrameAt))
    verifySeqRef.current += 1
    const verifySeq = VERIFY_SEQ_BASE + verifySeqRef.current
    const verifyId = `vf-${verifySeqRef.current}`
    const run = {
      id: verifyId,
      verifySeq,
      frameId: snapshot.id,
      acquisitionFrameId: snapshot.id,
      generation: autoPresentationRef.current,
      session: diagRef.current.sessionToken ?? null,
      startedAt: now,
      stableCandidate: true,
      intendedCorners,
      intendedRegion: paddedRegionQuad(intendedCorners),
      source,
      acquisition,
      record,
    }
    verifyInFlightRef.current = run
    setVerifyPhase('checking')
    setCaptureNote('Checking captured frame')
    recordDiagEvent('verify-start', {
      verifyId,
      frameId: run.frameId,
      generation: run.generation,
      session: run.session,
      source,
      timeoutMs: VERIFY_TIMEOUT_MS,
      intendedRegion: run.intendedRegion.map(([x, y]) => [Number(x.toFixed(4)), Number(y.toFixed(4))]),
    })
    run.timer = window.setTimeout(() => {
      const pending = verifyInFlightRef.current
      if (!pending || pending.id !== verifyId) return
      window.clearTimeout(pending.timer)
      verifyInFlightRef.current = null
      verifyResultHandlerRef.current = null
      setVerifyPhase(null)
      setCaptureNote('')
      const waitedMs = Math.round(performance.now() - pending.startedAt)
      const currentSession = diagRef.current.sessionToken ?? null
      const generation = generationDecision({
        runGeneration: pending.generation,
        currentGeneration: autoPresentationRef.current,
        runSession: pending.session,
        currentSession,
      })
      recordDiagEvent('verify-timeout', {
        verifyId: pending.id,
        frameId: pending.frameId,
        generation: pending.generation,
        waitedMs,
        timeoutMs: VERIFY_TIMEOUT_MS,
      })
      recordDiagEvent('verify-refused', {
        reason: 'timeout',
        verifyId: pending.id,
        frameId: pending.frameId,
        generation: pending.generation,
      })
      finalizeVerifyRefusal(pending, 'timeout')
      // A timeout abandons the run; it is never permission. Only a still-current
      // presentation may try again.
      if (generation.valid) rearmAutoCapture({ retry: true })
    }, VERIFY_TIMEOUT_MS)
    verifyResultHandlerRef.current = message => handleVerifyResult(run, message)
    try {
      // Downscale the exact frozen frame; the detector must judge those pixels,
      // not a newer live frame.
      const scale = Math.min(1, LIVE_MAX_EDGE / Math.max(snapshot.width, snapshot.height))
      const width = Math.max(1, Math.round(snapshot.width * scale))
      const height = Math.max(1, Math.round(snapshot.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.getContext('2d').drawImage(snapshot.canvas, 0, 0, width, height)
      const bitmap = await createImageBitmap(canvas)
      if (verifyInFlightRef.current?.id !== verifyId) {
        bitmap.close?.()
        return false
      }
      const worker = detectorWorkerRef.current
      if (!worker) {
        bitmap.close?.()
        abandonFrozenVerification(run, 'no-worker')
        return false
      }
      worker.postMessage({ type: 'detect', bitmap, seq: verifySeq }, [bitmap])
      return true
    } catch (error) {
      abandonFrozenVerification(run, `verify-frame-failed: ${error?.message || error}`)
      return false
    }
  }

  const captureFrame = () => {
    // Paused means nothing is captured, whichever control asks.
    if (scanPausedRef.current) return
    primeCaptureAudio()
    // One manual attempt spans the geometry capture and its full-frame fallback:
    // the tap is the attempt, not each internal step.
    const record = createCaptureAttempt('manual')
    if (liveDetectionRef.current) {
      // A tap is a decision: if freshness or the automatic gates refuse, stage
      // a full frame rather than refusing the collector. A capture that is
      // already running is not a refusal, though: it owns this presentation and
      // the fallback would stage a second item for it.
      void captureWithFreshGeometry({ auto: false, attemptRecord: record }).then(result => {
        if (manualCaptureDisposition(result) !== 'fallback') return
        recordDiagEvent('capture-attempt', {
          ok: false,
          retry: false,
          reason: 'manual-fallback',
          waitedMs: null,
          quadAgeMs: null,
          frameTime: null,
          sharpness: null,
          corroborateAgeMs: null,
          sourceLongEdge: null,
          cardLongEdge: null,
          corroboration: 'none',
          ...(lastAttemptFieldsRef.current || {}),
          attemptId: record.attemptId,
        })
        captureFullFrame({ attemptRecord: record })
      })
      return
    }
    // No live geometry to check: the full-frame path applies no policy gate.
    // A double tap must not stage two copies of the same frame.
    if (captureInFlightRef.current) return
    record.gatesApplied = []
    captureFullFrame({ attemptRecord: record })
  }

  const stopAutoFireTimer = () => {
    if (autoFireTimerRef.current != null) {
      window.clearInterval(autoFireTimerRef.current)
      autoFireTimerRef.current = null
    }
  }

  // Drop the hold window without touching the capture guard. Used when an
  // observation shows the card is no longer being followed.
  const resetAutoWindow = (reason = 'unspecified') => {
    const state = autoStateRef.current
    // Every reset is recorded with its cause. Without this, a hold that dies
    // just under the selected hold looks identical to one that was never started,
    // which is exactly how the tracker-size defect hid.
    const heldMs = state.anchorTs == null ? 0 : performance.now() - state.anchorTs
    recordDiagEvent('hold-reset', {
      reason,
      heldMs: Math.round(heldMs),
      step: null,
      total: null,
    })
    state.anchorCorners = null
    state.anchorTs = null
    state.lastCorners = null
    state.lastQualifyingTs = null
    state.lastSource = 'tracked'
    state.stepStrikes = 0
    state.panBaseline = null
    state.smoothedCorners = null
    showDuplicateNotice(null)
    // The strike run is part of the window, so its exposure identity goes with
    // it. The admission record deliberately survives: it describes the card,
    // not the hold, and it is no longer a presence lease.
    autoExposureKeyRef.current = null
    strikeFrameKeyRef.current = null
    fireWaitLogRef.current = ''
    stopAutoFireTimer()
    setAutoHoldStartTs(null)
  }

  // One event per distinct cause and strike count, not one per AUTO_FIRE_CHECK_MS
  // tick: the diagnostic exists to explain a refused fire, not to heartbeat.
  const noteFireWait = (reason, extra = {}) => {
    const state = autoStateRef.current
    const heldMs = state.anchorTs == null
      ? 0
      : Math.round(performance.now() - state.anchorTs)
    const token = `${reason}:${state.anchorTs}:${state.stepStrikes || 0}`
    if (fireWaitLogRef.current === token) return
    fireWaitLogRef.current = token
    recordDiagEvent('fire-wait', { reason, heldMs, step: null, total: null, ...extra })
  }

  const fireAutoCaptureIfDue = () => {
    const state = autoStateRef.current
    if (!autoCaptureRef.current || !liveDetectionRef.current) return
    if (sheetOpenRef.current) return
    if (captureInFlightRef.current) return
    if (state.disarmed || state.anchorTs == null) return
    const now = performance.now()
    const trackedQuad = trackedQuadRef.current
    // The hold is tracking stability only. Presence is no longer a lease that
    // can expire while the detector is slow: a completed hold freezes the frame
    // and verifies those pixels. The admission frame age is recorded on the
    // hold events but never gates this decision.
    const fire = autoFireDecision({
      disarmed: state.disarmed,
      anchorTs: state.anchorTs,
      anchorCorners: state.anchorCorners,
      now,
      stableMs: holdDurationRef.current,
      trayFull: trayBlocked(),
      trackedCorners: trackedQuad,
      trackedAgeMs: trackedQuad == null ? null : trackerExposureAgeMs(now),
      stepStrikes: state.stepStrikes || 0,
      admissionFrameAgeMs: confirmAgeMsNow(),
      holdCorners: state.smoothedCorners ?? null,
    })
    // The old worst-corner measure on the live quad, for the recording only.
    const rawTotal = state.anchorCorners && trackedQuad
      ? Number(maxCornerMovement(state.anchorCorners, trackedQuad).toFixed(4))
      : null
    if (!fire.fire) {
      if (fire.reason === 'hold-incomplete') {
        // Only log near the boundary: a hold that keeps dying just short of it is
        // the signature of a reset elsewhere, and a per-frame log would drown it.
        if ((fire.heldMs ?? 0) > holdDurationRef.current * 0.6) {
          noteFireWait('hold-incomplete', { total: fire.total ?? null })
        }
        return
      }
      if (fire.reason === 'unresolved-strike') {
        // The clock has run out, but the tracker reported a step the hold is
        // still judging. Waiting for a quiet camera exposure is the whole point
        // of the strike rule; firing here would capture the movement itself.
        noteFireWait('unresolved-strike', {
          strikes: state.stepStrikes || 0,
          limit: AUTO_STEP_STRIKES,
          total: fire.total ?? null,
        })
        return
      }
      if ((fire.reason === 'anchor-disagreement' || fire.reason === 'total') && trackedQuad) {
        // Either the tracker left the anchor or the region travelled past the
        // anchor bound while the clock ran: judge the next still period from the
        // current quad instead of leaving a window that can never fire.
        recordDiagEvent('hold-reset', {
          reason: fire.reason === 'total' ? 'total' : 'fire-anchor',
          heldMs: Math.round(now - state.anchorTs),
          step: null,
          // Displacement, like every other `total` in the stream; the agreement
          // it was wrongly carrying gets its own field.
          total: fire.total == null ? null : Number(fire.total.toFixed(4)),
          rawTotal,
          agreement: fire.agreement == null ? null : Number(fire.agreement.toFixed(4)),
        })
        startAutoWindow(trackedQuad, now, 'tracked', exposureClockRef.current.frameTime)
      }
      return
    }
    // "Already got this one": identity names the card in view as one of the last
    // few captures. Hold back without ending the hold, so a different card named
    // a moment later fires on the next tick; Next card overrides it.
    if (identityOnRef.current) {
      const status = identityShadow().status
      const duplicate = alreadyCapturedDecision({
        accepted: status.accepted,
        lastConfident: status.lastConfident,
        latestKey: status.last?.key ?? null,
        recentKeys: status.recentCaptured,
        otherKeys: takenCardKeys(),
        card: cardDuplicateInfo(status.lastConfident?.card),
        otherCards: otherCardFacts(),
        duplicateLevel: normalizeDuplicateLevel(liveSessionRef.current?.duplicates),
        armedAt: armedAtRef.current,
        override: duplicateOverrideRef.current,
      })
      if (duplicate.hold) {
        if (duplicateNoticeRef.current?.key !== duplicate.key) {
          recordDiagEvent('already-captured', { key: duplicate.key, name: duplicate.name, number: duplicate.number, by: duplicate.by, where: duplicate.where, heldMs: Math.round(fire.heldMs ?? 0) })
          const label = cardDisplayLabel(duplicate)
          showDuplicateNotice({ key: duplicate.key, title: label?.title ?? null, number: label?.number ?? null, where: duplicate.where })
        }
        return
      }
      showDuplicateNotice(null)
      // Already in the tray or the scan queue: capture it, flagged to set aside.
      // The loose levels may have matched the mapped card without the key.
      const duplicateLevel = normalizeDuplicateLevel(liveSessionRef.current?.duplicates)
      const namedDuplicate = duplicateLevel !== 'off' && duplicate.duplicate
        ? { where: duplicate.where, level: duplicate.level ?? 'exact' }
        : null
      duplicateCaptureRef.current = namedDuplicate
        ? {
          key: status.lastConfident?.key ?? duplicate.key ?? null,
          where: namedDuplicate.where,
          by: duplicate.by,
          armedAt: armedAtRef.current,
          level: namedDuplicate.level ?? 'exact',
        }
        : null
    }
    stopAutoFireTimer()

    // The hold completed. That is a stable candidate, not a capture: freeze the
    // acquisition frame and verify it before anything can stage.
    recordDiagEvent('hold-complete', {
      heldMs: Math.round(fire.heldMs ?? 0),
      source: fire.source,
      // How far the region moved since the hold started. The hold rule refuses
      // anything over AUTO_TOTAL_MOVE, so this is the measurement behind a
      // passing hold, and the evidence for tightening that bound.
      total: fire.total == null ? null : Number(fire.total.toFixed(4)),
      rawTotal,
      frameKey: witnessKey(exposureClockRef.current.frameTime),
      admissionFrameAgeMs: fire.admissionFrameAgeMs,
      targetCorners: fire.targetCorners,
    })
    state.anchorCorners = null
    state.anchorTs = null
    state.lastCorners = null
    state.lastQualifyingTs = null
    state.smoothedCorners = null
    setAutoHoldStartTs(null)
    void beginFrozenVerification({
      targetCorners: fire.targetCorners,
      source: fire.source,
      record: createCaptureAttempt('auto'),
    })
  }

  const startAutoFireTimer = () => {
    // A window restart is not a reason to churn the interval: the fire check
    // re-reads the anchor every tick and refuses to fire before the selected hold.
    if (autoFireTimerRef.current != null) return
    autoFireTimerRef.current = window.setInterval(
      () => autoFireRef.current?.(),
      AUTO_FIRE_CHECK_MS,
    )
  }

  const startAutoWindow = (corners, now, source = 'tracked', frameKey = null) => {
    const state = autoStateRef.current
    state.anchorCorners = corners
    state.anchorTs = now
    state.lastCorners = corners
    state.lastQualifyingTs = now
    state.lastSource = source
    state.stepStrikes = 0
    // The pan guard measures each source in its own frame; this window's first
    // observation seeds its source, and the other source seeds on its next
    // observation (see autoHoldDecision).
    state.panBaseline = {
      tracked: source === 'tracked' ? corners : null,
      model: source === 'model' ? corners : null,
    }
    // The running quad the hold judges movement on (AUTO_HOLD_SMOOTHING).
    state.smoothedCorners = source === 'tracked' ? corners : null
    // A new window starts a new strike run and a new exposure sequence; the
    // caller records this observation's exposure after this returns.
    autoExposureKeyRef.current = null
    strikeFrameKeyRef.current = null
    fireWaitLogRef.current = ''
    setAutoHoldStartTs(now)
    // A hold start is an event in its own right: without it a reset can only be
    // read against a hold whose start time is missing from the stream.
    recordDiagEvent('hold-start', {
      source,
      frameKey: witnessKey(frameKey),
      presentation: autoPresentationRef.current,
      // The admission frame's age is recorded for the report but never gates a
      // hold: a usable detection only admits a candidate region.
      admissionFrameAgeMs: confirmAgeMsNow(),
      stableMs: holdDurationRef.current,
      heldMs: 0,
    })
    startAutoFireTimer()
  }

  // One observation of the held card: a model result, or a fresh tracked quad.
  // Judge tracked speed (motion blur) and a loose pan distance; positional drift
  // is free because the warp uses the same frame's geometry. `frameKey` is the
  // camera exposure (video frame time) of a tracked observation: the tracker
  // loop runs on animation frames, which are faster than the camera, so one
  // exposure is delivered several times and must be judged once.
  const noteAutoObservation = (corners, now, source = 'tracked', frameKey = null) => {
    const state = autoStateRef.current
    if (sheetOpenRef.current || !autoCaptureRef.current || state.disarmed || !corners) return
    const decision = autoHoldDecision({
      anchorCorners: state.anchorCorners,
      lastCorners: state.lastCorners,
      corners,
      now,
      lastQualifyingTs: state.lastQualifyingTs,
      source,
      lastSource: state.lastSource || 'tracked',
      stepStrikes: state.stepStrikes || 0,
      frameKey,
      lastFrameKey: autoExposureKeyRef.current,
      strikeFrameKey: strikeFrameKeyRef.current,
      panBaseline: state.panBaseline,
      smoothedCorners: state.smoothedCorners ?? null,
    })
    // The camera has not produced a new frame since the last observation. It is
    // the same picture again, so it adds no evidence: leave the clock, the last
    // corners and the strike run exactly as they are.
    if (decision.action === 'repeat') return
    if (decision.action === 'start') {
      startAutoWindow(corners, now, source, decision.frameKey ?? null)
      autoExposureKeyRef.current = decision.frameKey ?? null
      strikeFrameKeyRef.current = null
      return
    }
    if (decision.action === 'restart') {
      // A moving card restarts the clock every tracked frame; only log resets
      // that ended a real hold attempt, not that churn.
      const heldMs = state.anchorTs == null ? 0 : now - state.anchorTs
      if (heldMs >= 150) {
        recordDiagEvent('hold-reset', {
          reason: decision.reason,
          heldMs: Math.round(heldMs),
          step: decision.step == null ? null : Number(decision.step.toFixed(4)),
          total: decision.total == null ? null : Number(decision.total.toFixed(4)),
          rawTotal: decision.rawTotal == null ? null : Number(decision.rawTotal.toFixed(4)),
        })
      }
      // Only sustained motion restarts the window; gap resets are a stalled loop.
      startAutoWindow(corners, now, source, decision.frameKey ?? null)
      autoExposureKeyRef.current = decision.frameKey ?? null
      strikeFrameKeyRef.current = null
      return
    }
    // One over-limit step is a strike, not movement. The clock keeps running;
    // the second strike on a *different camera exposure* is what restarts it, so
    // a jittery tracker cannot hold a steady card under the threshold forever,
    // and re-reading one exposure cannot manufacture the confirmation.
    const previousStrikes = state.stepStrikes || 0
    state.stepStrikes = decision.strikes || 0
    state.panBaseline = decision.panBaseline ?? null
    state.smoothedCorners = decision.smoothedCorners ?? null
    strikeFrameKeyRef.current = decision.strikeFrameKey ?? null
    autoExposureKeyRef.current = decision.frameKey ?? null
    if (state.stepStrikes === 1 && previousStrikes === 0) {
      recordDiagEvent('hold-strike', {
        reason: 'step',
        step: decision.step == null ? null : Number(decision.step.toFixed(4)),
        total: decision.total == null ? null : Number(decision.total.toFixed(4)),
        rawTotal: decision.rawTotal == null ? null : Number(decision.rawTotal.toFixed(4)),
        strikes: state.stepStrikes,
        limit: AUTO_STEP_STRIKES,
        heldMs: state.anchorTs == null ? 0 : Math.round(now - state.anchorTs),
      })
    }
    state.lastCorners = corners
    state.lastQualifyingTs = now
    state.lastSource = source
    // The clock-driven fire check owns closing; observations only judge motion.
  }

  // Deliberate physical-presentation heuristic, not card identity: two identical
  // copies in a row still require the card to be removed and replaced.
  const evaluateAutoCapture = result => {
    const now = performance.now()
    // Presence is the first observation of the card currently in view, used for
    // time-to-stage. It survives a capture in flight and a paused sheet; it
    // resets only when neither a usable model quad nor a live tracked quad
    // describes a card.
    const trackedNow = trackedQuadRef.current
    const trackedNowAgeMs = trackedNow == null ? null : trackerExposureAgeMs(now)
    const trackerPresent = trackedNowAgeMs != null
      && trackedNowAgeMs <= AUTO_TRACK_OBS_MAX_AGE_MS
    const modelPresent = result.usable && result.area >= MIN_CARD_AREA
    if (modelPresent || trackerPresent) {
      if (presenceSincePerfRef.current == null) presenceSincePerfRef.current = now
    } else {
      presenceSincePerfRef.current = null
      presentationEligibleWallRef.current = null
    }
    if (captureInFlightRef.current) return
    // The inspection sheet is an explicit pause: it neither accumulates nor
    // re-arms a hold while the collector is looking at a capture.
    if (sheetOpenRef.current) return
    const state = autoStateRef.current
    const qualifies = modelPresent
    // A qualifying result is the only thing that establishes presence. Record
    // the detector's *source frame* it came from, not the moment inference
    // finished: the result describes an older scene, and presence measured from
    // arrival would silently extend how long a result may hold a card or justify
    // a capture. A result whose source frame is unknown records no time at all;
    // substituting the arrival would be exactly that silent extension, so the
    // evidence decision fails closed instead. The presentation token makes the
    // record unusable after any re-arm, capture or session boundary.
    if (qualifies) {
      const sourceFrameAt = lastModelFrameAtRef.current ?? null
      lastModelConfirmRef.current = {
        frameAt: lastModelFrameAtRef.current ?? null,
        corners: result.corners,
        seq: result.seq ?? null,
        presentation: autoPresentationRef.current,
      }
      // The confirmation is presence evidence for the capture boundary; its
      // source frame and arrival age let the protocol see how much of the TTL
      // window a shutter actually used.
      recordDiagEvent('confirm', {
        state: 'accepted',
        reason: 'ok',
        // The detector frame this confirmation describes. Never `seq`: that
        // name is the transport sequence every recorded event owns.
        frameSeq: result.seq ?? null,
        sourceFrameAt: sourceFrameAt == null ? null : Math.round(sourceFrameAt),
        arrivalAgeMs: sourceFrameAt == null
          ? null
          : Math.max(0, Math.round(now - sourceFrameAt)),
        confirmAgeMs: 0,
      })
    }

    if (!qualifies) {
      // A soft model result is not evidence that the card left. The hold is
      // tracking stability only, so a soft result must not reset it because an
      // older confirmation aged out: that unsatisfiable lease is exactly what
      // this design removes. Only losing the tracker ends the hold here;
      // presence is decided by verifying the frozen frame at hold completion.
      const confirm = lastModelConfirmRef.current
      const disposition = softModelHoldDecision({
        confirm,
        now,
        trackingValid: trackerPresent,
      })
      if (disposition.keep) {
        const confirmAgreement = cornerAgreement({
          trackedCorners: confirm?.corners,
          modelCorners: trackedNow,
        })
        recordDiagEvent('hold-keep', {
          reason: disposition.reason,
          confirmAgeMs: disposition.confirmAgeMs == null
            ? null
            : Math.round(disposition.confirmAgeMs),
          heldMs: state.anchorTs == null ? 0 : Math.round(now - state.anchorTs),
          stepStrikes: state.stepStrikes || 0,
          unusableReason: result.unusableReason ?? null,
          confirmAgreement: confirmAgreement == null
            ? null
            : Number(confirmAgreement.toFixed(4)),
        })
      } else {
        resetAutoWindow('lost-tracking')
      }
    }

    if (state.disarmed) {
      // Latched after a capture: the card in view is the same presentation.
      // Only Next card, card motion or live identity releases it (see
      // tryMotionAdvance and tryIdentityAdvance); a detector result never does.
      return
    }

    // Not latched: a soft result has nothing further to say, and a usable one
    // opens the hold window below.
    if (!qualifies) return
    if (!autoCaptureRef.current) {
      resetAutoWindow('auto-capture-off')
      return
    }

    // A fresh tracked quad is a better observation than the model result it
    // arrived with: it is camera-rate geometry, and the two can disagree by up
    // to TRACK_AGREE_MAX without meaning the card moved. Use one quads stream so
    // switching sources never looks like a jump.
    const tracked = trackedQuadRef.current
    const trackedAge = tracked == null ? null : trackerExposureAgeMs(now)
    const trackerFresh = trackedAge != null && trackedAge <= AUTO_TRACK_OBS_MAX_AGE_MS
    noteAutoObservation(
      trackerFresh ? tracked : result.corners,
      now,
      trackerFresh ? 'tracked' : 'model',
      trackerFresh ? exposureClockRef.current.frameTime : null,
    )

    // The clock owns hold completion: `fireAutoCaptureIfDue` freezes and
    // verifies when the hold is due. A model result arriving mid-hold only feeds
    // stability above; it never fires by itself, so a slow detector can neither
    // kill nor stage a capture.
  }

  // The detection frame is kept until its result is consumed; a stale frame
  // (wrong seq) is never paired with newer corners.
  function consumeDetectionFrame(seq) {
    const frame = detectionFrameRef.current
    if (!frame) return null
    if (seq != null && frame.seq !== seq) return null
    detectionFrameRef.current = null
    return frame
  }

  const handleLiveResult = message => {
    if (!liveDetectionRef.current) {
      liveInFlightRef.current = false
      return
    }
    liveInFlightRef.current = false
    // The worker reports corners normalised to the detector input. That input is
    // the whole exposure stretched to the input rectangle, so the mapping is the
    // identity today; it is applied anyway, and tested, so a future crop or
    // letterbox placement cannot silently shift every capture region. A result
    // whose source-frame size is unknown keeps its normalised corners.
    const dims = liveFrameDimsRef.current
    const corners = dims && dims.seq === message.seq
      ? detectorCornersToFrame(
        message.corners,
        detectorPlacement(dims.frameWidth, dims.frameHeight),
        dims.frameWidth,
        dims.frameHeight,
      )
      : message.corners
    const result = { ...message, corners, area: quadAreaFraction(corners) }
    liveResultRef.current = result
    setLiveResult(result)

    const now = performance.now()
    modelIntervalMsRef.current = lastDetectionAtRef.current == null
      ? null
      : Math.round(now - lastDetectionAtRef.current)
    lastDetectionAtRef.current = now
    // The model quad describes the frame at request time, not result time.
    // When that frame has been released there is no source-frame timestamp: a
    // missing time fails closed rather than substituting the arrival, which
    // would describe a newer scene than the detector actually saw.
    const resultFrame = detectionFrameRef.current
    lastModelFrameAtRef.current = resultFrame && resultFrame.seq === message.seq
      ? resultFrame.postedAt
      : null
    judgeMotionShadow(result, resultFrame, message.seq)
    if (liveLastTsRef.current != null) {
      const interval = now - liveLastTsRef.current
      liveIntervalRef.current = liveIntervalRef.current == null
        ? interval
        : liveIntervalRef.current * 0.7 + interval * 0.3
    }
    liveLastTsRef.current = now

    // A model result must not destroy a healthy tracker: its patches come from
    // a frame ~300 ms old, and rebuilding from it makes the first track chase
    // the distance the card moved. Keep a recent, agreeing tracker as-is.
    const tracker = trackerRef.current
    const trackedNow = trackedQuadRef.current
    // Freshness of the tracker is the freshness of its last distinct camera
    // exposure, not of its last successful callback: a frozen feed would
    // otherwise look like a healthy tracker forever.
    const trackerAge = trackerExposureAgeMs(now)
    const trackerStale = result.usable
      && trackerAge != null
      && trackerAge > TRACK_STALE_RESET_MS
    if (trackerStale) {
      recordDiagEvent('track-stale', { ageMs: Math.round(trackerAge) })
    }
    const decision = result.usable
      ? (trackerStale ? 'reset' : shouldKeepTracking({
        trackedCorners: trackedNow,
        modelCorners: result.corners,
        ageMs: trackerAge,
      }))
      : (trackedNow && trackerAge != null && trackerAge <= TRACK_KEEP_MS ? 'keep' : 'reset')
    const agreement = result.usable
      ? cornerAgreement({ trackedCorners: trackedNow, modelCorners: result.corners })
      : null
    recordDiagEvent('model', {
      detectMs: message.ms ?? null,
      sharpness: result.sharpness ?? null,
      area: result.area ?? null,
      usable: result.usable,
      unusableReason: result.unusableReason ?? null,
      source: result.source,
      // The detector frame, its source-frame time and the result's arrival on
      // the same monotonic clock. `t` is already the arrival; keeping both in
      // the same coordinate makes latency explicit instead of implicit. The
      // frame is `frameSeq`, never `seq`, which is the transport sequence.
      frameSeq: message.seq ?? null,
      sourceFrameAt: resultFrame && resultFrame.seq === message.seq
        ? Math.round(resultFrame.postedAt)
        : null,
      arrivalAt: Math.round(now),
      detectParts: message.detectParts ?? null,
      // The detector's corners, so a recording shows what the ring was given.
      corners: Array.isArray(result.corners) && result.corners.length === 4
        ? result.corners.map(([x, y]) => [Number(x.toFixed(4)), Number(y.toFixed(4))])
        : null,
    })
    recordDiagEvent('decision', {
      decision,
      agreement: agreement == null ? null : Number(agreement.toFixed(4)),
      threshold: TRACK_AGREE_MAX,
    })
    lastDecisionRef.current = decision
    lastAgreementRef.current = agreement == null ? null : Number(agreement.toFixed(4))
    if (result.usable && decision === 'keep') lastAgreementAtRef.current = now
    if (result.usable && decision === 'reanchor') lastDisagreementAtRef.current = now

    if (decision === 'keep') {
      // Geometry and patches stay with the tracker; the model only refreshes
      // the shape anchor, and the model is still the authority on sharpness.
      tentativeRef.current = null
      if (result.usable) {
        tracker.refreshAnchor(result.corners)
        // The detector has just agreed with this geometry: the only evidence
        // that may later authorise an automatic capture.
        lastConfirmTsRef.current = now
        lastConfirmCornersRef.current = result.corners
        lastConfirmSharpnessRef.current = result.sharpness ?? null
      }
      // An accepted result earns a brief solid confirmation; a reanchor seed
      // or discard does not.
      if (result.usable) setConfirmPulseUntil(performance.now() + CONFIRM_PULSE_MS)
      detectionFrameRef.current = null
    } else if (decision === 'reanchor') {
      // Disagreement is not proof the tracker is wrong (the model quad can be
      // bad on a moving card). Probe a tentative reference while the healthy
      // tracker keeps running; only a confirmed tentative replaces it.
      const sample = consumeDetectionFrame(message.seq)
      if (sample) {
        try {
          const tentative = createTracker()
          tentative.setReference(sample.gray, sample.width, sample.height, result.corners)
          tentativeRef.current = {
            tracker: tentative,
            hits: 0,
            misses: 0,
            modelCorners: result.corners,
            sharpness: result.sharpness ?? null,
          }
          recordDiagEvent('reanchor', { agreement: agreement == null ? null : Number(agreement.toFixed(4)) })
          startTrackerLoop()
        } catch {
          // Keep the live tracker; the next model result can try again.
        }
      }
    } else {
      // Recovery path: nothing healthy to preserve, so commit the model quad.
      tentativeRef.current = null
      tracker.reset()
      trackedQuadRef.current = null
      trackerFailuresRef.current = 0
      trackInLostRef.current = false
      trackerLoopTsRef.current = null
      trackerFpsRef.current = null
      trackerStatsRef.current = { hits: 0, attempts: 0, reason: 'frame' }
      // The tracker is rebuilt from the model's frame, so any earlier exposure
      // record belongs to a tracker that no longer exists.
      exposureClockRef.current = createExposureClock()
      if (result.usable) {
        try {
          // The reference must be the exact frame those corners came from; a
          // fresh grab after ~300 ms of inference would already be stale.
          const sample = consumeDetectionFrame(message.seq)
          if (sample) {
            tracker.setReference(sample.gray, sample.width, sample.height, result.corners)
            lastAgreementAtRef.current = now
            startTrackerLoop()
          }
        } catch {
          tracker.reset()
        }
      }
    }

    // The triggering result is the freshest evidence. Record it before the
    // auto-capture evaluation so a model-driven fire can use it as presence.
    if (result.usable) lastUsableAtRef.current = now
    if (result.usable) lastUsableModelAtRef.current = now

    evaluateAutoCapture(result)
    // A capture waiting on stale geometry retries as soon as this result lands.
    pendingCaptureRetryRef.current?.(true)
    // Hunting (no usable card) is latency-bound: start the next look as soon as
    // inference ends. A usable card keeps the relaxed cadence because the
    // tracker carries the outline and the phone should not burn in the meantime —
    // except while the presentation is latched, where the loop is waiting to see
    // the card leave and that idle throttle is exactly what delays the first
    // no-detection result. After 8 s of a still scene with no card, ease off to a
    // slower hunt; the loop must still look, just not flat out.
    const detectMs = Number.isFinite(message.ms) ? message.ms : 0
    const huntingFor = lastUsableAtRef.current == null
      ? 0
      : now - lastUsableAtRef.current
    const slowHunt = !result.usable
      && huntingFor >= HUNT_BACKOFF_MS
      && motionScoreRef.current <= IDLE_MOTION_THRESHOLD
    const waitingForClearance = autoStateRef.current.disarmed === true
    const nextDelay = result.usable
      ? Math.max(LIVE_MIN_INTERVAL_MS, (waitingForClearance ? 1 : 2) * detectMs)
      : Math.max(
        LIVE_MIN_INTERVAL_MS,
        detectMs + (slowHunt ? HUNT_BACKOFF_GAP_MS : HUNT_GAP_MS),
      )
    liveScheduleRef.current?.(nextDelay)
  }

  // Two small draws per dispatched request: the current exposure into the
  // reused detector canvas at 384 px, and the same exposure into the reused
  // retained canvas at a 640 px long edge. There is deliberately no
  // native-resolution intermediate and no readback here - drawing a 3000x4000
  // frame on every attempt is what kept usable detections ~1.2 s apart while
  // inference cost ~300 ms. Native pixels are copied when a capture freezes.
  const prepareDetectorFrame = () => {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return null
    // No full-video draw here: the dispatch draws the detector input from the
    // retained 640 px copy, so a detection reads the full video once
    // (utils/perfFlags.js, detFromRetained).
    return { canvas: null, source: video, fromRetained: true, frameWidth: video.videoWidth, frameHeight: video.videoHeight }
  }

  const runLiveDetection = async () => {
    if (!liveDetectionRef.current || liveInFlightRef.current) return
    // Verification owns the detector while it runs: one run in flight and no
    // queued candidates. The live loop resumes when it settles.
    if (verifyInFlightRef.current) {
      liveScheduleRef.current?.(100)
      return
    }
    // Every early exit below must reschedule, or the timer chain ends and the page
    // looks alive (samples keep recording) while never looking at the camera again.
    // A recording showed 143 s of exactly that.
    if (status !== 'live') {
      liveScheduleRef.current?.(1000)
      return
    }

    // Auto-capture is always hunting for the next card, so never park in that
    // mode: holding a new card still is exactly what a parked loop waits for.
    // The idle optimisation remains for auto-off sessions with no card in view.
    if (!autoCaptureRef.current && !liveResultRef.current?.usable) {
      const motion = motionScoreRef.current
      const heartbeatDue = lastDetectionAtRef.current == null
        || performance.now() - lastDetectionAtRef.current >= IDLE_HEARTBEAT_MS
      if (Number.isFinite(motion) && motion <= IDLE_MOTION_THRESHOLD && !heartbeatDue) {
        liveParkedRef.current = true
        return
      }
    }

    const worker = detectorWorkerRef.current
    if (!worker) {
      liveScheduleRef.current?.(500)
      return
    }
    const prepStarted = performance.now()
    const prepared = prepareDetectorFrame()
    if (!prepared) {
      // Transient: the video element not being ready must not end the chain.
      liveScheduleRef.current?.(500)
      return
    }
    const { source, frameWidth, frameHeight } = prepared
    let canvas = prepared.canvas
    // The frame the model is about to see is a squashed copy of the whole
    // exposure. Tag the request with that frame's size so the result's corners
    // can be mapped back to source-frame fractions explicitly.
    const seq = LIVE_SEQ_BASE + (liveSeqRef.current += 1)
    const postedAt = performance.now()
    liveFrameDimsRef.current = { seq, frameWidth, frameHeight }
    // Retain the pixels this request is dispatched with, from the same decoded
    // exposure just drawn into the detector input (a second drawImage in this
    // task cannot advance the video). The canvas is reused at 640 px: the next
    // request overwrites it, which releases the previous frame and makes every
    // consumer refuse a stale sequence instead of pairing old corners with new
    // pixels. This is ~0.3 M px; the removed native copy was ~7.7 M px.
    try {
      const retained = drawRetainedFrame({
        canvas: retainedFrameCanvasRef.current,
        source,
      })
      if (retained) {
        retainedFrameCanvasRef.current = retained.canvas
        retainedFrameRef.current = {
          ...retained,
          seq,
          postedAt,
          frameTime: source.currentTime,
        }
      } else {
        retainedFrameRef.current = null
      }
    } catch {
      retainedFrameRef.current = null
    }
    // `detFromRetained`: the detector input is the retained copy, squashed to the
    // input size, so this exposure was read from the full video only once. If
    // the copy failed, fall back to the full video.
    if (prepared.fromRetained) {
      const fromCopy = retainedFrameRef.current?.seq === seq ? retainedFrameCanvasRef.current : null
      canvas = drawDetectorInput({ canvas: liveCanvasRef.current, source: fromCopy || source })
      if (!canvas) {
        liveScheduleRef.current?.(500)
        return
      }
      liveCanvasRef.current = canvas
    }
    detectorPrepRef.current.push(performance.now() - prepStarted)
    // The tracker reference comes from the same decoded exposure the detector
    // input was just drawn from (a second drawImage of the video in this task
    // cannot advance it), at the tracker's own 480 px size. It keeps the exact
    // frame the model is about to see, which makes the first tracker reference
    // line up with the detector's corners after the ~300 ms inference. The frame
    // is tagged with the request seq and stays until that result has been
    // consumed; only then is it cleared.
    try {
      const sample = readTrackerGray(videoRef.current)
      if (sample) {
        let copy = detectionGrayRef.current
        if (!copy || copy.length !== sample.gray.length) {
          copy = new Float32Array(sample.gray.length)
          detectionGrayRef.current = copy
        }
        copy.set(sample.gray)
        detectionFrameRef.current = {
          gray: copy,
          width: sample.width,
          height: sample.height,
          seq,
          postedAt,
        }
      } else {
        detectionFrameRef.current = null
      }
    } catch {
      detectionFrameRef.current = null
    }
    liveParkedRef.current = false
    liveInFlightRef.current = true
    let bitmap = null
    try {
      bitmap = await createImageBitmap(canvas)
      if (!liveDetectionRef.current) {
        bitmap.close()
        detectionFrameRef.current = null
        retainedFrameRef.current = null
        liveInFlightRef.current = false
        return
      }
      worker.postMessage({ type: 'detect', bitmap, seq }, [bitmap])
      bitmap = null
    } catch (error) {
      bitmap?.close?.()
      detectionFrameRef.current = null
      // The frame was never posted, so no result can legitimately pair with it.
      liveFrameDimsRef.current = null
      retainedFrameRef.current = null
      liveInFlightRef.current = false
      setCaptureNote(`Live detection failed: ${error?.message || String(error)}`)
      liveScheduleRef.current?.(1000)
    }
  }

  // Cheap motion sample on one reused 128 px canvas. It never queues inference:
  // it only wakes a parked loop when the scene moves or the heartbeat is due.
  const sampleMotion = () => {
    if (!liveDetectionRef.current || motionBusyRef.current) return
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return
    motionBusyRef.current = true
    try {
      if (!motionCanvasRef.current) {
        motionCanvasRef.current = new OffscreenCanvas(MOTION_SAMPLE_SIZE, MOTION_SAMPLE_SIZE)
      }
      const canvas = motionCanvasRef.current
      const context = canvas.getContext('2d', { willReadFrequently: true })
      // Scaled from the shared tracker-size read of this camera frame, not the
      // full-resolution video: a 128 px motion score does not need 12 MP, and
      // this read is usually already done for the box tracker.
      const shared = readTrackerGray(video) ? trackerCanvasRef.current : null
      context.drawImage(shared || video, 0, 0, MOTION_SAMPLE_SIZE, MOTION_SAMPLE_SIZE)
      const gray = toGrayscale(
        context.getImageData(0, 0, MOTION_SAMPLE_SIZE, MOTION_SAMPLE_SIZE),
      )
      const score = computeMotionScore(motionLastGrayRef.current, gray)
      motionLastGrayRef.current = gray
      motionScoreRef.current = score
      const moving = score > IDLE_MOTION_THRESHOLD
      // Movement means the user may be presenting a card: restart full-speed
      // hunting rather than staying in the slow mode. This must apply whether
      // or not the loop is parked.
      if (moving && !liveResultRef.current?.usable) {
        lastUsableAtRef.current = performance.now()
      }
      if (!liveParkedRef.current) return
      const heartbeatDue = lastDetectionAtRef.current == null
        || performance.now() - lastDetectionAtRef.current >= IDLE_HEARTBEAT_MS
      if (!moving && !heartbeatDue) {
        return
      }
      liveParkedRef.current = false
      liveScheduleRef.current?.(0)
    } finally {
      motionBusyRef.current = false
    }
  }

  // The tracker writes a new quad every animation frame, so the geometry goes
  // straight into the overlay instead of through React state. Only the quad's
  // *source* is state: it flips once per model result, and it is the fallback
  // hint the overlay uses to tell a predicted quad from a detected one.
  const applyQuadToPolygon = (corners, { tracked = false } = {}) => {
    overlayRef.current?.setQuad(corners)
    const next = corners ? (tracked ? 'tracked' : 'model') : null
    if (quadSourceRef.current === next) return
    quadSourceRef.current = next
    setQuadSource(next)
  }

  // One 480 px scratch frame per tracker step, reused every animation frame.
  // The tracker's buffer must be one fixed size. Deriving it from whatever
  // source is passed produced 480x253 from the video and 480x254 from the
  // 640 px detection canvas (the two round differently), so the seeded
  // patches never matched the frame it was asked to track and `track()`
  // refused every frame with reason 'frame' — the ring tracked nothing and
  // auto-capture never fired. The size now comes from the video alone and
  // every source is drawn into it.
  const trackerTargetSize = () => {
    const video = videoRef.current
    const cached = trackerSizeRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return cached
    const scale = Math.min(1, TRACK_MAX_EDGE / Math.max(video.videoWidth, video.videoHeight))
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    if (cached.width !== width || cached.height !== height) {
      trackerSizeRef.current = { width, height }
    }
    return trackerSizeRef.current
  }

  // One read per decoded camera frame. Drawing the full-resolution video into
  // this canvas is the expensive step (about 57 ms for a 12 MP phone stream),
  // and the box tracker, the card-motion shadow and the motion sampler each
  // used to pay it on their own, every animation frame, even for a frame
  // already read. A call for the same video at the same `currentTime` (the
  // frame identity the exposure clock already relies on) returns that read:
  // the same gray buffer, with the canvas still holding the same pixels.
  // Callers only read the buffer; the ones that keep it copy it first.
  const readTrackerGray = source => {
    if (!source) return null
    const sourceWidth = source.videoWidth || source.width
    const sourceHeight = source.videoHeight || source.height
    if (!sourceWidth || !sourceHeight) return null
    const { width, height } = trackerTargetSize()
    if (!width || !height) return null
    const frameTime = source.currentTime
    const startedAt = performance.now()
    const stats = trackerReadStatsRef.current
    const last = trackerReadRef.current
    if (last && last.source === source && last.width === width && last.height === height
      && Number.isFinite(frameTime) && last.frameTime === frameTime
      && startedAt - last.at <= TRACK_READ_REUSE_MAX_MS) {
      stats.reuses += 1
      return last.sample
    }
    if (!trackerCanvasRef.current) trackerCanvasRef.current = new OffscreenCanvas(width, height)
    const canvas = trackerCanvasRef.current
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.drawImage(source, 0, 0, width, height)
    const { data } = context.getImageData(0, 0, width, height)
    let gray = trackerGrayRef.current
    if (!gray || gray.length !== width * height) {
      gray = new Float32Array(width * height)
      trackerGrayRef.current = gray
    }
    for (let i = 0, pixel = 0; i < data.length; i += 4, pixel += 1) {
      gray[pixel] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
    }
    const sample = { gray, width, height, frameTime }
    trackerReadRef.current = { source, width, height, frameTime, at: startedAt, sample }
    const readMs = performance.now() - startedAt
    stats.reads += 1
    stats.readMsTotal += readMs
    if (readMs > stats.readMsMax) stats.readMsMax = readMs
    return sample
  }

  // Readout for the diagnostics sample: frame reads since the last sample.
  const takeTrackerReadStats = () => {
    const stats = trackerReadStatsRef.current
    const out = {
      reads: stats.reads,
      reuses: stats.reuses,
      readMs: stats.reads ? Math.round(stats.readMsTotal / stats.reads) : null,
      readMaxMs: stats.reads ? Math.round(stats.readMsMax) : null,
    }
    trackerReadStatsRef.current = { reads: 0, reuses: 0, readMsTotal: 0, readMsMax: 0 }
    return out
  }

  const drawTrackerGray = () => readTrackerGray(videoRef.current)

  const runTrackerFrame = () => {
    trackerRafRef.current = null
    if (!liveDetectionRef.current) return
    try {
      const sample = drawTrackerGray()
      if (!sample) return
      const frameStarted = performance.now()

      // Probe a tentative re-anchor first. It never touches the live quad unless
      // it proves itself with two clean tracks in a row.
      const tentative = tentativeRef.current
      if (tentative) {
        const tentativeQuad = tentative.tracker.track(sample.gray, sample.width, sample.height)
        if (tentativeQuad) {
          tentative.hits += 1
          tentative.misses = 0
          if (evaluateTentative(tentative) === 'adopt') {
            trackerRef.current = tentative.tracker
            lastConfirmTsRef.current = performance.now()
            lastConfirmCornersRef.current = tentative.modelCorners
            lastConfirmSharpnessRef.current = tentative.sharpness
            lastAgreementAtRef.current = performance.now()
            tentativeRef.current = null
            // A hold in progress keeps its anchor in the adopted frame, so the
            // fire gate does not count this correction as the card moving.
            const holdState = autoStateRef.current
            const replacedQuad = trackedQuadRef.current
            if (holdState.anchorCorners && replacedQuad) {
              holdState.anchorCorners = rebaseHoldAnchor(holdState.anchorCorners, replacedQuad, tentativeQuad)
              recordDiagEvent('hold-rebase', {
                shift: Number(maxCornerMovement(replacedQuad, tentativeQuad).toFixed(4)),
                heldMs: holdState.anchorTs == null ? null : Math.round(performance.now() - holdState.anchorTs),
              })
            }
            trackedQuadRef.current = tentativeQuad
            // The adopted quad came from this animation frame's sample; without
            // this the next capture would judge the pixels as far ahead of the
            // geometry and refuse a perfectly good tracker handoff. The exposure
            // clock is only advanced by a distinct frame, so adoption on a
            // repeated delivery cannot make a frozen feed look fresh.
            noteExposure(exposureClockRef.current, {
              frameTime: sample.frameTime,
              now: performance.now(),
            })
            trackerFailuresRef.current = 0
            trackerFpsRef.current = null
            trackerLoopTsRef.current = performance.now()
            trackerStatsRef.current = { hits: 0, attempts: 0, reason: 'ok' }
            setConfirmPulseUntil(performance.now() + CONFIRM_PULSE_MS)
            trackerFrameMsRef.current = Math.round(performance.now() - frameStarted)
            recordDiagEvent('adopt', { hits: tentative.hits, misses: tentative.misses })
            if (trackInLostRef.current) {
              trackInLostRef.current = false
              recordDiagEvent('track-recovered', { via: 'adopt' })
            }
            applyQuadToPolygon(tentativeQuad, { tracked: true })
            // The adopted quad is the detector's coordinate frame; the hold
            // clock continues and its step is not judged as movement.
            noteAutoObservation(tentativeQuad, performance.now(), 'model')
            trackerRafRef.current = window.requestAnimationFrame(() => trackerLoopRef.current?.())
            return
          }
        } else {
          tentative.misses += 1
          tentative.hits = 0
          if (evaluateTentative(tentative) === 'discard') {
            tentativeRef.current = null
            recordDiagEvent('discard', { hits: tentative.hits, misses: tentative.misses })
          }
        }
      }

      const tracker = trackerRef.current
      const tracked = tracker.track(sample.gray, sample.width, sample.height)
      trackerFrameMsRef.current = Math.round(performance.now() - frameStarted)
      const now = performance.now()
      const stats = trackerStatsRef.current
      stats.attempts += 1
      stats.reason = tracker.getLastReason()

      if (!tracked) {
        // A single bad frame is normal: keep the last quad and the phase, and
        // only call it lost after TRACK_LOST_AFTER consecutive misses.
        trackerFailuresRef.current += 1
        stats.hits = 0
        if (trackerFailuresRef.current >= TRACK_LOST_AFTER && !trackInLostRef.current) {
          trackInLostRef.current = true
          recordDiagEvent('track-lost', { failures: trackerFailuresRef.current })
          // A lost track is an observation that the card is no longer being
          // followed. The hold window cannot survive it, or a card lifted out
          // of view would complete the 400 ms hold on geometry from the frame
          // it used to occupy.
          const holdState = autoStateRef.current
          const heldMs = holdState.anchorTs == null ? 0 : now - holdState.anchorTs
          if (heldMs >= 150) {
            recordDiagEvent('hold-reset', {
              reason: 'lost',
              heldMs: Math.round(heldMs),
              step: null,
              total: null,
            })
          }
          resetAutoWindow('tracker-lost')
        }
        if (now - trackerLastFpsPushRef.current >= 500) {
          trackerLastFpsPushRef.current = now
        }
        if (trackerFailuresRef.current >= TRACK_MAX_MISSES) {
          // A tentative candidate may still prove itself; keep the loop alive.
          if (tentativeRef.current) {
            trackerRafRef.current = window.requestAnimationFrame(() => trackerLoopRef.current?.())
            return
          }
          tracker.reset()
          trackedQuadRef.current = null
          trackerFpsRef.current = null
          trackerLoopTsRef.current = null
          exposureClockRef.current = createExposureClock()
          const model = liveResultRef.current
          if (model?.usable) applyQuadToPolygon(model.corners)
          return
        }
        trackerRafRef.current = window.requestAnimationFrame(() => trackerLoopRef.current?.())
        return
      }

      trackerFailuresRef.current = 0
      // The camera's own schedule, not the animation frame's: a frozen feed
      // delivers one exposure again and again, and only a distinct frame is new
      // evidence. The clock records the wall time of that distinct frame, which
      // every freshness check below reads.
      const exposure = noteExposure(exposureClockRef.current, { frameTime: sample.frameTime, now })
      if (exposure.isNew) {
        // Measure the camera's own frame interval from distinct decoded frames.
        // The capture rule allows the pixels to be at most one interval newer
        // than this observation, so an EMA of these deltas is the allowance.
        const previousFrameTime = exposure.previousFrameTime
        if (previousFrameTime != null && sample.frameTime > previousFrameTime) {
          const deltaMs = (sample.frameTime - previousFrameTime) * 1000
          if (deltaMs >= 2 && deltaMs <= 200) {
            trackerFrameIntervalRef.current = trackerFrameIntervalRef.current == null
              ? deltaMs
              : trackerFrameIntervalRef.current * 0.7 + deltaMs * 0.3
          }
        }
        stats.hits += 1
      }
      trackedQuadRef.current = tracked
      // A tracked quad is a camera-rate observation of the card between model
      // results; feed it to the hold window so per-step motion is judged from
      // the freshest geometry. It refines an open window but never opens one:
      // the model result stays the authority on whether the card qualifies. The
      // video frame time is the exposure identity: the loop runs faster than the
      // camera, and one exposure may only be judged once.
      if (autoCaptureRef.current && autoStateRef.current.anchorTs != null) {
        noteAutoObservation(tracked, now, 'tracked', sample.frameTime)
      }
      if (trackInLostRef.current) {
        trackInLostRef.current = false
        recordDiagEvent('track-recovered', { via: 'live' })
      }
      applyQuadToPolygon(tracked, { tracked: true })
      if (trackerLoopTsRef.current != null) {
        const interval = now - trackerLoopTsRef.current
        trackerFpsRef.current = trackerFpsRef.current == null
          ? interval
          : trackerFpsRef.current * 0.8 + interval * 0.2
        if (now - trackerLastFpsPushRef.current >= 500) {
          trackerLastFpsPushRef.current = now
        }
      }
      trackerLoopTsRef.current = now
    } catch {
      trackerFailuresRef.current += 1
      trackerStatsRef.current.hits = 0
      if (trackerFailuresRef.current >= TRACK_MAX_MISSES) {
        if (tentativeRef.current) {
          trackerRafRef.current = window.requestAnimationFrame(() => trackerLoopRef.current?.())
          return
        }
        trackerRef.current?.reset()
        trackedQuadRef.current = null
        return
      }
    }
    trackerRafRef.current = window.requestAnimationFrame(() => trackerLoopRef.current?.())
  }

  const startTrackerLoop = () => {
    if (trackerRafRef.current != null) return
    trackerRafRef.current = window.requestAnimationFrame(() => trackerLoopRef.current?.())
  }

  // Refs keep the worker callback and the scheduled loop current across renders.
  trackerLoopRef.current = runTrackerFrame
  autoFireRef.current = fireAutoCaptureIfDue
  liveLoopRef.current = runLiveDetection
  liveScheduleRef.current = delay => {
    liveScheduleMsRef.current = delay
    window.clearTimeout(liveTimerRef.current)
    liveTimerRef.current = window.setTimeout(() => liveLoopRef.current?.(), delay)
  }
  liveResultHandlerRef.current = handleLiveResult
  liveErrorHandlerRef.current = message => {
    liveInFlightRef.current = false
    setCaptureNote(`Live detection error: ${message.message || 'unknown error'}`)
    liveScheduleRef.current?.(1000)
  }

  const setLiveDetectionEnabled = enabled => {
    if (!enabled) {
      autoLiveRef.current = false
      stopLiveDetection()
      return
    }
    if (status !== 'live' || detectorStatus !== 'ready') return
    liveDetectionRef.current = true
    setLiveDetection(true)
    setCaptureNote('')
    setAutoHoldStartTs(null)
    // Starting the detector is not a new presentation. Preserve the guard so a
    // detector off/on cycle cannot re-arm a card that was already captured; only
    // absence, an explicit Clear/new session (and, with REARM_BY_APPEARANCE on,
    // a changed look) may do that.
    const started = resumeAutoState(autoStateRef.current, {
      captured: capturedCardRef.current,
    })
    autoStateRef.current = started.state
    setAutoDisarmed(started.state.disarmed)
    motionLastGrayRef.current = null
    motionScoreRef.current = Infinity
    liveParkedRef.current = false
    lastDetectionAtRef.current = null
    lastModelFrameAtRef.current = null
    lastUsableAtRef.current = performance.now()
    window.clearInterval(motionTimerRef.current)
    motionTimerRef.current = window.setInterval(sampleMotion, MOTION_SAMPLE_INTERVAL_MS)
    startDiagRecorder()
    liveScheduleRef.current?.(0)
  }

  // Pause scanning: detection, tracking, live naming and auto-capture all stop
  // (stopLiveDetection), the camera keeps running so resuming is instant.
  // Nothing captured is touched, and a card already captured stays disarmed.
  const pauseScan = () => {
    if (scanPausedRef.current) return
    recordDiagEvent('scan-paused', {})
    scanPausedRef.current = true
    setScanPaused(true)
    setLiveDetectionEnabled(false)
  }

  const resumeScan = () => {
    if (!scanPausedRef.current) return
    scanPausedRef.current = false
    setScanPaused(false)
    primeCaptureAudio()
    if (status === 'live' && detectorStatus === 'ready') {
      setLiveDetectionEnabled(true)
    } else {
      // The camera or detector is still starting: start once both are ready.
      autoLiveRef.current = true
    }
    recordDiagEvent('scan-resumed', {})
  }

  // Every render's cost (render + commit), for the perf samples.
  useLayoutEffect(() => {
    renderStatsRef.current.count += 1
    renderStatsRef.current.ms += performance.now() - renderStartedAt
  })

  // Main-thread stalls as the collector feels them: the gap between animation
  // frames while the camera is live. Cheap: one timestamp per frame.
  useEffect(() => {
    if (!liveDetection) return undefined
    let frame = 0
    let last = null
    const tick = now => {
      if (last != null) {
        const gaps = frameGapsRef.current
        gaps.push(now - last)
        if (gaps.length > 4000) gaps.shift()
      }
      last = now
      frame = window.requestAnimationFrame(tick)
    }
    frame = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(frame)
  }, [liveDetection])

  // One diagnostics sample's perf readings, and the windows reset.
  const takePerfSample = () => {
    const gaps = frameGapsRef.current
    frameGapsRef.current = []
    const prep = detectorPrepRef.current.slice().sort((a, b) => a - b)
    detectorPrepRef.current = []
    const renders = renderStatsRef.current
    renderStatsRef.current = { count: 0, ms: 0 }
    const settings = streamRef.current?.getVideoTracks?.()[0]?.getSettings?.() || {}
    return {
      flags: perfFlagsRef.current,
      frameGaps: frameGapStats(gaps),
      renders: renders.count,
      renderMs: Math.round(renders.ms),
      detectorPrepMs: prep.length ? Math.round(prep[Math.floor(prep.length / 2)] * 10) / 10 : null,
      camera: { width: settings.width ?? null, height: settings.height ?? null, frameRate: settings.frameRate ?? null },
    }
  }

  // The other half of Start camera: live detection starts as soon as the stream
  // and the detector are both ready, whichever finishes last.
  useEffect(() => {
    if (!autoLiveRef.current || liveDetection) return
    // A camera restarted while paused stays paused: Resume starts detection.
    if (scanPausedRef.current) return
    if (status !== 'live' || detectorStatus !== 'ready') return
    autoLiveRef.current = false
    setLiveDetectionEnabled(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, detectorStatus, liveDetection])

  // Live scan opens straight onto the camera: Start on the setup sheet was the
  // gesture. Once, after the restored tray owns the rail (see Start camera).
  const liveAutoStartRef = useRef(false)
  useEffect(() => {
    if (liveAutoStartRef.current || restoringTray || status !== 'idle') return
    liveAutoStartRef.current = true
    void startCamera()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoringTray, status])

  // The scan queue's cards for "Already got this one": read when the camera
  // starts and every minute while it runs (a batch sent from another tab or
  // device joins within a minute).
  useEffect(() => {
    if (status !== 'live' || !identityOn) return undefined
    refreshQueueKeys()
    const timer = window.setInterval(refreshQueueKeys, QUEUE_KEYS_REFRESH_MS)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, identityOn])

  // Live scan: identity follows the session (off for Japanese cards, which the
  // English-only catalogue would misname) and is never stored as the lab's
  // preference.
  const liveIdentityAllowed = Boolean(liveSession?.identityAllowed)
  useEffect(() => {
    if (liveIdentityAllowed == null || identityOnRef.current === liveIdentityAllowed) return
    setIdentityOn(liveIdentityAllowed)
    identityOnRef.current = liveIdentityAllowed
    if (!liveIdentityAllowed) stopIdentity()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveIdentityAllowed])


  const updatePending = (id, patch) => {
    // The card label is the only card identity this page owns. Editing it after
    // the scan decided a card is the one correction the lab can observe; the
    // review page's chosen card id is not exposed by the scan job API.
    if (Object.prototype.hasOwnProperty.call(patch, 'card_label')) {
      const record = attemptByItemIdRef.current.get(id)
      const recognition = record?.recognition
      const decided = recognition && (recognition.status === 'done' || recognition.status === 'failed')
      if (decided && recognition.decidedCardId != null && recognition.corrected !== true) {
        record.recognition = { ...recognition, corrected: true }
        setAttempts([...attemptLogRef.current])
      }
    }
    setPending(prev => prev.map(item => (item.id === id ? { ...item, ...patch } : item)))
    // Rotation is the only item field the collector can still change after
    // staging, and the restored tray must agree with what is on screen. A put
    // keyed by the slot id updates the existing record; it never adds one.
    // The captured card's key is kept too, so a restored tray still holds
    // back a card it already has.
    if (Object.prototype.hasOwnProperty.call(patch, 'rotationCW') || Object.prototype.hasOwnProperty.call(patch, 'cardKey')) {
      const item = pendingRef.current.find(entry => entry.id === id)
      if (item) persistTrayItem({ ...item, ...patch })
    }
  }

  // ── rectified preview upgrade ─────────────────────────────────────────
  // The upload and recognition keep reading the padded phone capture; only the
  // thumbnail changes. One request per stored stem, at most one in flight per
  // tray item, no retry and no polling: a 404/409/network failure, or a crop the
  // server reports as the phone fallback, simply leaves the phone preview in
  // place. Nothing here can block or fail a submission.
  const requestCropPreview = async (trayItemId, stem, sequence) => {
    if (!stem || cropPreviewInFlightRef.current.has(trayItemId)) return
    const fetchKey = `${trayItemId}:${stem}`
    if (cropPreviewFetchedRef.current.has(fetchKey)) return
    cropPreviewFetchedRef.current.add(fetchKey)
    cropPreviewInFlightRef.current.add(trayItemId)
    try {
      const response = await api.get(
        `/live-scan/proposals/${encodeURIComponent(stem)}/crop`,
        { responseType: 'blob' },
      )
      if (!mountedRef.current) return
      // Only a CollectorVision crop replaces the phone preview; the server says
      // which path produced these bytes.
      const cropSource = String(response.headers?.['x-crop-source'] || '').toLowerCase()
      if (cropSource !== 'collectorvision') return
      applyCropPreview(trayItemId, response.data, sequence)
    } catch {
      // Keep the phone preview silently. Never surface, retry or poll.
    } finally {
      cropPreviewInFlightRef.current.delete(trayItemId)
    }
  }

  // Swap a tray item's thumbnail for CollectorVision's corrected crop (upright,
  // cropped to the card). Shared by the crop fetched after a batch is sent and
  // the one asked for right after each capture (requestServerPreview).
  function applyCropPreview(trayItemId, blob, sequence) {
    {
      const item = pendingRef.current.find(entry => entry.id === trayItemId)
      if (!item) return
      const current = {
        url: item.previewUrl,
        source: item.previewSource === 'cv' ? 'cv' : 'phone',
        sequence: item.sequence,
      }
      const objectUrl = URL.createObjectURL(blob)
      // `sequence` is the staging that started this request: a late response
      // for a superseded staging cannot overwrite a newer preview.
      const next = nextPreview({
        current,
        url: objectUrl,
        source: 'cv',
        sequence,
      })
      if (!next || next.url !== objectUrl) {
        URL.revokeObjectURL(objectUrl)
        return
      }
      updatePending(trayItemId, {
        previewUrl: next.url,
        previewSource: next.source,
        // Keep the staged phone capture for the inspection sheet's "Show
        // upload" toggle; it is revoked with the item.
        uploadPreviewUrl: item.uploadPreviewUrl || item.previewUrl,
      })
      // A superseded crop is no longer referenced; the phone upload is kept.
      if (
        item.previewSource === 'cv'
        && item.previewUrl
        && item.previewUrl !== next.url
      ) {
        URL.revokeObjectURL(item.previewUrl)
      }
    }
  }

  // Right after each capture (once the capture animation has run), the tray
  // asks the server for CollectorVision's corrected crop of that photo and
  // shows it instead of the padded photo. The server finds the card's own
  // corners and which way up it is, so the thumbnail is upright however the
  // phone was held; nothing is stored there. A downscaled copy is sent (the
  // server works at 1,024 px anyway), one at a time, and any failure leaves the
  // photo as it is.
  const serverPreviewAskedRef = useRef(new Set())
  const serverPreviewChainRef = useRef(Promise.resolve())
  const requestServerPreview = item => {
    if (!item?.id || !item.file || serverPreviewAskedRef.current.has(item.id)) return
    serverPreviewAskedRef.current.add(item.id)
    // Until the crop arrives the thumbnail is the photo, blurred: a stand-in,
    // not the result. No crop (no card found, or no CollectorVision) un-blurs it.
    setPending(prev => prev.map(entry => (entry.id === item.id ? { ...entry, previewPending: true } : entry)))
    window.setTimeout(() => {
      serverPreviewChainRef.current = serverPreviewChainRef.current.then(async () => {
        try {
          if (!mountedRef.current || !pendingRef.current.some(entry => entry.id === item.id)) return
          const small = await downscaleImageFile(item.file, SERVER_PREVIEW_EDGE)
          if (!small) return
          const response = await getCapturePreviewCrop(small)
          if (!mountedRef.current || response?.status !== 200) return
          if (String(response.headers?.['x-crop-source'] || '').toLowerCase() !== 'collectorvision') return
          applyCropPreview(item.id, response.data, item.sequence)
        } catch {
          // The padded photo stays as the thumbnail.
        } finally {
          if (mountedRef.current) {
            setPending(prev => prev.map(entry => (entry.id === item.id ? { ...entry, previewPending: false } : entry)))
          }
        }
      })
    }, SERVER_PREVIEW_DELAY_MS)
  }
  serverPreviewRef.current = requestServerPreview

  // Reads the stored stems once per job (the create response carries no items)
  // and starts one upgrade per tray item. A failure to read the job is silent:
  // recognition and submission are unaffected.
  const upgradeTrayPreviews = async (jobId, targets) => {
    if (jobId == null || !targets?.length) return
    let job = null
    try {
      job = await getScanJob(jobId)
    } catch {
      return
    }
    if (!mountedRef.current || !Array.isArray(job?.items)) return
    const byPosition = new Map(job.items.map(entry => [entry.position, entry]))
    for (const target of targets) {
      const stem = byPosition.get(target.position)?.imageStem
      if (stem) void requestCropPreview(target.trayItemId, stem, target.sequence)
    }
  }

  // Removal is shared by the pending list and the inspection sheet. The sheet
  // keeps the item alive for "Removed #4 · Undo" with its sequence, position
  // and rotation intact; the preview URL is revoked only when that offer
  // expires or is replaced.
  const dismissRemovedNotice = useCallback(() => {
    window.clearTimeout(removedTimerRef.current)
    removedTimerRef.current = null
    const current = removedNoticeRef.current
    revokeItemPreviews(current?.item)
    removedNoticeRef.current = null
    setRemovedNotice(null)
  }, [])

  const removePending = useCallback((id, { undoable = false } = {}) => {
    const current = pendingRef.current
    const index = current.findIndex(item => item.id === id)
    if (index < 0) return
    const target = current[index]
    // A removed slot cannot be the retake's destination: the next shot is a new
    // item, unless it is undone below.
    if (retakeSlotRef.current?.id === id) retakeSlotRef.current = null
    setPending(prev => prev.filter(item => item.id !== id))
    // The stored record leaves with the item. Undo re-stages it, and that write
    // puts the record back.
    void trayStoreRef.current?.forget([id])
    if (!undoable) {
      revokeItemPreviews(target)
      return
    }
    dismissRemovedNotice()
    const notice = { item: target, index }
    removedNoticeRef.current = notice
    setRemovedNotice(notice)
    setDockAnnouncement(`Removed #${target.sequence}`)
    removedTimerRef.current = window.setTimeout(() => dismissRemovedNotice(), 8000)
  }, [dismissRemovedNotice])

  const undoRemoved = () => {
    const notice = removedNoticeRef.current
    if (!notice) return
    const { item, index } = notice
    removedNoticeRef.current = null
    window.clearTimeout(removedTimerRef.current)
    removedTimerRef.current = null
    setRemovedNotice(null)
    setPending(prev => {
      if (prev.some(entry => entry.id === item.id)) return prev
      const next = [...prev]
      next.splice(Math.min(index, next.length), 0, item)
      return next
    })
    // Undo is a staging again: an item that is back in the tray must survive a
    // reload like any other unsent capture.
    persistTrayItem(item)
    setDockAnnouncement(`Restored #${item.sequence} · ${pendingRef.current.length + 1} in tray`)
  }

  const openInspector = id => {
    // Set synchronously: the fire timer ticks every 100 ms and must not squeeze
    // a capture in between the tap and the effect that pauses it.
    sheetOpenRef.current = true
    setInspectedId(id)
  }

  const closeInspector = () => {
    sheetOpenRef.current = false
    setInspectedId(null)
  }

  const rotateInspected = () => {
    if (!inspectedItem) return
    updatePending(inspectedItem.id, {
      rotationCW: nextRotationCW(inspectedItem.rotationCW),
    })
  }

  const useInspectedRotation = () => {
    if (!inspectedItem) return
    setSessionRotation(normalizeRotation(inspectedItem.rotationCW) ?? 0)
  }


  // ── recognition read-back ──────────────────────────────────────────────
  // The scan job is the only place a decision exists, so the attempt polls it
  // instead of inventing a second result path. One watcher per job, not per
  // photo: a 50-card batch is one request per interval, not fifty. A poll
  // failure is not a failed attempt — the record keeps the last status it saw
  // and the next poll retries.
  const beginRecognitionWatch = ({ jobId, targets, startedAt = null }) => {
    if (jobId == null || !targets?.length) return
    const existing = recognitionJobsRef.current.get(jobId)
    const merged = new Map(existing?.targets || [])
    for (const target of targets) {
      if (target.position == null) continue
      if (!attemptByItemIdRef.current.has(target.trayItemId)) continue
      merged.set(target.trayItemId, target.position)
      // A re-scan of the same photo replaces its earlier job: two watchers
      // writing one record would race for the same fields.
      for (const [otherJobId, other] of recognitionJobsRef.current) {
        if (otherJobId === jobId) continue
        if (!other.targets.delete(target.trayItemId)) continue
        if (other.targets.size === 0) {
          if (other.timer != null) window.clearTimeout(other.timer)
          recognitionJobsRef.current.delete(otherJobId)
        }
      }
    }
    if (!merged.size) return
    if (existing?.timer != null) window.clearTimeout(existing.timer)
    const watch = {
      targets: merged,
      polls: existing?.polls ?? 0,
      startedAt: existing?.startedAt ?? startedAt ?? new Date().toISOString(),
      timer: null,
    }
    recognitionJobsRef.current.set(jobId, watch)

    const poll = async () => {
      const current = recognitionJobsRef.current.get(jobId)
      if (!current || current !== watch) return
      current.timer = null
      if (!mountedRef.current) {
        recognitionJobsRef.current.delete(jobId)
        return
      }
      current.polls += 1
      let items = null
      try {
        items = (await getScanJob(jobId))?.items ?? null
      } catch {
        items = null
      }
      if (!mountedRef.current) return
      let missing = 0
      let pending = 0
      let unresolved = 0
      let changed = false
      if (items) {
        const byPosition = new Map(items.map(item => [item.position, item]))
        for (const [trayItemId, position] of [...current.targets]) {
          const record = attemptByItemIdRef.current.get(trayItemId)
          // A trimmed log or a removed tray item ends its own watch entry.
          if (!record || !attemptLogRef.current.includes(record)) {
            current.targets.delete(trayItemId)
            continue
          }
          const item = byPosition.get(position)
          if (!item) {
            missing += 1
            continue
          }
          const previousStatus = record.recognition?.status ?? null
          record.recognition = recognitionFromJobItem({
            job: { id: jobId },
            item,
            previous: record.recognition,
            startedAt: current.startedAt,
          })
          changed = true
          if (record.recognition.status !== previousStatus) {
            recordDiagEvent('capture-recognition', { ...record.recognition })
          }
          const terminal = item.status === 'done' || item.status === 'failed'
          // The scanner's answer is the better one: when it names a different
          // card than live identity did (or live identity never named it), the
          // alerts are worked out again for the scanner's card, quietly.
          const scannerTop = item.status === 'done' && Array.isArray(item.matches) ? item.matches[0] : null
          if (scannerTop?.id && record.attemptId) maybeCheckOwned(record.attemptId, { scannerMatch: scannerTop })
          if (!terminal) pending += 1
          else if (item.resolved !== true) unresolved += 1
        }
      } else {
        missing = current.targets.size
      }
      if (changed) setAttempts([...attemptLogRef.current])
      const settled = current.targets.size === 0
        || (missing === 0 && pending === 0 && unresolved === 0)
      if (settled || current.polls >= RECOGNITION_MAX_POLLS) {
        recognitionJobsRef.current.delete(jobId)
        return
      }
      // Slow down once nothing is still being recognised: only the reviewer
      // resolving the item can change the record after that.
      const delay = missing === 0 && pending === 0
        ? RECOGNITION_POLL_SLOW_MS
        : RECOGNITION_POLL_MS
      watch.timer = window.setTimeout(poll, delay)
    }
    watch.timer = window.setTimeout(poll, RECOGNITION_POLL_MS)
  }


  // One batch job for captures that have not been sent yet, each image its own
  // card. The list stays in place so the user can see what was sent and remove
  // it themselves; already-sent items are excluded so a second press cannot
  // submit the same images again.
  //
  // Files, rotations and ids all come from one frozen snapshot in sequence
  // order. Nothing here derives from the rail's visible order.
  // `auto` (Live scan): the quiet send of captures as they are taken, into the
  // sitting's one job; they stay in the tray marked sent. "Finish & review" then
  // sends what is left and ends the sitting in review.
  // `retryFailed`: the full-tray notice's "Try sending again" also resends
  // captures whose send failed (the quiet send leaves those alone).
  // The capture context was written at the shutter; by the time the capture is
  // sent, live identity has usually named it and its alerts have fired. Both
  // join the context here, for the corpus only (nothing else reads them).
  const withLateCaptureFacts = item => {
    const capture = item?.geometry?.capture
    if (!capture) return item
    const attemptId = attemptByItemIdRef.current.get(item.id)?.attemptId
    const facts = attemptId ? captureLateFactsRef.current.get(attemptId) : null
    if (!facts) return item
    return {
      ...item,
      geometry: {
        ...item.geometry,
        capture: {
          ...capture,
          ...(facts.named ? { named: facts.named } : {}),
          ...(facts.alerts ? { alerts: facts.alerts } : {}),
        },
      },
    }
  }

  const scanAllPending = async ({ auto = false, retryFailed = false } = {}) => {
    if (batchScanRef.current) {
      if (!auto) finishAfterSendRef.current = true
      return
    }
    const submission = buildTraySubmission(pendingRef.current.filter(item => (
      item.scanStatus !== 'done' && item.scanStatus !== 'uploading'
      // A failed send waits for the collector's own "Finish & review".
      && !(auto && !retryFailed && item.scanStatus === 'error')
    )).map(withLateCaptureFacts))
    const { items, files } = submission
    if (items.length === 0) {
      if (auto) return
      // Everything already went up in earlier batches of this sitting.
      if (sittingJobsRef.current.length) {
        if (liveSessionRef.current?.finishBase === '/sort') {
          navigate(sittingJobsRef.current.length > 1 ? '/sort' : `/sort/${sittingJobsRef.current[0]}`)
        } else {
          navigate(sittingJobsRef.current.length > 1 ? '/scans' : `/scans/${sittingJobsRef.current[0]}`)
        }
        return
      }
      setBatchScanMessage('All pending captures have already been scanned.')
      setBatchScanError('')
      return
    }
    batchScanRef.current = true
    const trayStore = trayStoreRef.current
    if (!auto) {
      setBatchScanning(true)
      setBatchScanMessage('')
    }
    setBatchScanError('')
    items.forEach(item => updatePending(item.id, {
      scanStatus: 'uploading',
      scanProgress: 0,
      scanError: '',
      scanJobId: '',
    }))
    try {
      const options = {
        // Omitted by the client when every item is "no choice".
        rotations: submission.rotations,
        // Same snapshot and order; omitted when no item has a frozen crop.
        geometries: submission.geometries,
        captureDefaults: submission.captureDefaults,
        captureIds: submission.captureIds,
        onProgress: progress => {
          if (auto) return
          if (progress.phase === 'prepare') {
            setBatchScanMessage(`Preparing ${progress.done} of ${progress.total}…`)
            return
          }
          if (progress.phase !== 'upload' || !progress.total) return
          const percent = scanUploadPercent(progress)
          items.forEach(item => updatePending(item.id, { scanProgress: percent }))
          const done = Math.min(
            items.length,
            Math.max(1, Math.ceil((percent / 100) * items.length)),
          )
          setBatchScanMessage(`Uploading ${done} of ${items.length}…`)
        },
      }
      let job = null
      let positions = files.map((_, index) => index)
      let itemIds = []
      // A capture that had already arrived may be in an earlier job.
      let jobIds = []
      if (sessionJobRef.current != null) {
        try {
          job = await appendScanJobItems(sessionJobRef.current, files, options)
          positions = (job.appended || []).map(entry => entry.position)
          itemIds = (job.appended || []).map(entry => entry.id)
          jobIds = (job.appended || []).map(entry => entry.job_id)
        } catch (error) {
          // A full or expired sitting job: carry on in a new one.
          const detail = String(error?.response?.data?.detail || '')
          if (!/full|expired/i.test(detail)) throw error
          sessionJobRef.current = null
          job = null
        }
      }
      if (!job) {
        job = await enqueueScanJob(
          files,
          files.map((_, index) => index),
          // Live scan files the batch into the session's destination as well.
          liveSessionRef.current?.binderId ?? null,
          options,
        )
        positions = job.appended ? job.appended.map(entry => entry.position) : files.map((_, index) => index)
        itemIds = (job.appended || []).map(entry => entry.id)
        jobIds = (job.appended || []).map(entry => entry.job_id)
        sessionJobRef.current = job.id
      }
      // Delete the persisted records for the submitted items, in the same
      // sequence order the tray submitted them. One transaction: a failure
      // removes none, so nothing is silently forgotten unsent. Done even when
      // the collector has left the page, or they would go up again on return.
      void trayStore?.forget(items.map(item => item.id))
      if (!mountedRef.current) return
      const jobIdOf = index => jobIds[index] ?? job.id
      const sentJobIds = [...new Set(items.map((_, index) => jobIdOf(index)))]
      items.forEach((item, index) => updatePending(item.id, {
        scanStatus: 'done',
        scanProgress: 100,
        scanJobId: jobIdOf(index),
        // Where the capture sits in the job, so it can be taken back.
        scanPosition: positions[index] ?? null,
        scanItemId: itemIds[index] ?? null,
      }))
      // The server keeps the frozen tray order as item positions.
      for (const jobId of sentJobIds) {
        beginRecognitionWatch({
          jobId,
          targets: items
            .map((item, index) => ({ trayItemId: item.id, position: positions[index], jobId: jobIdOf(index) }))
            .filter(target => target.jobId === jobId),
        })
      }
      sittingJobsRef.current = [...new Set([...sittingJobsRef.current, ...sentJobIds])]
      // With Debug Mode on, Live scan sends each capture's full frame with its
      // batch, so an instance keeping a scan corpus can file it beside the
      // reviewed scan (backend/services/scan_corpus.py); the lab still sends
      // them by hand.
      const framesSent = debugCaptureRef.current ? sendWitnesses() : null
      if (auto) return
      // Same frozen order as the job positions: one preview upgrade per item.
      for (const jobId of sentJobIds) {
        void upgradeTrayPreviews(
          jobId,
          items.map((item, index) => ({
            trayItemId: item.id,
            position: positions[index],
            sequence: item.sequence,
            jobId: jobIdOf(index),
          })).filter(target => target.jobId === jobId),
        )
      }
      setBatchScanMessage(
        `Sent ${items.length} capture${items.length === 1 ? '' : 's'} as job ${job.id}.`,
      )
      // A Live scan sitting ends in review: its job, or the queue when it
      // spilled into several. The frames get a moment to finish.
      if (framesSent) await Promise.race([framesSent, new Promise(resolve => window.setTimeout(resolve, 15_000))])
      if (liveSessionRef.current?.finishBase === '/sort') {
        navigate(sittingJobsRef.current.length > 1 ? '/sort' : `/sort/${job.id}`)
      } else {
        navigate(sittingJobsRef.current.length > 1 ? '/scans' : `/scans/${job.id}`)
      }
    } catch (error) {
      if (!mountedRef.current) return
      const message = scanErrorMessage(error)
      items.forEach(item => updatePending(item.id, {
        scanStatus: 'error',
        scanError: message,
      }))
      setBatchScanError(`${auto ? 'Sending' : 'Batch scan'} failed: ${message}`)
    } finally {
      batchScanRef.current = false
      if (mountedRef.current) setBatchScanning(false)
      if (finishAfterSendRef.current && mountedRef.current) {
        finishAfterSendRef.current = false
        window.setTimeout(() => { void scanAllPendingRef.current?.() }, 0)
      }
    }
  }
  scanAllPendingRef.current = scanAllPending

  // Take back a capture that already went up (Live scan): out of the scan
  // queue and out of the tray. Not undoable; the server deletes its photo.
  const withdrawSent = async item => {
    if (!item?.scanJobId) return false
    try {
      let itemId = item.scanItemId
      if (itemId == null) {
        const job = await getScanJob(item.scanJobId)
        itemId = (job?.items || []).find(entry => entry.position === item.scanPosition)?.id ?? null
      }
      if (itemId == null) throw new Error('That scan is no longer in the queue.')
      await withdrawScanJobItem(item.scanJobId, itemId)
      if (!mountedRef.current) return true
      forgetCapturedItem(item)
      const factKey = item.cardKey ?? item.id
      if (item.cardKey) {
        sentKeysRef.current.delete(item.cardKey)
        queueKeysRef.current.delete(item.cardKey)
        queueFactsRef.current = queueFactsRef.current.filter(entry => entry.key !== item.cardKey)
      }
      sentFactsRef.current.delete(factKey)
      removePending(item.id)
      setDockAnnouncement(`Removed #${item.sequence} from your scans`)
      return true
    } catch (error) {
      if (mountedRef.current) setDockAnnouncement(`Couldn't remove #${item.sequence}: ${scanErrorMessage(error)}`)
      return false
    }
  }
  withdrawSentRef.current = withdrawSent

  // Offline: captures stay in the tray (kept on this device, IndexedDB) and
  // nothing is sent; back online, everything waiting goes up, failed sends
  // included.
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false))
  useEffect(() => {
    const up = () => {
      setOnline(true)
      void scanAllPendingRef.current?.({ auto: true, retryFailed: true })
    }
    const down = () => setOnline(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => {
      window.removeEventListener('online', up)
      window.removeEventListener('offline', down)
    }
  }, [])

  // Live scan sends captures as they are taken (utils/captureTray.js:
  // autoSendDelay), and keeps only the newest sent ones in the tray. Paused
  // while a capture is open in the sheet, where it may be rotated or removed,
  // and while offline.
  useEffect(() => {
    if (inspectedId != null || !online) return undefined
    for (const old of sentOverflow(pending)) {
      if (old.cardKey) sentKeysRef.current.set(old.cardKey, 'queue')
      if (old.cardFacts) sentFactsRef.current.set(old.cardKey ?? old.id, old.cardFacts)
      removePending(old.id)
    }
    const wait = autoSendDelay(pending, Date.now())
    if (wait == null) return undefined
    const timer = window.setTimeout(() => { void scanAllPendingRef.current?.({ auto: true }) }, wait)
    return () => window.clearTimeout(timer)
  }, [pending, inspectedId, removePending, online])

  // Empty the tray: every capture not already on its way up, after asking.
  // They have not been uploaded, so this cannot be undone. The last-few-cards
  // memory goes too, so the same cards can be scanned again straight away.
  const clearTray = async () => {
    if (batchScanRef.current) return
    const clearing = pendingRef.current.filter(item => item.scanStatus !== 'uploading')
    if (!clearing.length) return
    const confirmed = await confirm({
      title: t('liveScan.clearTrayTitle'),
      message: t('liveScan.clearTrayMessage').replace('{count}', String(clearing.length)),
      confirmLabel: t('liveScan.clearTray'),
    })
    if (!confirmed || !mountedRef.current) return
    clearing.forEach(item => removePending(item.id))
    identityShadowRef.current?.reset()
    publishIdentityStatus()
    showDuplicateNotice(null)
    setCaptureNote('')
    setDockAnnouncement(t('liveScan.trayCleared'))
    recordDiagEvent('tray-cleared', { count: clearing.length })
  }







  const cameraStatusMessage = {
    requesting: 'Requesting camera…',
    denied: 'Camera permission was denied. Allow camera access in the browser and retry.',
    'no-camera': 'No camera was found. Open this page on the phone that has one.',
    error: `The camera could not start${cameraError ? `: ${cameraError}` : '.'}`,
  }[status]

  const scannablePending = pending.filter(item => (
    item.scanStatus !== 'done' && item.scanStatus !== 'uploading'
  ))

  // What the overlay is showing. The lifecycle phases come from the auto-capture
  // window, including the brief 'locked' phase each accepted detection earns;
  // the overlay turns those into one eased lock strength rather than a
  // solid/dashed switch, so the 300 ms pulse does not flicker the ring.
  const overlayCardArea = liveResult?.usable ? liveResult.area : undefined
  const trackedArea = trackedQuadRef.current ? quadAreaFraction(trackedQuadRef.current) : null
  const overlayTooSmall = Boolean(
    liveResult?.usable
      ? liveResult.area < MIN_CARD_AREA
      : trackedArea != null && trackedArea < MIN_CARD_AREA,
  )
  const overlayHolding = Boolean(autoCapture && !autoDisarmed && autoHoldStartTs != null)
  // The live edge advisory: the same margin the capture gate measures, taken
  // from the freshest geometry the page has. A card inside the frame but closer
  // than CAPTURE_EDGE_ADVISORY is still captured; the pill says so while it is
  // being held and stops as soon as it moves inside the band. It is derived
  // from the picture every render, so it can neither latch nor repeat-stack,
  // and a real refusal owns the pill: the advisory is never sent beside one.
  const liveEdgeCorners = liveResult?.usable && Array.isArray(liveResult.corners)
    ? liveResult.corners
    : trackedQuadRef.current
  const liveEdgeMargin = liveEdgeCorners ? minEdgeMargin(liveEdgeCorners) : null
  const liveEdgeAdvisory = Boolean(status === 'live'
    && liveDetection
    // The refusal pill this advisory shares only exists for automatic capture,
    // so the advisory stays inside the same mode instead of appearing in a
    // manual session that never gates on the edge.
    && autoCapture
    && !autoDisarmed
    && !captureRefusal
    && edgeAdvisoryBand({
      margin: liveEdgeMargin,
      minEdge: CAPTURE_EDGE_MIN,
      advisory: CAPTURE_EDGE_ADVISORY,
    }) === EDGE_ADVISORY_BAND.ADVISORY)
  // Only the recording is throttled; the pill above is not.
  useEffect(() => {
    if (!liveEdgeAdvisory) return
    const sample = edgeAdvisoryLog().observe({
      margin: liveEdgeMargin,
      stage: 'live',
      now: performance.now(),
    })
    if (sample) recordDiagEvent('edge-advisory', sample)
  }, [liveEdgeAdvisory, liveEdgeMargin])
  // A recently successful tracked quad still owns the overlay even when the
  // latest model result is unusable or missing; only the absence of any quad
  // is 'none'. Area still wins when it is actionable. "Recently" is measured
  // from the last distinct camera exposure: a frozen feed must not hold the
  // overlay in 'tracking'.
  const trackerExposureAge = trackerExposureAgeMs(performance.now())
  const trackerFresh = trackedQuadRef.current != null
    && trackerExposureAge != null
    && trackerExposureAge <= TRACK_PHASE_MAX_AGE_MS
  const phaseState = derivePhase({
    captureBeat: captureBeatAt != null,
    trackedFresh: trackerFresh,
    trackedTooSmall: overlayTooSmall,
    modelUsable: Boolean(liveResult?.usable),
    trackMisses: trackerFailuresRef.current,
    autoDisarmed,
    holding: overlayHolding,
    hasModel: liveResult != null,
    modelUnusableReason: liveResult?.unusableReason ?? null,
    confirmedPulse: performance.now() < confirmPulseUntil,
  })
  const overlayPhase = phaseState.phase
  const phaseReason = phaseState.reason
  diagPhaseRef.current = overlayPhase || 'none'
  phaseReasonRef.current = phaseReason
  // The refusal the pill shows. A card already past the edge gate is named
  // before a hold is spent on it, and an edge refusal ends once the card is
  // clearly inside (src/utils/edgeAdvisory.js). Same mode as the advisory, and
  // only while a card is being judged, so a stale quad cannot name the edge.
  const edgeJudging = overlayPhase === 'tracking' || overlayPhase === 'locked' || overlayPhase === 'holding'
  const overlayRefusal = status === 'live' && liveDetection && autoCapture && !autoDisarmed && edgeJudging
    ? edgeRefusalCue({
      refusal: captureRefusal,
      margin: liveEdgeMargin,
      minEdge: CAPTURE_EDGE_MIN,
      advisory: CAPTURE_EDGE_ADVISORY,
    })
    : captureRefusal
  useEffect(() => {
    if (captureRefusal === 'edge' && overlayRefusal !== 'edge') setCaptureRefusal(null)
  }, [captureRefusal, overlayRefusal])

  const trayFull = trayBlocked()
  const nextCardDisabled = captureInFlight || trayFull
  const nextCardTitle = captureInFlight
    ? 'A capture is still finishing; the next card can be released when it has staged.'
    : trayFull
      ? `The tray is full (${TRAY_CAPACITY}). Review and send before the next card.`
      : 'Release this card so the next stable card can be captured. Nothing else is skipped: the hold, presence, containment and size checks still apply. Press Space, or the next button on a remote, page turner or pedal, to do the same.'
  // A stalled automatic attempt must not look like patience. After about two
  // seconds armed with a card in view and nothing staging, say the one thing most
  // likely to help and offer the two ways out. The watch is fed live state from
  // refs so the line cannot appear for an unarmed page, a capture in flight, a
  // full tray or a card that is not there; it fires once per stall and the copy
  // is the tested helper's.
  useEffect(() => {
    const watch = stallWatchRef.current || createStallFallback()
    stallWatchRef.current = watch
    if (!(autoCapture && status === 'live')) {
      watch.reset()
      setStallFallback(null)
      return undefined
    }
    // The same presence rule the acquisition gate uses: a usable model result of
    // actionable size, or a tracked quad from a recent camera exposure. Read from
    // refs at tick time, because the tracker updates without re-rendering.
    const cardPresent = () => {
      const age = trackerExposureAgeMs(performance.now())
      return Boolean(
        (liveResultRef.current?.usable && liveResultRef.current.area >= MIN_CARD_AREA)
          || (trackedQuadRef.current != null
            && age != null
            && age <= AUTO_TRACK_OBS_MAX_AGE_MS),
      )
    }
    const tick = () => {
      const result = watch.update({
        armed: autoCaptureRef.current
          && !autoStateRef.current.disarmed
          && !sheetOpenRef.current
          && trayUnsentCount() < TRAY_CAPACITY,
        cardPresent: cardPresent(),
        captureInFlight: captureInFlightRef.current,
        now: performance.now(),
      })
      setStallFallback(prev => {
        if (prev?.copy === result.copy) return prev
        return result.show ? { copy: result.copy } : null
      })
      if (result.justFired) {
        recordDiagEvent('stall-fallback', { thresholdMs: STALL_FALLBACK_MS })
      }
    }
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [autoCapture, status])

  // Take now is the existing manual path, not a second capture rule: the same
  // gates and the same full-frame fallback when the framing cannot be verified.
  const takeStalledNow = () => {
    // The manual attempt owns the presentation from here; a fresh stall gets a
    // fresh two seconds if it refuses.
    stallWatchRef.current?.reset()
    setStallFallback(null)
    captureFrame()
  }

  // Cancel disarms without staging anything: the same one-capture latch the
  // automatic path uses, and the same "Next card" way back. The notice says a
  // capture was cancelled rather than inventing one.
  const cancelStalledAttempt = () => {
    stallWatchRef.current?.reset()
    setStallFallback(null)
    // After the disarm, so the cancelled copy wins over the capture copy.
    disarmAutoCapture()
    setLatchCancelled(true)
  }

  // Phase transitions are events, not samples: record only when either the
  // phase or its reason changes, so the recording explains every 'none'.
  useEffect(() => {
    if (!liveDetectionRef.current) return
    const phaseKey = `${overlayPhase || 'none'}|${phaseReason}`
    if (lastPhaseRef.current === phaseKey) return
    lastPhaseRef.current = phaseKey
    recordDiagEvent('phase', { phase: overlayPhase || 'none', reason: phaseReason })
  }, [phaseReason, overlayPhase])

  // A refusal cause only means something while the gate is still judging a
  // card. Once the overlay moves to a state with its own copy (nothing seen,
  // lost, too small, captured) the old cause must not win the pill.
  useEffect(() => {
    if (overlayPhase === 'tracking' || overlayPhase === 'locked' || overlayPhase === 'holding') return
    setCaptureRefusal(null)
  }, [overlayPhase])

  return (
    <div className="mx-auto max-w-6xl space-y-4 px-4 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-xl font-semibold text-text-primary">{t('liveScan.title')}</h1>
        {(liveSession?.summary || []).map(label => (
          <span
            key={label}
            className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[11px] font-semibold text-text-secondary"
          >
            {label}
          </span>
        ))}
        {/* Finish and condition can change mid-sitting ("now the reverse holo
            pile"); later captures carry the new values (captureDefaultsNow). */}
        {liveSession?.controls || null}
        {liveSession?.onChange ? (
          <button type="button" className="btn-ghost-sm" onClick={liveSession.onChange}>
            {t('liveScan.change')}
          </button>
        ) : null}
      </div>

      {!window.isSecureContext ? (
        <div className="rounded-lg border border-yellow/40 bg-yellow/10 p-3 text-sm text-text-primary">
          This page is not a secure context, so the browser will not grant camera access over
          plain HTTP. Use HTTPS, or add the origin as a trusted secure context, before starting
          the camera. Gallery uploads still work.
        </div>
      ) : null}

      <section className="rounded-lg border border-border bg-bg-card p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto text-sm font-semibold text-text-primary">Camera</h2>
          {status === 'live' ? (
            <>
              <button
                type="button"
                className="btn-primary-sm"
                disabled={scanPaused}
                title={scanPaused ? t('liveScan.pausedTapToResume') : undefined}
                onClick={captureFrame}
              >
                <Camera size={15} aria-hidden />
                Capture
              </button>
              <button type="button" className="btn-ghost-sm" onClick={stopCamera}>
                <VideoOff size={15} aria-hidden />
                Stop camera
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn-primary-sm"
              // The tray is restored before the camera can own the preview: a
              // restore that landed after the first frames would make the
              // collector think unsent captures were lost.
              disabled={status === 'requesting' || restoringTray}
              title={restoringTray ? 'Restoring unsent captures…' : undefined}
              onClick={startCamera}
            >
              <Camera size={15} aria-hidden />
              Start camera
            </button>
          )}
          {['denied', 'no-camera', 'error'].includes(status) ? (
            <button
              type="button"
              className="btn-ghost-sm"
              disabled={restoringTray}
              title={restoringTray ? 'Restoring unsent captures…' : undefined}
              onClick={startCamera}
            >
              <RefreshCw size={15} aria-hidden />
              {t('common.retry')}
            </button>
          ) : null}
        </div>

        {cameraStatusMessage ? (
          <p className="mt-2 text-xs text-text-secondary">{cameraStatusMessage}</p>
        ) : null}


        {/* Above the preview, so it is in view without scrolling on a phone. */}
        {status === 'live' && identityOn ? (
          <p className="mt-2 text-xs text-text-muted" aria-live="polite">
            <IdentityStatusText store={identityStatusStoreRef.current} identityOn={identityOn} liveDetection={liveDetection} />
          </p>
        ) : null}

        <div className="relative mt-3 flex justify-center overflow-hidden rounded">
          <div className="relative inline-block max-w-full">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`block h-auto w-auto max-h-[38vh] max-w-full rounded bg-black object-contain transition-[filter] duration-200 ${status === 'live' ? '' : 'invisible'} ${scanPaused ? 'live-scan-paused-video grayscale brightness-50' : ''}`}
            />
            {status === 'live' && scanPaused ? (
              <button
                type="button"
                className="live-scan-paused-overlay absolute inset-0 flex flex-col items-center justify-center gap-2 rounded text-white"
                aria-label={t('liveScan.resumeScan')}
                onClick={resumeScan}
              >
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/60 ring-2 ring-white/80">
                  <Pause size={30} aria-hidden />
                </span>
                <span className="rounded bg-black/60 px-2 py-0.5 text-xs font-semibold">{t('liveScan.pausedTapToResume')}</span>
              </button>
            ) : null}
            {status === 'live' && liveDetection ? (
              <CaptureOverlay
                ref={overlayRef}
                phase={overlayPhase}
                tracked={quadSource === 'tracked'}
                confirmed={quadSource === 'model'}
                holdStartedAt={autoHoldStartTs}
                holdDurationMs={holdDurationRef.current}
                tooSmall={overlayTooSmall}
                cardArea={overlayCardArea}
                pendingCount={pending.length}
                trayFull={trayBlocked()}
                reason={phaseReason}
                refusal={overlayRefusal}
                edgeAdvisory={liveEdgeAdvisory}
                rechecking={captureRechecking || verifyPhase === 'checking'}
                receiptCorners={receiptCorners}
                captureLabel={captureLabel?.title ? captureLabel : null}
                charging={(overlayHolding && !duplicateNotice) || verifyPhase === 'checking' || captureInFlight}
                duplicate={duplicateNotice}
                owned={ownedNotice}
                setAsideNotice={setAsideNotice}
                captureThumb={pending[0]?.previewUrl ?? null}
                onRingJump={payload => recordDiagEvent('ring-jump', {
                  ...payload,
                  quadSource: quadSourceRef.current,
                  decision: lastDecisionRef.current,
                  phase: diagPhaseRef.current,
                })}
              />
            ) : null}
          </div>
        </div>

        {/* One line per stalled attempt. It is not a toast and does not repeat:
            it appears once after ~2 s of an armed, card-present, idle attempt and
            stays until the attempt changes, then offers the only two honest ways
            out — take the photo now, or stop waiting. */}
        {stallFallback ? (
          <div className="mt-2 rounded-lg border border-yellow/40 bg-yellow/10 p-3">
            <p role="status" className="text-center text-sm font-semibold text-text-primary">
              {stallFallback.copy}
            </p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <button
                type="button"
                className="btn-primary-sm min-h-11 justify-center text-sm"
                onClick={takeStalledNow}
              >
                Take now
              </button>
              <button
                type="button"
                className="btn-ghost-sm min-h-11 justify-center text-sm"
                onClick={cancelStalledAttempt}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {/* The standing hand-over notice after a capture. Persistent by design:
            the failure it answers is a collector who swapped the next card in
            place, never saw absence start, and captured nothing. It is not a
            toast and not a modal, and it keeps the explicit action primary
            until the latch is released. */}
        {autoCapture && autoDisarmed && status === 'live' ? (
          <div className="mt-2 rounded-lg border border-brand-red/40 bg-brand-red/10 p-3">
            <p
              role="status"
              className="text-center text-sm font-semibold text-text-primary"
            >
              {latchCancelled
                ? 'Cancelled — nothing captured. Tap Next card when ready.'
                : TRACKING_ADVANCE_NOTICE_COPY}
            </p>
            <button
              type="button"
              className="btn-primary mt-2 min-h-12 w-full text-sm"
              disabled={nextCardDisabled}
              title={nextCardTitle}
              onClick={rearmNextCard}
            >
              <ArrowRight size={16} aria-hidden />
              Next card
            </button>
            {/* The recovery for a wrong shot, in the same thumb zone as the
                instruction: the dock's row is below the preview and can sit
                under the fold on a phone. Retake replaces the photo in this
                slot; undo removes the item from the tray. */}
            {latestUnsentItem(pending) || latestSentItem(pending) ? (
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  className="btn-secondary-sm min-h-10 w-full"
                  onClick={undoLastCapture}
                >
                  <Undo2 size={14} aria-hidden />
                  Undo last capture
                </button>
                <button
                  type="button"
                  className="btn-ghost-sm min-h-10 w-full"
                  onClick={retakeLastCapture}
                >
                  Retake last capture
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* What the tray knows that the rail cannot show: a restored tray, a store
            that cannot keep one, or why a retake was refused. */}
        {trayMessage ? (
          <div className="mt-2 flex items-start gap-2 rounded border border-yellow/40 bg-yellow/10 px-2 py-1 text-[11px] text-text-secondary">
            <p className="min-w-0 flex-1">{trayMessage.copy}</p>
            <button
              type="button"
              className="shrink-0 underline decoration-dotted underline-offset-2"
              onClick={() => {
                // Dismissing an armed retake is also the only way to cancel it.
                if (trayMessage.kind === 'retake') retakeSlotRef.current = null
                setTrayMessage(null)
              }}
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {/* Tray full of captures that have not gone up: sending is failing.
            Capture waits (trayBlocked) until they are sent or removed. */}
        {trayUnsentCount() >= TRAY_CAPACITY ? (
          <div
            role="alertdialog"
            aria-labelledby="tray-full-title"
            className="mt-2 rounded-2xl border border-yellow/40 bg-yellow/10 p-3 sm:max-w-md"
          >
            <p id="tray-full-title" className="text-sm font-semibold text-text-primary">
              {batchScanning
                ? t('liveScan.trayUploading')
                : t('liveScan.trayFull').replace('{count}', String(TRAY_CAPACITY))}
            </p>
            <p className="mt-1 text-xs text-text-secondary">
              {batchScanning
                ? (batchScanMessage || t('liveScan.trayUploadingHint'))
                : t('liveScan.trayFullHint')}
            </p>
            {batchScanError ? <p className="mt-1 text-xs text-brand-red">{batchScanError}</p> : null}
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className="btn-primary-sm" disabled={batchScanning} onClick={() => scanAllPending({ auto: true, retryFailed: true })}>
                {batchScanning ? <Loader2 size={14} className="animate-spin" aria-hidden /> : null}
                {t('liveScan.trayRetry')}
              </button>
              <button type="button" className="btn-ghost-sm" disabled={batchScanning} onClick={() => scanAllPending()}>
                {t('liveScan.trayReviewNow')}
              </button>
            </div>
          </div>
        ) : null}

        <CaptureDock
          items={sortTrayItems(pending)}
          count={pending.length}
          full={scannablePending.length >= TRAY_CAPACITY}
          canUndo={Boolean(latestUnsentItem(pending) || latestSentItem(pending))}
          canRetake={Boolean(latestUnsentItem(pending) || latestSentItem(pending))}
          // Finish & review ends the sitting: enabled while anything is still
          // to send, and once anything has been sent, since everything goes up
          // on its own and the end of a sitting is when review is wanted.
          canReview={scannablePending.length > 0
            || pending.some(item => item.scanJobId)
            || sittingJobsRef.current.length > 0}
          reviewBusy={batchScanning}
          onUndo={undoLastCapture}
          onRetake={retakeLastCapture}
          onReview={scanAllPending}
          onInspect={openInspector}
          sessionRotation={sessionRotation}
          onResetSessionRotation={() => setSessionRotation(null)}
          removedNotice={removedNotice ? {
            sequence: removedNotice.item.sequence,
            onUndo: undoRemoved,
          } : null}
          flight={flight}
          onFlightDone={token => {
            setFlight(current => (current && current.token === token ? null : current))
          }}
          videoRef={videoRef}
          announcement={dockAnnouncement}
        />

        {inspectedItem ? (
          <TrayItemSheet
            item={inspectedItem}
            alertLabels={{
              setAside: t('liveScan.setAsideCue'),
              matchedAs: t('liveScan.alertMatchedAs'),
            }}
            sessionRotation={sessionRotation}
            onClose={closeInspector}
            onRotate={rotateInspected}
            onUseRotation={useInspectedRotation}
            onRemove={() => {
              closeInspector()
              // Already sent (Live scan): take it back out of the scan queue.
              if (inspectedItem.scanStatus === 'done' && inspectedItem.scanJobId) void withdrawSent(inspectedItem)
              else removePending(inspectedItem.id, { undoable: true })
            }}
          />
        ) : null}

        {/* Kept directly under the preview so the sound toggle stays in thumb
            reach while the phone is held in one hand. */}
        <div className="mt-2 flex items-center gap-3 sm:max-w-sm">
          <button
            type="button"
            className="btn-ghost-sm h-12 w-12 shrink-0 p-0"
            aria-label={soundOn ? 'Sound on' : 'Sound off'}
            aria-pressed={soundOn}
            title={soundOn ? 'Sound on' : 'Sound off'}
            onClick={toggleCaptureSound}
          >
            {soundOn ? <Volume2 size={18} aria-hidden /> : <VolumeX size={18} aria-hidden />}
          </button>
          {status === 'live' ? (
            <button
              type="button"
              className={`live-scan-pause-toggle btn-ghost-sm h-12 gap-1.5 ${scanPaused ? 'text-brand-red' : ''}`}
              aria-pressed={scanPaused}
              onClick={scanPaused ? resumeScan : pauseScan}
            >
              {scanPaused ? <Play size={18} aria-hidden /> : <Pause size={18} aria-hidden />}
              {scanPaused ? t('liveScan.resumeScan') : t('liveScan.pauseScan')}
            </button>
          ) : null}
          {pending.some(item => item.scanStatus !== 'uploading') ? (
            <button
              type="button"
              className="btn-ghost-sm h-12"
              disabled={batchScanning}
              onClick={clearTray}
            >
              <Trash2 size={16} aria-hidden />
              {t('liveScan.clearTray')}
            </button>
          ) : null}
        </div>

        {!online ? (
          <p role="status" className="mt-2 rounded-xl border border-yellow/40 bg-yellow/10 px-3 py-2 text-xs text-text-primary">
            {t('liveScan.offline')}
          </p>
        ) : null}
        {captureNote ? <p className="mt-2 text-xs text-text-muted">{captureNote}</p> : null}
        {batchScanMessage ? <p className="mt-2 text-xs text-text-secondary">{batchScanMessage}</p> : null}
        {batchScanError ? <p className="mt-2 text-xs text-brand-red">{batchScanError}</p> : null}

      </section>

    </div>
  )
}
