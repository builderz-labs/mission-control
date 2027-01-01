import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const state = vi.hoisted(() => ({
  user: { id: 1, username: 'operator-a', display_name: 'Operator A', role: 'admin' as const, workspace_id: 7 },
  showOnboarding: vi.fn(),
  navigate: vi.fn(),
  api: vi.fn(),
}))

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => ({
    title: 'Settings',
    description: 'Manage settings',
    saveChanges: 'Save changes',
    saving: 'Saving…',
    discard: 'Discard',
    save: 'Save',
  }[key] ?? key),
}))
vi.mock('@/store', () => ({
  useMissionControl: () => ({ currentUser: state.user, setShowOnboarding: state.showOnboarding }),
}))
vi.mock('@/lib/navigation', () => ({ useNavigateToPanel: () => state.navigate }))
vi.mock('@/lib/api-client', () => ({
  apiFetch: state.api,
  ApiError: class ApiError extends Error {},
}))
vi.mock('@/lib/full-page-navigation', () => ({ navigateWithFullReload: vi.fn() }))
vi.mock('@/components/ui/language-switcher', () => ({ LanguageSwitcherSelect: () => null }))
vi.mock('@/components/onboarding/security-scan-card', () => ({ SecurityScanCard: () => null }))
vi.mock('@/components/settings/agent-runtimes-section', () => ({ AgentRuntimesSection: () => null }))
vi.mock('@/components/ui/loader', () => ({ Loader: () => <div>Loading settings fixture</div> }))
vi.mock('@/lib/onboarding-session', () => ({
  clearOnboardingDismissedThisSession: vi.fn(),
  clearOnboardingReplayFromStart: vi.fn(),
}))

import { SettingsPanel } from './settings-panel'

type FixtureSetting = {
  key: string
  value: string
  description: string
  category: string
  updated_by: null
  updated_at: null
  is_default: boolean
}

const general: FixtureSetting = {
  key: 'general.backup_retention_count',
  value: '2',
  description: 'Backups retained',
  category: 'general',
  updated_by: null,
  updated_at: null,
  is_default: false,
}
const chat: FixtureSetting = {
  ...general,
  key: 'chat.reply_limit',
  value: '4',
  description: 'Maximum chat replies',
  category: 'chat',
}

function settingsResponse(settings = [general, chat]) {
  const grouped = Object.groupBy(settings, setting => setting.category)
  return new Response(JSON.stringify({ settings, grouped }), { status: 200 })
}

