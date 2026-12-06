// The Live scan camera overlay's status pill (components/CaptureOverlay.jsx),
// mounted alone through tests/visual/fixtures/component-harness.html. The
// guidance sentence appears only after the same problem has persisted 900 ms,
// so ordinary churn never flickers text; a captured card, a duplicate and an
// owned cue show at once.
import { expect, test } from '@playwright/test'

const HARNESS = '/tests/visual/fixtures/component-harness.html'

// The visible pill, not the sr-only status copy that repeats the same words.
const pill = page => page.locator('div.absolute.inset-x-0.bottom-0')
const polite = page => page.locator('[role="status"][aria-live="polite"]')

async function mount(page, props) {
  await page.goto(HARNESS)
  await page.waitForFunction(() => typeof window.__renderOverlay === 'function')
  await page.evaluate(next => window.__renderOverlay(next), props)
}

test.describe('capture overlay status pill', () => {
  test('holds back guidance for 900 ms, then says what to do', async ({ page }) => {
    await mount(page, { phase: 'none' })
    // Nothing yet: the problem has not persisted.
    await expect(pill(page)).toHaveCount(0)
    await expect(pill(page)).toContainText('Point the camera at a card', { timeout: 6000 })
    await expect(polite(page)).toHaveText('Point the camera at a card')
  })

  test('says "Can\'t confirm" for a soft frame and "Move closer" for a small card', async ({ page }) => {
    await mount(page, { phase: 'none', reason: 'too-soft' })
    await expect(pill(page)).toContainText("Can't confirm the card yet — hold it flat", { timeout: 6000 })

    await page.evaluate(() => window.__renderOverlay({ phase: 'tooSmall' }))
    await expect(pill(page)).toContainText('Move closer', { timeout: 6000 })
  })

  test('a refusal outranks the state it interrupted', async ({ page }) => {
    await mount(page, { phase: 'locked', confirmed: true, tracked: true, refusal: 'edge' })
    await expect(pill(page)).toContainText('Move the card away from the edge', { timeout: 6000 })
    await expect(pill(page)).not.toContainText('Card detected')
  })

  test('the edge advisory keeps a locked card on the pill, with the advisory copy', async ({ page }) => {
    await mount(page, { phase: 'locked', confirmed: true, tracked: true, edgeAdvisory: true })
    await expect(pill(page)).toContainText('Card is close to the edge — move it in', { timeout: 6000 })
  })

  test('a lost card asks to hold steady until it is back, and the copy clears when it is', async ({ page }) => {
    await mount(page, { phase: 'lost' })
    await expect(pill(page)).toContainText('Hold the card steady', { timeout: 6000 })

    await page.evaluate(() => window.__renderOverlay({ phase: 'locked', confirmed: true, tracked: true }))
    await expect(pill(page)).toContainText('Card detected')
    await expect(pill(page)).not.toContainText('Hold the card steady')
  })

  test('a finished capture reads Captured at once and names the card in the sr status', async ({ page }) => {
    await mount(page, { phase: 'captured', captureLabel: { title: 'Inkay', number: '137/197' } })
    await expect(pill(page)).toHaveText(/Captured/)
    await expect(page.locator('[role="status"][aria-live="polite"]')).toHaveText('Card captured: Inkay.')
  })

  test('a card already in the tray gets the gold duplicate pill, at once', async ({ page }) => {
    await mount(page, {
      phase: 'locked',
      confirmed: true,
      duplicate: { key: 'dup-1', title: 'Inkay', number: '137', where: 'tray' },
    })
    await expect(pill(page)).toContainText('Next card takes it again')
    await expect(page.getByText('Already got this one', { exact: true })).toBeVisible()
    await expect(page.getByText('Already in this tray', { exact: true })).toBeVisible()
    await expect(polite(page)).toContainText('Press Next card to take it again.')
  })

  test('an owned card raises the violet cue, which is assertive for screen readers', async ({ page }) => {
    await mount(page, {
      phase: 'captured',
      owned: { token: 'own-1', level: 'printing', strong: true, title: 'Already own it', detail: 'Obsidian Flames' },
    })
    const cue = page.locator('.capture-owned-pill')
    await expect(cue).toContainText('Already own it')
    await expect(cue).toContainText('Obsidian Flames')
    await expect(page.locator('[role="status"][aria-live="assertive"]')).toHaveText('Already own it, Obsidian Flames.')
  })

  test('the tray count reads "1 card" then "3 cards"', async ({ page }) => {
    await mount(page, { phase: 'none', pendingCount: 1 })
    await expect(page.getByText('1 card', { exact: true })).toBeVisible()
    await page.evaluate(() => window.__renderOverlay({ phase: 'none', pendingCount: 3 }))
    await expect(page.getByText('3 cards', { exact: true })).toBeVisible()
  })
})
