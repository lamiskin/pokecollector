import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#b45309"/></svg>'
mkdirSync(SHOTS, { recursive: true })

const BINDERS = [
  { id: 3, name: 'Starting Binder', color: '#eab308', layout: null, protected: false, pages: [] },
  { id: 5, name: 'Singles Box', color: '#22c55e', layout: null, protected: false, pages: [] },
  {
    id: 4, name: 'Red Binder', color: '#ef1515', protected: false,
    layout: { page_count: 28, rows: 3, columns: 4 }, pages: [],
  },
  {
    id: 7, name: 'Black Binder', color: '#111111', protected: false,
    layout: { page_count: 4, rows: 3, columns: 4 }, pages: [],
    ordered: { pages: [1, 2], dex: [1, 151], label: 'Kanto 1–151' },
  },
]

function copyRecord(id, name, location) {
  return {
    copy_id: id, item_id: 700 + id.length, card_id: `card-${name}`,
    name, lang: 'en', rarity: 'Rare', variant: 'Holo', condition: 'LP',
    movable: true, has_scan_photo: false,
    images_small: `/api/images/card/card-${name}/small`,
    images_large: `/api/images/card/card-${name}/large`,
    location,
  }
}

const COMPARE_COPY = copyRecord('copy:compare', 'compare', {
  kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 27, slot: 1,
})
const PROTECTED_COPY = copyRecord('copy:protected', 'protected', {
  kind: 'protected', binder_id: 4, binder_name: 'Red Binder', page: 27, slot: 4,
})
const ORDERED_COPY = copyRecord('copy:ordered', 'ordered', {
  kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 1, slot: 2,
  reason: 'ordered',
})
const HOLDER_COPY = copyRecord('copy:holder', 'holder', {
  kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 1, slot: 6,
  reason: 'ordered',
})

function item(id, position, name) {
  return {
    id, position, status: 'done', resolved: true,
    matches: [{ id: `card-${name}`, name }],
    recognized: {}, reviewOutcome: { result: 'added' }, confirmedCardId: `card-${name}`,
    captureDefaults: { variant: 'Holo', condition: 'NM' }, has_image: true,
  }
}

function baseRecord(id, position, name, copy, extra = {}) {
  return {
    item_id: id, position, card_id: `card-${name}`, tcg_card_id: `card-${name}`,
    name, lang: 'en', rarity: 'Rare', variant: 'Holo', condition: 'NM', section: 'fire',
    member_key: String(10 + id), images_small: `/api/images/card/card-${name}/small`,
    images_large: `/api/images/card/card-${name}/large`,
    verdict: 'ask', question: 'keep_both', question_id: null, reason: null,
    unit_key: `line:${id}:en`, chosen_copy: null, copies: [copy], place: null,
    ...extra,
  }
}

