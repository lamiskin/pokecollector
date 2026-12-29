import { expect } from '@playwright/test'

// Shared navigation helpers for the two scan review presentations: the
// desktop column/side-by-side modal and the phone tab workspace with its
// bottom sheets. Desktop calls are no-ops so existing assertions stay intact.
export const isPhone = testInfo => testInfo.project.name === 'mobile'

export const phoneTab = (page, label) => page.getByRole('tab', { name: new RegExp(label) })

export async function phoneTabCount(page, label) {
  const text = await phoneTab(page, label).locator('span').first().innerText()
  return Number(text.trim())
}

export async function openPhoneTab(page, testInfo, label) {
  if (!isPhone(testInfo)) return
  await phoneTab(page, label).click()
  await expect(phoneTab(page, label)).toHaveAttribute('aria-selected', 'true')
}

export async function openSummaryViaMenu(page, testInfo) {
  if (isPhone(testInfo)) {
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('menuitem', { name: /Summary/ }).click()
  } else {
    await page.getByRole('button', { name: 'Summary', exact: true }).click()
  }
}

export async function openPhoneMenu(page, testInfo) {
  if (!isPhone(testInfo)) return
  await page.getByRole('button', { name: 'More options' }).click()
}

export function phoneDiscardMenuItem(page) {
  return page.getByRole('menuitem', { name: /Discard scan job/ })
}

export async function dismissRow(page, testInfo, article, name) {
  if (isPhone(testInfo)) {
    await article.getByRole('button', { name: /^Don't add / }).click()
  } else {
    await article.getByRole('button', { name: 'Dismiss scan' }).click()
  }
}

// Opens the compare surface for one row. On desktop that is a row's candidate
// "Compare with your photo" button in the full-screen modal; on the phone it
// is the row itself, then (when asked) a candidate picker in the compare sheet.
export async function openCompareForArticle(page, article, testInfo, { candidateIndex = 0 } = {}) {
  if (isPhone(testInfo)) {
    await article.getByRole('button', { name: /^Compare and review / }).click()
    const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await expect(sheet).toBeVisible()
    if (candidateIndex > 0) {
      await sheet.getByRole('button', { name: new RegExp(`^${candidateIndex + 1}\\. `) }).click()
    }
    return sheet
  }
  await article.getByRole('button', { name: 'Compare with your photo' }).nth(candidateIndex).click()
  return page.getByRole('dialog', { name: 'Compare with your photo' })
}

export async function openFirstCompare(page, testInfo, { candidateIndex = 0 } = {}) {
  if (isPhone(testInfo)) {
    const article = page.locator('article').first()
    await article.getByRole('button', { name: /^Compare and review / }).click()
    const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await expect(sheet).toBeVisible()
    if (candidateIndex > 0) {
      await sheet.getByRole('button', { name: new RegExp(`^${candidateIndex + 1}\\. `) }).click()
    }
    return sheet
  }
  await page.getByRole('button', { name: 'Compare with your photo' }).nth(candidateIndex).click()
  return page.getByRole('dialog', { name: 'Compare with your photo' })
}

// The add control a compare surface offers: desktop's quick-add button
// ("Add as NM · Normal") or, on phone, the sheet's primary add button
// ("Add 1 · NM · Normal" / "Add as extra · ...").
export function compareQuickAdd(compare, testInfo) {
  return isPhone(testInfo)
    ? compare.getByRole('button', { name: /^(Add \d+ ·|Add as extra ·)/ })
    : compare.getByRole('button', { name: /^Add as / })
}

export function compareDismiss(compare, testInfo, name) {
  return isPhone(testInfo)
    ? compare.getByRole('button', { name: /^(Don't add|Skip)$/ })
    : compare.getByRole('button', { name: 'Dismiss scan' })
}

// On the phone the summary's per-reason capture lists start collapsed.
export async function expandSummaryGroups(page, testInfo) {
  if (!isPhone(testInfo)) return
  const region = page.getByRole('region', { name: 'Scan summary' })
  await expect(region).toBeVisible()
  const closed = region.locator('details:not([open]) > summary')
  while (await closed.count()) await closed.first().click()
}
