import { expect, test } from '@playwright/test'

test('Settings says exports cannot be restored and full backups can', async ({ page }, testInfo) => {
  const user = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }
  const refusal = 'This file is an export. Exports cannot be used to restore; only full backups can. Nothing was changed.'
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-backup-test')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, user)
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    const fulfill = json => route.fulfill({ json })
    if (path === '/api/auth/mode') return fulfill({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return fulfill(user)
    if (path === '/api/settings/') return fulfill({ language: 'en', currency: 'EUR', offline_collection_enabled: 'false' })
    if (path === '/api/settings/scanner') return fulfill({ providers: [], status: 'not_configured' })
    if (path === '/api/settings/tcgdex-filter-languages') return fulfill({ languages: [{ code: 'en', name: 'English' }] })
    if (path === '/api/backup/download') return route.fulfill({ contentType: 'application/sql', body: 'SELECT 1;' })
    if (path === '/api/backup/restore') return route.fulfill({ status: 400, json: { detail: refusal } })
    if (path.includes('contributors') || path.includes('supporters') || path === '/api/users/' || path === '/api/sets/') return fulfill([])
    return fulfill({})
  })
  await page.goto('/settings', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Data', exact: true }).click()

  const warning = page.getByText('This is an export, not a backup. It cannot be used to restore.', { exact: false })
  const save = async name => {
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name, exact: true }).last().click()
    return (await download).suggestedFilename()
  }
  await expect(page.getByText('Only a full backup can be used to restore. Exports of selected data cannot.')).toBeVisible()
  await expect(page.getByText('Choose a full backup (.sql). Exports cannot be used to restore.')).toBeVisible()
  await expect(warning).toHaveCount(0)
  expect(await save('Backup')).toBe('pokemon_tcg_backup.sql')

  await page.getByRole('button', { name: 'Card Data', exact: true }).click()
  await expect(warning).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await warning.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('export-warning.png'), animations: 'disabled' })
  expect(await save('Export')).toBe('pokemon_tcg_export.sql')

  await page.locator('input[type=file][accept=".sql"]').setInputFiles({ name: 'export.sql', mimeType: 'application/sql', buffer: Buffer.from('SELECT 1;') })
  await page.getByRole('dialog').getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(page.getByText(refusal, { exact: false })).toBeVisible()
})

for (const [role, failed, shown] of [['admin', 2, true], ['admin', 0, false], ['trainer', 2, false]]) {
  test(`Settings warns about an unfinished update: ${role}, ${failed} failed`, async ({ page }, testInfo) => {
    const user = { id: 1, username: 'demo', role, is_active: true, must_change_password: false }
    await page.addInitScript(user => {
      localStorage.setItem('token', 'synthetic-upgrade-test')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
    }, user)
    await page.route(url => url.pathname.startsWith('/api/'), route => {
      const path = new URL(route.request().url()).pathname
      const fulfill = json => route.fulfill({ json })
      if (path === '/api/auth/mode') return fulfill({ multi_user: true, locked: false })
      if (path === '/api/auth/me') return fulfill(user)
      if (path === '/api/settings/') return fulfill({ language: 'en', currency: 'EUR', offline_collection_enabled: 'false' })
      if (path === '/api/settings/upgrade-status') return fulfill({ failed_changes: failed })
      if (path === '/api/settings/scanner') return fulfill({ providers: [], status: 'not_configured' })
      if (path === '/api/settings/tcgdex-filter-languages') return fulfill({ languages: [{ code: 'en', name: 'English' }] })
      if (path.includes('contributors') || path.includes('supporters') || path === '/api/users/' || path === '/api/sets/') return fulfill([])
      return fulfill({})
    })
    await page.goto('/settings', { waitUntil: 'networkidle' })
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible()
    const warning = page.getByText('The last update did not finish.', { exact: false })
    await expect(warning).toHaveCount(shown ? 1 : 0)
    if (shown) {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await page.screenshot({ path: testInfo.outputPath('unfinished-update.png'), animations: 'disabled' })
    }
  })
}
