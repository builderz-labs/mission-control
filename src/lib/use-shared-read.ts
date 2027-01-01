'use client'

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { type CurrentUser, useMissionControl } from '@/store'
import { ApiError, apiFetch } from './api-client'

type Listener = () => void
type Snapshot = { data: unknown; error: Error | null; isStale: boolean }
const empty: Snapshot = { data: undefined, error: null, isStale: false }
const reads = new Map<string, SharedRead>()
const observers = new Set<Listener>()
let revision = 0
const expiredUsers = new WeakSet<CurrentUser>()
let stopWatching: (() => void) | undefined

class SharedRead {
  snapshot = empty
  listeners = new Map<Listener, { current: number | null }>()
  private timer?: ReturnType<typeof setInterval>
  private interval?: number
  private pending?: AbortController
  private recoveryQueued = false
  private lostDuringRead = false
  private bootstrapTimer?: ReturnType<typeof setTimeout>
  private deadline?: ReturnType<typeof setTimeout>

  constructor(readonly path: string) {}

  schedule() {
    let interval: number | undefined
    for (const { current } of this.listeners.values()) {
      if (current !== null && (interval === undefined || current < interval)) interval = current
    }
    if (this.interval === interval) return
    clearInterval(this.timer)
    this.interval = interval
    if (interval === undefined) return
    this.timer = setInterval(() => {
      if (!this.pending) this.refresh()
    }, interval)
  }

  markStale() {
    this.lostDuringRead = true
    if (this.snapshot.data === undefined || this.snapshot.isStale) return
    this.snapshot = { ...this.snapshot, isStale: true }
    this.listeners.forEach((_, notify) => notify())
  }

  recover() {
    this.markStale()
    this.stop()
    if (document.hidden) return
    this.schedule()
    // Both transports can recover in the same turn. Fence old reads now,
    // then issue one GET after all synchronous connection updates.
    this.recoveryQueued = true
    void Promise.resolve().then(() => {
      if (this.recoveryQueued) void this.refresh()
    })
  }

  stop() {
    this.recoveryQueued = false
    clearTimeout(this.bootstrapTimer)
    clearInterval(this.timer)
    this.interval = undefined
    clearTimeout(this.deadline)
    this.pending?.abort()
    this.pending = undefined
  }

  bootstrap() {
    if (this.recoveryQueued || this.pending || this.snapshot !== empty || document.hidden || reads.get(this.path) !== this) return
    // Give the initial SSE handshake one frame budget to start the snapshot.
    // If it takes longer, fetch anyway. A later open must replace that read
    // because SSE cannot replay changes that occurred before it connected.
    if (typeof EventSource !== 'undefined' && useMissionControl.getState().connection.sseConnected === undefined) {
      this.bootstrapTimer = setTimeout(() => { void this.refresh() }, 16)
    } else {
      void this.refresh()
    }
  }

  async refresh() {
    if (document.hidden || reads.get(this.path) !== this) return
    this.recoveryQueued = false
    this.lostDuringRead = false
    clearTimeout(this.bootstrapTimer)
    clearTimeout(this.deadline)
    this.pending?.abort()
    const request = new AbortController()
    this.pending = request
    this.deadline = setTimeout(() => {
      request.abort()
      this.pending = undefined
      this.snapshot = { data: this.snapshot.data, error: new Error('Shared read timed out'), isStale: this.snapshot.data !== undefined }
      this.listeners.forEach((_, notify) => notify())
    }, 30_000)
    try {
      const data = await apiFetch(this.path, { signal: request.signal, cache: 'no-store' })
      if (request.signal.aborted) return
      this.snapshot = { data, error: null, isStale: this.lostDuringRead }
    } catch (error) {
      if (request.signal.aborted) return
      const data = error instanceof ApiError && error.status >= 400 && error.status < 500 ? undefined : this.snapshot.data
      this.snapshot = {
        data,
        isStale: data !== undefined,
        error: error instanceof Error ? error : new Error(String(error)),
      }
    }
    clearTimeout(this.deadline)
    this.pending = undefined
    this.listeners.forEach((_, notify) => notify())
  }
}

