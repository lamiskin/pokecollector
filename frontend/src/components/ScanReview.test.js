import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CandidateGrid, PhotoThumb, ScanItemPanel } from './ScanReview'
import { cardLookupLinks } from '../utils/cardLookup'
import { SCAN_PHOTO_COLLECTORVISION, SCAN_PHOTO_PHONE } from '../utils/scanPhotoSource'

// CandidateGrid renders CardImage for candidates that have a catalogue image,
// and CardImage reads its translations from SettingsContext. The lookup link
// itself is translated through the `t` prop, so we pass an identity stub.
vi.mock('../contexts/SettingsContext', () => ({
  useSettings: () => ({ t: key => key }),
}))

const t = key => key

function renderGrid(matches, nameEn) {
  return renderToStaticMarkup(createElement(CandidateGrid, {
    matches,
    nameEn,
    onZoom: () => {},
    t,
  }))
}

// A trainer-kit printing — the sort of candidate TCGdex has no scan for, and
// exactly the case the lookup links exist to cover.
const imagelessMatch = {
  id: 1,
  name: 'Bisharp',
  set: 'XY Trainer Kit (Bisharp)',
  set_abbreviation: 'TK7A',
  number: '25',
}

describe('CandidateGrid external lookup links', () => {
  it('offers a Google Images lookup link for a candidate with no catalogue image', () => {
    const markup = renderGrid([imagelessMatch], 'Bisharp')
    const imagesUrl = cardLookupLinks(imagelessMatch, 'Bisharp')[0].url
    // renderToStaticMarkup HTML-escapes & inside attribute values, so read the
    // rendered href back and unescape it before comparing to the helper's URL.
    const href = markup.match(/href="([^"]*tbm=isch[^"]*)"/)?.[1]?.replace(/&amp;/g, '&')

    expect(href).toBe(imagesUrl)
    expect(markup).toContain('target="_blank"')
    expect(markup).toContain('rel="noopener noreferrer"')
  })

  it('keeps the lookup link outside the selection button', () => {
    const markup = renderGrid([imagelessMatch], 'Bisharp')

    // The only button in an imageless tile is the selection button.
    const buttonStart = markup.indexOf('<button')
    const buttonEnd = markup.indexOf('</button>', buttonStart)
    const buttonMarkup = markup.slice(buttonStart, buttonEnd)

    // The link's Google Images href must not appear inside <button>…</button>,
    // and the link itself must render after the button closes.
    expect(buttonMarkup).not.toContain('tbm=isch')
    expect(markup.indexOf('</button>')).toBeLessThan(markup.indexOf('tbm=isch'))
  })

  it('shows no lookup link when the candidate has a catalogue image', () => {
    const markup = renderGrid([{ id: 2, name: 'Pikachu', image: 'https://example.test/pikachu.webp' }], 'Bisharp')

    expect(markup).not.toContain('tbm=isch')
    expect(markup).not.toContain('scanner.lookupShort')
  })
})

// ─── Manual card fallback on a no-match photo ──────────────────────────────
// ScanItemPanel is what the review list renders. The manual-card action is
// the only in-scanner way to file a card the catalogue does not have, so its
// presence and absence are worth pinning without a backend.
const failedItem = {
  id: 9,
  position: 0,
  status: 'failed',
  resolved: false,
  has_image: false,
  batch_mode: false,
  recognized: { name: 'Unbekannt' },
  matches: [],
}

function renderPanel(item, extra = {}) {
  return renderToStaticMarkup(createElement(ScanItemPanel, {
    jobId: 1,
    item,
    onAdd: () => {},
    onRetry: () => {},
    onDismiss: () => {},
    onReview: () => {},
    ...extra,
    t,
  }))
}

describe('CandidateGrid camera badge', () => {
  const card = (id, extra = {}) => ({ id, name: id, set: 'Set', number: '1', image: `https://x/${id}.webp`, ...extra })
  const badges = html => (html.match(/scanner\.candidateFromCamera/g) || []).length / 2

  it("marks the camera's card when the scanner offered it too", () => {
    // Title and aria-label each name it once per badge.
    expect(badges(renderGrid([card('top', { _camera: true }), card('b')]))).toBe(1)
    expect(badges(renderGrid([card('top'), card('cam', { _camera: true })]))).toBe(1)
  })

  it("still marks the camera's own candidate from before the flag existed", () => {
    expect(badges(renderGrid([card('top'), card('cam', { _source: 'cv' })]))).toBe(1)
  })

  it('marks nothing when the camera named no listed card', () => {
    expect(badges(renderGrid([card('top'), card('b')]))).toBe(0)
  })
})

describe('ScanItemPanel manual card fallback', () => {
  it('offers the manual card action for a photo with no matches', () => {
    const markup = renderPanel({ ...failedItem, status: 'done' }, { onCustomCard: () => {} })

    expect(markup).toContain('scanner.addCardManuallyHint')
    expect(markup).toContain('scanner.addCardManually<')
    expect(markup).toContain('common.retry')
  })

  it('offers it for a failed recognition as well', () => {
    const markup = renderPanel(failedItem, { onCustomCard: () => {} })

    expect(markup).toContain('scanner.addCardManuallyHint')
    expect(markup).toContain('scanner.recognitionFailed')
  })

  it('replaces the action with the handled state once a card was created', () => {
    const markup = renderPanel({ ...failedItem, status: 'done' }, {
      onCustomCard: () => {},
      customCardHandled: true,
    })

    expect(markup).toContain('scanner.manualCardHandled')
    expect(markup).not.toContain('scanner.addCardManuallyHint')
  })

  it('does not add a competing path when candidates exist', () => {
    const markup = renderPanel({
      ...failedItem,
      status: 'done',
      matches: [{ id: 3, name: 'Pikachu', image: 'https://example.test/card.webp', lang: 'en' }],
    }, { onCustomCard: () => {} })

    expect(markup).not.toContain('scanner.addCardManuallyHint')
  })
})

