import { expect, test } from '@playwright/test'

test('an admin reset asks for a new password unless turned off', async ({ page }, testInfo) => {
  const admin = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }
  const trainer = { id: 2, username: 'misty', role: 'trainer', is_active: true }
  const sent = []
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-reset-test')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, admin)
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const path = new URL(route.request().url()).pathname
    const fulfill = json => route.fulfill({ json })
    if (path === '/api/auth/mode') return fulfill({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return fulfill(admin)
    if (path === '/api/auth/users') return fulfill([admin, trainer])
    if (path.startsWith('/api/auth/users/')) {
      sent.push([path, route.request().postDataJSON()])
      return fulfill(trainer)
    }
    if (path === '/api/settings/') return fulfill({ language: 'en', currency: 'EUR', offline_collection_enabled: 'false' })
    if (path === '/api/settings/scanner') return fulfill({ providers: [], status: 'not_configured' })
    if (path === '/api/settings/tcgdex-filter-languages') return fulfill({ languages: [{ code: 'en', name: 'English' }] })
    if (path.includes('contributors') || path.includes('supporters') || path === '/api/users/' || path === '/api/sets/') return fulfill([])
    return fulfill({})
  })
  await page.goto('/settings', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Users', exact: true }).click()

  const dialog = page.getByRole('dialog')
  const force = dialog.getByRole('button', { name: 'User must change password on next login' })
  const edit = name => page.getByText(name, { exact: true }).last()
    .locator('xpath=ancestor::*[.//button[.//*[contains(@class, "lucide-pencil")]]][1]')
    .locator('button:has(.lucide-pencil)').click()
  const phrase = 'temporary-phrase'

  await edit('misty')
  await expect(force).toHaveCount(0)
  await dialog.locator('#user-form-password').fill(phrase)
  await expect(force).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: testInfo.outputPath('admin-reset.png'), animations: 'disabled' })
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  await edit('misty')
  await dialog.locator('#user-form-password').fill(phrase)
  await force.click()
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(sent).toEqual([true, false].map(value => ['/api/auth/users/2', { password: phrase, must_change_password: value }]))

  // Your own password is not temporary.
  await edit('admin')
  await dialog.locator('#user-form-password').fill(phrase)
  await expect(force).toHaveCount(0)
})