function installGuide(page, { placeOnly = false } = {}) {
  let rev = 1
  const choiceWrites = []
  const choices = placeOnly
    ? { _stage: 'place', 503: { decision: 'keep_both' } }
    : { _stage: 'choose' }

  const buildView = () => {
    if (placeOnly) {
      return {
        job_id: 143, status: 'open', rev,
        choices: { ...choices },
        items: [item(503, 0, 'ordered')],
        verdicts: {
          503: baseRecord(503, 0, 'ordered', ORDERED_COPY, {
            verdict: 'keep_both', question: null,
            chosen_copy: ORDERED_COPY.copy_id,
            ordered: {
              dex: 10, label: 'Kanto 1–151', binder_id: 7, page: 1, slot: 2,
              upgrade: true,
            },
          }),
        },
        questions: [], places: {}, plan: null, ticks: {}, holos: [],
      }
    }
    const questions = []
    const verdicts = {
      504: baseRecord(504, 3, 'holder', HOLDER_COPY, {
        question: null,
        verdict: choices[504]?.decision ? choices[504].decision : 'keep',
        chosen_copy: choices[504]?.decision ? HOLDER_COPY.copy_id : null,
        place: choices[504]?.decision === 'swap'
          ? {
            source: 'swap', copy_id: HOLDER_COPY.copy_id, location: HOLDER_COPY.location,
            binder_id: 7, page: 1, slot: 6, slots: [6], moves: [],
          }
          : null,
      }),
      503: baseRecord(503, 2, 'ordered', ORDERED_COPY, {
        question: choices[503]?.decision ? null : 'keep_both',
        chosen_copy: choices[503]?.decision ? ORDERED_COPY.copy_id : null,
        verdict: choices[503]?.decision ? 'keep_both' : 'ask',
        ordered: choices[503]?.decision
          ? { dex: 10, label: 'Kanto 1–151', binder_id: 7, page: 1, slot: 2, upgrade: true }
          : null,
      }),
      502: baseRecord(502, 1, 'protected', PROTECTED_COPY, {
        question: choices[502]?.decision ? null : 'keep_both',
        verdict: choices[502]?.decision ? 'keep_both' : 'ask',
        chosen_copy: choices[502]?.decision ? PROTECTED_COPY.copy_id : null,
        place: choices[502]?.decision ? { binder_id: 4, page: 1, slot: 2, slots: [2] } : null,
      }),
      501: baseRecord(501, 0, 'compare', COMPARE_COPY, {
        question: choices[501]?.decision ? null : 'compare',
        verdict: choices[501]?.decision ? choices[501].decision : 'ask',
        chosen_copy: choices[501]?.decision ? COMPARE_COPY.copy_id : null,
      }),
    }
    if (!choices[503]?.decision) {
      questions.push({
        id: 'keep_both:503', type: 'keep_both', item_id: 503, card_id: 'card-ordered',
        ordered_upgrade: true,
      })
    }
    if (!choices[502]?.decision) {
      questions.push({
        id: 'keep_both:502', type: 'keep_both', item_id: 502, card_id: 'card-protected',
        ordered_upgrade: false,
      })
    }
    if (!choices[501]?.decision) {
      questions.push({
        id: 'compare:501', type: 'compare', item_id: 501, card_id: 'card-compare',
        copy_id: COMPARE_COPY.copy_id,
      })
    }
    return {
      job_id: 142, status: 'open', rev,
      choices: { ...choices },
      items: [
        item(501, 0, 'compare'), item(502, 1, 'protected'),
        item(503, 2, 'ordered'), item(504, 3, 'holder'),
      ],
      verdicts, questions, places: {}, plan: null, ticks: {}, holos: [],
    }
  }

  async function mount(page) {
    await page.addInitScript(user => {
      localStorage.setItem('token', 'synthetic-guide-decisions-token')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
    }, USER)
    await page.route('**/api/**', async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const method = request.method()
      const json = (body, status = 200) => route.fulfill({ status, json: body })
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
      if (path === '/api/auth/me') return json(USER)
      if (path === '/api/settings/' || path === '/api/settings') {
        return json({
          language: 'en', price_primary: 'trend', currency: 'EUR',
          sort_cards_enabled: 'true', holo_effects_enabled: 'false', debug_mode: 'false',
        })
      }
      if (path === '/api/profile/') return json({ feature_enabled: false })
      if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
      if (path === '/api/pokedex/species') return json([])
      if (path.startsWith('/api/images/')) {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
      }
      if (path === '/api/sort/binders') {
        return json({ binders: BINDERS, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
      }
      if (path === '/api/sort/setup') {
        return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Holo', condition: 'NM', room: 4 })
      }
      if (path === '/api/sort/jobs') return json({ jobs: [] })
      const jobId = placeOnly ? 143 : 142
      if (path === `/api/sort/jobs/${jobId}` && method === 'GET') return json(buildView())
      if (path === `/api/sort/jobs/${jobId}/begin` && method === 'POST') return json(buildView())
      if (path === `/api/sort/jobs/${jobId}/choices` && method === 'PUT') {
        const body = request.postDataJSON() || {}
        choiceWrites.push(body.choices)
        for (const [key, value] of Object.entries(body.choices || {})) {
          if (value === null) delete choices[key]
          else choices[key] = { ...(choices[key] || {}), ...value }
        }
        rev += 1
        return json(buildView())
      }
      return json([])
    })
  }

  return { mount, choiceWrites }
}

async function expectDecisionLabels(buttons, labels) {
  await expect(buttons).toHaveCount(labels.length)
  for (let index = 0; index < labels.length; index += 1) {
    await expect(buttons.nth(index)).toContainText(labels[index])
  }
}

async function assertSingleRow(buttons) {
  const count = await buttons.count()
  expect(count).toBeGreaterThanOrEqual(2)
  const boxes = []
  for (let index = 0; index < count; index += 1) {
    const box = await buttons.nth(index).boundingBox()
    expect(box).toBeTruthy()
    expect(box.height).toBeGreaterThanOrEqual(44)
    boxes.push(box)
  }
  for (let index = 1; index < boxes.length; index += 1) {
    expect(Math.abs(boxes[index].y - boxes[0].y)).toBeLessThanOrEqual(2)
    expect(boxes[index].x).toBeGreaterThan(boxes[index - 1].x)
    expect(Math.abs(boxes[index].width - boxes[0].width)).toBeLessThanOrEqual(2)
  }
}

test('review carousel decision buttons stay on one row in order and ordered upgrade wording matches the planner', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const fixture = installGuide(page)
  await fixture.mount(page)
  await page.goto('/sort/142')
  await expect(page.getByRole('heading', { name: 'Question 1 of 4' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()

  // Top of the stack first: the automatically decided holder copy asks for its
  // decision, with the old plan's recommendation.
  const holderButtons = page.locator('[data-review-decision-row] button')
  await expectDecisionLabels(holderButtons, ['Put the new one in', 'Keep both', 'Keep mine'])
  await expect(holderButtons.nth(2)).toHaveAttribute('data-recommended', 'true')
  await expect(holderButtons.nth(2)).toContainText('Suggested')
  await expect(holderButtons.nth(2)).toHaveAccessibleName(/Keep mine.*Recommended/)
  await expect(holderButtons.nth(0)).not.toHaveAttribute('data-recommended', 'true')
  await assertSingleRow(holderButtons)
  await expect(page.locator('[data-review-copy="copy:holder"]')).toContainText('Black Binder · Page 1, pocket 6 · Ordered')

  await page.locator('[data-review-question-dot="keep_both:503"]').click()
  await expect(page.locator('[data-review-decision-row] button')).toHaveCount(2)
  await expectDecisionLabels(page.locator('[data-review-decision-row] button'), ['Swap it in', 'Keep mine'])
  await expect(page.locator('[data-review-decision-row] button').nth(0)).toHaveAttribute('data-recommended', 'true')
  await expect(page.locator('[data-review-decision-row] button').nth(0)).toContainText('Suggested')
  await expect(page.locator('[data-ordered-upgrade-note="true"]')).toContainText('Your current copy moves to Starting Binder.')
  await expect(page.locator('[data-review-copy="copy:ordered"]')).toContainText('Black Binder · Page 1, pocket 2 · Ordered')

  await page.locator('[data-review-question-dot="keep_both:502"]').click()
  await expectDecisionLabels(page.locator('[data-review-decision-row] button'), ['Keep this one too', 'Keep mine'])
  await expect(page.locator('[data-review-copy="copy:protected"]')).toContainText('Red Binder · Page 27, pocket 4 · Protected')

  await page.locator('[data-review-question-dot="compare:501"]').click()
  await expectDecisionLabels(page.locator('[data-review-decision-row] button'), ['Put the new one in', 'Keep both', 'Keep mine'])
  await expect(page.locator('[data-review-decision-row] button').nth(0)).not.toHaveAttribute('data-recommended', 'true')
  await expect(page.locator('[data-review-copy="copy:compare"]')).toContainText('Red Binder · Page 27, pocket 1')
  await assertSingleRow(page.locator('[data-review-decision-row] button'))
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-decisions-rows.png`, fullPage: true })

  // Answering ordered upgrade sends keep_both, moves on and collapses to the row.
  await page.locator('[data-review-question-dot="keep_both:503"]').click()
  await page.locator('[data-review-decision-row] button').nth(0).click()
  await expect.poll(() => fixture.choiceWrites.some(entry => entry?.['503']?.decision === 'keep_both')).toBe(true)
  const orderedRow = page.locator('[data-review-row="503"]')
  await expect(orderedRow).toContainText('Swap it in')
  await orderedRow.locator('[data-review-change-answer]').click()
  await expect(page.locator('[data-review-question-card="true"]')).toBeVisible()
  await expect(page.locator('[data-review-option="keep_both"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('[data-ordered-upgrade-note="true"]')).toContainText('Your current copy moves to Starting Binder.')
  await page.screenshot({ path: `${SHOTS}/${project}-ordered-upgrade-expanded.png`, fullPage: true })

  // Real keep-both keeps its wording after answering.
  await page.locator('[data-review-question-dot="keep_both:502"]').click()
  await page.locator('[data-review-decision-row] button').nth(0).click()
  await expect.poll(() => fixture.choiceWrites.some(entry => entry?.['502']?.decision === 'keep_both')).toBe(true)
  await expect(page.locator('[data-review-row="502"]')).toContainText('Keep both')
  await expect(page.locator('[data-review-row="502"]')).not.toContainText('Swap it in')

  // The holder card switches its answer to swap and updates its row.
  await page.locator('[data-review-row="504"] [data-review-change-answer]').click()
  await page.locator('[data-review-decision-row] button').nth(0).click()
  await expect.poll(() => fixture.choiceWrites.some(entry => entry?.['504']?.decision === 'swap')).toBe(true)
  await expect(page.locator('[data-review-row="504"]')).toContainText('Put the new one in')
})

test('review shows ordered swap wording and shared binder location', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = installGuide(page, { placeOnly: true })
  await fixture.mount(page)
  await page.goto('/sort/143')
  await expect(page.getByRole('heading', { name: 'Review your cards' })).toBeVisible()
  const row = page.locator('[data-review-row="503"]')
  await expect(row).toContainText('Swap it in')
  await row.locator('[data-review-row-actions]').click()
  const detail = row.locator('[data-review-row-detail]')
  await expect(detail).toContainText(
    'Swap it in: Kanto 1–151 · Black Binder · Page 1, pocket 2; your current copy moves to Starting Binder',
  )
  await page.screenshot({ path: `${SHOTS}/${project}-place-ordered-upgrade.png`, fullPage: true })
})
