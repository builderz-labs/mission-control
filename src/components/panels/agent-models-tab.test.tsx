import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ModelsTab } from './agent-models-tab'
import { resolveDispatchRoute } from '@/lib/dispatch-route'
import { MODEL_CATALOG } from '@/lib/models'

const api = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({ apiFetch: api }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
afterEach(() => { cleanup(); api.mockReset(); auth.currentUser = { id: 61, workspace_id: 1, tenant_id: 2 } })

it('stages and cancels switches and saves the displayed draft only after confirmation', async () => {
  const puts: unknown[] = []
  api.mockImplementation(async (path, init) => {
    if (!init.method && !path.includes('status')) return { agent: { id: 8, config: { model: { primary: 'sonnet', fallbacks: ['groq'] } } } }
    if (path.includes('status')) return { models: MODEL_CATALOG }
    if (init.method === 'PUT') { puts.push(JSON.parse(init.body)); return { gatewayWritten: false } }
    const { primary, ...config } = JSON.parse(init.body)
    return { route: resolveDispatchRoute({ title: '', agent_config: JSON.stringify({ model: primary, ...config }) },
      { gateway: false, claude: () => false, codex: () => true, openai: true, minimax: true, anthropic: true, local: true }) }
  })
  render(<ModelsTab agent={{ id: 8, config: { model: { primary: 'sonnet', fallbacks: ['groq'] } } }} />)
  await screen.findByText(/claude-sonnet-4-6/, { selector: 'p' })
  fireEvent.change(screen.getByLabelText('Task runtime'), { target: { value: 'codex' } })
  expect(screen.getByText('Review changes')).toBeDisabled()
  await screen.findByText(/Codex requires/)
  fireEvent.change(screen.getByLabelText('Task model override'), { target: { value: 'openai/gpt-5.4' } })
  fireEvent.change(screen.getByLabelText('Reasoning effort'), { target: { value: 'high' } })
  await screen.findByText(/host CLI · high/)
  fireEvent.click(screen.getByText('Review changes'))
  fireEvent.click(screen.getByText('Cancel'))
  expect(puts).toHaveLength(0)
  expect(screen.getByLabelText('Task model override')).toHaveValue('')
  fireEvent.change(screen.getByLabelText('addFallbackModel'), { target: { value: 'openai/gpt-4.1' } })
  fireEvent.keyDown(screen.getByLabelText('addFallbackModel'), { key: 'Enter' })
  fireEvent.click(screen.getByLabelText('Move openai/gpt-4.1 up'))
  await waitFor(() => expect(screen.getByText('Review changes')).toBeEnabled())
  fireEvent.click(screen.getByText('Review changes'))
  fireEvent.click(screen.getByText('Apply changes'))
  await screen.findByText('Saved to Mission Control only.')
  expect(puts).toEqual([{ gateway_config: { model: { primary: 'sonnet', fallbacks: ['openai/gpt-4.1', 'groq'] },
    dispatchRuntime: 'auto', dispatchModel: '', dispatchEffort: '' }, write_to_gateway: true }])
})

it('clears options and ignores late catalog and preview results when changing agents', async () => {
  const pending: Array<(value: unknown) => void> = []
  api.mockImplementation((path, init) => !init.method && !path.includes('status') ? Promise.resolve({ agent: { id: Number(path.split('/').pop()) } }) : new Promise(resolve => pending.push(resolve)))
  const { rerender } = render(<ModelsTab agent={{ id: 1 }} />)
  await waitFor(() => expect(pending).toHaveLength(2))
  rerender(<ModelsTab agent={{ id: 2 }} />)
  await waitFor(() => expect(pending).toHaveLength(4))
  pending[0]({ models: [{ name: 'stale' }] })
  pending[1]({ route: { model: 'stale' } })
  pending[2]({ models: [{ name: 'current' }] })
  pending[3]({ route: { model: 'current' } })
  await screen.findByText('current', { selector: 'option' })
  expect(screen.queryByText(/stale/)).toBeNull()
})

it('keeps preferences workspace-only when host preview is unavailable', async () => {
  const put = vi.fn()
  api.mockImplementation(async (path, init) => {
    if (path.includes('status')) return { models: MODEL_CATALOG }
    if (init.method === 'POST') throw Object.assign(new Error('Forbidden'), { status: 403 })
    if (init.method === 'PUT') { put(JSON.parse(init.body)); return { gatewayWritten: false } }
    return { agent: { id: 8 } }
  })
  render(<ModelsTab agent={{ id: 8 }} />)
  await screen.findByText(/Host preview unavailable/)
  fireEvent.change(screen.getByLabelText('primaryModel'), { target: { value: 'openai/gpt-4.1' } })
  await waitFor(() => expect(screen.getByText('Review changes')).toBeEnabled())
  fireEvent.click(screen.getByText('Review changes'))
  fireEvent.click(screen.getByText('Apply changes'))
  await screen.findByText('Saved to Mission Control only.')
  expect(put).toHaveBeenCalledWith({ gateway_config: { model: { primary: 'openai/gpt-4.1', fallbacks: [] } }, write_to_gateway: false })
})

it('requires confirmation even when keeping saved preferences after an import conflict', async () => {
  const put = vi.fn()
  api.mockImplementation(async (path, init) => {
    if (path.includes('status')) return { models: MODEL_CATALOG }
    if (init.method === 'POST') return { route: { model: 'sonnet', runtime: 'direct', provider: 'anthropic', source: 'primary' } }
    if (init.method === 'PUT') { put(JSON.parse(init.body)); return { gatewayWritten: false } }
    return { agent: { id: 21, config: { _dispatchConflict: true, model: 'sonnet' } } }
  })
  render(<ModelsTab agent={{ id: 21, config: { _dispatchConflict: true, model: 'sonnet' } }} />)
  expect(screen.getByRole('alert')).toHaveTextContent('Dispatch is paused')
  await waitFor(() => expect(screen.getByText('Review changes')).toBeEnabled())
  fireEvent.click(screen.getByText('Review changes'))
  fireEvent.click(screen.getByText('Cancel'))
  expect(put).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Review changes'))
  fireEvent.click(screen.getByText('Apply changes'))
  await screen.findByText('Saved to Mission Control only.')
  expect(put).toHaveBeenCalledWith(expect.objectContaining({ confirm_dispatch_settings: true, write_to_gateway: false }))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps long selections and override guidance readable outside single-line controls', async () => {
  const primary = 'anthropic/claude-sonnet-4-6'
  const override = 'local/example/very-long-identifier'
  api.mockImplementation(async (path, init) => {
    if (path.includes('status')) return { models: MODEL_CATALOG }
    if (init.method === 'POST') return { route: { model: override, source: 'dispatchModel', runtime: 'direct' } }
    return { agent: { id: 8, config: { model: primary, dispatchModel: override } } }
  })
  render(<ModelsTab agent={{ id: 8, config: { model: primary, dispatchModel: override } }} />)
  expect(screen.getByLabelText('Task runtime')).toHaveDisplayValue('Default')
  expect(screen.getByRole('combobox', { name: 'primaryModel' })).toHaveValue(primary)
  expect(screen.getByText(primary, { selector: 'span' })).toBeVisible()
  const input = screen.getByLabelText('Task model override')
  expect(input).not.toHaveAttribute('placeholder')
  expect(input).toHaveAccessibleDescription(/very-long-identifier.*Leave blank/)
  await screen.findByText(/Source · task model override/)
  expect(screen.queryByText(/dispatchModel/)).toBeNull()
  fireEvent.change(input, { target: { value: '' } })
  expect(input).toHaveAccessibleDescription('Leave blank to use the primary model or runtime default.')
})

it('shows unsupported saved runtimes and keeps other edits on picker Escape', () => {
  api.mockImplementation(() => new Promise(() => {}))
  render(<ModelsTab agent={{ id: 8, config: { dispatchRuntime: 'unsupported-long-runtime' } }} />)
  const runtime = screen.getByLabelText('Task runtime')
  expect(runtime).toHaveDisplayValue('Unsupported')
  expect(runtime).toHaveAccessibleDescription('Unsupported runtime · unsupported-long-runtime')
  fireEvent.change(runtime, { target: { value: 'direct' } })
  const input = screen.getByLabelText('Task model override')
  fireEvent.change(input, { target: { value: 'local/new' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  fireEvent.keyDown(runtime, { key: 'Escape' })
  expect(runtime).toHaveValue('direct')
  expect(input).toHaveValue('local/new')
  fireEvent.keyDown(screen.getByText('Cancel'), { key: 'Escape' })
  expect(runtime).toHaveValue('unsupported-long-runtime')
})

const auth = vi.hoisted(() => ({ currentUser: { id: 61, workspace_id: 1, tenant_id: 2 } }))
vi.mock('@/store', () => ({ useMissionControl: (select: (state: typeof auth) => unknown) => select(auth) }))

it('discards reversed previews for the same agent and shows both saved and proposed values', async () => {
  const pending: Array<(value: unknown) => void> = []
  api.mockImplementation((_, init) => init.method === 'POST' ? new Promise(resolve => pending.push(resolve)) : Promise.resolve({ models: [], agent: { id: 52, config: { dispatchRuntime: 'direct', dispatchModel: 'openai/gpt-5.4' } } }))
  render(<ModelsTab agent={{ id: 52, config: { dispatchRuntime: 'direct', dispatchModel: 'openai/gpt-5.4' } }} />)
  await waitFor(() => expect(pending).toHaveLength(1))
  const runtime = screen.getByLabelText('Task runtime')
  fireEvent.change(runtime, { target: { value: 'openclaw' } })
  await waitFor(() => expect(pending).toHaveLength(2))
  fireEvent.change(runtime, { target: { value: 'codex' } })
  await waitFor(() => expect(pending).toHaveLength(3))
  pending[2]({ route: { model: 'latest', runtime: 'codex', source: 'dispatchModel' } })
  await screen.findByText(/latest/)
  pending[1]({ route: { model: 'wrong-route' } })
  pending[0]({ route: { model: 'old-route' } })
  fireEvent.click(screen.getByText('Review changes'))
  expect(screen.queryByText(/wrong-route|old-route/)).toBeNull()
  expect(screen.getByText(/Saved · Direct API/)).toBeVisible()
  expect(screen.getByText(/Proposed · Codex CLI/)).toBeVisible()
  expect(screen.getByText(/existing conversations/i)).toBeVisible()
  fireEvent.click(screen.getByText('Cancel'))
  expect(runtime).toHaveValue('direct')
  expect(api.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false)
})

it('recovers unsaved edits after failure and remount only in the same scope', async () => {
  const agent = { id: 53, config: { dispatchModel: 'sonnet' } }
  const save = vi.fn().mockRejectedValueOnce(new Error('private upstream text')).mockResolvedValue({ gatewayWritten: false })
  api.mockImplementation(async (path, init) => {
    if (path.includes('status')) return { models: MODEL_CATALOG }
    if (init.method === 'PUT') return save()
    if (init.method === 'POST') return { route: { model: 'test', source: 'primary' } }
    return { agent }
  })
  const edit = () => fireEvent.change(screen.getByLabelText('Task model override'), { target: { value: 'local/private-edit' } })
  const review = async () => {
    await waitFor(() => expect(screen.getByText('Review changes')).toBeEnabled())
    fireEvent.click(screen.getByText('Review changes'))
  }
  const first = render(<ModelsTab agent={agent} />)
  edit()
  await review()
  fireEvent.click(screen.getByText('Apply changes'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/Save failed/)
  expect(screen.queryByText(/private upstream/)).toBeNull()
  first.unmount()
  const second = render(<ModelsTab agent={agent} />)
  expect(screen.getByLabelText('Task model override')).toHaveValue('local/private-edit')
  await review()
  const apply = screen.getByText('Apply changes')
  fireEvent.click(apply)
  fireEvent.click(apply)
  await screen.findByText('Saved to Mission Control only.')
  expect(save).toHaveBeenCalledTimes(2)
  edit()
  fireEvent.change(screen.getByLabelText('Task model override'), { target: { value: 'other-draft' } })
  auth.currentUser = { ...auth.currentUser, workspace_id: 3 }
  second.rerender(<ModelsTab agent={agent} />)
  expect(screen.queryByDisplayValue('other-draft')).toBeNull()
})

it('keeps new input when a delayed saved snapshot arrives and prevents silent preview failure downgrade', async () => {
  let load!: (value: unknown) => void
  api.mockImplementation((path, init) => {
    if (path.includes('status')) return Promise.resolve({ models: MODEL_CATALOG })
    if (init.method === 'POST') return Promise.reject(new Error('offline'))
    return new Promise(resolve => { load = resolve })
  })
  render(<ModelsTab agent={{ id: 54 }} />)
  fireEvent.change(screen.getByLabelText('Task model override'), { target: { value: 'local/mine' } })
  load({ agent: { id: 54, config: { model: 'sonnet' } } })
  await screen.findByText(/Host preview unavailable/)
  expect(screen.getByLabelText('Task model override')).toHaveValue('local/mine')
  expect(screen.getByText('Review changes')).toBeDisabled()
  expect(screen.getByText('Retry preview')).toBeVisible()
})

it.each([true, false])('shows one receipt when apply settles before remount = %s', async before => {
  let finish!: () => void
  const agent = { id: 64, config: { dispatchRuntime: 'direct', dispatchModel: 'sonnet' } }
  const put = vi.fn(() => new Promise(resolve => {
    finish = () => {
      agent.config.dispatchModel = 'local/new'
      resolve({ gatewayWritten: false })
    }
  }))
  api.mockImplementation(async (path, init) => {
    if (path.includes('status')) return { models: MODEL_CATALOG }
    if (init.method === 'PUT') return put()
    if (init.method === 'POST') return { route: { model: 'test', source: 'dispatchModel' } }
    return { agent }
  })
  const first = render(<ModelsTab agent={agent} />)
  fireEvent.change(screen.getByLabelText('Task model override'), { target: { value: 'local/new' } })
  await waitFor(() => expect(screen.getByText('Review changes')).toBeEnabled())
  fireEvent.click(screen.getByText('Review changes'))
  fireEvent.click(screen.getByText('Apply changes'))
  first.unmount()
  if (before) {
    finish()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  render(<ModelsTab agent={agent} />)
  if (!before) {
    expect(screen.getByText('saving')).toBeDisabled()
    finish()
  }
  await screen.findByText('Saved to Mission Control only.')
  expect(screen.getByText('Review changes')).toBeDisabled()
  expect(put).toHaveBeenCalledOnce()
})
