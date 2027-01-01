'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ApiError, apiFetch } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import type { grants } from '@/lib/local-providers/grants'
import type { Evidence, preview } from '@/lib/local-providers/discovery'
import { RuntimeInspector, type RuntimeSummary } from './runtime-inspector'

type State = NonNullable<ReturnType<typeof grants>> & { host: string } & (
  { admin: true; account: string } & RuntimeSummary | { admin: false; account: null }
)
const field = 'block w-full min-w-0 min-h-11 rounded-md border border-border bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring'
const time = (ms: number) => new Date(ms).toLocaleString()

export default function LocalProviders() {
  const [state, setState] = useState<State>()
  const [providers, setProviders] = useState<Evidence[]>([])
  const [route, setRoute] = useState<ReturnType<typeof preview>>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [stale, setStale] = useState(true)
  const [revoking, setRevoking] = useState('')
  const active = useRef<AbortController | null>(null)

  const backgroundRead = useRef(false)
  const verified = useRef<State | undefined>(undefined)
  const refresh = useCallback(async (body?: Record<string, unknown>, background = false) => {
    if (active.current) {
      if (!backgroundRead.current || background) return
      active.current.abort()
    }
    backgroundRead.current = background
    const controller = new AbortController()
    active.current = controller
    const timeout = setTimeout(() => controller.abort(), 12000)
    if (!background) {
      setBusy(true)
      setRoute(null)
    }
    setError('')
    if (body?.action === 'revoke') setRevoking(String(body.id))
    try {
      const data = await apiFetch<State | { host: string; account: string; providers: Evidence[]; route?: ReturnType<typeof preview> }>('/api/local-providers', {
        cache: 'no-store', signal: controller.signal,
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      if (controller.signal.aborted) throw new Error()
      if ('devices' in data) {
        const previous = verified.current
        verified.current = data
        setState(data)
        setRevoking('')
        if (!background || previous?.host !== data.host || previous?.account !== data.account ||
            !data.admin || data.scanDisabled) {
          setProviders([])
          setRoute(null)
        }
        setStale(false)
      } else {
        if (body?.host !== data.host || body?.account !== data.account) {
          setState(undefined)
          setStale(true)
          setProviders([])
          setError('Host or account changed. Refresh before continuing.')
          return
        }
        setProviders(data.providers)
        setRoute(data.route ?? null)
      }
    } catch (reason) {
      if (active.current !== controller) return
      if (background) setState(undefined)
      if (reason instanceof ApiError && reason.status) {
        if (reason.status === 403 || reason.status === 401) setState(undefined)
        setError(reason.status === 403 ? 'Check the configured HTTPS host, workspace and permissions.' : reason.message)
      } else setError('Host connection lost. The host may be asleep or offline. Refresh to check what changed.')
      setStale(true)
      setProviders([])
    } finally {
      clearTimeout(timeout)
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }, [])

  useEffect(() => {
    const read = () => { void refresh() }
    const disconnect = () => {
      active.current?.abort()
      active.current = null
      setBusy(false)
      setStale(true)
      setRoute(null)
      setProviders([])
    }
    const recheck = () => { if (!document.hidden) void refresh(undefined, true) }
    const visibility = () => document.hidden ? disconnect() : read()
    read()
    window.addEventListener('mc:scope-confirmed', recheck)
    window.addEventListener('online', read)
    window.addEventListener('offline', disconnect)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('mc:scope-confirmed', recheck)
      window.removeEventListener('online', read)
      window.removeEventListener('offline', disconnect)
      document.removeEventListener('visibilitychange', visibility)
      active.current?.abort()
      active.current = null
    }
  }, [refresh])

  useEffect(() => {
    if (!state) return
    const timer = setTimeout(() => {
      setStale(true)
      setProviders([])
      setRoute(null)
    }, Math.max(0, Math.min(60_000, ...state.devices.map(d => d.expires - Date.now()))))
    return () => clearTimeout(timer)
  }, [state])

  // A grant refresh never extends the lifetime of an earlier scan or preview.
  useEffect(() => {
    if (!providers.length) return
    const timer = setTimeout(() => {
      setProviders([])
      setRoute(null)
    }, 60_000)
    return () => clearTimeout(timer)
  }, [providers])

  const disabled = busy || stale
  const mine = state?.devices.find(d => d.mine)
  return <main className="mx-auto grid h-full max-h-dvh min-h-0 max-w-5xl grid-cols-1 content-start gap-8 overflow-y-auto px-4 py-5 pb-32 text-sm text-foreground [overflow-wrap:anywhere] sm:px-8 [&_button]:max-w-full [&_button]:whitespace-normal">
    <header className="grid min-w-0 gap-3">
      <Link className="inline-flex min-h-11 items-center gap-2 justify-self-start text-muted-foreground hover:underline" href="/">← Mission Control</Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Runtimes</h1>
        <Button className="h-auto min-h-11" variant="outline" disabled={busy} onClick={() => refresh()}>Refresh host state</Button>
      </div>
      <div role="status" className="grid gap-1">
        {state && <p><strong>{stale ? 'Host' : state.host}</strong> · {stale ? 'Stale · last confirmed' : 'Host responded'} {time(state.checkedAt)}</p>}
        {state?.admin && !stale && <p>Host account label · {state.account}</p>}
        {revoking && <p>Revocation pending. Refresh to confirm whether access ended.</p>}
        {error && <p>{error}</p>}
      </div>
      <p className="text-muted-foreground">Closing this viewer leaves authorized jobs on the host. Sleep or shutdown can interrupt them.</p>
    </header>
    {state?.admin && !stale && <RuntimeInspector {...state} inventory={!stale && providers.length ? providers : state.inventory}
      disabled={disabled} route={stale ? null : route} clear={() => setRoute(null)}
      scan={() => refresh({ action: 'scan', host: state.host, account: state.account })}
      select={(provider, model, effort) => refresh({ action: 'preview', host: state.host, account: state.account, provider, model, effort })} />}
    {state && <section className="grid min-w-0 gap-4">
      <h2 className="text-lg font-semibold">Browser access</h2>
      <p>Share one task’s status for an hour. A different workspace admin must confirm the code in another signed-in browser.</p>
      {!mine && <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
        event.preventDefault()
        void refresh({ action: 'request', task: Number(new FormData(event.currentTarget).get('task')) })
      }}>
        <label className="min-w-0">Task number<input className={field} name="task" type="number" inputMode="numeric" min="1" required /></label>
        <Button className="h-auto min-h-11" disabled={disabled}>Request access</Button>
      </form>}
      {state.code && !stale && <p>Compare this code in person or over a trusted channel. <code className="break-all">{state.code}</code></p>}
      {state.devices.map(d => <article className="space-y-3 border-t border-border pt-3 break-words" key={d.id}>
        <h3 className="font-medium">{stale ? 'Access unverified' : <>{d.username} · Task #{d.task} · {d.mine ? 'This browser' : 'Other browser'} {d.id.slice(0, 8)}</>}</h3>
        {!stale && <p>{d.pending ? 'Request' : 'Read access'} expires {time(d.expires)}</p>}
        {!!d.mine && state.snapshot && !stale && !revoking && <div role="status" className="grid gap-1">
          <p>Last task state was {state.snapshot.status} at {time(state.snapshot.updated_at * 1000)}.</p>
          {state.receipt ? <>
            <p>Last host receipt · {state.receipt.state} · {time(state.receipt.updated_at * 1000)}</p>
            {state.receipt.state === 'unconfirmed' && <p>Delivery is uncertain. Check the original attempt with the operator before retrying.</p>}
            {state.receipt.state === 'accepted' && <p>The host recorded acceptance. Completion is still unknown.</p>}
          </> : <p>CLI execution remains unconfirmed.</p>}
        </div>}
        {!!d.canConfirm && !!d.pending && !stale && <form className="space-y-2" onSubmit={event => {
          event.preventDefault()
          void refresh({ action: 'confirm', id: d.id, code: new FormData(event.currentTarget).get('code') })
        }}>
          <label>Code from the requesting browser<input className={field} name="code" autoComplete="off" autoCapitalize="none" required pattern="[a-f0-9]{16}" /></label>
          <Button className="min-h-11 h-auto whitespace-normal" disabled={disabled}>Confirm read access for task #{d.task}</Button>
        </form>}
        <Button variant="outline" className="h-auto min-h-11" disabled={disabled} onClick={() => refresh({ action: 'revoke', id: d.id })}>
          {d.pending ? 'Cancel request' : 'Revoke access'}
        </Button>
      </article>)}
    </section>}
  </main>
}
