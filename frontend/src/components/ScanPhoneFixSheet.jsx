import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Loader2, Plus, RefreshCw, Search, X } from 'lucide-react'
import ImageZoomOverlay from './ImageZoomOverlay'
import ScanPhoneSheet from './ScanPhoneSheet'
import { useScanItemPhoto } from '../hooks/useScanItemPhoto'
import { formatRetryCountdown } from '../utils/retryCountdown'
import { searchScanPhoto } from '../utils/scanPhotoSearch'

export default function ScanPhoneFixSheet({
  t, jobId, item, jobTotal, onClose, onRetry, onDismiss, onCustomCard, onFindCard,
  customCardHandled, busy, retryNow, undoBar = null, label = null, dismissLabel = null,
}) {
  const photo = useScanItemPhoto(jobId, item)
  const [zoom, setZoom] = useState(false)
  const active = ['pending', 'processing', 'retrying'].includes(item.status)
  const noMatches = item.status === 'done' && !item.matches?.length
  const name = item.recognized?.name || item.recognized?.name_en || t('scanner.summaryUnknownCard')
  const message = item.recovery_hint === 'recapture_sharper'
    ? t('scanner.tooBlurryRetake')
    : (item.error || t(noMatches ? 'scanner.noMatches' : 'scanner.recognitionFailed'))

  useEffect(() => {
    if (photo.url && photo.source !== 'phone') photo.loadOriginal?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photo.url, photo.source])

  useEffect(() => () => setZoom(false), [])

  return (
    <>
      <ScanPhoneSheet label={label || t('scanner.phoneFailedSheet')} onClose={onClose} busy={busy}>
        <header className="flex flex-shrink-0 items-start gap-2 border-b border-border px-4 pb-3 pt-2">
          <div className="min-w-0 flex-1">
            <p className="text-[9px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('scanner.phonePhotoOf').replace('{position}', String((item.position ?? 0) + 1)).replace('{total}', String(jobTotal))}
            </p>
            <h2 className="mt-0.5 truncate text-base font-extrabold text-text-primary">{name}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-text-secondary hover:bg-white/5"
          >
            <X size={18} aria-hidden />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          <button
            type="button"
            onClick={() => {
              if (!photo.url) return
              photo.loadFull?.()
              setZoom(true)
            }}
            disabled={!photo.url}
            aria-label={t('scanner.phoneZoomImage').replace('{name}', t('scanner.yourPhoto'))}
            className="relative mx-auto block aspect-[2.5/3.5] w-full max-w-[150px] overflow-hidden rounded-xl border border-white/15 bg-black/40 disabled:cursor-default"
          >
            {photo.url && photo.status === 'ready' && (
              <img src={photo.url} alt={t('scanner.yourPhoto')} className="h-full w-full object-contain" />
            )}
            {photo.status === 'loading' && <span className="unified-card-skeleton absolute inset-0 block" aria-hidden />}
            {photo.status === 'missing' && (
              <span className="flex h-full flex-col items-center justify-center gap-1 text-text-muted">
                <AlertTriangle size={18} aria-hidden />
                <span className="text-[10px]">{t('scanner.phoneNoPhotoTaken')}</span>
              </span>
            )}
            {photo.status === 'failed' && (
              <span className="flex h-full flex-col items-center justify-center gap-1 text-text-muted">
                <AlertTriangle size={18} aria-hidden />
                <span className="text-[10px]">{t('scanner.photoUnavailable')}</span>
              </span>
            )}
          </button>

          <p role="alert" className={`text-center text-xs leading-relaxed ${
            item.status === 'failed' ? 'text-brand-red-light' : 'text-text-muted'
          }`}>
            {message}
          </p>

          {active && (
            <p className="flex items-center gap-2 text-sm text-text-muted">
              <Loader2 size={14} className="animate-spin" aria-hidden />
              {item.status === 'retrying'
                ? formatRetryCountdown(item.next_attempt_at, t, retryNow, item.retry_reason)
                : t('scanner.itemProcessing')}
            </p>
          )}

          {!active && customCardHandled && (
            <p className="flex items-center gap-1.5 text-sm font-semibold text-green">
              <Check size={14} aria-hidden /> {t('scanner.manualCardHandled')}
            </p>
          )}

          {!active && !customCardHandled && (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => onCustomCard(item)}
                disabled={busy}
                className="btn-primary min-h-[44px] w-full justify-center text-sm disabled:cursor-default disabled:opacity-60"
              >
                <Plus size={15} aria-hidden /> {t('scanner.addCardManually')}
              </button>
              <button
                type="button"
                onClick={() => onFindCard(item)}
                disabled={busy}
                className="btn-secondary min-h-[44px] w-full justify-center text-sm disabled:cursor-default disabled:opacity-60"
              >
                <Search size={15} aria-hidden /> {t('scanner.findCard')}
              </button>
              <button
                type="button"
                onClick={() => onRetry(item)}
                disabled={!item.has_image || busy}
                className="btn-secondary min-h-[44px] w-full justify-center text-sm disabled:cursor-default disabled:opacity-60"
              >
                <RefreshCw size={15} aria-hidden /> {item.batch_mode ? t('scanner.retryIndividually') : t('common.retry')}
              </button>
              {photo.url && (
                <button
                  type="button"
                  onClick={() => searchScanPhoto({ photo, item, t })}
                  className="btn-ghost min-h-[44px] w-full justify-center text-sm"
                >
                  <Search size={15} aria-hidden /> {t('scanner.searchByPhoto')}
                </button>
              )}
              <p className="text-[11px] leading-relaxed text-text-muted">{t('scanner.addCardManuallyHint')}</p>
            </div>
          )}
        </div>

        {undoBar ? (
          <div className="flex-shrink-0 border-t border-border bg-bg-surface px-4 py-2">{undoBar}</div>
        ) : null}
        <footer className="flex flex-shrink-0 items-center gap-2 border-t border-border px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          {active ? (
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary min-h-[44px] w-full justify-center text-sm"
            >
              {t('scanner.phoneDone')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onDismiss(item)}
              disabled={busy}
              className="btn-ghost min-h-[44px] w-full justify-center border-brand-red/30 text-sm text-brand-red hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60"
            >
              {dismissLabel || t('scanner.phoneFailedNoAdd')}
            </button>
          )}
        </footer>
      </ScanPhoneSheet>

      {zoom && photo.url && (
        <ImageZoomOverlay
          src={photo.fullUrl || photo.url}
          alt={t('scanner.yourPhoto')}
          onClose={() => setZoom(false)}
          zIndexClass="z-[450]"
        />
      )}
    </>
  )
}
