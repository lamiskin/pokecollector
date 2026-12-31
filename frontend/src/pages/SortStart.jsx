import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ChevronRight, Loader2, Play, Sparkles } from 'lucide-react'
import toast from 'react-hot-toast'

import {
  getApiErrorMessage,
  getOrganise,
  getSortBinders,
  getSortJobs,
  getSortSetup,
  saveSortSetup,
} from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import { SCAN_CONDITIONS } from '../utils/scanDefaults'
import {
  SORT_FINISH_OPTIONS,
  SORT_ROOMS,
  normalizeSortSetup,
  sortSetupPayload,
  sortSetupReady,
} from '../utils/sortCards'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

const FINISH_KEYS = {
  '': 'sortCards.start.finishMixed',
  Normal: 'sortCards.start.finishNormal',
  'Reverse Holo': 'sortCards.start.finishReverse',
  Holo: 'sortCards.start.finishHolo',
  'First Edition': 'sortCards.start.finishFirstEdition',
}

const FINISH_NOTES = {
  '': 'sortCards.start.finishMixedNote',
  Normal: 'sortCards.start.finishNormalNote',
  'Reverse Holo': 'sortCards.start.finishReverseNote',
  Holo: 'sortCards.start.finishHoloNote',
  'First Edition': 'sortCards.start.finishFirstNote',
}

function finishLabel(t, value) {
  return t(FINISH_KEYS[value] || 'sortCards.start.finishMixed')
}

function eligibleBinder(binder) {
  const pages = Array.isArray(binder?.pages) ? binder.pages : []
  return !binder?.protected && pages.every(page => !page.section)
}

