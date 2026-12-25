import { useCallback } from 'react'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { useSettings } from '../contexts/SettingsContext'
import { binderMessage } from '../utils/binderLayout'

export const isCancelled = error => error?.cancelled === true

export function placedReleasePrompt(t, detail) {
  const locations = (detail.locations || []).map(l => `${l.binder_name} (${binderMessage(t, 'location', l)})`)
  const more = detail.count - locations.length
  if (more > 0) locations.push(binderMessage(t, 'placedMore', { count: more }))
  return {
    title: t('binderLayout.placedTitle'),
    message: binderMessage(t, detail.count === 1 ? 'placedBodyOne' : 'placedBody', { count: detail.count, locations: locations.join(', ') }),
    confirmLabel: t('binderLayout.placedConfirm'),
    destructive: false,
  }
}

/**
 * Runs a request that may need cards taken out of binder slots. The server
 * refuses first and names the slots; once the owner agrees, the same request is
 * repeated with the token for exactly those slots. Declining throws an error
 * that `isCancelled` recognises, so callers can stay silent.
 */
export function usePlacedRelease() {
  const confirm = useConfirmDialog()
  const { t } = useSettings()
  return useCallback(async request => {
    let token
    for (;;) {
      try {
        return await request(token)
      } catch (error) {
        const detail = error.response?.data?.detail
        if (detail?.code !== 'placed_copies') throw error
        if (!(await confirm(placedReleasePrompt(t, detail)))) throw Object.assign(new Error('cancelled'), { cancelled: true })
        token = detail.release_token
      }
    }
  }, [confirm, t])
}
