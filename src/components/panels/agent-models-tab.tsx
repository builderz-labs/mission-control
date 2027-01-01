'use client'

import { useEffect, useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api-client'
import { CODEX_EFFORTS, CODEX_MODELS, directModel, MODEL_CATALOG } from '@/lib/models'
import type { DispatchRoute } from '@/lib/dispatch-route'

interface Agent {
  id: number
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

export function ModelsTab({ agent }: { agent: Agent }) {
  const [fresh, setFresh] = useState<Agent>()
  useEffect(() => {
    const controller = new AbortController()
    apiFetch<{ agent: Agent }>(`/api/agents/${agent.id}`, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted || data.agent?.id !== agent.id) return
        const { id, runtime_type } = data.agent
        const { primary, fallbacks, ...overrides } = preferences(data.agent)
        setFresh({ id, runtime_type, config: { _dispatchConflict: data.agent.config?._dispatchConflict, model: { primary, fallbacks }, ...overrides } })
      })
      .catch(() => { /* Keep the scoped agent supplied by the parent. */ })
    return () => controller.abort()
  }, [agent.id])
  const current = fresh?.id === agent.id ? fresh : agent
  const initial = preferences(current)
  return <Editor key={JSON.stringify([current.id, current.runtime_type, current.config?._dispatchConflict, initial])} agent={current} initial={initial} />
}

