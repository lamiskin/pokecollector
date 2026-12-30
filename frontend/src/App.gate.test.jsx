import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { ProtectedRoutes, SortCardsRoute, SortCardsFallback } from './App'

vi.mock('react-router-dom', async importOriginal => {
  const actual = await importOriginal()
  const { createElement: h } = await import('react')
  return {
    ...actual,
    Navigate: ({ to, replace }) => h('span', { 'data-redirect': `${to}|${Boolean(replace)}` }),
  }
})

const authState = vi.hoisted(() => ({ current: null }))
const settingsState = vi.hoisted(() => ({
  current: { t: key => key, loaded: true, settings: {} },
}))

vi.mock('./contexts/AuthContext', () => ({
  useAuth: () => authState.current,
  AuthProvider: ({ children }) => children,
}))

vi.mock('./contexts/SettingsContext', () => ({
  useSettings: () => settingsState.current,
  SettingsProvider: ({ children }) => children,
}))

const generatedAdmin = {
  id: 1,
  username: 'admin',
  role: 'admin',
  must_change_password: true,
}

function renderGate({ user = generatedAdmin, multiUser, path = '/__gate__' }) {
  authState.current = {
    user,
    loading: false,
    connectionError: null,
    multiUser,
    retryConnection: () => {},
    updateCurrentUser: () => {},
  }
  return renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client: new QueryClient({ defaultOptions: { mutations: { retry: false } } }) },
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement(ProtectedRoutes),
    ),
  ))
}

describe('sort new cards route gate', () => {
  function renderSortGate(settings, loaded = true, path = '/sort/sections') {
    settingsState.current = { t: key => key, loaded, settings }
    return renderToStaticMarkup(createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement(SortCardsRoute, null, createElement('span', null, 'sort-content')),
    ))
  }

  it('redirects to binders with the switch off and renders no sort UI', () => {
    const html = renderSortGate({ sort_cards_enabled: 'false' })
    expect(html).toContain('data-redirect="/binders|true"')
    expect(html).not.toContain('sort-content')
  })

  it('renders the sort screen only when the switch is on', () => {
    for (const path of ['/sort', '/sort/sections', '/sort/42']) {
      const html = renderSortGate({ sort_cards_enabled: 'true' }, true, path)
      expect(html).toContain('sort-content')
      expect(html).not.toContain('data-redirect')
    }
  })

  it('redirects setup and guide routes to binders with the switch off', () => {
    for (const path of ['/sort', '/sort/42']) {
      const html = renderSortGate({ sort_cards_enabled: 'false' }, true, path)
      expect(html).toContain('data-redirect="/binders|true"')
      expect(html).not.toContain('sort-content')
    }
  })

  it('redirects any unknown sort path to binders when off and sections when on', () => {
    settingsState.current = { t: key => key, loaded: true, settings: { sort_cards_enabled: 'false' } }
    const off = renderToStaticMarkup(createElement(SortCardsFallback))
    expect(off).toContain('data-redirect="/binders|true"')
    settingsState.current = { t: key => key, loaded: true, settings: { sort_cards_enabled: 'true' } }
    const on = renderToStaticMarkup(createElement(SortCardsFallback))
    expect(on).toContain('data-redirect="/sort/sections|true"')
  })
})

describe('protected-route password gate', () => {
  it('shows the forced-change screen for a generated admin in multi-user mode', () => {
    const html = renderGate({ multiUser: true })

    expect(html).toContain('settings.users.changePassword')
    expect(html).toContain('settings.users.forcePasswordChange')
  })

  it('does not gate a single-user auto-authenticated admin with the same flag', () => {
    const html = renderGate({ multiUser: false })

    expect(html).not.toContain('settings.users.changePassword')
  })

  it('does not gate a multi-user session whose password does not need changing', () => {
    const html = renderGate({
      multiUser: true,
      user: { ...generatedAdmin, must_change_password: false },
    })

    expect(html).not.toContain('settings.users.changePassword')
  })
})
