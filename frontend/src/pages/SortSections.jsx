import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { getSortBinders, patchSortBinder, patchSortOptions } from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import BinderPageMarker from '../components/sort/BinderPageMarker'
import OrderedSectionPanel from '../components/sort/OrderedSectionPanel'
import SortSectionOptions from '../components/sort/SortSectionOptions'
import {
  ORDERED_LABEL_MAX, ORDERED_SECTION, SORT_SECTIONS, SORT_SECTION_COLORS,
  normalizeOrderedRange, orderedPages, sortSectionLabel,
} from '../utils/sortSections'

const ROOM_SECTIONS = SORT_SECTIONS.slice(0, 10)

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function applyPending(binder, entry) {
  if (!entry) return binder
  const pages = binder.pages.map(page => (
    entry.pages.has(page.page)
      ? { ...page, section: entry.pages.get(page.page) }
      : page
  ))
  const protectedValue = entry.protected !== undefined ? entry.protected : binder.protected
  const orderedValue = entry.ordered !== undefined ? entry.ordered : binder.ordered
  return { ...binder, pages, protected: protectedValue, ordered: orderedValue }
}

function orderedDraftFrom(binder) {
  return {
    label: binder?.ordered?.label || '',
    from: binder?.ordered?.dex?.[0] ?? '',
    to: binder?.ordered?.dex?.[1] ?? '',
  }
}

function emptyEntry() {
  return { pages: new Map(), protected: undefined, ordered: undefined }
}

