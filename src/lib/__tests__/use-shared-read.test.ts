import { StrictMode } from 'react'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { apiFetch } from '../api-client'
import { useSharedRead } from '../use-shared-read'

const initial = useMissionControl.getState()
const user = { id: 1, username: 'test', display_name: 'Test', role: 'viewer' as const, workspace_id: 1 }
const path = '/api/agents?limit=5'
const request = vi.fn<typeof fetch>()
const settle = async () => { await act(async () => {}) }
const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

beforeEach(() => {
  vi.useFakeTimers()
  initial.setCurrentUser({ ...user })
  request.mockReset().mockImplementation(async () => Response.json(request.mock.calls.length))
  vi.stubGlobal('fetch', request)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
})

afterEach(() => {
  cleanup()
  useMissionControl.setState(initial, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('shares bootstrap and the shortest visible cadence without unrelated renders', async () => {
  let renders = 0
  const slow = renderHook(() => {
    renders++
    return useSharedRead<number>(path, 2000)
  }, { wrapper: StrictMode })
  const fast = renderHook(() => useSharedRead<number>(path, 1000))
  await settle()
  expect(request).toHaveBeenCalledTimes(1)
  expect(slow.result.current.data).toBe(1)
  expect(fast.result.current.data).toBe(1)
  const before = renders
  for (let i = 0; i < 100; i++) act(() => initial.setLastMessage(i))
  expect(renders - before).toBe(0)
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(3)
  fast.unmount()
  await advance(1999)
  expect(request).toHaveBeenCalledTimes(3)
  await advance(1)
  expect(slow.result.current.data).toBe(4)
  slow.unmount()
  await advance(4000)
  expect(request).toHaveBeenCalledTimes(4)
})

it('separates filters, clears synchronously on tenant changes and rejects obsolete responses', async () => {
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const first = renderHook(() => useSharedRead<number>(path, 1000))
  const other = renderHook(() => useSharedRead<number>('/api/agents?limit=6', 1000))
  await settle()
  expect(other.result.current.data).toBe(2)
  const staleRefresh = first.result.current.refresh
  act(() => useMissionControl.setState({ activeTenant: { id: 2, slug: 'b', display_name: 'B', status: 'active', linux_user: 'test' } }))
  expect(other.result.current.data).toBeUndefined()
  await settle()
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(first.result.current.data).toBe(3)
  await act(async () => { finish(Response.json(999)); await staleRefresh() })
  expect(first.result.current.data).toBe(3)
  expect(request).toHaveBeenCalledTimes(4)
  act(() => initial.setCurrentUser(null))
  expect(first.result.current.data).toBeUndefined()
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(4)
  act(() => initial.setCurrentUser({ ...user, workspace_id: 2 }))
  await settle()
  expect(first.result.current.data).toBe(5)
})

it('refreshes once per gap and reconnect and defers all hidden work until visible', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const first = renderHook(() => useSharedRead<number>(path, 1000))
  renderHook(() => useSharedRead<number>(path, 1000))
  await advance(3000)
  expect(request).not.toHaveBeenCalled()
  const toggle = async (value: boolean) => {
    hidden.mockReturnValue(value)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  }
  await toggle(false)
  expect(first.result.current.data).toBe(1)
  await act(async () => { window.dispatchEvent(new Event('mc:stream-gap')) })
  expect(first.result.current.data).toBe(2)
  await act(async () => initial.setConnection({ isConnected: true }))
  expect(first.result.current.data).toBe(3)
  await act(async () => initial.setConnection({ sseConnected: true }))
  expect(first.result.current.data).toBe(4)
  await toggle(true)
  act(() => initial.setConnection({ sseConnected: false }))
  act(() => initial.setConnection({ sseConnected: true }))
  await advance(4000)
  expect(request).toHaveBeenCalledTimes(4)
  await toggle(false)
  expect(first.result.current.data).toBe(5)
})

it('drops forbidden data, retries, and fences logout until a new session arrives', async () => {
  const hook = renderHook(() => useSharedRead<number>(path, 1000))
  await settle()
  request.mockResolvedValueOnce(Response.json({}, { status: 403 }))
  await advance(1000)
  expect(hook.result.current.data).toBeUndefined()
  expect(hook.result.current.error).toMatchObject({ status: 403 })
  await advance(1000)
  expect(hook.result.current.data).toBe(3)
  await act(async () => { await apiFetch('/api/auth/logout', { method: 'POST' }) })
  expect(hook.result.current.data).toBeUndefined()
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(4)
  act(() => initial.setCurrentUser({ ...user }))
  await settle()
  expect(hook.result.current.data).toBe(5)
  act(() => { window.dispatchEvent(new Event('mc:auth-expired')) })
  expect(hook.result.current.data).toBeUndefined()
})

it('clears deleted records and recovers after a stalled request', async () => {
  const hook = renderHook(() => useSharedRead<number>(path, 4000))
  await settle()
  expect(hook.result.current.data).toBe(1)
  request.mockResolvedValueOnce(Response.json({}, { status: 404 }))
  await advance(4000)
  expect(hook.result.current.data).toBeUndefined()
  expect(hook.result.current.error).toMatchObject({ status: 404 })
  request.mockImplementationOnce(() => new Promise<Response>(() => {}))
  await advance(36_000)
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true)
  expect(hook.result.current.data).toBe(4)
  expect(hook.result.current.error).toBeNull()
})

it('rejects a late 401 after resnapshotting a real gateway sequence gap', async () => {
  const { useWebSocket } = await import('../websocket')
  let socket!: FakeSocket
  class FakeSocket {
    static OPEN = 1
    static CONNECTING = 0
    constructor() { socket = this }
    close() {}
    onmessage!: (event: MessageEvent) => void
  }
  vi.stubGlobal('WebSocket', FakeSocket)
  const gateway = renderHook(() => useWebSocket())
  act(() => gateway.result.current.connect('ws://localhost'))
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const hook = renderHook(() => useSharedRead<number>(path, 2000))
  await settle()
  const send = async (seq: number) => {
    await act(async () => {
      socket.onmessage(new MessageEvent('message', { data: JSON.stringify({ type: 'event', event: 'tick', seq }) }))
    })
  }
  await send(10)
  await send(11)
  expect(request).toHaveBeenCalledTimes(1)
  await send(13)
  expect(hook.result.current.data).toBe(2)
  await act(async () => { finish(Response.json({}, { status: 401 })) })
  expect(hook.result.current.data).toBe(2)
  act(() => gateway.result.current.disconnect())
})

it('waits for authorization, shares a mutation refresh and ignores the earlier result', async () => {
  initial.setCurrentUser(null)
  const first = renderHook(() => useSharedRead<number>(path, 1000))
  const second = renderHook((enabled: boolean) => useSharedRead<number>(enabled ? path : null, 1000),
    { initialProps: false })
  await settle()
  expect(request).not.toHaveBeenCalled()
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  act(() => initial.setCurrentUser({ ...user }))
  await settle()
  second.rerender(true)
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => { await first.result.current.refresh() })
  await act(async () => { finish(Response.json(999)) })
  expect(first.result.current.data).toBe(2)
  expect(second.result.current.data).toBe(2)
  second.rerender(false)
  expect(second.result.current.data).toBeUndefined()
  expect(first.result.current.data).toBe(2)
})

