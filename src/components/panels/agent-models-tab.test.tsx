import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ModelsTab } from './agent-models-tab'
import { resolveDispatchRoute } from '@/lib/dispatch-route'
import { MODEL_CATALOG } from '@/lib/models'

const api = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({ apiFetch: api }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
afterEach(() => { cleanup(); api.mockReset() })

it('stages and cancels switches and saves the displayed draft only after confirmation', async () => {
  const puts: unknown[] = []
  api.mockImplementation(async (path, init) => {
    if (!init.method && !path.includes('status')) return {}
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
  api.mockImplementation((path, init) => !init.method && !path.includes('status') ? Promise.resolve({}) : new Promise(resolve => pending.push(resolve)))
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
    if (init.method === 'POST') throw new Error('Forbidden')
    if (init.method === 'PUT') put(JSON.parse(init.body))
    return {}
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
    if (init.method === 'PUT') put(JSON.parse(init.body))
    return {}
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
    return {}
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
