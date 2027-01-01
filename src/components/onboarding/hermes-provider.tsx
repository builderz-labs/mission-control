'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { apiFetch } from '@/lib/api-client'
import { HERMES_PROVIDERS } from '@/lib/models'

type Provider = typeof HERMES_PROVIDERS[number]
const field = 'mt-1 block w-full min-w-0 rounded-md border border-border bg-surface-1 px-2 py-2 text-sm focus-visible:ring-2 focus-visible:ring-primary'

export function HermesProvider({ onBack, onNext }: { onBack: () => void; onNext: (saved: boolean) => void }) {
  const [provider, setProvider] = useState<Provider>(HERMES_PROVIDERS[0])
  const [model, setModel] = useState<string>(provider.models[0])
  const [custom, setCustom] = useState('')
  const [device, setDevice] = useState(false)
  const [key, setKey] = useState('')
  const [review, setReview] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const selected = model || custom.trim()
  const valid = /^(?!-)[A-Za-z0-9._:/@+-]{1,200}$/.test(selected) && (device || !!key.trim())

  function reset() {
    setKey('')
    setReview(false)
    setError('')
  }

  async function apply() {
    if (!review || !valid || saving) return
    setSaving(true)
    setError('')
    const post = (body: object) => apiFetch<{ success?: boolean }>('/api/hermes', {
      method: 'POST', body: JSON.stringify(body),
    })
    try {
      if (!device) {
        const saved = await post({ action: 'set-env', key: provider.env, value: key.trim() })
        if (!saved.success) throw new Error()
      }
      const providerId = device ? 'openai-codex' : provider.id
      for (const [setting, value] of [['provider', providerId], ['default', selected]]) {
        const result = await post({ action: 'run-command', command: `hermes config set model.${setting} ${value}` })
        if (!result.success) throw new Error()
      }
      onNext(true)
    } catch {
      setError('Setup did not finish. Some settings may have changed. Check Hermes on the host before retrying.')
      setReview(false)
    } finally {
      setKey('')
      setSaving(false)
    }
  }

  return (
    <fieldset className="min-w-0 space-y-4 text-sm" disabled={saving}>
      <legend className="mb-2 font-medium">Hermes provider</legend>
      <p className="text-xs text-muted-foreground">These defaults apply to Hermes on this host. Mission Control can read Hermes transcripts only.</p>
      {!review ? <>
        <label className="block">Provider
          <select className={field} value={provider.id} onChange={e => {
            const next = HERMES_PROVIDERS.find(p => p.id === e.target.value)!
            reset()
            setProvider(next)
            setDevice(next.id === 'openai')
            setModel(next.models[0])
            setCustom('')
          }}>
            {HERMES_PROVIDERS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label className="block">Model
          <select className={field} value={model} onChange={e => { setCustom(''); setModel(e.target.value); setError('') }}>
            {provider.models.map(m => <option key={m}>{m}</option>)}
            <option value="">Custom model</option>
          </select>
        </label>
        {!model && <label className="block">Model ID
          <input className={field} maxLength={200} value={custom} onChange={e => setCustom(e.target.value)} />
        </label>}
        {provider.id === 'openai' && <label className="block">Authentication
          <select className={field} value={device ? 'device' : 'key'} onChange={e => { reset(); setDevice(e.target.value === 'device') }}>
            <option value="device">Device code</option>
            <option value="key">API key</option>
          </select>
        </label>}
        {device ? <p>Run <code>hermes model</code> in the host terminal and complete OpenAI device login there. Apply the defaults here afterward. No API key is required.</p> :
          <label className="block">{provider.label} API key
            <input className={field} type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} />
            <span className="text-xs text-muted-foreground">Saved in the Hermes environment on this host.</span>
          </label>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onBack}>Close</Button>
          <Button size="sm" variant="ghost" onClick={() => onNext(false)}>Skip</Button>
          <Button size="sm" disabled={!valid} onClick={() => setReview(true)}>Review changes</Button>
        </div>
      </> : <>
        <p role="status">Use {provider.label} with {selected} and {device ? 'device login' : 'a new API key'} for future Hermes requests? Existing transcripts stay on this host. Active sessions may need a restart.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={reset}>Cancel</Button>
          <Button size="sm" onClick={apply}>{saving ? 'Applying…' : 'Apply changes'}</Button>
        </div>
      </>}
    </fieldset>
  )
}
