import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMissionControl } from '@/store'
import { useSmartPoll } from '@/lib/use-smart-poll'

const initialState = useMissionControl.getState()

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  useMissionControl.setState(initialState, true)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('keeps the two-second poll cadence without rendering for unrelated store writes', () => {
  const poll = vi.fn()
  const render = vi.fn()
  renderHook(function useProbe() {
    render()
    useSmartPoll(poll, 2000)
  })
  render.mockClear()

  for (let i = 0; i < 100; i++) {
    act(() => {
      if (i % 2) initialState.setConnection({ latency: i })
      else initialState.setLastMessage({ sequence: i })
      vi.advanceTimersByTime(100)
    })
  }

  expect(poll).toHaveBeenCalledTimes(6)
  expect(render.mock.calls.length).toBe(0)
})

it('bootstraps while connected and resumes only when both transports disconnect', () => {
  initialState.setConnection({ isConnected: true, sseConnected: true })
  const poll = vi.fn()
  renderHook(() => useSmartPoll(poll, 1000, { pauseWhenConnected: true, pauseWhenSseConnected: true }))
  expect(poll).toHaveBeenCalledTimes(1)
  act(() => initialState.setConnection({ isConnected: false }))
  act(() => { vi.advanceTimersByTime(1000) })
  expect(poll).toHaveBeenCalledTimes(1)
  act(() => initialState.setConnection({ sseConnected: false }))
  act(() => { vi.advanceTimersByTime(1000) })
  expect(poll).toHaveBeenCalledTimes(2)
  act(() => initialState.setConnection({ isConnected: true }))
  act(() => { vi.advanceTimersByTime(1000) })
  expect(poll).toHaveBeenCalledTimes(2)
})

it('resumes with the latest callback after a hidden interval and stops on unmount', () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get')
  const first = vi.fn()
  const next = vi.fn()
  const { rerender, unmount } = renderHook((poll) => useSmartPoll(poll, 1000), { initialProps: first })
  visibility.mockReturnValue('hidden')
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  rerender(next)
  act(() => { vi.advanceTimersByTime(3000) })
  expect(first).toHaveBeenCalledTimes(1)
  expect(next).not.toHaveBeenCalled()
  visibility.mockReturnValue('visible')
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(next).toHaveBeenCalledTimes(1)
  unmount()
  act(() => { vi.advanceTimersByTime(1000) })
  expect(next).toHaveBeenCalledTimes(1)
})

it('gates manual and periodic polls on enablement and WebSocket recovery', () => {
  const poll = vi.fn()
  const { result, rerender } = renderHook(
    (enabled) => useSmartPoll(poll, 1000, { enabled, pauseWhenDisconnected: true }),
    { initialProps: false },
  )
  act(() => result.current())
  expect(poll).not.toHaveBeenCalled()
  rerender(true)
  expect(poll).toHaveBeenCalledTimes(1)
  act(() => result.current())
  act(() => { vi.advanceTimersByTime(1000) })
  expect(poll).toHaveBeenCalledTimes(1)
  act(() => initialState.setConnection({ isConnected: true }))
  act(() => result.current())
  expect(poll).toHaveBeenCalledTimes(2)
  act(() => { vi.advanceTimersByTime(1000) })
  expect(poll).toHaveBeenCalledTimes(3)
  rerender(false)
  act(() => result.current())
  act(() => { vi.advanceTimersByTime(1000) })
  expect(poll).toHaveBeenCalledTimes(3)
})
