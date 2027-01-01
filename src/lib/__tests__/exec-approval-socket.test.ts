import { act, renderHook } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { useWebSocket } from '@/lib/websocket'
import { useMissionControl } from '@/store'
import { submitApproval } from '@/lib/exec-approval-decision'

beforeEach(() => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_key: string, run: () => void) => run(),
  } })
})

vi.mock('@/lib/device-identity', () => ({ getCachedDeviceToken: () => undefined }))

it('requires a current handshake and matching resolution, and fences a changed workspace', () => {
  class Socket {
    static OPEN = 1
    static CONNECTING = 0
    readyState = 1
    send = vi.fn<(frame: string) => void>()
    close = vi.fn()
    onmessage!: (event: { data: string }) => void
    emit(frame: object) {
      act(() => this.onmessage({ data: JSON.stringify(frame) }))
    }
  }
  const socket = new Socket()
  vi.stubGlobal('WebSocket', class extends Socket { constructor() { super(); return socket } })
  const { result, unmount } = renderHook(useWebSocket)
  const store = useMissionControl.getState
  const requested = { type: 'event', event: 'exec.approval.requested', payload: { id: 'abc', request: { command: 'sample' } } }
  try {
    act(() => result.current.connect('ws://fixture.invalid'))
    socket.emit(requested)
    expect(store().execApprovals).toHaveLength(0)
    socket.emit({ type: 'event', event: 'connect.challenge', payload: {} })
    const connect = JSON.parse(socket.send.mock.calls[0][0])
    socket.emit({ type: 'res', id: connect.id, ok: true })
    act(() => store().setCurrentUser({ id: 2, workspace_id: 3, username: 'test', display_name: 'Test', role: 'operator' }))
    socket.emit(requested)
    const a = store().execApprovals[0]
    act(() => submitApproval(a, 'deny', result.current.sendMessage))
    const rpc = JSON.parse(socket.send.mock.calls[1][0])
    expect(rpc).toMatchObject({ method: 'exec.approval.resolve', params: { id: 'abc', decision: 'deny' } })
    socket.emit({ type: 'res', id: rpc.id, ok: true })
    socket.emit(requested)
    expect(store().execApprovals[0].status).toBe('pending')
    socket.emit({ type: 'event', event: 'exec.approval.resolved', payload: { id: 'abc', decision: 'deny', resolvedBy: 'Sam' } })
    expect(store().execApprovals[0]).toMatchObject({ status: 'denied', receipt: { actor: 'Sam' } })
    act(() => store().setCurrentUser({ id: 2, workspace_id: 4, username: 'test', display_name: 'Test', role: 'operator' }))
    socket.emit(requested)
    expect(store().execApprovals).toHaveLength(0)
    expect(socket.send).toHaveBeenCalledTimes(2)
  } finally {
    act(() => result.current.disconnect())
    unmount()
    vi.unstubAllGlobals()
    localStorage.clear()
    store().setCurrentUser(null)
    store().setExecApprovals([])
  }
})
