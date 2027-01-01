'use client'

import { useCallback, useSyncExternalStore } from 'react'
import { type CurrentUser, useMissionControl } from '@/store'
import { ApiError, apiFetch } from './api-client'

type Listener = () => void
type Snapshot = { data: unknown; error: Error | null }
const empty: Snapshot = { data: undefined, error: null }
const reads = new Map<string, SharedRead>()
const observers = new Set<Listener>()
let revision = 0
const expiredUsers = new WeakSet<CurrentUser>()
let stopWatching: (() => void) | undefined

class SharedRead {
  snapshot = empty
  listeners = new Map<Listener, number>()
  private timer?: ReturnType<typeof setInterval>
  private interval?: number
  private pending?: AbortController
  private deadline?: ReturnType<typeof setTimeout>

  constructor(readonly path: string) {}

  schedule() {
    const interval = Math.min(...this.listeners.values())
    if (this.interval === interval) return
    clearInterval(this.timer)
    this.interval = interval
    this.timer = setInterval(() => {
      if (!this.pending) this.refresh()
    }, interval)
  }

  stop() {
    clearInterval(this.timer)
    this.interval = undefined
    clearTimeout(this.deadline)
    this.pending?.abort()
    this.pending = undefined
  }

  bootstrap() {
    if (!this.pending && this.snapshot === empty) void this.refresh()
  }

  async refresh() {
    if (document.hidden || reads.get(this.path) !== this) return
    clearTimeout(this.deadline)
    this.pending?.abort()
    const request = new AbortController()
    this.pending = request
    this.deadline = setTimeout(() => {
      request.abort()
      this.pending = undefined
      this.snapshot = { data: this.snapshot.data, error: new Error('Shared read timed out') }
      this.listeners.forEach((_, notify) => notify())
    }, 30_000)
    try {
      const data = await apiFetch(this.path, { signal: request.signal, cache: 'no-store' })
      if (request.signal.aborted) return
      this.snapshot = { data, error: null }
    } catch (error) {
      if (request.signal.aborted) return
      this.snapshot = {
        data: error instanceof ApiError && error.status >= 400 && error.status < 500 ? undefined : this.snapshot.data,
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
  reads.forEach(read => {
    read.stop()
    if (!document.hidden) {
      read.schedule()
      void read.refresh()
    }
  })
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
 * Pass null to disable. Consumers must treat data as immutable. The shortest
 * requested interval wins. Call refresh after a mutation to supersede old reads.
 */
export function useSharedRead<T>(path: string | null, intervalMs: number) {
  if (path !== null && !path.startsWith('/api/')) throw new Error('Expected a local API path')
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error('Expected a positive interval')
  const scope = useSyncExternalStore(observeScope, getRevision, serverRevision)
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
    read.listeners.set(notify, intervalMs)
    if (!document.hidden) read.schedule()
    return () => {
      read.listeners.delete(notify)
      if (reads.get(path) !== read) return
      if (!read.listeners.size) {
        read.stop()
        reads.delete(path)
      } else if (!document.hidden) read.schedule()
    }
  }, [path, intervalMs, scope])

  const { data, error } = useSyncExternalStore(subscribe,
    () => (path && scope === revision && reads.get(path)?.snapshot) || empty, serverSnapshot)
  const refresh = useCallback(() => {
    if (path && scope === revision) return reads.get(path)?.refresh()
  }, [path, scope])
  return { data: data as T | undefined, error, refresh }
}