function Editor({ agent, initial }: { agent: Agent; initial: Draft }) {
  const t = useTranslations('agentDetail')
  const id = useId()
  const [conflict, setConflict] = useState(agent.config?._dispatchConflict === true)
  const [saved, setSaved] = useState(initial)
  const [draft, setDraft] = useState(initial)
  const [fallback, setFallback] = useState('')
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const [review, setReview] = useState(false)
  const [names, setNames] = useState<string[]>([])
  const [preview, setPreview] = useState<{ key: string; route?: DispatchRoute }>()
  const { primary, dispatchModel, dispatchRuntime, dispatchEffort, fallbacks } = draft
  const key = JSON.stringify({ primary, dispatchModel, dispatchRuntime, dispatchEffort })
  const route = preview?.key === key ? preview.route : undefined
  const dirty = conflict || JSON.stringify(draft) !== JSON.stringify(saved)
  const scopedOnly = !conflict && preview?.key === key && !route && dispatchRuntime === saved.dispatchRuntime &&
    dispatchEffort === saved.dispatchEffort && dispatchModel === saved.dispatchModel
  const canSave = scopedOnly || (route && (!route.blocked || route.runtime === 'external'))
  const pinned = agent.runtime_type === 'claude'
  const codex = !pinned && (dispatchRuntime === 'codex' || (dispatchRuntime === 'auto' && agent.runtime_type === 'codex'))
  const unsupported = !pinned && !['auto', 'openclaw', 'direct', 'codex'].includes(dispatchRuntime)
  const runtimeHint = unsupported ? `Unsupported runtime · ${dispatchRuntime}` : pinned ? 'This agent always uses Claude Code.' :
    dispatchRuntime === 'auto' ? (agent.runtime_type ? `Agent default · ${agent.runtime_type}` : 'Automatic selection.') :
    dispatchRuntime === 'openclaw' ? 'OpenClaw gateway' : dispatchRuntime === 'direct' ? 'Direct provider API' : 'Codex CLI'
  const choices = codex ? CODEX_MODELS.map(m => 'openai/' + m) :
    names.filter(name => pinned ? directModel(name)?.provider === 'anthropic' : dispatchRuntime !== 'direct' || directModel(name))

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
      }).catch(() => { if (!controller.signal.aborted) setPreview({ key }) })
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [agent.id, key])

  function change(patch: Partial<Draft>) {
    setDraft({ ...draft, ...patch })
    setReview(false)
    setMessage('')
  }

  function cancel() {
    change(saved)
    setFallback('')
  }

  async function save() {
    if (!review || saving || !canSave) return
    setSaving(true)
    const updateGateway = primary !== saved.primary || JSON.stringify(fallbacks) !== JSON.stringify(saved.fallbacks)
    try {
      const result = await apiFetch<{ gatewayWritten: boolean }>(`/api/agents/${agent.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...(conflict ? { confirm_dispatch_settings: true } : {}),
          gateway_config: {
            ...(updateGateway ? { model: { primary, fallbacks } } : {}),
            ...(scopedOnly ? {} : { dispatchModel, dispatchRuntime, dispatchEffort }),
          },
          write_to_gateway: updateGateway && !scopedOnly,
        }),
      })
      setConflict(false)
      setSaved(draft)
      setReview(false)
      setMessage(result.gatewayWritten ? 'Saved to Mission Control and OpenClaw.' : 'Saved to Mission Control only.')
    } catch {
      setMessage('Save failed. Review the settings and try again.')
    } finally { setSaving(false) }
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
    <section className="min-w-0 space-y-4 p-3 sm:p-5 text-sm [overflow-wrap:anywhere]" onKeyDown={e => {
      if (e.key === 'Escape' && !saving && (dirty || fallback)) {
        e.stopPropagation()
        // Let native pickers consume Escape without discarding other edits.
        if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement) return
        cancel()
      }
    }}>
      <h4 className="text-lg font-medium">{t('modelConfiguration')}</h4>
      {conflict && <p role="alert">Local files and saved settings differ. Dispatch is paused. Check the local configuration, including tool and budget limits, before confirming these preferences.</p>}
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
        <p id={id + '-runtime'} className="-mt-2 text-sm text-muted-foreground">{runtimeHint}</p>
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
        <div id={id + '-override'} className="-mt-2 text-sm text-muted-foreground">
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
        <p className="text-xs text-muted-foreground">Select Codex CLI and a supported GPT model to set effort. A target session keeps its model and effort unless the agent is pinned to Claude Code.</p>
        <div className="rounded-lg bg-surface-1 p-3 space-y-2" role="status">
          <h5 className="font-medium">Next standard task</h5>
          {route ? <>
            <p>{route.runtime} · {route.provider || 'Provider unknown'} · {route.model || 'Runtime default'}</p>
            <p className="text-xs">Source · {({ dispatchModel: 'task model override', primary: 'agent primary', task: 'task complexity', session: 'target session', gateway: 'gateway default', runtime: 'runtime' })[route.source]} · {route.credential} · {route.effort || 'default effort'}</p>
            <p className={route.blocked ? 'text-amber-400' : 'text-muted-foreground'}>{route.reason}</p>
            {route.source === 'task' && <p>Priority, size and description can change this choice.</p>}
          </> : <p>{preview?.key === key ? 'Host preview unavailable. You can save primary and fallback preferences to Mission Control only.' : 'Checking route…'}</p>}
        </div>
        <h5 className="font-medium">{t('fallbackChainCount', { count: fallbacks.length })}</h5>
        <p className="text-xs text-muted-foreground">Only OpenClaw uses this order. A direct task stops if the selected provider fails.</p>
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
        {fallback && <p id={id + '-candidate'} className="-mt-2 text-sm text-muted-foreground">Fallback · {fallback}</p>}
        {review && <p role="status">Apply to future tasks? Active runs and existing conversations stay where they are. A new runtime starts without the previous transcript. {scopedOnly ? 'Only workspace preferences will change.' : 'Changing primary or fallbacks also updates OpenClaw when configured.'}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={!dirty || !canSave} onClick={() => review ? save() : setReview(true)}>
            {saving ? t('saving') : review ? 'Apply changes' : 'Review changes'}
          </Button>
          {(dirty || fallback) && <Button variant="secondary" onClick={cancel}>Cancel</Button>}
        </div>
      </fieldset>
      {message && <p role="status">{message}</p>}
    </section>
  )
}
