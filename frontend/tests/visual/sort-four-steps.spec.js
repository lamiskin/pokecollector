import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/sort-four-shots'
mkdirSync(SHOTS, { recursive: true })

const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const CARD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#0ea5e9"/><text x="125" y="180" text-anchor="middle" fill="#f9fafb" font-size="22">Demo Card</text></svg>'
const PHOTO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#1f2937"/><rect x="55" y="55" width="190" height="310" rx="10" fill="#b45309"/><text x="150" y="220" text-anchor="middle" fill="#f9fafb" font-size="20">Scan photo</text></svg>'

const BINDERS = [
  { id: 3, name: 'Starting Binder', color: '#eab308', layout: null, protected: false, pages: [] },
  {
    id: 4, name: 'Demo Binder', color: '#ef1515', protected: false,
    layout: { page_count: 4, rows: 3, columns: 4 },
    pages: Array.from({ length: 4 }, (_, index) => ({
      page: index + 1, section: index < 3 ? 'fire' : null, placed: 0, wished: 0,
    })),
  },
  { id: 5, name: 'Singles Box', color: '#22c55e', layout: null, protected: false, pages: [] },
]

function match(id, name) {
  return {
    id, tcg_card_id: id.replace(/_en$/, ''), name, set_id: 'demo', set: 'Demo Set',
    number: '010', rarity: 'Rare', lang: 'en',
  }
}

function record(id, position, name, extra = {}) {
  return {
    item_id: id, position, card_id: `card-${id}_en`, tcg_card_id: `card-${id}`,
    name, lang: 'en', rarity: 'Rare', variant: 'Normal', condition: 'NM',
    section: 'fire', member_key: String(id),
    set_id: 'demo', number: `00${id}`,
    images_small: `/api/images/card/card-${id}_en/small`,
    images_large: `/api/images/card/card-${id}_en/large`,
    verdict: 'new', question: null, question_id: null, reason: null,
    unit_key: `card:card-${id}_en`, chosen_copy: null, copies: [], place: null,
    ...extra,
  }
}

function baseItem(id, position, name, extra = {}) {
  return {
    id, position, status: 'done', resolved: false,
    matches: [match(`card-${id}_en`, name)],
    recognized: { _agreement: { agrees: true, cardId: `card-${id}_en` } },
    reviewOutcome: null, confirmedCardId: null,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    has_image: true, imageStem: null,
    ...extra,
  }
}