it('retains one bootstrap across manual, polling and SSE mode changes', async () => {
  const timer = vi.spyOn(globalThis, 'setInterval')
  const hook = renderHook((interval: number | null) => useSharedRead<number>('/api/agents', interval),
    { initialProps: null as number | null, wrapper: StrictMode })
  await settle()
  expect(hook.result.current.data).toBe(1)
  await advance(60_000)
  expect(timer).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => { await hook.result.current.refresh() })
  expect(hook.result.current.data).toBe(2)
  hook.rerender(1000)
  await advance(999)
  expect(hook.result.current.data).toBe(2)
  expect(request).toHaveBeenCalledTimes(2)
  await advance(1)
  expect(hook.result.current.data).toBe(3)
  hook.rerender(null)
  await advance(60_000)
  expect(hook.result.current.data).toBe(3)
  expect(request).toHaveBeenCalledTimes(3)
  await act(async () => initial.setConnection({ sseConnected: true }))
  await advance(60_000)
  expect(hook.result.current.data).toBe(4)
  expect(request).toHaveBeenCalledTimes(4)
  act(() => initial.setCurrentUser({ ...user, workspace_id: 2 }))
  expect(hook.result.current.data).toBeUndefined()
  await settle()
  expect(hook.result.current.data).toBe(5)
})

it('shares a pending bootstrap, stops the last poller and keeps hidden agents separate', async () => {
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const manual = renderHook((interval: number | null) => useSharedRead<number>('/api/agents', interval),
    { initialProps: 1000 as number | null })
  await settle()
  manual.rerender(null)
  const poller = renderHook(() => useSharedRead<number>('/api/agents', 2000))
  const hidden = renderHook(() => useSharedRead<number>('/api/agents?show_hidden=true', null))
  await settle()
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/agents', '/api/agents?show_hidden=true'])
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false)
  await act(async () => { finish(Response.json(1)) })
  expect(manual.result.current.data).toBe(1)
  expect(poller.result.current.data).toBe(1)
  expect(hidden.result.current.data).toBe(2)
  await advance(2000)
  expect(manual.result.current.data).toBe(3)
  poller.unmount()
  await advance(60_000)
  expect(request).toHaveBeenCalledTimes(3)
  await act(async () => { await manual.result.current.refresh() })
  expect(manual.result.current.data).toBe(4)
  expect(hidden.result.current.data).toBe(2)
})

