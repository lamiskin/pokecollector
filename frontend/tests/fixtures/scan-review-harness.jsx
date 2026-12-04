// Mounts the real CardZoomModal with synthetic images of a chosen shape.
//
// The comparison's job is to show two pictures of different shapes side by side
// without cropping either, so the thing worth checking is geometry: how big the
// panels render for a given photo shape at a given viewport. That needs the real
// component and the real stylesheet, but not the scan queue, the API or a login —
// hence this harness. scripts/check-scan-review-layout.mjs drives it in Chromium.
import { createRoot } from 'react-dom/client'
import '../../src/index.css'
import { CardZoomModal } from '../../src/components/ScanReview'
import { SCAN_PHOTO_COLLECTORVISION } from '../../src/utils/scanPhotoSource'

// Shorthand names for the shapes a stored photo actually arrives in: the
// rectifier's 63:88 crop, a catalogue scan's 5:7, and raw uploads at 4:3,
// 16:9 and 1:1. Pixel sizes are realistic but the ratio is what matters.
const SIZES = {
  '63:88': [630, 880],
  '5:7': [700, 980],
  '4:3': [1200, 900],
  '16:9': [1280, 720],
  '1:1': [900, 900],
}

// A flat picture with a marker in every corner. The marks are for a human
// looking at the numbers: if a corner marker is missing from the rendered panel,
// something is being cropped.
function picture([width, height], hue) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  const gradient = context.createLinearGradient(0, 0, width, height)
  gradient.addColorStop(0, `hsl(${hue} 70% 45%)`)
  gradient.addColorStop(1, `hsl(${hue + 40} 70% 22%)`)
  context.fillStyle = gradient
  context.fillRect(0, 0, width, height)

  const mark = Math.round(Math.min(width, height) / 6)
  context.fillStyle = 'rgba(255, 255, 255, 0.9)'
  context.fillRect(0, 0, mark, mark)
  context.fillRect(width - mark, 0, mark, mark)
  context.fillRect(0, height - mark, mark, mark)
  context.fillRect(width - mark, height - mark, mark, mark)
  return canvas.toDataURL('image/png')
}

const strings = {
  'scanner.compareCandidate': 'Compare with your photo',
  'scanner.yourPhoto': 'Your photo',
  'scanner.rectifiedCropNote': 'Processed crop of the photo you took',
  'scanner.processedCropHint': 'Check the number; use Original if the region looks wrong.',
  'scanner.originalPhoto': 'Original photo',
  'scanner.processedCrop': 'Processed crop',
  'scanner.showOriginalPhoto': 'Show original photo',
  'scanner.showProcessedCrop': 'Show processed crop',
  'scanner.rotatePhoto': 'Rotate photo',
  'scanner.rotatePhotoHint': 'Rotate 180° for viewing only',
  'scanner.showPhotoOnly': 'Show only the scan photo',
  'scanner.showCardOnly': 'Show only the catalogue picture',
  'scanner.showBothPictures': 'Show both pictures',
  'scanner.photoView': 'Photo view',
  'scanner.acceptMatch': 'Accept match',
  'scanner.quickAdd': 'Add as {variant}',
  'scanner.quickAddHint': 'Add this card now as {variant}',
  'scanner.previousMatch': 'Previous match',
  'scanner.nextMatch': 'Next match',
  'scanner.arrowKeyHint': 'Arrow keys switch cards',
  'scanner.zoomHint': 'Scroll or pinch to zoom',
  'scanner.photoUnavailable': 'Photo unavailable',
  'card.artworkUnavailable': 'Artwork unavailable',
  'card.artworkUnavailableHint': 'Try again later',
  'card.retryImage': 'Retry image',
  'common.retry': 'Retry',
  'common.close': 'Close',
  'common.loading': 'Loading',
}
const t = key => strings[key] ?? key

const params = new URLSearchParams(window.location.search)
const photoShape = params.get('photo') || '4:3'
const mode = params.get('mode') || 'review'

const photoUrl = picture(SIZES[photoShape], 12)
const candidateUrl = picture(SIZES['5:7'], 212)

const card = mode === 'solo' ? null : {
  id: 'harness-bst-067',
  name: 'Landorus',
  number: '067',
  set: 'Battle Styles',
  set_abbreviation: 'BST',
  rarity: 'Rare Holo',
  lang: 'en',
  image: candidateUrl,
  image_hd: candidateUrl,
}

// The comparison prefetches the original when it opens; the check asserts
// that happened without any toggle, so count the calls.
window.__originalRequests = 0

createRoot(document.getElementById('root')).render(
  <CardZoomModal
    card={card}
    photoUrl={photoUrl}
    // The crop is the default view in the app, and it is the one that carries
    // the provenance line, so the harness shows that one.
    photoSource={SCAN_PHOTO_COLLECTORVISION}
    photoOriginalUrl={photoUrl}
    onLoadOriginal={() => { window.__originalRequests += 1 }}
    onClose={() => {}}
    t={t}
    matches={card ? [card, { ...card, id: 'harness-bst-068', name: 'Landorus ex' }] : null}
    index={0}
    onIndex={() => {}}
    onAccept={card ? () => {} : null}
    onQuickAdd={mode === 'review' ? () => {} : null}
    quickAddVariant="Normal"
  />,
)