async function mountFourSteps(page) {
  let rev = 1
  const choices = { _stage: 'scan_check' }
  const writes = []
  const items = [
    baseItem(1, 0, 'Demo Pup', {
      matches: [match('card-a_en', 'Demo Pup A'), match('card-b_en', 'Demo Pup B')],
      recognized: {},
    }),
    baseItem(2, 1, 'Demo Finish Friend'),
    baseItem(3, 2, 'Demo Wanted', {
      resolved: true, reviewOutcome: { result: 'added' }, confirmedCardId: 'card-3_en',
    }),
    baseItem(4, 3, 'Demo Wishlisted', {
      resolved: true, reviewOutcome: { result: 'added' }, confirmedCardId: 'card-4_en',
    }),
  ]

  const planTasks = verdictList => verdictList
    .filter(entry => entry.record && entry.record.place)
    .map(entry => ({
      id: `put:${entry.item.id}`,
      unit_key: entry.record.unit_key,
      kind: 'put',
      item_id: entry.item.id,
      card_id: entry.record.card_id,
      card: {
        id: entry.record.card_id, card_id: entry.record.card_id,
        tcg_card_id: entry.record.tcg_card_id, name: entry.record.name,
        lang: 'en', rarity: entry.record.rarity, variant: entry.record.variant,
        condition: entry.record.condition,
        images_small: entry.record.images_small,
        images_large: entry.record.images_large,
        wanted: entry.record.wanted === true,
        wishlisted: entry.record.wishlisted === true,
      },
      to: { kind: 'pocket', binder_id: 4, page: entry.record.place.page, slot: entry.record.place.slot },
      section: 'fire', shape: 1,
    }))

  const buildView = () => {
    const localItems = items.map(item => ({ ...item }))
    const verdicts = {}
    const questions = []
    const choicesFor = id => choices[String(id)] || {}

    // Item 1: which card, explicitly skipped or chosen.
    if (choicesFor(1).skipped === true) {
      verdicts['1'] = record(1, 0, 'Demo Pup A', {
        card_id: 'card-a_en', tcg_card_id: 'card-a', verdict: 'stay',
        reason: 'skipped', skipped: true, skipped_question: 'which_card',
      })
    } else if (choicesFor(1).card_id) {
      const chosen = choicesFor(1).card_id === 'card-b_en'
        ? { id: 'card-b_en', name: 'Demo Pup B' }
        : { id: 'card-a_en', name: 'Demo Pup A' }
      verdicts['1'] = record(1, 0, chosen.name, {
        card_id: chosen.id, tcg_card_id: chosen.id.replace(/_en$/, ''),
        place: { binder_id: 4, page: 1, slot: 3 },
      })
    }

    // Item 2: finish question, skipped or answered.
    if (choicesFor(2).skipped === true) {
      verdicts['2'] = record(2, 1, 'Demo Finish Friend', {
        card_id: 'card-2_en', verdict: 'stay', reason: 'skipped',
        skipped: true, skipped_question: 'finish',
      })
    } else if (choicesFor(2).variant) {
      verdicts['2'] = record(2, 1, 'Demo Finish Friend', {
        variant: choicesFor(2).variant, place: { binder_id: 4, page: 1, slot: 4 },
      })
    } else {
      verdicts['2'] = record(2, 1, 'Demo Finish Friend', {
        verdict: 'ask', question: 'finish',
      })
      questions.push({
        id: 'finish:2', type: 'finish', item_id: 2,
        options: [
          { variant: 'Normal', verdict: 'same' },
          { variant: 'Reverse Holo', verdict: 'swap' },
        ],
      })
    }

    verdicts['3'] = record(3, 2, 'Demo Wanted', {
      wanted: true, place: { binder_id: 4, page: 1, slot: 1 },
    })
    verdicts['4'] = record(4, 3, 'Demo Wishlisted', {
      wishlisted: true, place: { binder_id: 4, page: 1, slot: 2 },
    })

    const taskEntries = localItems.map(item => ({ item, record: verdicts[String(item.id)] }))
    const hasPlan = Boolean(choices._stage === 'piles' || choices._stage === 'list')
    return {
      job_id: 171, status: 'open', rev,
      choices: { ...choices },
      items: localItems,
      verdicts,
      questions,
      places: {},
      sections: ['fire', 'water'],
      holos: [],
      plan: hasPlan
        ? {
          v: 1, frozen_at: '2027-01-02T00:00:00',
          holdBinderId: 3, boxBinderId: 5,
          tasks: planTasks(taskEntries),
        }
        : null,
      ticks: {},
    }
  }

  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-four-steps-token')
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
    if (path === '/api/live-scan/status') {
      return json({ live_scan: true, identity: false, identity_languages: [], catalogues: {} })
    }
    if (path.startsWith('/api/images/card/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CARD_SVG })
    }
    if (/^\/api\/cards\/recognize\/jobs\/171\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG })
    }
    const resolveMatch = path.match(/^\/api\/cards\/recognize\/jobs\/171\/items\/(\d+)\/resolve-and-add$/)
    if (resolveMatch && method === 'POST') {
      const item = items.find(entry => entry.id === Number(resolveMatch[1]))
      if (item) {
        item.resolved = true
        item.reviewOutcome = { result: 'added' }
      }
      return json({ binder_allocation: { allocated: 1 }, collection_item: null })
    }
    const resolveMatch2 = path.match(/^\/api\/cards\/recognize\/jobs\/171\/items\/(\d+)\/(resolve|reopen)$/)
    if (resolveMatch2 && method === 'POST') {
      const item = items.find(entry => entry.id === Number(resolveMatch2[1]))
      if (item) {
        const removed = resolveMatch2[2] === 'resolve'
        item.resolved = removed
        item.reviewOutcome = removed ? { result: 'dismissed', group: 'needsReview' } : null
      }
      return json({ ...item })
    }
    if (path === '/api/sort/binders') {
      return json({ binders: BINDERS, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/sort/jobs/171' && method === 'GET') return json(buildView())
    if (path === '/api/sort/jobs/171/begin' && method === 'POST') return json(buildView())
    if (path === '/api/sort/jobs/171/plan' && method === 'POST') {
      choices._stage = 'piles'
      return json(buildView())
    }
    if (path === '/api/sort/jobs/171/choices' && method === 'PUT') {
      const body = request.postDataJSON() || {}
      writes.push(body.choices)
      for (const [key, value] of Object.entries(body.choices || {})) {
        if (key === '_stage') choices[key] = value
        else {
          const next = { ...(choices[key] || {}) }
          for (const [field, fieldValue] of Object.entries(value || {})) {
            if (fieldValue === null) delete next[field]
            else next[field] = fieldValue
          }
          choices[key] = next
        }
      }
      rev += 1
      return json(buildView())
    }
    return json([])
  })
  return { writes }
}

