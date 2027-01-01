import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../messages/en.json'
import { InstallApp, InstallProvider } from './install-app'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mount({ secure = true, installed = false, foreign = false } = {}) {
  const register = vi.fn()
  vi.stubGlobal('isSecureContext', secure)
  vi.stubGlobal('matchMedia', () => ({ matches: installed, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.stubGlobal('navigator', {
    userAgent: 'iPhone',
    serviceWorker: {
      getRegistration: vi.fn().mockResolvedValue(foreign
        ? { scope: location.origin + '/', waiting: { scriptURL: location.origin + '/other.js' } }
        : undefined),
      register,
    },
  })
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <InstallProvider basePath=""><InstallApp /></InstallProvider>
    </NextIntlClientProvider>
  )
  return register
}

it('leaves insecure origins and other workers alone', async () => {
  const insecure = mount({ secure: false })
  expect(insecure).not.toHaveBeenCalled()
  expect(screen.queryByText(/install/i)).toBeNull()
  cleanup()
  const foreign = mount({ foreign: true })
  await act(async () => {})
  expect(foreign).not.toHaveBeenCalled()
})

it('offers one user-initiated prompt, guidance after cancellation and installed detection', async () => {
  const register = mount()
  await waitFor(() => expect(register).toHaveBeenCalledWith(location.origin + '/mc-sw.js', {
    scope: location.origin + '/', updateViaCache: 'none',
  }))
  const summary = screen.getByText('How to install Mission Control')
  fireEvent.click(summary)
  expect(screen.getByText(/Safari/)).toBeVisible()
  const prompt = vi.fn().mockResolvedValue({ outcome: 'dismissed' })
  fireEvent(window, Object.assign(new Event('beforeinstallprompt'), { prompt }))
  expect(prompt).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Install Mission Control' }))
  expect(prompt).toHaveBeenCalledOnce()
  expect(screen.getByText('How to install Mission Control')).toBeVisible()
  fireEvent(window, new Event('appinstalled'))
  expect(screen.queryByText(/install/i)).toBeNull()
})

it('hides installation controls in a standalone window', () => {
  mount({ installed: true })
  expect(screen.queryByText(/install/i)).toBeNull()
})
