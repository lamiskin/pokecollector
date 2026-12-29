import { expect, test } from '@playwright/test'
import { expandSummaryGroups } from './fixtures/phoneReview.js'

// Reviewed scan summary: the outcome ledger, duplicates with each copy side
// by side, and every capture once under its reason. All data is synthetic,
// and every item is already resolved, so the page shows the permanent record
// rather than the live review groups.

const user = { id: 1, username: 'demo', role: 'admin', is_active: true, must_change_password: false }

const artwork = id => `https://artwork.example.test/${id}.webp`

// Synthetic card art so the summary screenshot shows distinct thumbnails.
const artworkSvg = id => {
  const colors = {
    '30th-099_en': ['#33246e', '#7dd3fc'],
    '30th-103_en': ['#123a54', '#fbbf24'],
    '30th-081_en': ['#4a1d3d', '#f9a8d4'],
    'alt-001_en': ['#324033', '#a3e635'],
  }
  const [base, accent] = colors[id] || ['#334155', '#94a3b8']
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="140" viewBox="0 0 100 140"><rect width="100" height="140" fill="${base}"/><rect x="10" y="10" width="80" height="120" rx="8" fill="${accent}" opacity="0.35"/><circle cx="50" cy="62" r="24" fill="${accent}" opacity="0.8"/><rect x="22" y="104" width="56" height="8" rx="4" fill="#ffffff" opacity="0.75"/></svg>`
}

const match = (id, name, number) => ({
  id,
  name,
  set: '30th Celebration',
  number,
  image: artwork(id),
})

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
    id: 11, position: 0, status: 'done', resolved: true,
    matches: [match('30th-099_en', 'Hydreigon', '099')],
    reviewOutcome: outcome('added', 'autoApproved'),
  },
  {
    id: 12, position: 1, status: 'done', resolved: true,
    matches: [match('30th-099_en', 'Hydreigon', '099')],
    reviewOutcome: outcome('dismissed', 'setAside', { duplicateOf: 'queue' }),
  },
  {
    id: 13, position: 2, status: 'done', resolved: true,
    matches: [match('30th-103_en', 'Dialga', '103')],
    reviewOutcome: outcome('dismissed', 'owned', {
      cardId: '30th-103_en', name: 'Dialga', number: '103', ownedBefore: true,
    }),
  },
  {
    id: 14, position: 3, status: 'done', resolved: true,
    // The confirmed card is second here: its own artwork wins over the first candidate.
    matches: [
      match('alt-001_en', 'Other Candidate', '001'),
      match('30th-081_en', 'Gimmighoul', '081'),
    ],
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

async function mockApi(page, jobData = job) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-scan-summary-test')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, user)
  await page.route('https://artwork.example.test/**', route => {
    const id = new URL(route.request().url()).pathname.replace(/^\//, '').replace(/\.webp$/, '')
    return route.fulfill({ body: artworkSvg(id), contentType: 'image/svg+xml' })
  })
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
      return fulfill({ jobs: reviewed ? [{ ...jobData, items: undefined }] : [] })
    }
    if (path === '/api/cards/recognize/jobs/7') return fulfill(jobData)
    return fulfill({})
  })
}

test('a reviewed scan keeps its summary, duplicates and reasons', async ({ page }, testInfo) => {
  await mockApi(page)
  await page.goto('/scans/7', { waitUntil: 'domcontentloaded' })

  const summary = page.getByRole('region', { name: 'Scan summary' })
  await expect(summary).toBeVisible({ timeout: 15_000 })
  await expect(summary.getByText('Batch receipt')).toBeVisible()
  await expect(summary.getByText('4 captures scanned')).toBeVisible()
  await expect(summary.getByText(/^Reviewed /)).toBeVisible()

  // The outcome ledger always shows all three outcomes, even zero.
  const outcome = summary.getByRole('region', { name: 'Batch outcome' })
  await expect(outcome.getByText('Added', { exact: true })).toBeVisible()
  await expect(outcome.getByText('Not added', { exact: true })).toBeVisible()
  await expect(outcome.getByText('Still to review', { exact: true })).toBeVisible()
  await expect(outcome.getByText('nothing waiting')).toBeVisible()
  // Every reason group has a tally, including the dashed zero pill.
  for (const label of ['Auto-approved', 'Needed review', 'Set aside', 'Already owned', 'No match or failed']) {
    await expect(summary.getByText(label, { exact: false }).first()).toBeVisible()
  }
  await expect(summary.getByText(/No match or failed\s*0/)).toBeVisible()

  // Multiple captures of the same card call out each copy side by side.
  const duplicates = summary.getByRole('region', { name: 'Multiple copies' })
  await expect(duplicates).toBeVisible()
  await expect(duplicates.getByText('1 extra capture beyond the first copy')).toBeVisible()
  await expect(duplicates.getByText('Hydreigon')).toBeVisible()
  await expect(duplicates.getByText('#099')).toBeVisible()
  await expect(duplicates.getByText('Copy 1', { exact: true })).toBeVisible()
  await expect(duplicates.getByText('Copy 2', { exact: true })).toBeVisible()
  await expect(duplicates.getByText('Holo · NM')).toBeVisible()
  await expect(duplicates.getByText('Not filed')).toBeVisible()
  // The card is labelled Multiple copies; only the capture flagged duplicateOf
  // keeps the Duplicate label.
  await expect(duplicates.getByText('Multiple copies').first()).toBeVisible()
  await expect(duplicates.getByText('Duplicate', { exact: true })).toHaveCount(1)

  // Every capture appears once, numbered, under the reason it was handled by.
  const reasons = summary.getByRole('region', { name: 'Captures by reason' })
  await expect(reasons).toBeVisible()
  await expect(summary.getByRole('heading', { name: 'Auto-approved', exact: true })).toBeVisible()
  await expect(summary.getByRole('heading', { name: 'Needed review', exact: true })).toBeVisible()
  await expect(summary.getByRole('heading', { name: 'Set aside', exact: true })).toBeVisible()
  await expect(summary.getByRole('heading', { name: 'Already owned', exact: true })).toBeVisible()
  await expandSummaryGroups(page, testInfo)
  await expect(reasons.getByText('Dialga')).toBeVisible()
  await expect(reasons.getByText('Gimmighoul')).toBeVisible()
  await expect(reasons.getByLabel('Capture 1')).toHaveText('01')
  await expect(reasons.getByLabel('Capture 2')).toHaveText('02')
  await expect(reasons.getByLabel('Capture 3')).toHaveText('03')
  await expect(reasons.getByLabel('Capture 4')).toHaveText('04')
  await expect(reasons.getByText('Copy 1 of 2')).toBeVisible()
  await expect(reasons.getByText('Copy 2 of 2')).toBeVisible()
  await expect(summary.getByText(/kept as a record/)).toBeVisible()

  // Card artwork thumbnails: the duplicate header and every capture row show
  // the card's own artwork, resolved from the confirmed card id.
  await duplicates.scrollIntoViewIfNeeded()
  await expect(duplicates.getByRole('img', { name: 'Hydreigon' })).toHaveCount(1)
  await reasons.scrollIntoViewIfNeeded()
  await expect(reasons.getByRole('img', { name: 'Hydreigon' })).toHaveCount(2)
  await expect(reasons.getByRole('img', { name: 'Dialga' })).toHaveCount(1)
  await reasons.getByText('Gimmighoul').scrollIntoViewIfNeeded()
  const gimmighoulArt = reasons.getByRole('img', { name: 'Gimmighoul' })
  await expect(gimmighoulArt).toHaveCount(1)
  await expect(gimmighoulArt).toHaveAttribute('src', artwork('30th-081_en'))
  await expect(reasons.getByRole('img', { name: 'Other Candidate' })).toHaveCount(0)

  // The panel is taller than the review modal's scroll viewport: expand it for
  // the screenshot so the whole receipt is visible.
  await page.evaluate(() => {
    document.documentElement.style.overflow = 'visible'
    document.body.style.overflow = 'visible'
    const dialog = document.querySelector('[role="dialog"]')
    if (!dialog) return
    dialog.style.maxHeight = 'none'
    for (const element of dialog.querySelectorAll('*')) {
      if (['auto', 'scroll'].includes(getComputedStyle(element).overflowY)) {
        element.style.overflowY = 'visible'
      }
    }
  })
  await summary.scrollIntoViewIfNeeded()
  await summary.screenshot({ path: testInfo.outputPath('reviewed-scan-summary.png'), animations: 'disabled' })
})

test('a repeated card without a duplicateOf flag says Multiple copies, not Duplicate', async ({ page }) => {
  const repeated = (id, result) => ({
    id, position: id - 20, status: 'done', resolved: true,
    matches: [match('30th-103_en', 'Dialga', '103')],
    reviewOutcome: outcome(result, 'autoApproved', {
      cardId: '30th-103_en', name: 'Dialga', number: '103',
      quantity: result === 'added' ? 1 : 0,
    }),
  })
  const repeatedJob = {
    ...job, total: 2, processed: 2, pending: 0, processing: 0, failed: 0, active: 0,
    items: [repeated(21, 'added'), repeated(22, 'dismissed')],
  }
  await mockApi(page, repeatedJob)
  await page.goto('/scans/7', { waitUntil: 'domcontentloaded' })
  const summary = page.getByRole('region', { name: 'Scan summary' })
  await expect(summary).toBeVisible({ timeout: 15_000 })
  const duplicates = summary.getByRole('region', { name: 'Multiple copies' })
  await expect(duplicates).toBeVisible()
  await expect(duplicates.getByText('Multiple copies').first()).toBeVisible()
  await expect(duplicates.getByText('Copy 1', { exact: true })).toBeVisible()
  await expect(duplicates.getByText('Copy 2', { exact: true })).toBeVisible()
  await expect(summary.getByText('Duplicate', { exact: true })).toHaveCount(0)
})

test('the scans inbox lists reviewed scans separately', async ({ page }) => {
  await mockApi(page)
  await page.goto('/scans', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Reviewed scans (1)' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('No scans need your attention.')).toBeVisible()
  const reviewed = page.getByRole('button', { name: /4 cards · reviewed/ })
  const expectedReviewedAt = await page.evaluate(
    () => new Date(Date.parse('2026-12-28T09:48:13Z')).toLocaleString(),
  )
  expect(expectedReviewedAt).not.toMatch(/^\d+$/)
  await expect(reviewed).toContainText(expectedReviewedAt)
  await reviewed.click()
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible()
})
