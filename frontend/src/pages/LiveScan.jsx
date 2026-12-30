import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'

import { getBinders, getSortSetup, saveLiveScanSetup } from '../api/client'
import LiveScanSetup from '../components/LiveScanSetup'
import { useSettings } from '../contexts/SettingsContext'
import { useLiveScanStatus } from '../hooks/useLiveScanStatus'
import { LIVE_SCAN_SETUP_QUERY_KEY, useLiveScanSetup } from '../hooks/useLiveScanSetup'
import {
  identityAllowedFor,
  initialSheetValues,
  readLiveScanSetup,
  scanDefaultsForSession,
  writeLiveScanSetup,
} from '../utils/liveScanSetup'
import { ownedCueEnabled } from '../utils/ownedCue'
import { setAsideEnabled } from '../utils/setAside'
import { SCAN_CONDITIONS, readScanDefaults, writeScanDefaults } from '../utils/scanDefaults'
import { CARD_VARIANTS } from '../utils/cardVariants'
import { buildSortLiveSession, normalizeSortSetup, sortSetupReady } from '../utils/sortCards'

// The capture page itself, in its live mode: one capture implementation for the
// lab and for Live scan (docs/FORK_LIVE_CAPTURE_PLAN.md, phase 1).
const LiveScanCapture = lazy(() => import('./LiveScanCapture'))

const Spinner = () => (
  <p className="flex items-center gap-2 px-4 py-6 text-sm text-text-secondary">
    <Loader2 size={16} className="animate-spin" aria-hidden />
  </p>
)

