import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RotateCw,
  Search,
  X,
} from 'lucide-react'
import ImageZoomOverlay from './ImageZoomOverlay'
import PrintingDetailSelector from './PrintingDetailSelector'
import ScanPhoneSheet from './ScanPhoneSheet'
import TcgdexLanguageSelect from './TcgdexLanguageSelect'
import MoneyInput from './MoneyInput'
import { useScanCatalogue } from '../hooks/useScanCatalogue'
import { useSettings } from '../contexts/SettingsContext'
import { CARD_VARIANTS, getDefaultVariant, getEditableVariants } from '../utils/cardVariants'
import { parseMoneyInputValue } from '../utils/moneyInput'
import { SCAN_CONDITIONS, DEFAULT_SCAN_CONDITION } from '../utils/scanDefaults'
import {
  SCAN_PANEL_CARD,
  SCAN_PANEL_PHOTO,
  SCAN_PHOTO_COLLECTORVISION,
  SCAN_PHOTO_VIEW_CROP,
  SCAN_PHOTO_VIEW_ORIGINAL,
  cycleScanPhotoPanel,
  initialScanPhotoDisplay,
  resolveScanPhotoDisplay,
  rotateScanPhotoDisplay,
  toggleScanPhotoDisplay,
  scanPhotoShownView,
} from '../utils/scanPhotoSource'
import { normalizeTcgdexLanguage } from '../utils/tcgdexLanguages'
import { reviewLog } from '../utils/reviewEventLog'
import { searchScanPhoto } from '../utils/scanPhotoSearch'
import { DESTINATION_JOB, DESTINATION_NONE } from '../utils/scanGroups'

function FieldLabel({ htmlFor, children }) {
  return (
    <label htmlFor={htmlFor} className="mb-1 block text-[10px] font-black uppercase tracking-[0.14em] text-text-muted">
      {children}
    </label>
  )
}

