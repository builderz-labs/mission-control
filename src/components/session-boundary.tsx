'use client'

import { usePathname } from 'next/navigation'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { apiFetch } from '@/lib/api-client'
import { useMissionControl, type CurrentUser } from '@/store'
import { SessionPortalTarget } from './session-portal'

const standalone = ['/payments', '/agent-security', '/coordination-pilot', '/extensions', '/local-providers']

export function SessionBoundary({ children, basePath }: { children: ReactNode; basePath: string }) {
  const pathname = usePathname().replace(/\/$/, '')
  const path = basePath && pathname.startsWith(basePath + '/') ? pathname.slice(basePath.length) : pathname
  if (['/login', '/setup', '/health', '/docs'].includes(path)) return children
  // Panel navigation stays mounted so board selection, drafts and focus survive.
  const scope = standalone.includes(path) ? path : 'shell'
  return <Watch key={scope} scope={scope} basePath={basePath}>{children}</Watch>
}

type Grants = {
  paymentsPreview: boolean
  items: { id: string; enabled: boolean; granted: boolean }[]
}

function Watch({ scope, basePath, children }: { scope: string; basePath: string; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null)
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  const retry = useRef<(() => void) | null>(null)
  const [status, setStatus] = useState<'ready' | 'checking' | 'changed' | 'offline'>(scope === 'shell' ? 'ready' : 'checking')

  useLayoutEffect(() => {
    if (status !== 'ready') return
    const target = restoreFocus.current
    restoreFocus.current = null
    if (target && root.current?.contains(target) &&
        (document.activeElement === document.body || !document.activeElement?.isConnected)) {
      target.focus({ preventScroll: true })
    }
  }, [status])

  useEffect(() => {
    const shell = scope === 'shell'
    let expected = root.current?.querySelector<HTMLElement>('[data-session-revision]')?.dataset.sessionRevision
    let stopped = false
    function mask(state: 'offline' | 'checking') {
      const active = document.activeElement
      if (active instanceof HTMLElement && root.current?.contains(active)) restoreFocus.current = active
      setStatus(state)
    }
    let pending: AbortController | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    function cancel() {
      clearTimeout(deadline)
      pending?.abort()
      pending = undefined
    }
    function changed() {
      if (stopped) return
      stopped = true
      cancel()
      restoreFocus.current = null
      setStatus('changed')
      useMissionControl.getState().setCurrentUser(null)
    }
    function offline() {
      if (stopped) return
      cancel()
      mask('offline')
    }
    async function check(periodic = false) {
      if (stopped || pending || document.hidden) return
      const current = useMissionControl.getState().currentUser
      if (shell && !current) return // Initial auth belongs to the dashboard.
      const controller = new AbortController()
      pending = controller
      const { signal } = controller
      deadline = setTimeout(offline, 10_000)
      const options = { signal, cache: 'no-store', redirectOnUnauthenticated: false } as const
      try {
        const gated = scope === '/payments' || (scope === '/agent-security' && !!root.current?.querySelector('[data-report-access]'))
        const { user, pageAllowed } = await apiFetch<{ user: CurrentUser; pageAllowed?: boolean }>(
          basePath + '/api/auth/me', gated ? { ...options, headers: { 'X-MC-Page': scope.slice(1) } } : options)

        if (signal.aborted) return
        const revision = user?.sessionRevision
        const rendered = root.current?.querySelector<HTMLElement>('[data-session-revision]')?.dataset.sessionRevision
        const before = shell ? current?.sessionRevision : expected
        if (rendered && rendered !== revision) return changed()
        if (current && shell && (current.id !== user?.id || current.workspace_id !== user?.workspace_id ||
            current.tenant_id !== user?.tenant_id || current.role !== user?.role)) return changed()
        if (!revision || !user.approved || (before && before !== revision)) return changed()
        expected = revision
        if (gated && pageAllowed === false) return changed()
        if (gated && pageAllowed === undefined) {
          const grants = await apiFetch<Grants>(basePath + '/api/extensions', options)
          if (signal.aborted) return
          if ((scope === '/payments' && !grants.paymentsPreview) ||
              !grants.items.some(item => '/' + item.id === scope && item.enabled && item.granted)) return changed()
        }
        if (scope === '/coordination-pilot') {
          const response = await apiFetch<Response>(basePath + '/coordination-pilot/review', {
            ...options, method: 'HEAD', raw: true,
          })
          if (signal.aborted) return
          const version = response.headers.get('X-MC-Review')
          if (!response.ok || !version || version !== root.current?.querySelector<HTMLElement>('[data-review]')?.dataset.review) return changed()
        }
        if (periodic && (scope === '/extensions' || scope === '/local-providers')) {
          window.dispatchEvent(new Event('mc:scope-confirmed'))
        }
        setStatus('ready')
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof Error && 'status' in error && [401, 403, 404].includes(Number(error.status))) changed()
        else offline()
      } finally {
        if (pending === controller) cancel()
      }
    }
    function suspend() {
      if (stopped) return
      cancel()
      // A bfcache freeze can occur before a batched React update commits.
      flushSync(() => mask('checking'))
    }
    function resume() {
      if (stopped) return
      cancel()
      if (shell && !useMissionControl.getState().currentUser) {
        setStatus('ready')
        return
      }
      mask('checking')
      void check()
    }
    function visibility() {
      if (document.hidden) suspend()
      else resume()
    }
    function storage(event: StorageEvent) {
      if (event.key === 'mc-session-change' || event.key === 'mc-active-tenant' || event.key === null) changed()
    }
    const unsubscribe = useMissionControl.subscribe((next, prev) => {
      if (!shell || stopped) return
      if (next.activeTenant?.id !== prev.activeTenant?.id) resume()
      if (next.currentUser === prev.currentUser) return
      if (next.currentUser?.approved === false || (prev.currentUser && (!next.currentUser ||
          prev.currentUser.id !== next.currentUser.id || prev.currentUser.workspace_id !== next.currentUser.workspace_id ||
          prev.currentUser.tenant_id !== next.currentUser.tenant_id || prev.currentUser.role !== next.currentUser.role ||
          prev.currentUser.sessionRevision !== next.currentUser.sessionRevision))) changed()
    })
    function blockShortcuts(event: KeyboardEvent) {
      // Window-level handlers (including panel shortcuts) live outside inert.
      // Keep native Tab/Enter available on the recovery controls.
      if (stopped || root.current?.hidden) event.stopImmediatePropagation()
    }
    const focus = () => { void check(true) }
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    retry.current = resume
    const timer = setInterval(focus, 30_000)
    window.addEventListener('keydown', blockShortcuts, true)
    window.addEventListener('mc:logout', changed)
    window.addEventListener('mc:auth-expired', changed)
    window.addEventListener('storage', storage)
    window.addEventListener('offline', offline)
    window.addEventListener('online', resume)
    window.addEventListener('focus', focus)
    window.addEventListener('pageshow', restore)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', suspend)
    // Browser connectivity hints do not determine reachability of a local host.
    if (!shell) void check()
    else if (useMissionControl.getState().currentUser?.approved === false) changed()
    else if (navigator.onLine === false && useMissionControl.getState().currentUser) resume()
    return () => {
      stopped = true
      cancel()
      retry.current = null
      clearInterval(timer)
      window.removeEventListener('pagehide', suspend)
      unsubscribe()
      window.removeEventListener('keydown', blockShortcuts, true)
      window.removeEventListener('mc:logout', changed)
      window.removeEventListener('mc:auth-expired', changed)
      window.removeEventListener('storage', storage)
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', resume)
      window.removeEventListener('focus', focus)
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [scope, basePath])

  function guard(event: React.SyntheticEvent) {
    if (status === 'ready') return
    event.preventDefault()
    event.stopPropagation()
  }

  return <>
    {status !== 'ready' && <div role="status" className="p-4 text-foreground wrap-anywhere">
      {status === 'checking' ? 'Checking access…' : <>
        <p>{status === 'changed' ? 'Session or access changed.' : 'Access could not be verified.'}</p>
        {status === 'offline' && <button className="me-4 min-h-11 underline focus-visible:outline-2" onClick={() => retry.current?.()}>
          Retry access check
        </button>}
        <button className="mt-2 min-h-11 underline focus-visible:outline-2" onClick={() => window.location.reload()}>
          Reload current workspace
        </button>
      </>}
    </div>}
    {status !== 'changed' && <div ref={root} hidden={status !== 'ready'} inert={status !== 'ready'}
      onClickCapture={guard} onSubmitCapture={guard} className="h-full">
      <SessionPortalTarget.Provider value={portal}>{children}</SessionPortalTarget.Provider>
      <div ref={setPortal} />
    </div>}
  </>
}
