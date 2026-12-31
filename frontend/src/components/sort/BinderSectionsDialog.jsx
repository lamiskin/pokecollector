import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Modal from '../ui/Modal'
import BinderPageMarker from './BinderPageMarker'
import { getApiErrorMessage, getSortBinders, patchSortBinder } from '../../api/client'
import { SORT_SECTIONS, pageSectionMap } from '../../utils/sortSections'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

export default function BinderSectionsDialog({ t, binder, startPage = 1, onClose }) {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState(() => ({
    ...binder,
    pages: (Array.isArray(binder.pages) ? binder.pages : []).map(page => ({ ...page })),
  }))
  const sortBindersQuery = useQuery({
    queryKey: ['sort-binders'],
    queryFn: getSortBinders,
    enabled: false,
  })
  const cachedSections = sortBindersQuery.data?.sections
  const sections = Array.isArray(cachedSections) ? cachedSections : SORT_SECTIONS
  const [selectedSection, setSelectedSection] = useState(() => (
    pageSectionMap(binder).get(Number(startPage)) || sections[0]
  ))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [online, setOnline] = useState(() => (
    typeof navigator === 'undefined' ? true : navigator.onLine !== false
  ))

  useEffect(() => {
    if (!sections.includes(selectedSection)) {
      setSelectedSection(sections[0] || SORT_SECTIONS[0])
    }
  }, [sections, selectedSection])

  useEffect(() => {
    const updateOnline = () => {
      setOnline(typeof navigator === 'undefined' ? true : navigator.onLine !== false)
    }
    window.addEventListener('online', updateOnline)
    window.addEventListener('offline', updateOnline)
    return () => {
      window.removeEventListener('online', updateOnline)
      window.removeEventListener('offline', updateOnline)
    }
  }, [])

  function selectSection(key) {
    if (saving) return
    setSelectedSection(key)
    setError('')
  }

  function togglePage(page) {
    if (saving) return
    setError('')
    setDraft(previous => ({
      ...previous,
      pages: previous.pages.map(item => (
        item.page === page.page
          ? { ...item, section: item.section === selectedSection ? null : selectedSection }
          : item
      )),
    }))
  }

  function markAll() {
    if (saving) return
    setError('')
    setDraft(previous => ({
      ...previous,
      pages: previous.pages.map(page => (
        page.section ? page : { ...page, section: selectedSection }
      )),
    }))
  }

  function pageChanges() {
    const serverMap = pageSectionMap(binder)
    const changes = {}
    for (const page of draft.pages) {
      const before = serverMap.get(Number(page.page)) ?? null
      const after = page.section ?? null
      if (before !== after) changes[String(page.page)] = after
    }
    return changes
  }

  async function save() {
    if (saving || !online) return
    const changes = pageChanges()
    if (!Object.keys(changes).length) {
      onClose()
      return
    }
    setSaving(true)
    setError('')
    try {
      const updated = await patchSortBinder(binder.id, { pages: changes })
      queryClient.setQueryData(['sort-binders'], previous => (
        previous && Array.isArray(previous.binders)
          ? {
            ...previous,
            binders: previous.binders.map(item => (
              item.id === updated.id ? updated : item
            )),
          }
          : previous
      ))
      queryClient.invalidateQueries({ queryKey: ['sort-binders'] })
      onClose()
    } catch (failure) {
      setError(getApiErrorMessage(failure, t('sortCards.failed')))
      setSaving(false)
    }
  }

  return (
    <Modal
      isOpen
      onClose={saving ? undefined : onClose}
      title={fill(t('sortCards.binderPages.title'), { binder: binder.name || t('sortCards.binder') })}
      size="lg"
    >
      <form
        className="space-y-4 p-4 sm:p-5"
        onSubmit={event => {
          event.preventDefault()
          void save()
        }}
      >
        <BinderPageMarker
          t={t}
          binder={draft}
          sections={sections}
          selectedSection={selectedSection}
          onSelectSection={selectSection}
          onTogglePage={togglePage}
          onMarkAll={markAll}
          disabled={saving}
        />
        <p className="text-xs text-text-secondary">{t('sortCards.note')}</p>
        <Link
          to="/sort/sections"
          className="inline-flex min-h-11 items-center text-xs font-semibold text-brand-red underline underline-offset-4"
        >
          {t('sortCards.binderPages.overview')}
        </Link>
        {!online && (
          <p
            role="status"
            className="rounded-xl border border-yellow/40 bg-yellow/10 px-3 py-2 text-xs text-text-secondary"
          >
            {t('sortCards.offline')}
          </p>
        )}
        {error && <p role="alert" className="text-sm text-brand-red">{error}</p>}
        <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-bg-card px-4 py-4 sm:-mx-5 sm:px-5">
          <button
            type="button"
            className="btn-ghost min-h-11"
            disabled={saving}
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            className="btn-primary min-h-11"
            disabled={saving || !online}
          >
            {saving ? t('sortCards.binderPages.saving') : t('sortCards.binderPages.save')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