export default function SortSections() {
  const { t } = useSettings()
  const queryClient = useQueryClient()
  const tRef = useRef(t)
  tRef.current = t
  const [binders, setBinders] = useState([])
  const [roomInfo, setRoomInfo] = useState({ room: {}, spares: {}, roomTarget: 4, boxBinderName: '' })
  const [busySpare, setBusySpare] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [selectedBinderId, setSelectedBinderId] = useState(null)
  const [selectedSection, setSelectedSection] = useState('grass')
  const [sections, setSections] = useState(SORT_SECTIONS)
  const [options, setOptions] = useState(null)
  const [savingOptions, setSavingOptions] = useState(false)
  const [orderedDrafts, setOrderedDrafts] = useState({})
  const [online, setOnline] = useState(() => (
    typeof navigator === 'undefined' ? true : navigator.onLine !== false
  ))
  const onlineRef = useRef(online)
  onlineRef.current = online
  const mountedRef = useRef(true)
  const serverRef = useRef(new Map())
  const pendingRef = useRef(new Map())
  const inflightRef = useRef(new Map())
  const timersRef = useRef(new Map())

  async function load(silent = false) {
    if (!silent) setLoading(true)
    setLoadFailed(false)
    try {
      const data = await getSortBinders()
      const list = Array.isArray(data?.binders) ? data.binders : []
      if (!mountedRef.current) return
      serverRef.current = new Map(list.map(binder => [binder.id, binder]))
      setBinders(list)
      const offered = Array.isArray(data?.sections) ? data.sections : SORT_SECTIONS
      setSections(offered)
      setSelectedSection(previous => (
        offered.includes(previous) ? previous : (offered[0] || SORT_SECTIONS[0])
      ))
      setOptions(data?.options && typeof data.options === 'object' ? data.options : null)
      setRoomInfo({
        room: data?.room && typeof data.room === 'object' ? data.room : {},
        spares: data?.spares && typeof data.spares === 'object' ? data.spares : {},
        roomTarget: Number(data?.roomTarget) || 4,
        boxBinderName: typeof data?.boxBinderName === 'string' ? data.boxBinderName : '',
      })
      setSelectedBinderId(previous => (
        previous != null && list.some(binder => binder.id === previous)
          ? previous
          : (list[0]?.id ?? null)
      ))
    } catch {
      if (mountedRef.current && !silent) setLoadFailed(true)
    } finally {
      if (mountedRef.current && !silent) setLoading(false)
    }
  }

  async function addSpare(section) {
    if (!onlineRef.current || busySpare || loading) return
    const spare = roomInfo.spares?.[section]
    if (!spare) return
    setBusySpare(section)
    try {
      await patchSortBinder(spare.binder_id, { pages: { [String(spare.page)]: section } })
      queryClient.invalidateQueries({ queryKey: ['sort-binders'] })
      await load(true)
    } catch {
      toast.error(tRef.current('sortCards.failed'))
      await load(true)
    } finally {
      setBusySpare(null)
    }
  }

  function scheduleFlush(binderId, delay = 400) {
    const timers = timersRef.current
    const existing = timers.get(binderId)
    if (existing) clearTimeout(existing)
    const handle = setTimeout(() => {
      timers.delete(binderId)
      void flushBinder(binderId)
    }, delay)
    timers.set(binderId, handle)
  }

  async function flushBinder(binderId) {
    if (!onlineRef.current || inflightRef.current.has(binderId)) return
    const entry = pendingRef.current.get(binderId)
    if (!entry) return
    pendingRef.current.delete(binderId)
    const server = serverRef.current.get(binderId)
    if (!server) return
    const payload = {}
    const pages = {}
    for (const [page, section] of entry.pages.entries()) {
      const serverPage = server.pages.find(item => item.page === page)
      if ((serverPage?.section ?? null) !== (section ?? null)) {
        pages[String(page)] = section
      }
    }
    if (Object.keys(pages).length) payload.pages = pages
    if (entry.protected !== undefined && Boolean(server.protected) !== Boolean(entry.protected)) {
      payload.protected = Boolean(entry.protected)
    }
    if (
      entry.ordered !== undefined
      && JSON.stringify(server.ordered ?? null) !== JSON.stringify(entry.ordered ?? null)
    ) {
      payload.ordered = entry.ordered
    }
    if (!Object.keys(payload).length) {
      if (mountedRef.current) {
        setBinders(previous => previous.map(binder => (
          binder.id === binderId ? applyPending(server, pendingRef.current.get(binderId)) : binder
        )))
      }
      return
    }
    let release = () => {}
    const gate = new Promise(resolve => { release = resolve })
    inflightRef.current.set(binderId, gate)
    try {
      const updated = await patchSortBinder(binderId, payload)
      queryClient.invalidateQueries({ queryKey: ['sort-binders'] })
      serverRef.current.set(binderId, updated)
      const remaining = pendingRef.current.get(binderId)
      if (mountedRef.current) {
        setBinders(previous => previous.map(binder => (
          binder.id === binderId ? applyPending(updated, remaining) : binder
        )))
      }
    } catch {
      pendingRef.current.delete(binderId)
      if (mountedRef.current) {
        setBinders(previous => previous.map(binder => (
          binder.id === binderId ? server : binder
        )))
        toast.error(tRef.current('sortCards.failed'))
      }
    } finally {
      inflightRef.current.delete(binderId)
      release()
      if (pendingRef.current.has(binderId)) scheduleFlush(binderId, 0)
    }
  }

  async function flushPendingMarks() {
    for (const handle of timersRef.current.values()) clearTimeout(handle)
    timersRef.current.clear()
    if (!onlineRef.current) return
    while (pendingRef.current.size > 0 || inflightRef.current.size > 0) {
      for (const binderId of Array.from(pendingRef.current.keys())) {
        if (!inflightRef.current.has(binderId)) void flushBinder(binderId)
      }
      if (inflightRef.current.size === 0) break
      await Promise.all(Array.from(inflightRef.current.values()))
    }
  }

  function mergeOptionPatch(current, patch) {
    const next = { ...(current || {}) }
    if (patch.character !== undefined) next.character = patch.character
    if (patch.regional !== undefined) next.regional = patch.regional
    if (patch.wholeFamilies !== undefined) next.wholeFamilies = patch.wholeFamilies
    if (patch.special && typeof patch.special === 'object') {
      next.special = { ...(current?.special || {}), ...patch.special }
    }
    return next
  }

  async function updateOption(patch) {
    if (!options || savingOptions || !onlineRef.current) return
    const previous = options
    setSavingOptions(true)
    setOptions(mergeOptionPatch(previous, patch))
    try {
      await flushPendingMarks()
      await patchSortOptions(patch)
      queryClient.invalidateQueries({ queryKey: ['sort-binders'] })
      await load(true)
    } catch {
      if (mountedRef.current) {
        setOptions(previous)
        toast.error(tRef.current('sortCards.failed'))
      }
    } finally {
      if (mountedRef.current) setSavingOptions(false)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const updateOnline = () => {
      const next = typeof navigator === 'undefined' ? true : navigator.onLine !== false
      onlineRef.current = next
      setOnline(next)
      if (next) {
        for (const binderId of Array.from(pendingRef.current.keys())) {
          void flushBinder(binderId)
        }
      }
    }
    const flushAll = () => {
      for (const binderId of Array.from(pendingRef.current.keys())) {
        void flushBinder(binderId)
      }
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushAll()
    }
    window.addEventListener('online', updateOnline)
    window.addEventListener('offline', updateOnline)
    window.addEventListener('pagehide', flushAll)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('online', updateOnline)
      window.removeEventListener('offline', updateOnline)
      window.removeEventListener('pagehide', flushAll)
      document.removeEventListener('visibilitychange', handleVisibility)
      for (const handle of timersRef.current.values()) clearTimeout(handle)
      timersRef.current.clear()
      for (const binderId of Array.from(pendingRef.current.keys())) {
        void flushBinder(binderId)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function updatePage(binderId, page, section) {
    if (!onlineRef.current) return
    const binder = binders.find(item => item.id === binderId)
    const pagesAfter = (binder?.pages || []).map(item => (
      item.page === page ? { ...item, section } : item
    ))
    const hasOrdered = pagesAfter.some(item => item.section === ORDERED_SECTION)
    setBinders(previous => previous.map(item => (
      item.id === binderId
        ? {
          ...item,
          pages: item.pages.map(pageItem => (
            pageItem.page === page ? { ...pageItem, section } : pageItem
          )),
          ...(hasOrdered ? {} : { ordered: null }),
        }
        : item
    )))
    const entry = pendingRef.current.get(binderId) || emptyEntry()
    entry.pages.set(page, section)
    if (!hasOrdered) {
      entry.ordered = null
      setOrderedDrafts(previous => {
        const next = { ...previous }
        delete next[binderId]
        return next
      })
    }
    pendingRef.current.set(binderId, entry)
    scheduleFlush(binderId)
  }

  function updateOrdered(binderId, patch) {
    if (!onlineRef.current) return
    const currentBinder = binders.find(item => item.id === binderId)
    const current = orderedDrafts[binderId] || orderedDraftFrom(currentBinder)
    const next = { ...current, ...patch }
    setOrderedDrafts(previous => ({ ...previous, [binderId]: next }))
    const range = normalizeOrderedRange(next.from, next.to)
    if (!range) return
    const ordered = {
      dex: range,
      label: String(next.label || '').trim().slice(0, ORDERED_LABEL_MAX),
    }
    setBinders(previous => previous.map(item => (
      item.id === binderId ? { ...item, ordered } : item
    )))
    const entry = pendingRef.current.get(binderId) || emptyEntry()
    entry.ordered = ordered
    pendingRef.current.set(binderId, entry)
    scheduleFlush(binderId)
  }

  function togglePage(binder, page) {
    if (!onlineRef.current) return
    const next = page.section === selectedSection ? null : selectedSection
    updatePage(binder.id, page.page, next)
  }

  function markAll(binder) {
    if (!onlineRef.current) return
    const unmarked = binder.pages.filter(page => !page.section)
    if (!unmarked.length) return
    setBinders(previous => previous.map(item => (
      item.id === binder.id
        ? {
          ...item,
          pages: item.pages.map(page => (
            page.section ? page : { ...page, section: selectedSection }
          )),
        }
        : item
    )))
    const entry = pendingRef.current.get(binder.id) || emptyEntry()
    for (const page of unmarked) entry.pages.set(page.page, selectedSection)
    pendingRef.current.set(binder.id, entry)
    scheduleFlush(binder.id)
  }

  function updateProtected(binderId, value) {
    if (!onlineRef.current) return
    setBinders(previous => previous.map(binder => (
      binder.id === binderId ? { ...binder, protected: value } : binder
    )))
    const entry = pendingRef.current.get(binderId) || emptyEntry()
    entry.protected = value
    pendingRef.current.set(binderId, entry)
    scheduleFlush(binderId)
  }

  const currentBinder = binders.find(binder => binder.id === selectedBinderId) || null
  const layout = currentBinder?.layout || null
  const roomCounts = roomInfo.room || {}
  const spares = roomInfo.spares || {}
  const roomTarget = Number(roomInfo.roomTarget) || 4
  const lowRooms = ROOM_SECTIONS
    .map(key => ({
      key,
      count: Number(roomCounts[key] || 0),
      spare: spares[key] || null,
    }))
    .filter(item => item.count < roomTarget)
  const hasAnySpare = ROOM_SECTIONS.some(key => Boolean(spares[key]))
  const hasOrderedSection = binders.some(binder => orderedPages(binder).length > 0)
  const wholeFamiliesOn = options?.wholeFamilies === true
  const boxName = roomInfo.boxBinderName || t('sortCards.start.boxHeading')
  const binderName = id => binders.find(binder => binder.id === id)?.name || t('sortCards.binder')

  return (
    <div className="space-y-5 pb-4">
      <header className="space-y-1">
        <h1 className="text-xl font-bold text-text-primary">{t('sortCards.title')}</h1>
        <p className="text-sm text-text-secondary">{t('sortCards.subtitle')}</p>
      </header>

      {!online && (
        <p role="status" className="rounded-xl border border-yellow/40 bg-yellow/10 px-3 py-2 text-xs text-text-secondary">
          {t('sortCards.offline')}
        </p>
      )}

      {loading ? (
        <div className="space-y-3">
          <div className="skeleton h-12 w-full rounded-xl" />
          <div className="skeleton h-64 w-full rounded-2xl" />
        </div>
      ) : loadFailed ? (
        <div role="alert" className="rounded-2xl border border-border bg-bg-card p-6 text-center space-y-3">
          <p className="text-sm text-text-secondary">{t('sortCards.loadFailed')}</p>
          <button type="button" onClick={() => void load()} className="btn-primary min-h-11">
            {t('sortCards.retry')}
          </button>
        </div>
      ) : binders.length === 0 ? (
        <div className="rounded-2xl border border-border bg-bg-card p-6 text-center space-y-1">
          <p className="text-sm font-semibold text-text-primary">{t('sortCards.noBinders')}</p>
          <p className="text-xs text-text-muted">{t('sortCards.noBindersHint')}</p>
        </div>
      ) : currentBinder && (
        <>
          <SortSectionOptions
            t={t}
            options={options}
            binders={binders}
            boxName={boxName}
            saving={savingOptions}
            disabled={!online}
            onChange={patch => void updateOption(patch)}
          />

          <div className="space-y-2">
            <p className="text-[11px] font-black uppercase tracking-[0.18em] text-text-muted">
              {t('sortCards.binder')}
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="group" aria-label={t('sortCards.binder')}>
              {binders.map(binder => (
                <button
                  key={binder.id}
                  type="button"
                  aria-pressed={binder.id === currentBinder.id}
                  onClick={() => setSelectedBinderId(binder.id)}
                  className={`flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                    binder.id === currentBinder.id
                      ? 'border-brand-red bg-brand-red/10 text-text-primary'
                      : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                  }`}
                >
                  <span
                    className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                    style={{ background: binder.color || '#EE1515' }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate">{binder.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-bg-card px-3 py-3">
            <div className="min-w-0">
              {layout ? (
                <p className="text-sm font-semibold text-text-primary">
                  {fill(t('sortCards.pagesSummary'), {
                    count: layout.page_count,
                    columns: layout.columns,
                    rows: layout.rows,
                  })}
                </p>
              ) : (
                <p className="text-sm font-semibold text-text-primary">{t('sortCards.pagesOff')}</p>
              )}
              <p className="text-xs text-text-muted">{t('sortCards.sizeHint')}</p>
            </div>
            {!layout && (
              <Link
                to={`/binders/${currentBinder.id}`}
                className="min-h-11 flex-shrink-0 inline-flex items-center rounded-lg px-2 text-xs font-semibold text-brand-red hover:opacity-80"
              >
                {t('sortCards.openBinderSettings')}
              </Link>
            )}
          </div>

          {layout && (
            <BinderPageMarker
              t={t}
              binder={currentBinder}
              sections={sections}
              selectedSection={selectedSection}
              onSelectSection={setSelectedSection}
              onTogglePage={page => togglePage(currentBinder, page)}
              onMarkAll={() => markAll(currentBinder)}
              disabled={!online}
            />
          )}

          {layout && orderedPages(currentBinder).length > 0 && (
            <OrderedSectionPanel
              t={t}
              value={orderedDrafts[currentBinder.id] || orderedDraftFrom(currentBinder)}
              onChange={patch => updateOrdered(currentBinder.id, patch)}
              disabled={!online}
            />
          )}

          {hasOrderedSection && options && (
            <button
              type="button"
              aria-pressed={wholeFamiliesOn}
              disabled={!online || savingOptions}
              onClick={() => void updateOption({ wholeFamilies: !wholeFamiliesOn })}
              className={`flex w-full items-center gap-3 rounded-2xl border px-4 py-3 text-left transition-colors disabled:opacity-50 ${
                wholeFamiliesOn
                  ? 'border-green bg-green/10'
                  : 'border-border bg-bg-card'
              }`}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-text-primary">
                  {t('sortCards.options.wholeFamilies')}
                </span>
                <span className="block text-xs text-text-secondary">
                  {t('sortCards.options.wholeFamiliesDesc')}
                </span>
              </span>
              <span
                className={`relative h-6 w-11 flex-shrink-0 rounded-full transition-colors ${
                  wholeFamiliesOn
                    ? 'bg-green'
                    : 'border border-border bg-bg-elevated'
                }`}
                aria-hidden="true"
              >
                <span
                  className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
                    wholeFamiliesOn ? 'translate-x-5' : ''
                  }`}
                />
              </span>
            </button>
          )}

          <section className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
            <div className="space-y-1">
              <h2 className="text-sm font-black uppercase tracking-[0.14em] text-text-primary">
                {t('sortCards.roomHeading')}
              </h2>
              <p className="text-xs text-text-secondary">
                {fill(t('sortCards.roomNote'), { count: roomTarget })}
              </p>
            </div>
            {lowRooms.length === 0 ? (
              <p className="text-xs text-text-muted">{t('sortCards.roomEnough')}</p>
            ) : (
              <div className="space-y-2">
                {lowRooms.map(item => (
                  <div
                    key={item.key}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                        style={{ background: SORT_SECTION_COLORS[item.key] }}
                        aria-hidden="true"
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-text-primary">
                          {sortSectionLabel(t, item.key)}
                        </span>
                        <span className="block text-xs text-text-muted">
                          {fill(t('sortCards.roomFor'), { count: item.count })}
                        </span>
                      </span>
                    </div>
                    {item.spare ? (
                      <button
                        type="button"
                        disabled={!online || Boolean(busySpare)}
                        onClick={() => void addSpare(item.key)}
                        className="btn-secondary min-h-11 flex-shrink-0 px-3 text-xs disabled:opacity-50"
                      >
                        {fill(t('sortCards.roomAddSpare'), {
                          binder: binderName(item.spare.binder_id),
                          page: item.spare.page,
                        })}
                      </button>
                    ) : (
                      <span className="text-xs text-text-muted">{t('sortCards.roomNoSpare')}</span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {lowRooms.length > 0 && !hasAnySpare && (
              <div className="space-y-2 border-t border-white/10 pt-3">
                <p className="text-xs text-yellow">
                  {fill(t('sortCards.roomNoSpares'), { box: boxName })}
                </p>
                <Link
                  to="/binders?new=1"
                  className="btn-secondary min-h-11 w-full justify-center text-xs"
                >
                  {t('sortCards.roomAddBinder')}
                </Link>
              </div>
            )}
          </section>

          <button
            type="button"
            aria-pressed={Boolean(currentBinder.protected)}
            disabled={!online}
            onClick={() => updateProtected(currentBinder.id, !currentBinder.protected)}
            className={`flex w-full items-center gap-3 rounded-2xl border px-4 py-3 text-left transition-colors disabled:opacity-50 ${
              currentBinder.protected
                ? 'border-green bg-green/10'
                : 'border-border bg-bg-card'
            }`}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-text-primary">
                {t('sortCards.protectedLabel')}
              </span>
              <span className="block text-xs text-text-secondary">
                {t('sortCards.protectedDesc')}
              </span>
            </span>
            <span
              className={`relative h-6 w-11 flex-shrink-0 rounded-full transition-colors ${
                currentBinder.protected
                  ? 'bg-green'
                  : 'border border-border bg-bg-elevated'
              }`}
              aria-hidden="true"
            >
              <span
                className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${
                  currentBinder.protected ? 'translate-x-5' : ''
                }`}
              />
            </span>
          </button>

          <p className="text-xs text-text-secondary">{t('sortCards.note')}</p>
        </>
      )}

      <Link
        to="/sort/organise"
        className="flex min-h-11 items-center justify-center rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-brand-red transition-colors hover:border-text-muted"
      >
        {t('sortCards.organise.sectionsLink')}
      </Link>
    </div>
  )
}
