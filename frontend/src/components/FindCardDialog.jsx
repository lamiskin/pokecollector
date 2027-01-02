import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Loader2, Search } from 'lucide-react'

import { addScanCandidate, getApiErrorMessage, getSets, lookupScanCards } from '../api/client'
import CardImage from './CardImage'
import Modal from './ui/Modal'
import { findCardPrefill, setOptions } from '../utils/findCardPrefill'

// "Not one of these? Find the card": look the card up by set and number when
// the scanner never offered it, and use it. The pick joins the scan's
// candidates first (POST …/candidates), then `onPicked(item, match)` carries on
// with the ordinary add.
export default function FindCardDialog({ jobId, item, onClose, onPicked, t }) {
  const lang = useMemo(() => findCardPrefill({ item }).lang, [item])
  const { data: sets = [], isLoading: setsLoading } = useQuery({
    queryKey: ['sets', 'find-card', lang],
    queryFn: () => getSets({ lang }).then(r => r.data),
    staleTime: 10 * 60 * 1000,
  })
  const [setId, setSetId] = useState('')
  const [number, setNumber] = useState('')
  const [filter, setFilter] = useState('')
  const [primed, setPrimed] = useState(false)
  const [result, setResult] = useState({ status: 'idle', cards: [] })
  const [errorMessage, setErrorMessage] = useState('')
  const [picking, setPicking] = useState(null)

  // The scanner's reading fills the form once the sets have loaded, but never
  // over what the reviewer already chose or typed while they were loading.
  useEffect(() => {
    if (primed || setsLoading) return
    const prefill = findCardPrefill({ item, sets })
    setSetId(current => current || prefill.setId)
    setNumber(current => (current.trim() ? current : prefill.number))
    setPrimed(true)
  }, [primed, setsLoading, sets, item])

  const options = useMemo(() => setOptions(sets, lang), [sets, lang])
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const list = needle ? options.filter(option => option.label.toLowerCase().includes(needle)) : options
    // The chosen set always stays selectable while filtering.
    return setId && !list.some(option => option.value === setId)
      ? [...options.filter(option => option.value === setId), ...list]
      : list
  }, [options, filter, setId])

  useEffect(() => {
    if (!setId || !number.trim()) {
      setResult({ status: 'idle', cards: [] })
      setErrorMessage('')
      return undefined
    }
    let cancelled = false
    setErrorMessage('')
    setResult(current => ({ ...current, status: 'loading' }))
    const timer = window.setTimeout(() => {
      lookupScanCards(jobId, item.id, { setId, number: number.trim(), lang })
        .then(data => { if (!cancelled) setResult({ status: 'done', cards: data?.cards || [] }) })
        .catch(error => {
          if (!cancelled) {
            setResult({ status: 'error', cards: [] })
            setErrorMessage(getApiErrorMessage(error, t('scanner.actionFailed')))
          }
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, item.id, setId, number, lang])

  const pick = async card => {
    setPicking(card.id)
    setErrorMessage('')
    try {
      const updated = await addScanCandidate(jobId, item.id, card.id)
      const match = (updated?.matches || []).find(entry => entry.id === card.id) || card
      onPicked(updated || item, match)
    } catch (error) {
      setPicking(null)
      setErrorMessage(getApiErrorMessage(error, t('scanner.actionFailed')))
    }
  }

  return (
    <Modal isOpen onClose={onClose} title={t('scanner.findCardTitle')} size="md">
      <div className="space-y-3 p-4">
        <p className="text-xs text-text-secondary">{t('scanner.findCardIntro')}</p>
        <label className="block">
          <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">{t('scanner.findCardSet')}</span>
          <input
            type="search"
            value={filter}
            onChange={event => setFilter(event.target.value)}
            placeholder={t('scanner.findCardSetFilter')}
            className="input mb-2 w-full"
          />
          <select className="select w-full" value={setId} onChange={event => setSetId(event.target.value)} disabled={setsLoading}>
            <option value="">{setsLoading ? t('common.loading') : t('scanner.findCardChooseSet')}</option>
            {shown.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">{t('scanner.findCardNumber')}</span>
          <input
            inputMode="text"
            value={number}
            onChange={event => setNumber(event.target.value)}
            className="input w-full"
            placeholder="177"
          />
        </label>

        {errorMessage ? <p role="alert" className="text-xs text-brand-red">{errorMessage}</p> : null}
        {result.status === 'loading' ? (
          <p className="flex items-center gap-2 text-xs text-text-muted"><Loader2 size={13} className="animate-spin" aria-hidden />{t('common.loading')}</p>
        ) : null}
        {result.status === 'done' && !result.cards.length ? (
          <p className="text-xs text-text-muted">{t('scanner.findCardNone')}</p>
        ) : null}
        {result.cards.length ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {result.cards.map(card => (
              <div key={card.id} className="flex flex-col gap-1">
                <div className="aspect-[2.5/3.5] w-full overflow-hidden rounded-xl bg-bg-surface">
                  {card.image ? <CardImage src={card.image} alt={card.name} className="h-full w-full object-cover" /> : null}
                </div>
                <p className="text-[11px] font-bold leading-tight text-white">{card.name}</p>
                <p className="text-[10px] text-text-muted">{card.set} · {card.number}</p>
                <button type="button" className="btn-primary-sm justify-center" disabled={Boolean(picking)} onClick={() => pick(card)}>
                  {picking === card.id ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Search size={13} aria-hidden />}
                  {t('scanner.findCardUse')}
                </button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