test('review carousel, explicit skip, unanswered warning, piles and put away at phone and desktop', async ({ page, isMobile }, testInfo) => {
  const width = testInfo.project.name
  const fixture = await mountFourSteps(page)
  await page.goto('/sort/171')
  await expect(page.locator('[data-sort-step="review"]')).toHaveAttribute('aria-current', 'step')
  await expect(page.getByRole('heading', { name: 'Question 1 of 2' })).toBeVisible()
  // The finish question is top of the stack first.
  await expect(page.getByRole('heading', { name: 'Which finish?' })).toBeVisible()
  await expect(page.locator('[data-review-row="3"] [data-review-wanted="true"]')).toContainText('★ Wanted')
  await expect(page.locator('[data-review-row="4"] [data-review-wishlisted="true"]')).toContainText('On your wishlist')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/${width}-1-review-finish.png`, fullPage: true })

  // Move to the which-card question with the dots and explicitly skip it.
  await page.locator('[data-review-question-dot="which_card:1"]').click()
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  await expect(page.locator('[data-review-question-card] [data-review-option]')).toHaveCount(2)
  await page.locator('[data-review-skip="true"]').click()
  await expect.poll(() => fixture.writes.some(body => body?.['1']?.skipped === true)).toBe(true)
  await expect(page.locator('[data-review-row="1"]')).toContainText('Skipped')
  await page.locator('[data-review-question-dot="which_card:1"]').click()
  await expect(page.locator('[data-review-status="skipped"]')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${width}-2-review-skipped.png`, fullPage: true })

  // Moving on with the finish question neither answered nor skipped warns.
  await expect(page.getByRole('button', { name: 'Make piles, skip 1 question' })).toBeVisible()
  await page.getByRole('button', { name: 'Make piles, skip 1 question' }).click()
  const warning = page.locator('[data-review-warning="true"]')
  await expect(warning).toBeVisible()
  await expect(warning).toContainText('1 question was not answered and not skipped')
  await page.screenshot({ path: `${SHOTS}/${width}-3-unanswered-warning.png`, fullPage: true })
  await warning.locator('[data-review-go-to-them="true"]').click()

  // Answer the finish question; the explicit skip does not warn again.
  await expect(page.getByRole('heading', { name: 'Which finish?' })).toBeVisible()
  await page.locator('[data-review-option="Reverse Holo"]').click()
  await expect(page.locator('[data-review-all-answered]')).toBeVisible()
  await expect(page.getByRole('button', { name: /^Make piles$/ })).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${width}-4-review-done.png`, fullPage: true })
  await page.getByRole('button', { name: /^Make piles$/ }).click()
  await expect(page.getByRole('heading', { name: 'Make your piles' })).toBeVisible()
  const wantedPile = page.locator('[data-pile-item="3"]')
  await expect(wantedPile.locator('[data-pile-wanted="true"]')).toContainText('★ Wanted')
  const skippedPile = page.locator('[data-pile-item="1"]')
  await expect(skippedPile).toContainText('Kept aside')
  await page.locator('[data-pile-destination="binder:4"] [data-pile-check-all="true"]').click()
  await page.locator('[data-pile-destination="hold:3"] [data-pile-check-all="true"]').click()
  await expect(page.locator('[data-piles-summary="true"]')).toContainText('checked')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/${width}-5-piles.png`, fullPage: true })

  await page.getByRole('button', { name: 'Put the cards away' }).click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await expect(page.locator('[data-sort-task="put:3"]').locator('[data-wanted="true"]')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `${SHOTS}/${width}-6-put-away.png`, fullPage: true })
})