function resetScope() {
  reads.forEach(read => read.stop())
  reads.clear()
  revision++
  observers.forEach(notify => notify())
}

function expire() {
  const user = useMissionControl.getState().currentUser
  if (user) expiredUsers.add(user)
  resetScope()
}

function resnapshot() {
  reads.forEach(read => read.recover())
}

// Observe transitions synchronously, including A -> B -> A within a React batch.
function observeScope(notify: Listener) {
  observers.add(notify)
  if (observers.size === 1) {
    stopWatching = useMissionControl.subscribe((next, prev) => {
      if (next.currentUser !== prev.currentUser ||
          next.activeTenant?.id !== prev.activeTenant?.id ||
          next.activeProject?.id !== prev.activeProject?.id) {
        resetScope()
      } else if ((next.connection.isConnected && !prev.connection.isConnected) ||
                 (next.connection.sseConnected && !prev.connection.sseConnected)) {
        resnapshot()
      } else if ((!next.connection.isConnected && prev.connection.isConnected) ||
                 (!next.connection.sseConnected && prev.connection.sseConnected)) {
        reads.forEach(read => read.markStale())
      }
    })
    document.addEventListener('visibilitychange', resnapshot)
    window.addEventListener('mc:stream-gap', resnapshot)
    window.addEventListener('mc:auth-expired', expire)
    window.addEventListener('mc:logout', expire)
  }
  return () => {
    observers.delete(notify)
    if (!observers.size) {
      stopWatching?.()
      document.removeEventListener('visibilitychange', resnapshot)
      window.removeEventListener('mc:stream-gap', resnapshot)
      window.removeEventListener('mc:auth-expired', expire)
      window.removeEventListener('mc:logout', expire)
    }
  }
}

const getRevision = () => revision
const serverRevision = () => 0
const serverSnapshot = () => empty

/**
 * Share one authenticated JSON GET per exact API path, including query filters.
 * A null path disables the subscription. A null interval keeps the bootstrap,
 * explicit refresh and recovery snapshots without requesting periodic polling.
 * The shortest active interval wins. Treat shared data as immutable.
 */
export function useSharedRead<T>(path: string | null, intervalMs: number | null) {
  if (path !== null && !path.startsWith('/api/')) throw new Error('Expected a local API path')
  if (intervalMs !== null && (!Number.isFinite(intervalMs) || intervalMs <= 0)) throw new Error('Expected a positive interval')
  const scope = useSyncExternalStore(observeScope, getRevision, serverRevision)
  // Keep the subscription and any pending read alive across cadence changes.
  const cadence = useRef(intervalMs)
  useEffect(() => {
    cadence.current = intervalMs
    if (path && scope === revision && !document.hidden) reads.get(path)?.schedule()
  }, [intervalMs, path, scope])

  const subscribe = useCallback((notify: Listener) => {
    const user = useMissionControl.getState().currentUser
    if (!path || scope !== revision || !user || expiredUsers.has(user)) return () => {}
    let read = reads.get(path)
    if (!read) {
      read = new SharedRead(path)
      reads.set(path, read)
      // Strict Mode can unsubscribe and remount before this turn completes.
      const initial = read
      void Promise.resolve().then(() => initial.bootstrap())
    }
    read.listeners.set(notify, cadence)
    if (!document.hidden) read.schedule()
    return () => {
      read.listeners.delete(notify)
      if (reads.get(path) !== read) return
      if (!read.listeners.size) {
        read.stop()
        reads.delete(path)
      } else if (!document.hidden) read.schedule()
    }
  }, [path, scope])

  const { data, error, isStale } = useSyncExternalStore(subscribe,
    () => (path && scope === revision && reads.get(path)?.snapshot) || empty, serverSnapshot)
  const refresh = useCallback(() => {
    if (path && scope === revision) return reads.get(path)?.refresh()
  }, [path, scope])
  return { data: data as T | undefined, error, isStale, refresh }
}