// ─── The photo thumbnail's four states ─────────────────────────────────────
// A null `url` used to mean both "still loading" and "this scan has no
// photo", so a loading picture rendered the camera icon next to candidate
// tiles that were shimmering. These pin the states apart: the hook reports
// `status`, and the thumbnail draws each one differently.
function renderThumb(props) {
  return renderToStaticMarkup(createElement(PhotoThumb, { onZoom: () => {}, t, ...props }))
}

describe('PhotoThumb loading states', () => {
  it('shimmers while the photo is loading, like the candidate tiles', () => {
    const markup = renderThumb({ url: null, status: 'loading' })

    expect(markup).toContain('unified-card-skeleton')
    expect(markup).not.toContain('lucide-camera')
    expect(markup).not.toContain('scanner.photoUnavailable')
  })

  it('shows the camera icon only when the scan really has no photo', () => {
    const markup = renderThumb({ url: null, status: 'missing' })

    expect(markup).toContain('lucide-camera')
    expect(markup).not.toContain('unified-card-skeleton')
  })

  it('shows a quiet unavailable state when the photo could not be fetched', () => {
    const markup = renderThumb({ url: null, status: 'failed' })

    // A shimmer here would never resolve, which reads as a stuck page.
    expect(markup).not.toContain('unified-card-skeleton')
    expect(markup).toContain('lucide-alert-triangle')
    expect(markup).toContain('scanner.photoUnavailable')
    expect(markup).not.toContain('lucide-camera')
  })

  it('keeps the contained image and the aspect frame once there is a picture', () => {
    const markup = renderThumb({ url: 'blob:photo', status: 'ready' })

    expect(markup).toContain('object-contain')
    expect(markup).toContain('aspect-[2.5/3.5]')
    expect(markup).not.toContain('lucide-camera')
  })

  it('a panel for an item with a stored photo starts out loading, not empty', () => {
    const markup = renderPanel({ ...failedItem, status: 'done', has_image: true })

    expect(markup).toContain('unified-card-skeleton')
    expect(markup).not.toContain('lucide-camera')
  })

  it('a panel for an item with no stored photo shows the camera icon', () => {
    const markup = renderPanel({ ...failedItem, status: 'done' })

    expect(markup).toContain('lucide-camera')
    expect(markup).not.toContain('unified-card-skeleton')
  })
})

// ─── Which picture the thumbnail is, and what the download holds ────────────
// The thumbnail is the only place a photo is downloaded for a reverse image
// search, and by default that photo is the rectified crop. Calling it "your
// photo" and naming the file `photo-3` hid which image it was.
describe('PhotoThumb photo provenance', () => {
  it('labels a processed crop as the crop, not as your photo', () => {
    const markup = renderThumb({ url: 'blob:crop', status: 'ready', source: SCAN_PHOTO_COLLECTORVISION, onSearchPhoto: () => {} })

    expect(markup).toContain('alt="scanner.processedCrop"')
    expect(markup).toContain('scanner.downloadProcessedCropForSearch')
    expect(markup).not.toContain('scanner.downloadOriginalForSearch')
  })

  it('offers the original as a second download once it has been loaded', () => {
    const markup = renderThumb({
      url: 'blob:crop',
      status: 'ready',
      source: SCAN_PHOTO_COLLECTORVISION,
      originalUrl: 'blob:original',
      onSearchPhoto: () => {},
    })

    expect(markup).toContain('scanner.downloadProcessedCropForSearch')
    expect(markup).toContain('scanner.downloadOriginalForSearch')
  })

  it('labels the upload as your photo and downloads it as the original', () => {
    const markup = renderThumb({ url: 'blob:upload', status: 'ready', source: SCAN_PHOTO_PHONE, onSearchPhoto: () => {} })

    expect(markup).toContain('alt="scanner.yourPhoto"')
    expect(markup).toContain('scanner.downloadOriginalForSearch')
    expect(markup).not.toContain('scanner.downloadProcessedCropForSearch')
  })
})

describe('ScanItemPanel owned quantity and hold back', () => {
  const openItem = {
    ...failedItem,
    status: 'done',
    matches: [
      { id: 'first_en', name: 'First', image: 'https://example.test/first.webp', lang: 'en' },
      { id: 'second_en', name: 'Second', image: 'https://example.test/second.webp', lang: 'en' },
    ],
  }

  it('shows no owned badge from a second candidate suggestion when the best match is not owned', () => {
    const markup = renderPanel(openItem, {
      suggestion: { condition: 'NM', quantityOwned: 2 },
      suggestionSummary: 'NM',
      ownedQuantity: 0,
    })
    expect(markup).not.toContain('scanner.ownedCopies')
  })

  it('shows the best match owned quantity once per row', () => {
    const markup = renderPanel(openItem, {
      suggestion: { condition: 'NM', quantityOwned: 9 },
      suggestionSummary: 'NM',
      ownedQuantity: 2,
    })
    expect((markup.match(/scanner\.ownedCopies/g) || []).length).toBe(1)
  })

  it('offers Hold back only when the item is let through as an extra copy', () => {
    expect(renderPanel(openItem)).not.toContain('scanner.ownedHoldBackExtra')
    expect(renderPanel(openItem, { onHoldBackExtra: () => {} })).toContain('scanner.ownedHoldBackExtra')
  })
})
