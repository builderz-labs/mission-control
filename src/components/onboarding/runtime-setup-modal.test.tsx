import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { RuntimeSetupModal } from './runtime-setup-modal'

const api = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({ apiFetch: api, ApiError: Error }))
afterEach(() => { cleanup(); api.mockReset() })

it('clears key and custom model on switch, resets on cancel and restores keyboard focus', async () => {
  api.mockResolvedValue({ hookInstalled: true })
  const trigger = document.createElement('button')
  document.body.append(trigger)
  trigger.focus()
  const close = vi.fn()
  const { unmount } = render(<RuntimeSetupModal runtime="hermes" onClose={close} onComplete={vi.fn()} />)
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Set up hermes')
  expect(screen.getByLabelText('Close setup')).toHaveFocus()
  const provider = await screen.findByLabelText('Provider')
  fireEvent.change(screen.getByLabelText(/Anthropic API key/), { target: { value: 'synthetic' } })
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: '' } })
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'old-id' } })
  fireEvent.change(provider, { target: { value: 'openai' } })
  expect(screen.queryByLabelText('Model ID')).toBeNull()
  expect(screen.getByLabelText('Authentication')).toHaveValue('device')
  expect(screen.getByLabelText('Model')).toHaveValue('gpt-4.1')
  fireEvent.change(screen.getByLabelText('Authentication'), { target: { value: 'key' } })
  expect(screen.getByLabelText(/OpenAI API key/)).toHaveValue('')
  fireEvent.change(screen.getByLabelText(/OpenAI API key/), { target: { value: 'synthetic' } })
  fireEvent.click(screen.getByText('Review changes'))
  expect(screen.queryByText(/synthetic/)).toBeNull()
  fireEvent.click(screen.getByText('Cancel'))
  expect(screen.getByLabelText(/OpenAI API key/)).toHaveValue('')
  expect(api.mock.calls.every(([, init]) => !init?.method)).toBe(true)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(close).toHaveBeenCalledOnce()
  unmount()
  expect(trigger).toHaveFocus()
  trigger.remove()
})

it('applies the selected model and provider only after confirmation and clears failed credentials', async () => {
  const writes: object[] = []
  api.mockImplementation(async (_, init) => {
    if (!init) return { hookInstalled: true }
    writes.push(JSON.parse(init.body))
    return { success: writes.length < 3 }
  })
  render(<RuntimeSetupModal runtime="hermes" onClose={vi.fn()} onComplete={vi.fn()} />)
  fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'google' } })
  fireEvent.change(screen.getByLabelText(/Google AI API key/), { target: { value: 'synthetic' } })
  fireEvent.click(screen.getByText('Review changes'))
  expect(writes).toHaveLength(0)
  fireEvent.click(screen.getByText('Apply changes'))
  await screen.findByRole('alert')
  expect(writes).toEqual([
    { action: 'set-env', key: 'GOOGLE_API_KEY', value: 'synthetic' },
    { action: 'run-command', command: 'hermes config set model.provider google' },
    { action: 'run-command', command: 'hermes config set model.default gemini-2.5-pro' },
  ])
  expect(screen.getByLabelText(/Google AI API key/)).toHaveValue('')
})

it('keeps configuration detection separate from verified login', async () => {
  api.mockResolvedValue({ runtimes: [{ id: 'codex', authenticated: true, evidence: { configured: true, authenticated: null } }] })
  render(<RuntimeSetupModal runtime="codex" onClose={vi.fn()} onComplete={vi.fn()} />)
  expect(await screen.findByText('Codex CLI configuration detected')).toBeVisible()
  expect(screen.getByText('Login and provider access have not been verified.')).toBeVisible()
})
