import { useRef, useState } from 'react'
import { Camera, ImagePlus, Loader2, Plus, Trash2 } from 'lucide-react'
import toast from 'react-hot-toast'

import { appendScanJobItems, getApiErrorMessage } from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import Modal from './ui/Modal'
import { isSupportedScannerImage, SCANNER_IMAGE_ACCEPT } from '../utils/scannerImages'

/**
 * Add more photos to the scan job already open, instead of starting a new
 * scan. Shared by the ordinary scan review and the sort check step: one
 * upload path, one recognition queue, the same job id.
 */
export default function ScanMissedCardAction({
  jobId, onUploaded, disabled = false, busy = false, className = '', compact = false,
  label = null,
}) {
  const { t } = useSettings()
  const cameraRef = useRef(null)
  const galleryRef = useRef(null)
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState([])
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState(null)
  const [error, setError] = useState('')

  function appendFiles(raw) {
    const list = Array.from(raw || []).filter(Boolean)
    if (!list.length) return
    const accepted = list.filter(isSupportedScannerImage)
    if (accepted.length !== list.length) {
      setError(t('scanner.scanMissedCardUnsupported'))
    }
    setFiles(previous => [...previous, ...accepted].slice(0, 20))
    setError('')
  }

  function close() {
    if (uploading) return
    setOpen(false)
    setFiles([])
    setProgress(null)
    setError('')
  }

  async function submit() {
    if (uploading || files.length === 0) return
    setUploading(true)
    setError('')
    try {
      const result = await appendScanJobItems(jobId, files, {
        onProgress: setProgress,
      })
      const added = Array.isArray(result?.appended) ? result.appended.length : files.length
      toast.success(t('scanner.scanMissedCardAdded').replace('{count}', String(added)))
      setOpen(false)
      setFiles([])
      setProgress(null)
      await onUploaded?.(result)
    } catch (uploadError) {
      const detail = uploadError?.response?.data?.detail
      if (detail && typeof detail === 'object' && detail.code === 'sort_plan_frozen') {
        setError(t('scanner.scanMissedCardFrozen'))
      } else {
        setError(typeof detail === 'string' && detail
          ? detail
          : getApiErrorMessage(uploadError, t('scanner.scanMissedCardFailed')))
      }
    } finally {
      setUploading(false)
    }
  }

  return (
    <>
      <button
        type="button"
        data-scan-missed-card="true"
        disabled={disabled || busy || uploading || jobId == null}
        onClick={() => setOpen(true)}
        className={className || (compact
          ? 'btn-secondary justify-center text-xs disabled:opacity-50'
          : 'btn-secondary justify-center px-3 py-1.5 text-sm disabled:opacity-50')}
      >
        <Plus size={14} aria-hidden="true" />
        {label || t('scanner.scanMissedCard')}
      </button>
      <Modal
        isOpen={open}
        onClose={close}
        title={t('scanner.scanMissedCardTitle')}
        size="md"
      >
        <div className="space-y-3 p-4" data-scan-missed-dialog="true">
          <p className="text-xs text-text-secondary">
            {t('scanner.scanMissedCardBody')}
          </p>
          <input
            ref={cameraRef}
            type="file"
            accept={SCANNER_IMAGE_ACCEPT}
            capture="environment"
            className="hidden"
            data-scan-missed-camera="true"
            onChange={event => {
              appendFiles(event.target.files)
              event.target.value = ''
            }}
          />
          <input
            ref={galleryRef}
            type="file"
            accept={SCANNER_IMAGE_ACCEPT}
            multiple
            className="hidden"
            data-scan-missed-gallery="true"
            onChange={event => {
              appendFiles(event.target.files)
              event.target.value = ''
            }}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={uploading}
              onClick={() => cameraRef.current?.click()}
              className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
            >
              <Camera size={14} aria-hidden="true" />
              {t('scanner.scanMissedCardTake')}
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={() => galleryRef.current?.click()}
              className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
            >
              <ImagePlus size={14} aria-hidden="true" />
              {t('scanner.scanMissedCardChoose')}
            </button>
          </div>
          {files.length === 0 ? (
            <p className="text-xs text-text-muted">{t('scanner.scanMissedCardEmpty')}</p>
          ) : (
            <ul className="max-h-44 space-y-1 overflow-y-auto">
              {files.map((file, index) => (
                <li
                  key={`${file.name}-${file.size}-${index}`}
                  className="flex items-center gap-2 rounded-lg border border-border bg-bg-elevated px-2 py-1.5 text-xs text-text-primary"
                >
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => setFiles(previous => previous.filter((_, position) => position !== index))}
                    aria-label={t('scanner.scanMissedCardRemove')}
                    title={t('scanner.scanMissedCardRemove')}
                    className="btn-ghost min-h-9 px-1.5 text-text-secondary"
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {progress ? (
            <p role="status" className="flex items-center gap-2 text-xs text-text-secondary">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              {progress.phase === 'upload'
                ? t('scanner.scanMissedCardUploading')
                : t('scanner.scanMissedCardPreparing')}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="rounded-xl border border-brand-red/30 bg-brand-red/10 px-3 py-2 text-xs text-brand-red-light">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={uploading}
              onClick={close}
              className="btn-ghost min-h-11 px-3 text-xs disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={uploading || files.length === 0}
              onClick={() => void submit()}
              className="btn-primary min-h-11 justify-center text-xs disabled:opacity-50"
            >
              {uploading ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
              {uploading ? t('scanner.scanMissedCardAdding') : t('scanner.scanMissedCardAdd')}
            </button>
          </div>
        </div>
      </Modal>
    </>
  )
}
