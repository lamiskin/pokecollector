import { lazy, Suspense, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'

import { getBinders, saveLiveScanSetup } from '../api/client'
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

// The capture page itself, in its live mode: one capture implementation for the
// lab and for Live scan (docs/FORK_LIVE_CAPTURE_PLAN.md, phase 1).
const LiveScanCapture = lazy(() => import('./LiveScanCapture'))

const Spinner = () => (
  <p className="flex items-center gap-2 px-4 py-6 text-sm text-text-secondary">
    <Loader2 size={16} className="animate-spin" aria-hidden />
  </p>
)

export default function LiveScan() {
  const { t } = useSettings()
  const status = useLiveScanStatus()
  const queryClient = useQueryClient()
  // The remembered answers, from the server so every device starts from the same.
  const remembered = useLiveScanSetup(status.available)
  const { data: binderData, isLoading: bindersLoading } = useQuery({
    queryKey: ['binders'],
    queryFn: () => getBinders().then(r => r.data),
  })
  const binders = Array.isArray(binderData) ? binderData : []
  const [session, setSession] = useState(null)
  const [editing, setEditing] = useState(false)

  const initial = useMemo(() => (
    session
      ? { binderId: session.binderId, lang: session.lang, condition: session.condition, variant: session.variant, owned: session.owned, setAside: session.setAside, duplicates: session.duplicates, setHint: session.setHint, setHintName: session.setHintName }
      : initialSheetValues({
        setup: remembered.setup || readLiveScanSetup(),
        scanDefaults: readScanDefaults(),
        binderIds: bindersLoading ? null : binders.map(binder => binder.id),
      })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [session, bindersLoading, binderData, remembered.setup])

  // The header's finish and condition pickers: changed mid-sitting, they
  // apply to the cards captured from now on (each capture records its own).
  const changeQuick = patch => {
    const next = { ...session, ...patch }
    writeScanDefaults(scanDefaultsForSession(readScanDefaults(), next))
    setSession(next)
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
    setSession({ ...values, owned: saved.owned, setAside: saved.setAside, duplicates: saved.duplicates })
    setEditing(false)
  }

  if (status.loading || bindersLoading || remembered.loading) return <Spinner />
  if (!status.available) {
    return (
      <div className="mx-auto max-w-xl space-y-3 px-4 py-6">
        <h1 className="text-xl font-semibold text-text-primary">{t('liveScan.title')}</h1>
        <p className="text-sm text-text-secondary">{t('liveScan.unavailable')}</p>
        <Link className="btn-ghost inline-flex" to="/search">{t('common.back')}</Link>
      </div>
    )
  }

  const binder = session ? binders.find(entry => String(entry.id) === session.binderId) || null : null
  const summary = session ? [
    binder ? t('liveScan.into').replace('{name}', binder.name) : t('liveScan.collectionOnly'),
    ...(session.setHint ? [t('liveScan.setHintChip').replace('{name}', session.setHintName || session.setHint)] : []),
    { en: t('liveScan.languageEnglish'), ja: t('liveScan.languageJapanese') }[session.lang] || t('liveScan.languageMixed'),
    ...(ownedCueEnabled(session.owned) ? [t('liveScan.ownedChip')] : []),
    ...(setAsideEnabled(session.setAside) ? [t('liveScan.setAsideChip')] : []),
  ] : []

  return (
    <>
      {!session || editing ? (
        <div className="mx-auto max-w-xl px-4 pt-6">
          <LiveScanSetup
            key={editing ? 'edit' : 'start'}
            binders={binders}
            initial={initial}
            editing={Boolean(session)}
            onSubmit={apply}
            onCancel={session ? () => setEditing(false) : null}
            identityLanguages={status.identityLanguages}
          />
        </div>
      ) : null}
      {session ? (
        <Suspense fallback={<Spinner />}>
          <LiveScanCapture
            liveSession={{
              binderId: binder ? binder.id : null,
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
              onChange: () => setEditing(true),
            }}
          />
        </Suspense>
      ) : null}
    </>
  )
}