export default function SortStart() {
  const { t } = useSettings()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [values, setValues] = useState(() => normalizeSortSetup({}))
  const [formError, setFormError] = useState('')

  const setupQuery = useQuery({
    queryKey: ['sort-setup'],
    queryFn: getSortSetup,
    retry: false,
  })
  const bindersQuery = useQuery({
    queryKey: ['sort-binders'],
    queryFn: getSortBinders,
    retry: false,
  })
  const jobsQuery = useQuery({
    queryKey: ['sort-jobs'],
    queryFn: getSortJobs,
    retry: false,
  })
  const organiseQuery = useQuery({
    queryKey: ['sort-organise'],
    queryFn: getOrganise,
    retry: false,
  })

  useEffect(() => {
    if (setupQuery.data) setValues(normalizeSortSetup(setupQuery.data))
  }, [setupQuery.data])

  const binders = Array.isArray(bindersQuery.data?.binders) ? bindersQuery.data.binders : []
  const choicesForBinders = binders.filter(eligibleBinder)
  const jobs = Array.isArray(jobsQuery.data?.jobs) ? jobsQuery.data.jobs : []

  const set = (field, value) => {
    setFormError('')
    setValues(current => normalizeSortSetup({ ...current, [field]: value }))
  }

  const saveMutation = useMutation({
    mutationFn: () => saveSortSetup(sortSetupPayload(values)),
    onSuccess: saved => {
      queryClient.setQueryData(['sort-setup'], saved)
      navigate('/scan/live?sort=1')
    },
    onError: error => {
      const message = getApiErrorMessage(error, t('sortCards.start.failed'))
      setFormError(message)
      toast.error(message)
    },
  })

  const loading = setupQuery.isLoading || bindersQuery.isLoading
  const failed = setupQuery.isError || bindersQuery.isError
  const ready = sortSetupReady(values)
    && choicesForBinders.some(binder => binder.id === values.holdBinderId)
    && choicesForBinders.some(binder => binder.id === values.boxBinderId)

  const binderOptions = id => (
    <>
      <option value="">{t('sortCards.start.chooseBinder')}</option>
      {choicesForBinders.map(binder => (
        <option key={binder.id} value={String(binder.id)}>{binder.name}</option>
      ))}
    </>
  )

  return (
    <div className="mx-auto max-w-xl space-y-4 pb-6">
      <div className="flex items-center gap-2">
        <Link to="/binders" className="btn-ghost min-h-11 px-3">
          <ArrowLeft size={16} aria-hidden />
          {t('sortCards.start.back')}
        </Link>
      </div>

      <header className="space-y-1">
        <h1 className="text-xl font-bold text-text-primary">{t('sortCards.start.title')}</h1>
        <p className="text-sm text-text-secondary">{t('sortCards.start.subtitle')}</p>
      </header>

      <Link
        to="/sort/organise"
        className="flex min-h-16 items-center justify-between gap-3 rounded-2xl border border-border bg-bg-card p-4 transition-colors hover:border-text-muted"
      >
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-text-primary">
            {t(organiseQuery.data?.open
              ? 'sortCards.organise.continue'
              : 'sortCards.organise.startTitle')}
          </span>
          <span className="block text-xs text-text-secondary">
            {t('sortCards.organise.startSubtitle')}
          </span>
        </span>
        <ChevronRight size={18} className="flex-shrink-0 text-text-muted" aria-hidden />
      </Link>

      {loading ? (
        <div className="space-y-3" role="status" aria-label={t('sortCards.start.loading')}>
          <div className="skeleton h-28 w-full rounded-2xl" />
          <div className="skeleton h-28 w-full rounded-2xl" />
          <div className="skeleton h-44 w-full rounded-2xl" />
        </div>
      ) : failed ? (
        <div role="alert" className="rounded-2xl border border-border bg-bg-card p-6 text-center space-y-3">
          <p className="text-sm text-text-secondary">{t('sortCards.start.loadFailed')}</p>
          <button
            type="button"
            onClick={() => { void setupQuery.refetch(); void bindersQuery.refetch() }}
            className="btn-primary min-h-11"
          >
            {t('sortCards.start.retry')}
          </button>
        </div>
      ) : (
        <>
          {choicesForBinders.length < 2 && (
            <div role="status" className="rounded-2xl border border-yellow/40 bg-yellow/10 p-4 space-y-1">
              <p className="text-sm font-semibold text-text-primary">{t('sortCards.start.noBinders')}</p>
              <p className="text-xs text-text-secondary">{t('sortCards.start.noBindersHint')}</p>
            </div>
          )}

          <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
            <h2 className="text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('sortCards.start.finishHeading')}
            </h2>
            <div
              className="grid grid-cols-2 gap-2 sm:grid-cols-4"
              role="group"
              aria-label={t('sortCards.start.finishLabel')}
            >
              {SORT_FINISH_OPTIONS.map(option => (
                <button
                  key={option || 'mixed'}
                  type="button"
                  aria-pressed={values.variant === option}
                  onClick={() => set('variant', option)}
                  className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold transition-colors ${
                    values.variant === option
                      ? 'border-brand-red bg-brand-red/10 text-text-primary'
                      : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                  }`}
                >
                  {finishLabel(t, option)}
                </button>
              ))}
            </div>
            <p className="text-xs text-text-secondary">
              {t(FINISH_NOTES[values.variant] || FINISH_NOTES[''])}
            </p>
          </section>

          <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
            <h2 className="text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('sortCards.start.roomHeading')}
            </h2>
            <p className="text-xs text-text-secondary">{t('sortCards.start.roomNote')}</p>
            <div
              className="grid grid-cols-3 gap-2"
              role="group"
              aria-label={t('sortCards.start.roomLabel')}
            >
              {SORT_ROOMS.map(room => (
                <button
                  key={room}
                  type="button"
                  aria-pressed={values.room === room}
                  onClick={() => set('room', room)}
                  className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold transition-colors ${
                    values.room === room
                      ? 'border-brand-red bg-brand-red/10 text-text-primary'
                      : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                  }`}
                >
                  {fill(t('sortCards.start.roomOption'), { count: room })}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
            <h2 className="text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('sortCards.start.conditionHeading')}
            </h2>
            <div
              className="grid grid-cols-5 gap-1.5"
              role="group"
              aria-label={t('sortCards.start.conditionLabel')}
            >
              {SCAN_CONDITIONS.map(condition => (
                <button
                  key={condition}
                  type="button"
                  aria-pressed={values.condition === condition}
                  onClick={() => set('condition', condition)}
                  className={`min-h-11 rounded-xl border px-1 text-xs font-bold transition-colors ${
                    values.condition === condition
                      ? 'border-brand-red bg-brand-red/10 text-text-primary'
                      : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                  }`}
                >
                  {condition}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
            <div className="space-y-2">
              <label htmlFor="sort-hold-binder" className="block text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('sortCards.start.holdHeading')}
              </label>
              <select
                id="sort-hold-binder"
                className="select min-h-11 w-full"
                value={values.holdBinderId ? String(values.holdBinderId) : ''}
                onChange={event => set('holdBinderId', event.target.value)}
              >
                {binderOptions(values.holdBinderId)}
              </select>
              <p className="text-xs text-text-muted">{t('sortCards.start.holdNote')}</p>
            </div>

            <div className="space-y-2 border-t border-white/10 pt-3">
              <label htmlFor="sort-box-binder" className="block text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('sortCards.start.boxHeading')}
              </label>
              <select
                id="sort-box-binder"
                className="select min-h-11 w-full"
                value={values.boxBinderId ? String(values.boxBinderId) : ''}
                onChange={event => set('boxBinderId', event.target.value)}
              >
                {binderOptions(values.boxBinderId)}
              </select>
              <p className="text-xs text-text-muted">{t('sortCards.start.boxNote')}</p>
            </div>
          </section>

          <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-text-primary">{t('sortCards.start.keepHeading')}</h2>
                <p className="text-xs text-text-secondary">{t('sortCards.start.keepNote')}</p>
              </div>
              <Link to="/sort/sections" className="btn-secondary min-h-11 flex-shrink-0 px-3 text-xs">
                <Sparkles size={15} aria-hidden />
                {t('sortCards.start.sectionsLink')}
              </Link>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-white/10 pt-3">
              <span className="text-xs text-text-secondary">
                {t('sortCards.start.finishRow')}
              </span>
              <span className="text-xs font-semibold text-text-primary">
                {finishLabel(t, values.variant)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-text-secondary">{t('sortCards.start.conditionHeading')}</span>
              <span className="text-xs font-semibold text-text-primary">{values.condition}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-text-secondary">{t('sortCards.start.roomRow')}</span>
              <span className="text-xs font-semibold text-text-primary">
                {fill(t('sortCards.start.roomOption'), { count: values.room })}
              </span>
            </div>
          </section>

          {formError && (
            <p role="alert" className="rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-sm text-brand-red-light">
              {formError}
            </p>
          )}

          <button
            type="button"
            disabled={!ready || saveMutation.isPending}
            onClick={() => {
              if (!sortSetupReady(values)) {
                setFormError(t('sortCards.start.invalidBinder'))
                return
              }
              saveMutation.mutate()
            }}
            className="btn-primary min-h-12 w-full justify-center text-base"
          >
            {saveMutation.isPending ? (
              <Loader2 size={18} className="animate-spin" aria-hidden />
            ) : (
              <Play size={18} aria-hidden />
            )}
            {saveMutation.isPending ? t('sortCards.start.saving') : t('sortCards.start.start')}
          </button>
          {!ready && choicesForBinders.length >= 2 && (
            <p className="text-center text-xs text-text-muted">{t('sortCards.start.invalidBinder')}</p>
          )}

          <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
            <div>
              <h2 className="text-sm font-semibold text-text-primary">{t('sortCards.start.jobsHeading')}</h2>
              <p className="text-xs text-text-secondary">{t('sortCards.start.jobsHint')}</p>
            </div>
            {jobsQuery.isLoading ? (
              <div className="skeleton h-14 w-full rounded-xl" />
            ) : jobs.length === 0 ? (
              <p className="text-xs text-text-muted">{t('sortCards.start.jobsEmpty')}</p>
            ) : (
              <ul className="space-y-2">
                {jobs.map(job => (
                  <li key={job.id}>
                    <button
                      type="button"
                      onClick={() => navigate(`/sort/${job.id}`)}
                      className="flex min-h-14 w-full items-center justify-between gap-3 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-left hover:border-text-muted"
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-text-primary">
                          {fill(t(job.total === 1 ? 'sortCards.start.jobMetaOne' : 'sortCards.start.jobMeta'), { count: job.total })}
                        </span>
                        <span className="block text-xs text-text-secondary">
                          {fill(t('sortCards.start.jobUnresolved'), { count: job.unresolved })}
                        </span>
                      </span>
                      <span className="flex-shrink-0 text-xs font-semibold text-brand-red">
                        {job.sort_status === 'open'
                          ? t('sortCards.start.jobOpen')
                          : job.sort_status === 'stopped'
                            ? t('sortCards.start.jobRestart')
                            : t('sortCards.start.jobStart')}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  )
}
