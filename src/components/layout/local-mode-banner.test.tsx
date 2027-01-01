import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, expect, it, vi } from 'vitest'
import messages from '../../../messages/en.json'
import { useMissionControl } from '@/store'
import { LocalModeBanner } from './local-mode-banner'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/navigation', () => ({ useNavigateToPanel: () => navigate }))

const initial = useMissionControl.getState()

afterEach(() => {
  cleanup()
  useMissionControl.setState(initial, true)
  navigate.mockClear()
})

function renderBanner() {
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <LocalModeBanner />
    </NextIntlClientProvider>
  )
}

it('keeps configuration and dismissal inside the responsive local notice', () => {
  useMissionControl.setState({ dashboardMode: 'local', capabilitiesChecked: true, bannerDismissed: false })
  renderBanner()
  const configure = screen.getByRole('button', { name: 'Configure Gateway' })
  const dismiss = screen.getByRole('button', { name: 'Dismiss' })
  const banner = screen.getByText('No gateway detected').closest('.local-mode-banner')
  expect(banner).toContainElement(configure)
  expect(banner).toContainElement(dismiss)
  fireEvent.click(configure)
  expect(navigate).toHaveBeenCalledWith('gateways')
  fireEvent.click(dismiss)
  expect(useMissionControl.getState().bannerDismissed).toBe(true)
  expect(screen.queryByText('No gateway detected')).toBeNull()
})

it.each([
  { dashboardMode: 'local', capabilitiesChecked: false, bannerDismissed: false },
  { dashboardMode: 'full', capabilitiesChecked: true, bannerDismissed: false },
  { dashboardMode: 'local', capabilitiesChecked: true, bannerDismissed: true },
] as const)('hides the notice when it does not apply (%j)', state => {
  useMissionControl.setState(state)
  renderBanner()
  expect(screen.queryByRole('button')).toBeNull()
})