function response(body: object = {}, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

function installApi(put: (init: RequestInit) => Promise<Response> | Response = () => response({ count: 1 })) {
  state.api.mockImplementation(async (url: string, init?: RequestInit & { raw?: boolean }) => {
    if (url === '/api/settings' && !init?.method) return settingsResponse()
    if (url.startsWith('/api/settings?')) return response({})
    if (url === '/api/agents?limit=200') return { agents: [] }
    if (url === '/api/sessions') return { sessions: [] }
    if (url === '/api/tokens/rotate') return { masked_key: null, configured: false, source: 'none' }
    if (url === '/api/hermes') return { installed: false, gatewayRunning: false, hookInstalled: false, activeSessions: 0 }
    if (url === '/api/settings' && init?.method === 'PUT') return put(init)
    throw new Error('Unexpected mocked settings request')
  })
}

beforeEach(() => {
  state.user = { id: 1, username: 'operator-a', display_name: 'Operator A', role: 'admin', workspace_id: 7 }
  state.api.mockReset()
  installApi()
})
afterEach(() => cleanup())

describe('SettingsPanel draft recovery', () => {
  it('keeps edits made after a save request starts and saves them in the next request', async () => {
    let finishSave!: (value: Response) => void
    const requests: string[] = []
    installApi(init => {
      requests.push(String(init.body))
      return new Promise<Response>(resolve => { finishSave = resolve })
    })

    render(<SettingsPanel />)
    const maxTasks = await screen.findByLabelText('Backup Retention Count')
    fireEvent.change(maxTasks, { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(JSON.parse(requests[0]).settings).toEqual({ 'general.backup_retention_count': '3' })

    fireEvent.change(maxTasks, { target: { value: '5' } })
    finishSave(response({ count: 1 }))
    await screen.findByText(/Saved 1 setting/)

    expect(screen.getByLabelText('Backup Retention Count')).toHaveValue(5)
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(JSON.parse(requests[1]).settings).toEqual({ 'general.backup_retention_count': '5' })
  })

  it('retains the failed draft and reports a retryable error', async () => {
    installApi(() => response({ error: 'Synthetic rejection' }, 503))
    render(<SettingsPanel />)
    fireEvent.change(await screen.findByLabelText('Backup Retention Count'), { target: { value: '6' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic rejection')
    expect(screen.getByLabelText('Backup Retention Count')).toHaveValue(6)
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
  })

  it('saves once when the operator activates Save repeatedly while a request is pending', async () => {
    let finishSave!: (value: Response) => void
    const put = vi.fn(() => new Promise<Response>(resolve => { finishSave = resolve }))
    installApi(put)
    render(<SettingsPanel />)
    fireEvent.change(await screen.findByLabelText('Backup Retention Count'), { target: { value: '8' } })
    const save = screen.getByRole('button', { name: 'Save changes' })
    fireEvent.click(save)
    await waitFor(() => expect(put).toHaveBeenCalledOnce())
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(put).toHaveBeenCalledOnce()
    finishSave(response({ count: 1 }))
  })

  it('retains drafts while switching categories in the same workspace', async () => {
    render(<SettingsPanel />)
    fireEvent.change(await screen.findByLabelText('Backup Retention Count'), { target: { value: '9' } })
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
    fireEvent.change(screen.getByLabelText('Reply Limit'), { target: { value: '7' } })
    fireEvent.click(screen.getByRole('button', { name: 'General' }))
    expect(screen.getByLabelText('Backup Retention Count')).toHaveValue(9)
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
    expect(screen.getByLabelText('Reply Limit')).toHaveValue(7)
  })

  it.each([
    [{ id: 2, username: 'operator-b', display_name: 'Operator B', role: 'admin' as const, workspace_id: 7 }],
    [{ id: 1, username: 'operator-a', display_name: 'Operator A', role: 'admin' as const, workspace_id: 8 }],
  ])('drops scoped drafts after operator or workspace changes', async nextUser => {
    const { rerender } = render(<SettingsPanel />)
    fireEvent.change(await screen.findByLabelText('Backup Retention Count'), { target: { value: '12' } })
    state.user = nextUser
    rerender(<SettingsPanel />)

    expect(await screen.findByLabelText('Backup Retention Count')).toHaveValue(2)
    expect(screen.queryByText(/unsaved change/)).toBeNull()
  })
})

it('recovers unsaved numeric preferences after a failed save and navigation', async () => {
  const view = render(<SettingsPanel />)
  const input = await screen.findByLabelText('Backup Retention Count')
  fireEvent.change(input, { target: { value: '14' } })
  state.api.mockResolvedValueOnce(response({ error: 'Could not save' }, 503))
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await screen.findByRole('alert')
  view.unmount()
  render(<SettingsPanel />)
  expect(await screen.findByLabelText('Backup Retention Count')).toHaveValue(14)
})

it('announces a failed settings save that settled while the panel was closed', async () => {
  const view = render(<SettingsPanel />)
  fireEvent.change(await screen.findByLabelText('Backup Retention Count'), { target: { value: '19' } })
  let finish!: (value: Response) => void
  state.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  view.unmount()
  finish(response({ error: 'Transient failure' }, 503))
  await new Promise(resolve => setTimeout(resolve, 0))
  render(<SettingsPanel />)
  expect(await screen.findByRole('alert')).toHaveTextContent(/Save failed/)
  expect(screen.getByLabelText('Backup Retention Count')).toHaveValue(19)
})

it('starts receipt expiry after the returning panel has loaded', async () => {
  const view = render(<SettingsPanel />)
  fireEvent.change(await screen.findByLabelText('Backup Retention Count'), { target: { value: '23' } })
  let finish!: (value: Response) => void
  let refresh!: (value: Response) => void
  state.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  view.unmount()
  state.api.mockImplementationOnce(() => new Promise(resolve => { refresh = resolve }))
  vi.useFakeTimers()
  try {
    render(<SettingsPanel />)
    await act(async () => { finish(response({ count: 1 })) })
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    await act(async () => { refresh(settingsResponse([{ ...general, value: '23' }])) })
    expect(screen.getByText('Settings saved.')).toBeVisible()
    fireEvent.change(screen.getByLabelText('Backup Retention Count'), { target: { value: '24' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })) })
    expect(state.api.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(2)
  } finally { vi.useRealTimers() }
})

it('wraps the selected plan and excludes custom fields from navigation recovery', async () => {
  const values = [
    { ...general, key: 'subscription.codex_plan', value: '' },
    { ...general, key: 'custom.private_field', value: 'initial' },
  ]
  state.api.mockResolvedValueOnce(settingsResponse(values))
  const view = render(<SettingsPanel />)
  fireEvent.change(await screen.findByLabelText('Codex Plan'), { target: { value: 'chatgpt' } })
  expect(screen.getByText('ChatGPT Free ($0/mo)', { selector: 'span' })).toBeVisible()
  fireEvent.change(screen.getByLabelText('Private Field'), { target: { value: 'synthetic-only' } })
  expect(screen.getByText(/Custom or sensitive fields/)).toBeVisible()
  view.unmount()
  state.api.mockResolvedValueOnce(settingsResponse(values))
  render(<SettingsPanel />)
  expect(await screen.findByLabelText('Codex Plan')).toHaveValue('chatgpt')
  expect(screen.getByLabelText('Private Field')).toHaveValue('initial')
})
