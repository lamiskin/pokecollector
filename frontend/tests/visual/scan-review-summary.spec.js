import { expect, test } from '@playwright/test'

// Reviewed scan summary: totals, duplicates by card, and the flags grouped by
// reason. All data is synthetic, and every item is already resolved, so the
// page shows the permanent record rather than the live review groups.

const user = { id: 1, username: 'demo', role: 'admin', is_active: true, must_change_password: false }

const outcome = (result, group, extra = {}) => ({
  result,
  group,
  cardId: '30th-099_en',
  name: 'Hydreigon',
  set: '30th Celebration',
  number: '099',
  quantity: result === 'added' ? 1 : 0,
  condition: 'NM',
  variant: 'Holo',
  duplicateOf: null,
  ownedBefore: null,
  ...extra,
})

const items = [
  {
    id: 11, position: 0, status: 'done', resolved: true, matches: [],
    reviewOutcome: outcome('added', 'autoApproved'),
  },
  {
    id: 12, position: 1, status: 'done', resolved: true, matches: [],
    reviewOutcome: outcome('dismissed', 'setAside', { duplicateOf: 'queue' }),
  },
  {
    id: 13, position: 2, status: 'done', resolved: true, matches: [],
    reviewOutcome: outcome('dismissed', 'owned', {
      cardId: '30th-103_en', name: 'Dialga', number: '103', ownedBefore: true,
    }),
  },
  {
    id: 14, position: 3, status: 'done', resolved: true, matches: [],
    reviewOutcome: outcome('added', 'needsReview', {
      cardId: '30th-081_en', name: 'Gimmighoul', number: '081',
    }),
  },
]

const job = {
  id: 7, status: 'done', total: 4, processed: 4, pending: 0, processing: 0,
  retrying: 0, done: 4, failed: 0, active: 0, attention: 0, failed_attention: 0,
  unresolved: 0, created_at: '2026-12-28T09:37:27', finished_at: '2026-12-28T09:48:13',
  expires_at: '2027-01-11T09:37:27', reviewed_at: '2026-12-28T09:48:13',
  error_message: null, binder: null, items,
}

async function mockApi(page) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-scan-summary-test')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, user)
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const fulfill = json => route.fulfill({ json })
    if (path === '/api/auth/mode') return fulfill({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return fulfill(user)
    if (path === '/api/settings/') return fulfill({ language: 'en', currency: 'EUR', offline_collection_enabled: 'false' })
    if (path === '/api/settings/scanner') return fulfill({ providers: [], status: 'not_configured' })
    if (path === '/api/settings/tcgdex-filter-languages') return fulfill({ languages: [{ code: 'en', name: 'English' }] })
    if (path === '/api/binders/') return fulfill([])
    if (path === '/api/cards/recognize/jobs') {
      const reviewed = new URL(request.url()).searchParams.get('reviewed') === 'true'
      return fulfill({ jobs: reviewed ? [{ ...job, items: undefined }] : [] })
    }
    if (path === '/api/cards/recognize/jobs/7') return fulfill(job)
    return fulfill({})
  })
}

test('a reviewed scan keeps its summary, duplicates and reasons', async ({ page }, testInfo) => {
  await mockApi(page)
  await page.goto('/scans/7', { waitUntil: 'domcontentloaded' })

  const summary = page.getByRole('region', { name: 'Scan summary' })
  await expect(summary).toBeVisible()
  await expect(summary.getByText('4 cards scanned')).toBeVisible()
  await expect(summary.getByText('Duplicate cards (1)')).toBeVisible()
  await expect(summary.getByText('Hydreigon #099').first()).toBeVisible()
  await expect(summary.getByText('×2')).toBeVisible()
  await expect(summary.getByText('Already in your collection (1)')).toBeVisible()
  await expect(summary.getByText('Set aside (1)')).toBeVisible()
  await expect(summary.getByText('Dialga #103').first()).toBeVisible()
  // The reason survives the review: the second Hydreigon stays a duplicate of
  // the queue even though both are resolved now.
  await expect(summary.getByText('duplicate').first()).toBeVisible()
  await expect(summary.getByText('Auto-approved (1)')).toBeVisible()
  await expect(summary.getByText('Needed review (1)')).toBeVisible()

  await summary.scrollIntoViewIfNeeded()
  await summary.screenshot({ path: testInfo.outputPath('reviewed-scan-summary.png'), animations: 'disabled' })
})

test('the scans inbox lists reviewed scans separately', async ({ page }) => {
  await mockApi(page)
  await page.goto('/scans', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Reviewed scans (1)' })).toBeVisible()
  await expect(page.getByText('No scans need your attention.')).toBeVisible()
  await page.getByRole('button', { name: /4 cards · reviewed/ }).click()
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible()
})