export default function LiveScan() {
  const { t, settings, loaded: settingsLoaded } = useSettings()
  const status = useLiveScanStatus()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const sortRequested = searchParams.get('sort') === '1'
  const sortModePending = sortRequested && !settingsLoaded
  const sortMode = sortRequested && !sortModePending && settings.sort_cards_enabled === 'true'
  // Sort mode must never touch Live scan's saved setup or review defaults.
  const liveSetupEnabled = status.available && !(sortRequested && (sortModePending || sortMode))
  // The remembered answers, from the server so every device starts from the same.
  const remembered = useLiveScanSetup(liveSetupEnabled)
  const sortSetupQuery = useQuery({
    queryKey: ['sort-setup'],
    queryFn: getSortSetup,
    enabled: sortMode,
    retry: false,
  })
  const { data: binderData, isLoading: bindersLoading } = useQuery({
    queryKey: ['binders'],
    queryFn: () => getBinders().then(r => r.data),
  })
  const binders = Array.isArray(binderData) ? binderData : []
  const [liveSession, setLiveSession] = useState(null)
  const [sortSession, setSortSession] = useState(null)
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    if (!sortMode || !sortSetupQuery.data) return
    setSortSession(current => current || buildSortLiveSession(
      normalizeSortSetup(sortSetupQuery.data),
      { lang: readLiveScanSetup().lang },
    ))
  }, [sortMode, sortSetupQuery.data])

  const initial = useMemo(() => (
    liveSession
      ? { binderId: liveSession.binderId, lang: liveSession.lang, condition: liveSession.condition, variant: liveSession.variant, owned: liveSession.owned, setAside: liveSession.setAside, duplicates: liveSession.duplicates, setHint: liveSession.setHint, setHintName: liveSession.setHintName }
      : initialSheetValues({
        setup: remembered.setup || readLiveScanSetup(),
        scanDefaults: readScanDefaults(),
        binderIds: bindersLoading ? null : binders.map(binder => binder.id),
      })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [liveSession, bindersLoading, binderData, remembered.setup])

  // The header's finish and condition pickers: changed mid-sitting, they
  // apply to the cards captured from now on (each capture records its own).
  const changeQuick = patch => {
    if (sortMode) {
      setSortSession(current => ({ ...(current || {}), ...patch }))
      return
    }
    const next = { ...liveSession, ...patch }
    writeScanDefaults(scanDefaultsForSession(readScanDefaults(), next))
    setLiveSession(next)
  }

  const apply = values => {
    const saved = writeLiveScanSetup({ binderId: values.binderId, lang: values.lang, owned: values.owned, setAside: values.setAside, duplicates: values.duplicates })
    // Kept per user, so review on another device applies the same rules.
    queryClient.setQueryData(LIVE_SCAN_SETUP_QUERY_KEY, saved)
    saveLiveScanSetup(saved).catch(() => {
      // Offline: this browser keeps the answers; the next Start saves them.
    })
    // The finish and condition become the review page's defaults for this
    // session's cards; "mixed" leaves them to review.
    writeScanDefaults(scanDefaultsForSession(readScanDefaults(), values))
    setLiveSession({ ...values, owned: saved.owned, setAside: saved.setAside, duplicates: saved.duplicates })
    setEditing(false)
  }

  if (sortModePending) return <Spinner />
  if (status.loading || bindersLoading || remembered.loading) return <Spinner />
  if (sortMode && sortSetupQuery.isLoading) return <Spinner />
  if (!status.available) {
    return (
      <div className="mx-auto max-w-xl space-y-3 px-4 py-6">
        <h1 className="text-xl font-semibold text-text-primary">{t('liveScan.title')}</h1>
        <p className="text-sm text-text-secondary">{t('liveScan.unavailable')}</p>
        <Link className="btn-ghost inline-flex" to="/search">{t('common.back')}</Link>
      </div>
    )
  }
  if (sortMode && (sortSetupQuery.isError || !sortSetupReady(sortSetupQuery.data))) {
    return (
      <div className="mx-auto max-w-xl space-y-3 px-4 py-6">
        <h1 className="text-xl font-semibold text-text-primary">{t('sortCards.start.title')}</h1>
        <p className="text-sm text-text-secondary">{t('sortCards.guide.setupNeeded')}</p>
        <Link className="btn-primary inline-flex min-h-11" to="/sort">
          {t('sortCards.guide.backToSort')}
        </Link>
      </div>
    )
  }

  const session = sortMode ? sortSession : liveSession
  if (sortMode && !session) return <Spinner />
  const binder = session
    ? binders.find(entry => String(entry.id) === session.binderId) || null
    : null
  const summary = session ? [
    binder ? t('liveScan.into').replace('{name}', binder.name) : t('liveScan.collectionOnly'),
    ...(session.setHint ? [t('liveScan.setHintChip').replace('{name}', session.setHintName || session.setHint)] : []),
    { en: t('liveScan.languageEnglish'), ja: t('liveScan.languageJapanese') }[session.lang] || t('liveScan.languageMixed'),
    ...(ownedCueEnabled(session.owned) ? [t('liveScan.ownedChip')] : []),
    ...(setAsideEnabled(session.setAside) ? [t('liveScan.setAsideChip')] : []),
  ] : []

  return (
    <>
      {!sortMode && (!liveSession || editing) ? (
        <div className="mx-auto max-w-xl px-4 pt-6">
          <LiveScanSetup
            key={editing ? 'edit' : 'start'}
            binders={binders}
            initial={initial}
            editing={Boolean(liveSession)}
            onSubmit={apply}
            onCancel={liveSession ? () => setEditing(false) : null}
            identityLanguages={status.identityLanguages}
          />
        </div>
      ) : null}
      {session ? (
        <Suspense fallback={<Spinner />}>
          <LiveScanCapture
            liveSession={{
              binderId: binder
                ? binder.id
                : (sortMode && sortSetupQuery.data?.holdBinderId != null
                  ? Number(sortSetupQuery.data.holdBinderId)
                  : null),
              summary,
              controls: (
                <>
                  <select
                    aria-label={t('liveScan.finish')}
                    value={session.variant || ''}
                    onChange={event => changeQuick({ variant: event.target.value })}
                    className="h-7 rounded-full border border-white/10 bg-white/[0.06] px-2 text-[11px] font-semibold text-text-secondary"
                  >
                    <option value="">{t('liveScan.mixedFinish')}</option>
                    {CARD_VARIANTS.map(variant => <option key={variant} value={variant}>{variant}</option>)}
                  </select>
                  <select
                    aria-label={t('liveScan.condition')}
                    value={session.condition || ''}
                    onChange={event => changeQuick({ condition: event.target.value })}
                    className="h-7 rounded-full border border-white/10 bg-white/[0.06] px-2 text-[11px] font-semibold text-text-secondary"
                  >
                    <option value="">{t('liveScan.mixedCondition')}</option>
                    {SCAN_CONDITIONS.map(condition => <option key={condition} value={condition}>{condition}</option>)}
                  </select>
                </>
              ),
              identityAllowed: identityAllowedFor(session.lang, status.identityLanguages),
              lang: session.lang,
              finish: session.variant || null,
              condition: session.condition || null,
              setHint: session.setHint || null,
              // The owned cue needs a live name, so it follows identity.
              owned: ownedCueEnabled(session.owned) ? session.owned : null,
              // Set-aside rules: judged on the same live name, with their own facts request.
              setAside: setAsideEnabled(session.setAside) ? session.setAside : null,
              duplicates: session.duplicates,
              finishBase: sortMode ? '/sort' : '/scans',
              onChange: sortMode ? () => navigate('/sort') : () => setEditing(true),
            }}
          />
        </Suspense>
      ) : null}
    </>
  )
}
