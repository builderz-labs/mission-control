'use client'

import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useMissionControl, type CurrentUser } from '@/store'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api-client'
import { CODEX_EFFORTS, CODEX_MODELS, directModel, MODEL_CATALOG } from '@/lib/models'
import type { DispatchRoute } from '@/lib/dispatch-route'

interface Agent {
  id: number
  workspace_id?: number
  runtime_type?: string | null
  config?: {
    _dispatchConflict?: boolean
    model?: string | { primary?: string | { primary?: string }; fallbacks?: string[] }
    dispatchRuntime?: string
    dispatchModel?: string
    dispatchEffort?: string
  }
}

function preferences(agent: Agent) {
  const config = agent.config
  const model = config?.model
  const primary = typeof model === 'string' ? model : model?.primary
  const fallbacks = typeof model === 'object' && model?.fallbacks
  return {
    primary: typeof primary === 'string' ? primary : primary?.primary || '',
    fallbacks: Array.isArray(fallbacks) ? fallbacks.filter(v => typeof v === 'string') : [],
    dispatchModel: config?.dispatchModel || '',
    dispatchRuntime: config?.dispatchRuntime || 'auto',
    dispatchEffort: config?.dispatchEffort || '',
  }
}

type Draft = ReturnType<typeof preferences>
const field = 'block w-full min-w-0 mt-1 rounded-md border border-border bg-surface-1 px-2 py-2 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-primary'

// Keep model preferences only, in memory for the current authenticated user.
// A new login receives a new user object. Never persist credentials or agent data.
type PendingDraft = { saved: Draft; draft: Draft; fallback: string }
type Receipt = { gatewayWritten: boolean }
const applying = new WeakMap<CurrentUser, Map<string, Promise<Receipt>>>()
const unsaved = new WeakMap<CurrentUser, Map<string, PendingDraft>>()

function describe(draft: Draft, pinned: boolean) {
  const name = pinned ? 'Claude Code' : ({ auto: 'Default', direct: 'Direct API', openclaw: 'OpenClaw', codex: 'Codex CLI' } as Record<string, string>)[draft.dispatchRuntime] || draft.dispatchRuntime
  return [name, draft.primary ? 'Primary ' + draft.primary : 'Runtime default', draft.dispatchModel ? 'Override ' + draft.dispatchModel : 'No task override',
    draft.dispatchEffort || 'Default effort', draft.fallbacks.length ? draft.fallbacks.join(' → ') : 'No fallbacks'].join(' · ')
}

export function ModelsTab({ agent }: { agent: Agent }) {
  const user = useMissionControl(state => state.currentUser)
  const scope = JSON.stringify([user?.tenant_id, user?.workspace_id, user?.id, user?.role, agent.id])
  if (agent.workspace_id != null && user?.workspace_id != null && user.workspace_id !== agent.workspace_id) {
    return <p role="alert">This agent belongs to another workspace.</p>
  }
  return <Editor key={scope} scope={scope} user={user} agent={agent} />
}