export default function ScanPhoneCompareSheet({
  t, jobId, jobTotal = 0, item, match, matches, matchIndex, onIndex,
  photo, preview, groupKey, ownedQuantity = 0, extraAllowed = false,
  onAllowExtra, onHoldBack,
  suggestion = null, suggestionSummary = '', suggestionDiffers = false, onUseSuggestion,
  destinationValue, destinationJobLabel, onDestinationChange, fileableLists = [],
  onClose, onAdd, onDismiss, onFindCard, busy = false, undoBar = null,
}) {
  const { exchangeRate, exchangeRateReady } = useSettings()
  const prefix = useId()
  const initialLang = normalizeTcgdexLanguage(match.lang || match._lang || item.recognized?.language)
  const [lang, setLang] = useState(initialLang)
  const { id: catalogueId, loading: catalogueLoading, card: catalogueCard } = useScanCatalogue(match.id, lang)
  const initialValues = preview?.values || {}

  const [quantity, setQuantity] = useState(1)
  const [condition, setCondition] = useState(initialValues.condition ?? DEFAULT_SCAN_CONDITION)
  const [variantChoice, setVariantChoice] = useState(initialValues.variant ?? null)
  const [printingDetails, setPrintingDetails] = useState(
    Array.isArray(initialValues.printingDetails) ? [...initialValues.printingDetails] : [],
  )
  const [purchasePrice, setPurchasePrice] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [zoom, setZoom] = useState(null)
  const [photoDisplay, setPhotoDisplay] = useState(() => initialScanPhotoDisplay(item.id))

  useEffect(() => {
    setLang(initialLang)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [match.id])

  const selectableVariants = getEditableVariants(catalogueCard, initialValues.variant)
  const selectableVariantKey = selectableVariants.join('|')
  const validChoice = selectableVariants.includes(variantChoice)
  const variant = validChoice ? variantChoice : (catalogueLoading ? '' : getDefaultVariant(catalogueCard))

  useEffect(() => {
    if (!catalogueLoading && variantChoice && !validChoice) setVariantChoice(null)
  }, [catalogueLoading, selectableVariantKey, variantChoice, validChoice])

  const currentMatchIndex = Math.max(0, Math.min(matchIndex, matches.length - 1))
  const currentMatch = matches[currentMatchIndex] || match

  // The comparison opens on the item and stays there while the sheet is open.
  const photoItemKey = item.id
  const hasCrop = photo?.source === SCAN_PHOTO_COLLECTORVISION
  const photoPending = !photo?.url && (photo?.status === 'loading' || photo?.status === 'failed')
  const hasPhoto = Boolean(photo?.url) || photoPending
  const display = resolveScanPhotoDisplay(photoItemKey, photoDisplay, {
    hasCrop, hasPhoto, hasCard: true, defaultView: SCAN_PHOTO_VIEW_CROP,
  })
  const showingOriginal = display.view === SCAN_PHOTO_VIEW_ORIGINAL
  // The sheet is a compare surface: use the full crop when it has landed,
  // keeping the list thumbnail on screen until then.
  const cropPhotoUrl = hasCrop ? (photo?.fullUrl || photo?.url) : photo?.url
  const shownPhotoUrl = hasCrop && showingOriginal ? photo?.originalUrl : cropPhotoUrl
  const originalLoading = showingOriginal && photo?.originalStatus === 'loading'
  const photoFailed = (showingOriginal && hasCrop && photo?.originalStatus === 'failed')
    || photo?.status === 'failed'
    || (!photo?.url && photo?.status === 'failed')
  const photoReady = Boolean(shownPhotoUrl) && !originalLoading && !photoFailed

  useEffect(() => {
    if (photo?.url && photo.source !== 'phone') {
      photo.loadOriginal?.()
      photo.loadFull?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photoItemKey, photo?.url, photo?.source])

  // If the viewer was opened from the thumbnail before the full crop arrived,
  // let the full picture replace it in place.
  useEffect(() => {
    if (!zoom || !zoom.photo) return
    if (shownPhotoUrl && zoom.src !== shownPhotoUrl) {
      setZoom({ ...zoom, src: shownPhotoUrl })
    }
  }, [zoom, shownPhotoUrl])

  useEffect(() => {
    reviewLog.start(jobId, {
      itemId: item.id,
      position: item.position,
      initialView: SCAN_PHOTO_VIEW_CROP,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, item.id, item.position])

  const handleClose = () => {
    reviewLog.abstain(jobId, item.id)
    onClose()
  }

  const toggleOriginal = () => {
    if (!hasCrop) return
    if (!showingOriginal) photo.loadOriginal?.()
    const next = toggleScanPhotoDisplay(photoItemKey, display, SCAN_PHOTO_VIEW_CROP)
    reviewLog.toggleOriginal(jobId, item.id, next.view)
    setPhotoDisplay(next)
  }
  const rotatePhoto = () => {
    const next = rotateScanPhotoDisplay(photoItemKey, display, SCAN_PHOTO_VIEW_CROP)
    reviewLog.rotation(jobId, item.id, next.rotation)
    setPhotoDisplay(next)
  }
  const cyclePanel = () => setPhotoDisplay(cycleScanPhotoPanel(photoItemKey, display, {
    hasPhoto, hasCard: true, defaultView: SCAN_PHOTO_VIEW_CROP,
  }))
  const nextPanelLabelKey = display.panel === SCAN_PANEL_PHOTO
    ? 'scanner.showCardOnly'
    : display.panel === SCAN_PANEL_CARD
      ? 'scanner.showBothPictures'
      : 'scanner.showPhotoOnly'
  const showPhotoPanel = display.panel !== SCAN_PANEL_CARD
  const showCardPanel = display.panel !== SCAN_PANEL_PHOTO

  const applySuggestion = () => {
    if (!suggestion) return
    if (Object.hasOwn(suggestion, 'condition') && suggestion.condition != null) setCondition(suggestion.condition)
    if (Object.hasOwn(suggestion, 'variant') && suggestion.variant != null) setVariantChoice(suggestion.variant)
    if (Object.hasOwn(suggestion, 'printingDetails') && Array.isArray(suggestion.printingDetails)) {
      setPrintingDetails([...suggestion.printingDetails])
    }
    if (Object.hasOwn(suggestion, 'lang') && suggestion.lang != null) {
      setLang(normalizeTcgdexLanguage(suggestion.lang))
    }
    onUseSuggestion?.(item, suggestion)
  }

  const currentPhotoView = showingOriginal ? SCAN_PHOTO_VIEW_ORIGINAL : scanPhotoShownView(photo?.source)
  const candidateSrc = currentMatch.image_hd
    || currentMatch.image?.replace('/low.webp', '/high.webp')
    || currentMatch.image
    || null
  const supportedLocales = CARD_VARIANTS

  const addDisabled = busy || submitting || catalogueLoading || !exchangeRateReady || !variant || !catalogueId
  const owned = ownedQuantity > 0
  const addLabel = owned
    ? t('scanner.phoneAddAsExtra')
      .replace('{condition}', condition)
      .replace('{variant}', variant || '…')
    : t('scanner.phoneAddValues')
      .replace('{quantity}', String(quantity))
      .replace('{condition}', condition)
      .replace('{variant}', variant || '…')
  const catalogueVariant = getDefaultVariant(catalogueCard)
  const chosenForScan = (preview?.values?.condition && preview.values.condition !== DEFAULT_SCAN_CONDITION)
    || !!(preview?.values?.variant && catalogueVariant && preview.values.variant !== catalogueVariant)
  const addTitle = chosenForScan ? t('scanner.quickAddChosenHint') : t('scanner.quickAddHint')

  const handleAdd = async () => {
    if (addDisabled) return
    setSubmitting(true)
    try {
      const payload = {
        card_id: catalogueId,
        quantity,
        condition,
        variant,
        printing_details: printingDetails,
        lang,
        purchase_price: parseMoneyInputValue(purchasePrice, exchangeRate),
      }
      const ok = await onAdd(payload, { match: currentMatch })
      if (ok === false) setSubmitting(false)
    } catch {
      setSubmitting(false)
    }
  }

  const handleSheetKeyDown = event => {
    if (event.target?.closest?.('input, select, textarea')) return
    if (matches.length < 2) return
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      onIndex((currentMatchIndex + 1) % matches.length)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      onIndex((currentMatchIndex - 1 + matches.length) % matches.length)
    }
  }

  const agreed = Boolean(item.recognized?._agreement?.agrees
    && String(currentMatch.id) === String(item.recognized._agreement.cardId))
  const subtitle = owned
    ? `Owned ×${ownedQuantity} · ${extraAllowed
      ? t('scanner.phoneOwnedExtraNote').replace('{count}', String(ownedQuantity))
      : t('scanner.phoneOwnedNote').replace('{count}', String(ownedQuantity))}`
    : [currentMatch.set, currentMatch.number ? `#${currentMatch.number}` : null, currentMatch.rarity].filter(Boolean).join(' · ')

  return (
    <>
      <ScanPhoneSheet
        label={t('scanner.compareCandidate')}
        onClose={handleClose}
        busy={busy || submitting}
        onKeyDown={handleSheetKeyDown}
      >
        <header className="flex flex-shrink-0 items-start gap-2 border-b border-border px-4 pb-3 pt-2">
          <div className="min-w-0 flex-1">
            <p className="text-[9px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('scanner.phonePhotoOf')
                .replace('{position}', String((item.position ?? 0) + 1))
                .replace('{total}', String(jobTotal || matches.length))}
            </p>
            <h2 className="mt-0.5 truncate text-base font-bold text-text-primary">{currentMatch.name}</h2>
            {subtitle ? <p className="mt-0.5 text-[11px] leading-snug text-text-secondary">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('common.close')}
            className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-text-secondary hover:bg-white/5"
          >
            <X size={18} aria-hidden />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-3">
          <div className={showPhotoPanel && showCardPanel ? 'grid grid-cols-2 gap-3 [&_figure>button]:max-w-[124px]' : 'flex justify-center gap-3'}>
            {showPhotoPanel && (
            <figure className={`flex min-w-0 flex-col items-center ${showPhotoPanel && showCardPanel ? '' : 'w-full max-w-[220px]'}`}>
              <button
                type="button"
                onClick={() => { if (shownPhotoUrl) setZoom({ src: shownPhotoUrl, alt: t(display.labelKey), photo: true }) }}
                disabled={!shownPhotoUrl}
                aria-label={t('scanner.phoneZoomImage').replace('{name}', t(display.labelKey))}
                className="relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-xl border border-white/10 bg-black/40 disabled:cursor-default"
              >
                {shownPhotoUrl && !photoFailed && !originalLoading && (
                  <img
                    src={shownPhotoUrl}
                    alt={t(display.labelKey)}
                    className="h-full w-full object-contain"
                    style={display.rotation ? { transform: `rotate(${display.rotation}deg)` } : undefined}
                  />
                )}
                {(photo.status === 'loading' || originalLoading) && !shownPhotoUrl && (
                  <span className="unified-card-skeleton absolute inset-0 block" aria-hidden />
                )}
                {photoFailed && (
                  <span className="flex h-full flex-col items-center justify-center gap-1 p-2 text-center text-text-muted">
                    <AlertTriangle size={18} aria-hidden />
                    <span className="text-[10px] font-semibold leading-tight">{t('scanner.photoUnavailable')}</span>
                  </span>
                )}
                <span className="absolute left-1.5 top-1.5 rounded-full bg-black/75 px-2 py-0.5 text-[9px] font-bold text-white">
                  {showingOriginal ? t('scanner.originalPhoto') : t('scanner.yourPhoto')}
                </span>
              </button>
              <figcaption className="mt-1.5 w-full text-center">
                <b className="block truncate text-[11px] font-bold text-text-primary">
                  {item.recognized?.name || item.recognized?.name_en || `${t('scanner.photoNumber')} ${(item.position ?? 0) + 1}`}
                </b>
                <span className="block truncate text-[10px] text-text-muted">
                  {t(display.labelKey)}
                </span>
              </figcaption>
            </figure>
            )}

            {showCardPanel && (
            <figure className={`flex min-w-0 flex-col items-center ${showPhotoPanel && showCardPanel ? '' : 'w-full max-w-[220px]'}`}>
              <button
                type="button"
                onClick={() => { if (candidateSrc) setZoom({ src: candidateSrc, alt: currentMatch.name }) }}
                disabled={!candidateSrc}
                aria-label={t('scanner.phoneZoomImage').replace('{name}', currentMatch.name)}
                className="relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-xl border border-white/10 bg-black/40 disabled:cursor-default"
              >
                {candidateSrc ? (
                  <img src={candidateSrc} alt={currentMatch.name} className="h-full w-full object-contain" />
                ) : (
                  <span className="flex h-full items-center justify-center p-2 text-center text-[10px] text-text-muted">
                    {t('scanner.noCatalogueImage')}
                  </span>
                )}
                <span className="absolute left-1.5 top-1.5 rounded-full bg-green/85 px-2 py-0.5 text-[9px] font-bold text-black">
                  {currentMatchIndex === 0
                    ? t('scanner.phoneBestMatch')
                    : t('scanner.phoneMatchNumber').replace('{number}', String(currentMatchIndex + 1))}
                </span>
              </button>
              <figcaption className="mt-1.5 w-full text-center">
                <b className="block truncate text-[11px] font-bold text-text-primary">{currentMatch.name}</b>
                <span className="block truncate text-[10px] text-text-muted">
                  {[currentMatch.set, currentMatch.number ? `#${currentMatch.number}` : null, currentMatch.rarity]
                    .filter(Boolean).join(' · ')}
                </span>
              </figcaption>
            </figure>
            )}
          </div>

          {photo?.cutOff && (
            <p role="note" className="mt-2 flex items-start gap-1.5 rounded-xl border border-amber-400/30 bg-amber-500/10 px-2.5 py-2 text-[11px] font-semibold leading-snug text-amber-200">
              <AlertTriangle size={13} className="mt-px flex-shrink-0" aria-hidden />
              <span>{t('scanner.cardCutOffHint')}</span>
            </p>
          )}

          <div role="group" aria-label={t('scanner.phonePhotoTools')} className="mt-3 flex flex-wrap items-center gap-2">
            {hasCrop && (
              <button
                type="button"
                onClick={toggleOriginal}
                aria-pressed={showingOriginal}
                aria-label={showingOriginal ? t('scanner.showProcessedCrop') : t('scanner.showOriginalPhoto')}
                className="min-h-[44px] rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-secondary"
              >
                {showingOriginal ? t('scanner.phoneCropShort') : t('scanner.phoneOriginalShort')}
              </button>
            )}
            <button
              type="button"
              onClick={rotatePhoto}
              aria-label={t('scanner.rotatePhoto')}
              title={t('scanner.rotatePhotoHint')}
              aria-pressed={display.rotation === 180}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-secondary"
            >
              <RotateCw size={14} aria-hidden /> {t('scanner.phoneRotateShort')}
            </button>
            {shownPhotoUrl && (
              <button
                type="button"
                onClick={() => {
                  reviewLog.search(jobId, item.id, currentPhotoView)
                  searchScanPhoto({ photo, item, view: currentPhotoView, t })
                }}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-secondary"
                aria-label={t('scanner.searchByPhoto')}
              >
                <Search size={14} aria-hidden /> {t('scanner.phoneSearchByPhotoShort')}
              </button>
            )}
            <button
              type="button"
              onClick={cyclePanel}
              aria-label={t(nextPanelLabelKey)}
              title={t(nextPanelLabelKey)}
              className="grid h-11 w-11 place-items-center rounded-xl border border-border bg-bg-card text-text-secondary"
            >
              {display.panel === 'both'
                ? <Maximize2 size={15} aria-hidden />
                : <Minimize2 size={15} aria-hidden />}
            </button>
          </div>

          <div className="mt-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="mr-auto text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {`${t('scanner.bestMatches')} (${matches.length})`}
              </span>
              {agreed ? (
                <span className="inline-flex items-center rounded-full border border-green/40 bg-green/15 px-2 py-0.5 text-[10px] font-semibold text-green">
                  {t('scanner.agreesBadge')}
                </span>
              ) : matches.length > 1 ? (
                <span className="inline-flex items-center rounded-full border border-yellow/40 bg-yellow/10 px-2 py-0.5 text-[10px] font-semibold text-yellow">
                  {t('scanner.phoneCheckNumber')}
                </span>
              ) : null}
            </div>
            <div role="group" aria-label={t('scanner.phoneChooseMatch')} className="mt-1.5 grid grid-cols-2 gap-2">
              {matches.map((candidate, index) => {
                const selected = index === currentMatchIndex
                const thumb = candidate.image_hd
                  || candidate.image?.replace('/low.webp', '/high.webp')
                  || candidate.image
                return (
                  <button
                    key={`${candidate.id}-${candidate.lang || candidate._lang || 'en'}`}
                    type="button"
                    onClick={() => onIndex(index)}
                    aria-pressed={selected}
                    className={`flex min-h-[44px] min-w-0 items-center gap-1.5 rounded-xl border p-1.5 text-left ${
                      selected ? 'border-brand-red/60 bg-brand-red/10' : 'border-border bg-bg-card'
                    }`}
                  >
                    <span className="block h-12 w-9 flex-shrink-0 overflow-hidden rounded-md border border-white/10 bg-bg-surface">
                      {thumb ? <img src={thumb} alt="" className="h-full w-full object-cover" /> : null}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[11px] font-bold text-text-primary">
                        {`${index + 1}. ${candidate.name}`}
                      </span>
                      <span className="truncate text-[10px] text-text-muted">
                        {[candidate.set, candidate.number ? `#${candidate.number}` : null].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
            {onFindCard && (
              <button
                type="button"
                onClick={() => onFindCard(item)}
                disabled={busy}
                className="mt-1.5 inline-flex min-h-[44px] items-center gap-1.5 text-xs font-semibold text-text-secondary underline decoration-dotted underline-offset-2 disabled:cursor-default disabled:opacity-60"
              >
                <Search size={13} aria-hidden /> {t('scanner.findCardNotListed')}
              </button>
            )}
          </div>

          {owned && (
            <div className="mt-2 rounded-xl border border-[#8b5cf6]/35 bg-[#8b5cf6]/10 px-3 py-2">
              <p className="text-[11px] leading-snug text-text-secondary">
                {extraAllowed
                  ? t('scanner.phoneOwnedExtraNote').replace('{count}', String(ownedQuantity))
                  : t('scanner.phoneOwnedNote').replace('{count}', String(ownedQuantity))}
              </p>
              <div className="mt-1.5 flex">
                {extraAllowed ? (
                  <button
                    type="button"
                    onClick={() => onHoldBack?.(item)}
                    disabled={busy}
                    className="min-h-[44px] rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-secondary disabled:cursor-default disabled:opacity-60"
                  >
                    {t('scanner.ownedHoldBackExtra')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onAllowExtra?.(item)}
                    disabled={busy}
                    className="min-h-[44px] rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-primary disabled:cursor-default disabled:opacity-60"
                  >
                    {t('scanner.ownedAllowExtra')}
                  </button>
                )}
              </div>
            </div>
          )}

          {suggestionSummary && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-bg-card px-2.5 py-2">
              <span className="text-[11px] leading-snug text-text-muted">
                {t('scanner.previouslyRecorded').replace('{values}', suggestionSummary)}
              </span>
              {ownedQuantity > 0 && (
                <span className="rounded-full border border-border bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-text-secondary">
                  {t('scanner.ownedCopies').replace('{count}', String(ownedQuantity))}
                </span>
              )}
              {suggestionDiffers && onUseSuggestion && (
                <button
                  type="button"
                  onClick={applySuggestion}
                  title={t('scanner.useTheseValuesHint')}
                  className="inline-flex min-h-[44px] items-center gap-1 rounded-full border border-brand-red/40 bg-brand-red/10 px-2.5 text-[11px] font-semibold text-brand-red"
                >
                  <Search size={10} aria-hidden /> {t('scanner.useTheseValues')}
                </button>
              )}
            </div>
          )}

          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-condition`}>{t('card.condition')}</FieldLabel>
              <select
                id={`${prefix}-condition`}
                value={condition}
                onChange={event => setCondition(event.target.value)}
                className="select min-h-[44px] w-full text-sm"
              >
                {SCAN_CONDITIONS.map(entry => (
                  <option key={entry} value={entry}>{entry}</option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-variant`}>{t('card.variant')}</FieldLabel>
              <select
                id={`${prefix}-variant`}
                value={variant || ''}
                onChange={event => setVariantChoice(event.target.value)}
                disabled={catalogueLoading || submitting || busy}
                className="select min-h-[44px] w-full text-sm disabled:cursor-default disabled:opacity-60"
              >
                {catalogueLoading && <option value="">{t('common.loading')}</option>}
                {!catalogueLoading && supportedLocales.map(entry => (
                  <option key={entry} value={entry} disabled={!selectableVariants.includes(entry)}>{entry}</option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <span id={`${prefix}-qty-label`} className="mb-1 block text-[10px] font-black uppercase tracking-[0.14em] text-text-muted">
                {t('common.quantity')}
              </span>
              <div
                role="group"
                aria-labelledby={`${prefix}-qty-label`}
                className="flex min-h-[44px] items-center overflow-hidden rounded-xl border border-border bg-bg-card"
              >
                <button
                  type="button"
                  onClick={() => setQuantity(value => Math.max(1, value - 1))}
                  disabled={quantity <= 1 || submitting}
                  aria-label={t('scanner.phoneDecreaseQty')}
                  className="grid h-11 w-11 flex-shrink-0 place-items-center text-text-primary disabled:cursor-default disabled:opacity-40"
                >
                  <Minus size={16} aria-hidden />
                </button>
                <span aria-live="polite" className="min-w-0 flex-1 text-center text-sm font-bold tabular-nums text-text-primary">
                  {quantity}
                </span>
                <button
                  type="button"
                  onClick={() => setQuantity(value => value + 1)}
                  disabled={submitting}
                  aria-label={t('scanner.phoneIncreaseQty')}
                  className="grid h-11 w-11 flex-shrink-0 place-items-center text-text-primary disabled:cursor-default disabled:opacity-40"
                >
                  <Plus size={16} aria-hidden />
                </button>
              </div>
            </div>
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-dest`}>{t('scanner.moveToList')}</FieldLabel>
              <select
                id={`${prefix}-dest`}
                value={destinationValue}
                onChange={event => onDestinationChange(event.target.value)}
                className="select min-h-[44px] w-full text-sm"
              >
                <option value={DESTINATION_JOB}>{destinationJobLabel || t('scanner.moveToListJob')}</option>
                <option value={DESTINATION_NONE}>{t('scanner.fileIntoNone')}</option>
                {fileableLists.map(binder => (
                  <option key={binder.id} value={String(binder.id)}>{binder.name}</option>
                ))}
              </select>
            </div>
          </div>

          <details className="mt-3 rounded-2xl border border-border bg-bg-card">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-semibold text-text-secondary">
              <span>{t('scanner.phoneMoreDetails')}</span>
              <Plus size={14} aria-hidden />
            </summary>
            <div className="space-y-2.5 border-t border-border px-3 pb-3 pt-2.5">
              <div>
                <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.14em] text-text-muted">
                  {t('printingDetails.label')}
                </span>
                <PrintingDetailSelector
                  card={match}
                  lang={lang}
                  variant={variant}
                  value={printingDetails}
                  onChange={setPrintingDetails}
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div className="min-w-0">
                  <FieldLabel htmlFor={`${prefix}-lang`}>{t('lang.filter')}</FieldLabel>
                  <TcgdexLanguageSelect
                    id={`${prefix}-lang`}
                    value={lang}
                    onChange={setLang}
                    className="select min-h-[44px] w-full text-sm"
                  />
                </div>
                <div className="min-w-0">
                  <FieldLabel htmlFor={`${prefix}-price`}>{t('scanner.purchasePriceLabel')}</FieldLabel>
                  <MoneyInput
                    id={`${prefix}-price`}
                    placeholder={t('analytics.amountPlaceholder')}
                    value={purchasePrice}
                    onChange={event => setPurchasePrice(event.target.value)}
                    className="input min-h-[44px] w-full"
                    wrapperClassName="w-full"
                  />
                </div>
              </div>
            </div>
          </details>
        </div>

        {undoBar ? (
          <div className="flex-shrink-0 border-t border-border bg-bg-surface px-4 py-2">{undoBar}</div>
        ) : null}
        <footer className="flex flex-shrink-0 items-center gap-2 border-t border-border px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <button
            type="button"
            onClick={() => { onDismiss(item) }}
            disabled={busy || submitting}
            className="min-h-[46px] flex-shrink-0 rounded-xl border border-brand-red/40 px-3 text-sm font-semibold text-brand-red disabled:cursor-default disabled:opacity-60"
          >
            {groupKey === 'owned' ? t('scanner.phoneSkip') : t('scanner.phoneDontAdd')}
          </button>
          <button
            type="button"
            onClick={() => { void handleAdd() }}
            disabled={addDisabled}
            title={addTitle}
            className="btn-primary min-h-[46px] flex-1 justify-center px-3 text-sm disabled:cursor-default disabled:opacity-60"
          >
            {submitting || catalogueLoading ? <Loader2 size={15} className="animate-spin" aria-hidden /> : null}
            {addLabel}
          </button>
        </footer>
      </ScanPhoneSheet>

      {zoom && (
        <ImageZoomOverlay
          src={zoom.src}
          alt={zoom.alt}
          onClose={() => setZoom(null)}
          zIndexClass="z-[450]"
        />
      )}
    </>
  )
}