it.each([
  { page: 'Tasks', paths: ['/api/agents', '/api/projects'], delay: 3 },
  { page: 'Agents', paths: ['/api/projects'], delay: 1 },
])('starts $page reads once on early SSE open and replaces them on reconnect', async ({ paths, delay }) => {
  const { useServerEvents } = await import('../use-server-events')
  const sources: FakeSource[] = []
  class FakeSource {
    constructor() { sources.push(this) }
    onopen!: () => void
    onerror!: () => void
    close() {}
  }
  vi.stubGlobal('EventSource', FakeSource)
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const pending: Array<(response: Response) => void> = []
  request.mockImplementation(() => new Promise(resolve => pending.push(resolve)))
  renderHook(() => useServerEvents())
  // Replay the 320x640 touch trace. Tasks preloads both paths, Agents only projects.
  const shell = paths.map(url => renderHook(() => useSharedRead<number>(url, null)))
  await advance(delay)
  expect(request).not.toHaveBeenCalled()
  act(() => sources[0].onopen())
  await advance(20)
  expect(request.mock.calls.map(([url]) => url)).toEqual(paths)
  expect(request.mock.calls.every(([, options]) => !options?.signal?.aborted)).toBe(true)

  act(() => sources[0].onerror())
  await advance(1000)
  await act(async () => sources[1].onopen())
  expect(request.mock.calls.map(([url]) => url)).toEqual([...paths, ...paths])
  expect(request.mock.calls.slice(0, paths.length).every(([, options]) => options?.signal?.aborted)).toBe(true)
  await act(async () => { pending.slice(paths.length).forEach(resolve => resolve(Response.json(2))) })
  await act(async () => { pending.slice(0, paths.length).forEach(resolve => resolve(Response.json(1))) })
  for (const hook of shell) expect(hook.result.current.data).toBe(2)
})

it('replaces a slow pre-stream snapshot when the first SSE open misses a mutation', async () => {
  vi.stubGlobal('EventSource', class {})
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const hook = renderHook(() => useSharedRead<number>('/api/projects', null))
  await advance(16)
  expect(request).toHaveBeenCalledTimes(1)
  // The pending GET captured version 1. Version 2 was written before SSE opened.
  await act(async () => initial.setConnection({ sseConnected: true }))
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(hook.result.current.data).toBe(2)
  await act(async () => { finish(Response.json(1)) })
  expect(hook.result.current.data).toBe(2)
})

it('cancels the initial SSE wait on a scope reset or explicit refresh', async () => {
  vi.stubGlobal('EventSource', class {})
  const hook = renderHook(() => useSharedRead<number>('/api/agents?show_hidden=true', null))
  await advance(5)
  act(() => initial.setCurrentUser(null))
  await advance(20)
  expect(request).not.toHaveBeenCalled()
  act(() => initial.setCurrentUser({ ...user, workspace_id: 2 }))
  await advance(5)
  await act(async () => { await hook.result.current.refresh() })
  expect(hook.result.current.data).toBe(1)
  await advance(20)
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/agents?show_hidden=true'])
})

it('coalesces simultaneous recoveries per filter and keeps stale data marked until success', async () => {
  initial.setConnection({ isConnected: true, sseConnected: true })
  const agents = renderHook(() => useSharedRead<number>('/api/agents', null))
  renderHook(() => useSharedRead<number>('/api/agents', null))
  const hidden = renderHook(() => useSharedRead<number>('/api/agents?show_hidden=true', null))
  await settle()
  act(() => initial.setConnection({ sseConnected: false, isConnected: false }))
  const stale = agents.result.current.isStale
  let finish!: (response: Response) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await act(async () => {
    initial.setConnection({ isConnected: true })
    initial.setConnection({ sseConnected: true })
  })
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    '/api/agents', '/api/agents?show_hidden=true', '/api/agents', '/api/agents?show_hidden=true',
  ])
  expect(stale).toBe(true)
  expect(agents.result.current.isStale).toBe(true)
  expect(agents.result.current.data).toBe(1)
  expect(hidden.result.current.isStale).toBe(false)
  await act(async () => { finish(Response.json(3)) })
  expect(agents.result.current.isStale).toBe(false)
  expect(agents.result.current.data).toBe(3)
  expect(request.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true)
})

it.each(['sseConnected', 'isConnected'] as const)('recovers once from independent %s loss', async flag => {
  initial.setConnection({ isConnected: true, sseConnected: true })
  const hook = renderHook(() => useSharedRead<number>(path, null))
  await settle()
  act(() => initial.setConnection({ [flag]: false }))
  expect(hook.result.current.isStale).toBe(true)
  request.mockResolvedValueOnce(Response.json({}, { status: 503 }))
  await act(async () => initial.setConnection({ [flag]: true }))
  expect(request).toHaveBeenCalledTimes(2)
  expect(hook.result.current.isStale).toBe(true)
  await act(async () => { await hook.result.current.refresh() })
  expect(hook.result.current.isStale).toBe(false)
  expect(hook.result.current.data).toBe(3)
})
