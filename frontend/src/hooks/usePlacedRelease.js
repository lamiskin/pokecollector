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

export function tradeReleasePrompt(t, detail) {
  const locations = (detail.locations || []).map(l => `${l.name}: ${l.binder_name} (${l.page ? binderMessage(t, 'location', l) : t('binderLayout.notPlaced')})`)
  const more = detail.count - locations.length
  if (more > 0) locations.push(binderMessage(t, 'placedMore', { count: more }))
  return {
    title: t('trades.binderTitle'),
    message: t(detail.count === 1 ? 'trades.binderBodyOne' : 'trades.binderBody').replace('{count}', () => detail.count).replace('{locations}', () => locations.join(', ')),
    confirmLabel: t('trades.binderConfirm'),
    destructive: false,
  }
}

const PROMPTS = { placed_copies: placedReleasePrompt, trade_binder_copies: tradeReleasePrompt }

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
        const prompt = Object.hasOwn(PROMPTS, detail?.code) && PROMPTS[detail.code]
        if (!prompt) throw error
        if (!(await confirm(prompt(t, detail)))) throw Object.assign(new Error('cancelled'), { cancelled: true })
        token = detail.release_token
      }
    }
  }, [confirm, t])
}
