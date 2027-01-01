'use client'

import { ApiError, apiFetch } from '@/lib/api-client'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Change, listExtensions } from '@/lib/extensions'

type Settings = ReturnType<typeof listExtensions> & { paymentsPreview: boolean }
const details = {
  'agent-security': ['Agent Security', 'Read local security reports for this workspace.'],
  payments: ['Payments', 'Preview payments offline. No funds move.'],
}

export default function ExtensionsPage() {
  const [settings, setSettings] = useState<Settings>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const pending = useRef<AbortController | null>(null)
  async function load(change?: Change, background = false) {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    const timeout = setTimeout(() => {
      if (pending.current !== controller || signal.aborted) return
      controller.abort()
      pending.current = null
      setSettings(undefined)
      setBusy(false)
      setError('Could not confirm access. Refresh before making changes.')
    }, 12_000)
    if (!background) {
      setBusy(true)
      setNotice('')
    }
    setError('')
    try {
      const data = await apiFetch<Settings>('/api/extensions', {
        signal, cache: 'no-store',
        ...(change && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) }),
      })
      if (signal.aborted) return
      setSettings(data)
      if (change) setNotice(details[change.id][0] + ' settings saved.')
    } catch (reason) {
      if (!signal.aborted) {
        setSettings(undefined)
        setError(reason instanceof ApiError && reason.status === 403
          ? 'Sign in as a workspace administrator.'
          : reason instanceof ApiError && reason.status === 409
            ? 'Settings changed. Reload and review permissions.'
            : 'Could not confirm extension settings. Reload to check access.')
      }
    } finally {
      clearTimeout(timeout)
      if (pending.current === controller && !signal.aborted) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    function refreshScope() {
      pending.current?.abort()
      setSettings(undefined)
      setNotice('')
      if (document.visibilityState === 'visible') void load()
    }
    function recheck() {
      if (!pending.current && !document.hidden) void load(undefined, true)
    }
    void load()
    window.addEventListener('mc:scope-confirmed', recheck)
    window.addEventListener('online', refreshScope)
    document.addEventListener('visibilitychange', refreshScope)
    return () => {
      window.removeEventListener('mc:scope-confirmed', recheck)
      window.removeEventListener('online', refreshScope)
      document.removeEventListener('visibilitychange', refreshScope)
      pending.current?.abort()
    }
  }, [])

  return (
    <main tabIndex={0} aria-label="Extension settings" className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl flex flex-col gap-6 px-4 py-8 sm:px-8">
        <Link className="inline-flex min-h-11 items-center self-start text-sm underline" href="/">Mission Control</Link>
        <header>
          <h1 className="text-2xl font-semibold">Extensions</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Pin a version, then grant its permission for this workspace. Updating or rolling back removes access until you grant it again.
          </p>
        </header>
        <p role="status" className="text-sm">{busy ? 'Loading settings…' : notice}</p>
        {error && <div role="alert">{error} <Button className="min-h-11 rounded-none" disabled={busy} onClick={() => load()}>Reload</Button></div>}
        {settings && <>
          <h2 className="font-semibold">Workspace {settings.workspaceId}</h2>
          {settings.items.map(item => {
            const { id, current, previous, latest, pinnedDigest, revision, enabled, granted } = item
            const [name, description] = details[id]
            function act(action: Change['action'], digest: string) {
              if (!settings || busy) return
              void load({ id, workspaceId: settings.workspaceId, revision, action, digest,
                publisher: latest.publisher, grant: action === 'enable' ? current?.capability : undefined })
            }
            return (
              <section key={id} aria-labelledby={id} className="flex min-w-0 flex-col gap-3 border-t border-border pt-5 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 id={id} className="text-lg font-semibold">{name}</h3>
                  <span>{enabled ? 'Enabled' : granted ? 'Disabled · permission retained' : 'Off · no access'}</span>
                </div>
                <p>{description}</p>
                {!busy && enabled && current?.adapter.role === 'admin' && (
                  id === 'agent-security' && current.capability === 'security.reports.read' ? (
                    <Link prefetch={false} className="inline-flex min-h-11 items-center self-start underline focus-visible:outline-2" href="/agent-security">Open Agent Security</Link>
                  ) : id === 'payments' && current.capability === 'payments.preview' && (
                    settings.paymentsPreview
                      ? <Link prefetch={false} className="inline-flex min-h-11 items-center self-start underline focus-visible:outline-2" href="/payments">Open Payments</Link>
                      : <p>Payment preview is disabled on this server.</p>
                  )
                )}
                <p>{latest.publisher} · <code>{latest.capability}</code></p>
                {pinnedDigest && <p className="break-all">Pinned {current?.version ?? '(unavailable)'} · SHA-256 <code>{pinnedDigest}</code></p>}
                {latest.digest !== pinnedDigest && <p className="break-all">Available {latest.version} · SHA-256 <code>{latest.digest}</code></p>}
                <p>Disabling this version {(current ?? latest).adapter.onDisable === 'retain' ? 'keeps the permission.' : 'revokes the permission.'}</p>
                {item.alternatives.map(version => (
                  <details key={version.digest}>
                    <summary className="cursor-pointer py-3">Earlier version {version.version}</summary>
                    <p className="mb-2 break-all">Disabling revokes permission. SHA-256 <code>{version.digest}</code></p>
                    <Button className="min-h-11 rounded-none" variant="outline" disabled={busy} onClick={() => act('pin', version.digest)}>Pin {version.version}</Button>
                  </details>
                ))}
                {previous && <p className="break-all">Previous {previous.version} · SHA-256 <code>{previous.digest}</code></p>}
                <div className="flex flex-wrap gap-2">
                  {latest.digest !== pinnedDigest && <Button className="min-h-11 rounded-none" disabled={busy} onClick={() => act('pin', latest.digest)}>
                    {pinnedDigest ? 'Update to' : 'Pin'} {latest.version}
                  </Button>}
                  {current && (enabled
                    ? <Button className="min-h-11 rounded-none" variant="outline" disabled={busy} onClick={() => act('disable', current.digest)}>Disable</Button>
                    : <Button className="min-h-11 rounded-none" disabled={busy} onClick={() => act('enable', current.digest)}>{granted ? 'Enable' : 'Grant and enable'}</Button>)}
                  {pinnedDigest && (granted || !current) && <Button className="min-h-11 rounded-none" variant="outline" disabled={busy} onClick={() => act('revoke', pinnedDigest)}>Revoke permission</Button>}
                  {previous && <Button className="min-h-11 rounded-none" variant="outline" disabled={busy} onClick={() => act('rollback', previous.digest)}>Roll back to {previous.version}</Button>}
                </div>
              </section>
            )
          })}
          <section aria-label="Recent activity">
            <h2 className="font-semibold">Recent activity</h2>
            {!settings.events.length && <p className="mt-2 text-sm">No extension activity yet.</p>}
            <ol className="divide-y divide-border text-sm">
              {settings.events.map(event => <li key={event.id} className="py-3">
                {event.extension_id} · {event.action} · User {event.actor_id}
                <p className="text-muted-foreground">{new Date(event.created_at * 1000).toLocaleString()}</p>
                <code className="break-all">{event.capability} {event.digest}</code>
              </li>)}
            </ol>
          </section>
        </>}
      </div>
    </main>
  )
}
