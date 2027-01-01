import { disconnectApprovals, receiveResolution, rejectApproval, submitApproval } from '@/lib/exec-approval-decision'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ExecApprovalOverlay } from '@/components/modals/exec-approval-overlay'
import { ExecApprovalPanel } from '@/components/panels/exec-approval-panel'
import { useMissionControl, type ExecApprovalRequest } from '@/store'

const send = vi.hoisted(() => vi.fn(() => true))
beforeEach(() => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_key: string, run: () => void) => run(),
  } })
})

vi.mock('@/lib/websocket', () => ({ useWebSocket: () => ({ sendMessage: send }) }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

const request: ExecApprovalRequest = {
  source: 1, gatewayGeneration: 1, id: 'fixture', command: 'sample', sessionId: 'session', toolName: 'exec',
  risk: 'medium', toolArgs: {}, createdAt: 100, status: 'pending',
}
const store = useMissionControl.getState
afterEach(() => {
  cleanup()
  localStorage.clear()
  store().setExecApprovals([])
  vi.clearAllMocks()
  vi.useRealTimers()
})

it('keeps an execution pending after a socket write across both views', () => {
  store().addExecApproval(request)
  render(<><ExecApprovalOverlay /><ExecApprovalPanel /></>)
  fireEvent.click(screen.getAllByText('allowOnce')[0])
  expect(send).toHaveBeenCalledTimes(1)
  expect(store().execApprovals[0].status).toBe('pending')
})

it('blocks repeat clicks, remounts and retries after a lost receipt, then reconciles a late decision', () => {
  vi.useFakeTimers()
  store().addExecApproval(request)
  const view = render(<ExecApprovalOverlay />)
  fireEvent.click(screen.getByText('deny'))
  submitApproval(request, 'allow-always', send)
  expect(screen.getByRole('status')).toHaveTextContent('Waiting')
  view.unmount()
  render(<ExecApprovalPanel />)
  act(() => vi.advanceTimersByTime(10000))
  expect(screen.getByRole('status')).toHaveTextContent('unknown')
  expect(screen.queryByText('deny')).toBeNull()
  act(() => receiveResolution(1, { id: request.id, decision: 'allow-once', resolvedBy: 'Casey', ts: 200 }))
  expect(screen.getByRole('status')).toHaveTextContent('different decision')
  expect(screen.getByRole('status')).toHaveTextContent('Casey')
  expect(screen.getByRole('status').querySelector('time')).toHaveAttribute('datetime', new Date(200).toISOString())
  expect(send).toHaveBeenCalledTimes(1)
})

it('expires at the deadline even before the UI timer runs', () => {
  vi.useFakeTimers()
  const a = { ...request, expiresAt: Date.now() + 1 }
  store().addExecApproval(a)
  render(<ExecApprovalOverlay />)
  vi.setSystemTime(a.expiresAt)
  fireEvent.click(screen.getByText('deny'))
  expect(screen.getByRole('status')).toHaveTextContent('statusExpired')
  expect(send).not.toHaveBeenCalled()
})

it('ignores a different socket or request and never infers approval from an unsupported decision', () => {
  store().addExecApproval(request)
  receiveResolution(2, { id: request.id, decision: 'allow-once' })
  receiveResolution(1, { id: 'other', decision: 'allow-once' })
  expect(store().execApprovals[0].status).toBe('pending')
  receiveResolution(1, { id: request.id, decision: 'maybe' })
  expect(store().execApprovals[0].status).toBe('unknown')
  receiveResolution(1, { id: request.id, decision: 'deny' })
  expect(store().execApprovals[0].status).toBe('denied')
  receiveResolution(1, { id: request.id, decision: 'allow-always' })
  expect(store().execApprovals[0]).toMatchObject({ status: 'conflict', receipt: undefined })
})

it('locks a changed request and rejects an old card', () => {
  store().addExecApproval(request)
  store().addExecApproval({ ...request, command: 'changed' })
  submitApproval(request, 'allow-once', send)
  expect(store().execApprovals[0].status).toBe('conflict')
  expect(send).not.toHaveBeenCalled()
})

it('does not resubmit when a write throws and the request is replayed', () => {
  store().addExecApproval(request)
  send.mockImplementationOnce(() => { throw new Error('lost') })
  submitApproval(request, 'deny', send)
  expect(store().execApprovals[0].status).toBe('unknown')
  store().setExecApprovals([request])
  submitApproval(request, 'deny', send)
  expect(send).toHaveBeenCalledTimes(1)
  expect(store().execApprovals[0].status).toBe('unknown')
})

it('recovers an unsubmitted replay after reconnect and rejects the previous socket', () => {
  store().addExecApproval(request)
  disconnectApprovals()
  expect(store().execApprovals[0].status).toBe('stale')
  store().addExecApproval({ ...request, source: 2 })
  receiveResolution(1, { id: request.id, decision: 'deny' })
  expect(store().execApprovals[0]).toMatchObject({ status: 'pending', source: 2 })
  receiveResolution(2, { id: request.id, decision: 'allow-always' })
  receiveResolution(2, { id: request.id, decision: 'allow-always', ts: 900, resolvedBy: 'Rae' })
  expect(store().execApprovals[0].receipt).toEqual({ decision: 'allow-always', actor: 'Rae', time: 900 })
})

it('only applies a matching RPC conflict and cannot overwrite a competing decision', () => {
  store().addExecApproval(request)
  submitApproval(request, 'allow-once', send)
  const rpc = store().execApprovals[0].attempt!.rpc
  rejectApproval('other', 'CONFLICT')
  expect(store().execApprovals[0].status).toBe('pending')
  rejectApproval(rpc, 'ALREADY_RESOLVED')
  expect(store().execApprovals[0].status).toBe('conflict')
  submitApproval(store().execApprovals[0], 'allow-always', send)
  expect(send).toHaveBeenCalledTimes(1)
})

it('does not send if a reviewer wins while waiting for the browser lock', () => {
  let release!: () => void
  vi.spyOn(navigator.locks, 'request').mockImplementationOnce(async (_name, callback) => {
    release = callback as () => void
  })
  store().addExecApproval(request)
  submitApproval(request, 'allow-once', send)
  receiveResolution(1, { id: request.id, decision: 'deny', resolvedBy: 'Alex' })
  release()
  expect(send).not.toHaveBeenCalled()
  expect(store().execApprovals[0].status).toBe('denied')
})

it('reconciles an uncertain send only after matching replay on the same gateway', () => {
  store().addExecApproval(request)
  submitApproval(request, 'deny', send)
  disconnectApprovals()
  const receipt = { id: request.id, decision: 'deny', resolvedBy: 'Lee' }
  receiveResolution(2, receipt)
  expect(store().execApprovals[0].status).toBe('unknown')
  store().addExecApproval({ ...request, source: 2 })
  submitApproval(store().execApprovals[0], 'allow-once', send)
  expect(store().execApprovals[0]).toMatchObject({ status: 'unknown', attempt: { decision: 'deny' } })
  receiveResolution(2, receipt)
  expect(store().execApprovals[0].status).toBe('denied')
  expect(send).toHaveBeenCalledTimes(1)
})

it('does not trust an identical replay from a different gateway', () => {
  store().addExecApproval(request)
  submitApproval(request, 'deny', send)
  disconnectApprovals()
  store().addExecApproval({ ...request, source: 2, gatewayGeneration: 2 })
  receiveResolution(2, { id: request.id, decision: 'allow-once' })
  expect(store().execApprovals[0].status).toBe('conflict')
  expect(send).toHaveBeenCalledTimes(1)
})
