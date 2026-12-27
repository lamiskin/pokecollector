// A scripted server for Live scan's Playwright specs: every API the capture
// page calls, with uploads that can fail on demand (`enqueue: [503, 200]`).
const USER = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }


// The server, scriptable per test: `respond.enqueue` can return a status.
export async function installServer(page, { enqueue = [] } = {}) {
  const server = { posts: [], appends: [], withdrawals: [], captureIds: [], errors: [], enqueue: [...enqueue] }
  page.on('pageerror', error => server.errors.push(String(error)))
  await page.addInitScript(user => {
    localStorage.setItem('token', 'lifecycle')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    const method = request.method()
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') return route.fulfill({ json: { language: 'en', currency: 'EUR', debug_mode: 'false' } })
    if (path === '/api/live-scan/status') return route.fulfill({ json: { live_scan: true, identity: false, identity_languages: [], catalogues: {} } })
    if (path === '/api/live-scan/queue-cards') return route.fulfill({ json: { cards: [] } })
    if (path === '/api/live-scan/preview-crop') return route.fulfill({ status: 204, body: '' })
    if (path === '/api/binders/' || path === '/api/sets/') return route.fulfill({ json: [] })
    if (path === '/api/cards/recognize/jobs' && method === 'POST') {
      server.captureIds.push(request.postData()?.match(/name="capture_ids"\r\n\r\n(.*)\r\n/)?.[1] ?? null)
      const status = server.enqueue.shift() ?? 200
      server.posts.push(status)
      if (status !== 200) return route.fulfill({ status, json: { detail: `Server said ${status}` } })
      return route.fulfill({ json: { id: 9, total: 1, processed: 0, pending: 1, processing: 0, retrying: 0, failed: 0, active: 1, attention: 0 } })
    }
    if (path === '/api/cards/recognize/jobs/9/items' && method === 'POST') {
      server.appends.push(path)
      return route.fulfill({ json: { id: 9, total: 2, appended: [{ id: 2, position: 1 }] } })
    }
    const withdraw = path.match(/^\/api\/cards\/recognize\/jobs\/9\/items\/(\d+)$/)
    if (withdraw && method === 'DELETE') {
      server.withdrawals.push(Number(withdraw[1]))
      return route.fulfill({ json: { withdrawn: Number(withdraw[1]) } })
    }
    if (path === '/api/cards/recognize/jobs/9') {
      return route.fulfill({ json: { id: 9, total: 1, processed: 0, items: [{ id: 1, position: 0, status: 'pending', resolved: false }] } })
    }
    return route.fulfill({ json: {} })
  })
  return server
}