function Editor({ agent, scope, user }: { agent: Agent; scope: string; user: CurrentUser | null }) {
  const t = useTranslations('agentDetail')
  const id = useId()
  const [recovered] = useState(() => user && unsaved.get(user)?.get(scope))
  const [runtime, setRuntime] = useState(agent.runtime_type)
  const [conflict, setConflict] = useState(agent.config?._dispatchConflict === true)
  const [saved, setSaved] = useState(() => recovered?.saved ?? preferences(agent))
  const [draft, setDraft] = useState(() => recovered?.draft ?? saved)
  const [fallback, setFallback] = useState(recovered?.fallback || '')
  const [load, setLoad] = useState<'pending' | 'ready' | 'failed'>('pending')
  const [refresh, setRefresh] = useState(0)
  const [failed, setFailed] = useState(false)
  const [message, setMessage] = useState(recovered ? 'Unsaved preferences restored. Review before applying.' : '')
  const [pending] = useState(() => user && applying.get(user)?.get(scope))
  const [saving, setSaving] = useState(!!pending)
  const [review, setReview] = useState(false)
  const notice = useRef<HTMLParagraphElement>(null)
  const confirmation = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (review && !saving) confirmation.current?.focus()
    if (!saving && message) {
      // Consume a receipt only after a mounted editor can announce it.
      if (user && applying.get(user)?.delete(scope)) notice.current?.focus()
    }
  }, [message, review, saving, scope, user])
  const [names, setNames] = useState<string[]>([])
  const [preview, setPreview] = useState<{ key: string; route?: DispatchRoute; restricted?: boolean }>()
  const { primary, dispatchModel, dispatchRuntime, dispatchEffort, fallbacks } = draft
  const key = JSON.stringify({ primary, dispatchModel, dispatchRuntime, dispatchEffort })
  const route = load === 'ready' && preview?.key === key ? preview.route : undefined
  const dirty = conflict || JSON.stringify(draft) !== JSON.stringify(saved)
  const scopedOnly = !conflict && preview?.restricted && preview.key === key && !route && dispatchRuntime === saved.dispatchRuntime &&
    dispatchEffort === saved.dispatchEffort && dispatchModel === saved.dispatchModel
  const canSave = load === 'ready' && (scopedOnly || (route && (!route.blocked || route.runtime === 'external')))
  const pinned = runtime === 'claude'
  const codex = !pinned && (dispatchRuntime === 'codex' || (dispatchRuntime === 'auto' && runtime === 'codex'))
  const unsupported = !pinned && !['auto', 'openclaw', 'direct', 'codex'].includes(dispatchRuntime)
  const runtimeHint = unsupported ? `Unsupported runtime · ${dispatchRuntime}` : pinned ? 'This agent always uses Claude Code.' :
    dispatchRuntime === 'auto' ? (runtime ? `Agent default · ${runtime}` : 'Automatic selection.') :
    dispatchRuntime === 'openclaw' ? 'OpenClaw gateway' : dispatchRuntime === 'direct' ? 'Direct provider API' : 'Codex CLI'
  const choices = codex ? CODEX_MODELS.map(m => 'openai/' + m) :
    names.filter(name => pinned ? directModel(name)?.provider === 'anthropic' : dispatchRuntime !== 'direct' || directModel(name))

  useEffect(() => {
    if (!user) return
    const entries = unsaved.get(user) ?? new Map<string, PendingDraft>()
    if (fallback || JSON.stringify(saved) !== JSON.stringify(draft)) {
      entries.set(scope, { saved, draft, fallback })
      unsaved.set(user, entries)
    } else entries.delete(scope)
  }, [scope, user, saved, draft, fallback])

  const refreshSnapshot = useEffectEvent((fresh: Agent) => {
    const latest = preferences(fresh)
    setRuntime(fresh.runtime_type)
    setConflict(fresh.config?._dispatchConflict === true)
    // The operator may have edited fields while the read was pending.
    setDraft(current => ({
      ...latest,
      ...Object.fromEntries(Object.entries(current).filter(([field, value]) =>
        JSON.stringify(value) !== JSON.stringify(saved[field as keyof Draft]))),
    }))
    setSaved(latest)
  })

  function receipt(result: Receipt) {
    return result.gatewayWritten ? 'Saved to Mission Control and OpenClaw.' : 'Saved to Mission Control only.'
  }

  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      if (pending && !refresh) {
        try {
          const result = await pending
          if (controller.signal.aborted) return
          setMessage(receipt(result))
        } catch {
          if (controller.signal.aborted) return
          setFailed(true)
          setMessage('Save failed. Check the saved preferences before retrying.')
        }
        setSaving(false)
      }
      const { agent: fresh } = await apiFetch<{ agent: Agent }>(`/api/agents/${agent.id}`, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (!fresh || fresh.id !== agent.id || (fresh.workspace_id != null && user?.workspace_id != null && fresh.workspace_id !== user.workspace_id)) {
        setLoad('failed')
        return
      }
      refreshSnapshot(fresh)
      setLoad('ready')
    }
    read().catch(() => { if (!controller.signal.aborted) setLoad('failed') })
    return () => controller.abort()
  }, [agent.id, user?.workspace_id, refresh, pending])

  useEffect(() => {
    const controller = new AbortController()
    apiFetch<{ models: { name: string }[] }>('/api/status?action=models', { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) setNames(Array.from(new Set(data.models.map(m => m.name).filter(Boolean))))
      })
      .catch(() => { if (!controller.signal.aborted) setNames(MODEL_CATALOG.map(m => m.name)) })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      apiFetch<{ route: DispatchRoute }>(`/api/agents/${agent.id}/dispatch-preview`, {
        method: 'POST', body: key, signal: controller.signal,
      }).then(data => {
        if (!controller.signal.aborted) setPreview({ key, route: data.route })
      }).catch(error => { if (!controller.signal.aborted) setPreview({ key, restricted: error?.status === 403 }) })
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [agent.id, key, refresh, runtime])

  function change(patch: Partial<Draft>) {
    if (Object.entries(patch).some(([field, value]) => field !== 'fallbacks' && draft[field as keyof Draft] !== value)) setPreview(undefined)
    setDraft({ ...draft, ...patch })
    setReview(false)
    setMessage('')
  }

  function cancel() {
    setDraft(saved)
    setMessage('')
    setReview(false)
    setFallback('')
  }

  async function save() {
    if (!review || saving || !canSave || (user && applying.get(user)?.has(scope))) return
    setMessage('')
    setFailed(false)
    setSaving(true)
    const updateGateway = primary !== saved.primary || JSON.stringify(fallbacks) !== JSON.stringify(saved.fallbacks)
    try {
      const request = apiFetch<Receipt>(`/api/agents/${agent.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...(conflict ? { confirm_dispatch_settings: true } : {}),
          gateway_config: {
            ...(updateGateway ? { model: { primary, fallbacks } } : {}),
            ...(scopedOnly ? {} : { dispatchModel, dispatchRuntime, dispatchEffort }),
          },
          write_to_gateway: updateGateway && !scopedOnly,
        }),
      }).then(result => {
        if (typeof result?.gatewayWritten !== 'boolean') throw new Error('Unconfirmed settings receipt')
        return { gatewayWritten: result.gatewayWritten }
      }).catch(() => { throw new Error('Unconfirmed settings receipt') })
      if (user) {
        const operations = applying.get(user) ?? new Map<string, Promise<Receipt>>()
        operations.set(scope, request)
        applying.set(user, operations)
      }
      const result = await request
      if (user) unsaved.get(user)?.delete(scope)
      setConflict(false)
      setSaved(draft)
      setReview(false)
      setMessage(receipt(result))
    } catch {
      setFailed(true)
      setReview(false)
      setMessage('Save failed. Check the saved preferences before retrying.')
      setLoad('pending')
      setRefresh(value => value + 1)
    } finally {
      setSaving(false)
    }
  }

  function add() {
    const value = fallback.trim()
    if (!value || fallbacks.includes(value) || value === primary) return
    change({ fallbacks: [...fallbacks, value] })
    setFallback('')
  }

  function move(index: number, offset: number) {
    const next = [...fallbacks]
    next.splice(index + offset, 0, ...next.splice(index, 1))
    change({ fallbacks: next })
  }

  return (
    <section className="min-w-0 space-y-4 p-3 sm:p-5 text-sm [overflow-wrap:anywhere] [&_button]:max-w-full [&_button]:whitespace-normal [&_button]:min-h-11 [&_button]:h-auto [&_button]:py-2" onKeyDown={e => {
      if (e.key === 'Escape' && !saving && (dirty || fallback)) {
        e.stopPropagation()
        // Let native pickers consume Escape without discarding other edits.
        if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) return
        cancel()
      }
    }}>
      <h4 className="text-lg font-medium">{t('modelConfiguration')}</h4>
      {conflict && <p role="alert">Local files and saved settings differ. Dispatch is paused. Check the local configuration, including tool and budget limits, before confirming these preferences.</p>}
      <div className="rounded-lg bg-surface-1 p-3 space-y-2" role="status" aria-atomic="true">
          <h5 className="font-medium">{dirty ? 'Proposed route for future tasks' : 'Next standard task'}</h5>
          {route ? <>
            <p>{route.runtime} · {route.provider || 'Provider unknown'} · {route.model || 'Runtime default'}</p>
            <p className="text-xs">Source · {({ dispatchModel: 'task model override', primary: 'agent primary', task: 'task complexity', session: 'target session', gateway: 'gateway default', runtime: 'runtime' })[route.source]} · {route.credential} · {route.effort || 'default effort'}</p>
            <p className={route.blocked ? 'font-medium' : undefined}>{route.reason}</p>
            {route.source === 'task' && <p>Priority, size and description can change this choice.</p>}
          </> : <p>{load === 'ready' && preview?.key === key ? (preview.restricted ? 'Host preview unavailable. You can save primary and fallback preferences to Mission Control only.' : 'Host preview unavailable. Changes are still here.') : 'Checking route…'}</p>}
        </div>
      {(load === 'failed' || (load === 'ready' && preview?.key === key && !route && !preview.restricted)) && (
        <div>
          {load === 'failed' && <p role="alert">Could not verify the saved preferences. Your edits are still here.</p>}
          <Button variant="secondary" onClick={() => {
            setLoad('pending')
            setReview(false)
            setPreview(undefined)
            setRefresh(value => value + 1)
          }}>Retry preview</Button>
        </div>
      )}
      <fieldset disabled={saving} className="space-y-4 min-w-0">
        <label className="block">Task runtime
          <select className={field} aria-describedby={id + '-runtime'} disabled={pinned} value={pinned ? 'claude' : dispatchRuntime}
            onChange={e => change({ dispatchRuntime: e.target.value, dispatchEffort: '' })}>
            {unsupported && <option disabled value={dispatchRuntime}>Unsupported</option>}
            {pinned && <option value="claude">Claude Code</option>}
            <option value="auto">Default</option>
            <option value="openclaw">OpenClaw</option>
            <option value="direct">Direct API</option>
            <option value="codex">Codex CLI</option>
          </select>
        </label>
        <p id={id + '-runtime'} className="-mt-2 text-sm text-foreground">{runtimeHint}</p>
        <div>
          <label htmlFor={id + '-primary'}>{t('primaryModel')}</label>
          <span className="relative mt-1 flex min-w-0 items-center gap-2 rounded-md border border-border bg-surface-1 px-2 py-2 text-sm text-foreground focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary">
            <span aria-hidden="true" className="min-w-0 flex-1">{primary || t('default')}</span>
            <span aria-hidden="true">⌄</span>
            <select id={id + '-primary'} className="absolute inset-0 h-full w-full cursor-pointer opacity-0" value={primary} onChange={e => change({ primary: e.target.value })}>
              <option value="">{t('default')}</option>
              {primary && !names.includes(primary) && <option value={primary}>{primary}</option>}
              {names.map(name => <option key={name}>{name}</option>)}
            </select>
          </span>
        </div>
        <label className="block">Task model override
          <input className={field} list={id} value={dispatchModel} maxLength={200} aria-describedby={id + '-override'}
            onChange={e => change({ dispatchModel: e.target.value.trim() })} />
          <datalist id={id}>{choices.map(name => <option key={name} value={name} />)}</datalist>
        </label>
        <div id={id + '-override'} className="-mt-2 text-sm text-foreground">
          {dispatchModel && <p>Override · {dispatchModel}</p>}
          <p>Leave blank to use the primary model or runtime default.</p>
        </div>
        <label className="block">Reasoning effort
          <select className={field} value={dispatchEffort} disabled={!codex && !dispatchEffort}
            onChange={e => change({ dispatchEffort: e.target.value })}>
            <option value="">Default</option>
            {codex && CODEX_EFFORTS.map(level => <option key={level}>{level}</option>)}
          </select>
        </label>
        <p className="text-xs text-foreground">Select Codex CLI and a supported GPT model to set effort. A target session keeps its model and effort unless the agent is pinned to Claude Code.</p>
        <h5 className="font-medium">{t('fallbackChainCount', { count: fallbacks.length })}</h5>
        <p className="text-xs text-foreground">Only OpenClaw uses this order. A direct task stops if the selected provider fails.</p>
        {fallbacks.map((model, index) => (
          <div className="flex flex-wrap gap-2 items-center" key={model + index}>
            <span className="min-w-0 flex-auto font-mono text-xs">{index + 1}. {model}</span>
            <div className="flex flex-wrap gap-1">
              <Button variant="secondary" size="sm" aria-label={`Move ${model} up`} disabled={!index} onClick={() => move(index, -1)}>↑</Button>
              <Button variant="secondary" size="sm" aria-label={`Move ${model} down`} disabled={index === fallbacks.length - 1} onClick={() => move(index, 1)}>↓</Button>
              <Button variant="destructive" size="sm" aria-label={`Remove ${model}`} onClick={() => change({ fallbacks: fallbacks.filter((_, i) => i !== index) })}>{t('remove')}</Button>
            </div>
          </div>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-auto">{t('addFallbackModel')}
            <input className={field} list={id + '-fallback'} aria-describedby={fallback ? id + '-candidate' : undefined} value={fallback} maxLength={200}
              onChange={e => setFallback(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add() } }} />
          </label>
          <datalist id={id + '-fallback'}>{names.map(name => <option key={name} value={name} />)}</datalist>
          <Button variant="secondary" disabled={!fallback.trim() || fallbacks.includes(fallback.trim()) || fallback.trim() === primary} onClick={add}>{t('add')}</Button>
        </div>
        {fallback && <p id={id + '-candidate'} className="-mt-2 text-sm text-foreground">Fallback · {fallback}</p>}
        {dirty && <div className="space-y-2 rounded-md border border-border p-3 text-sm">
          <h5 className="font-medium">Unsaved preferences</h5>
          <p>Saved · {describe(saved, pinned)}</p>
          <p>Proposed · {describe(draft, pinned)}</p>
        </div>}
        {review && <p ref={confirmation} tabIndex={-1} role="status">Apply to future tasks? Active runs and existing conversations stay where they are. A new runtime starts without the previous transcript. {scopedOnly ? 'Only workspace preferences will change.' : 'Changing primary or fallbacks also updates OpenClaw when configured.'}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={!dirty || !canSave} onClick={() => review ? save() : setReview(true)}>
            {saving ? t('saving') : review ? 'Apply changes' : 'Review changes'}
          </Button>
          {(dirty || fallback) && <Button variant="secondary" onClick={cancel}>Cancel</Button>}
        </div>
      </fieldset>
      {message && <p ref={notice} tabIndex={-1} role={failed ? 'alert' : 'status'}>{message}</p>}
    </section>
  )
}
