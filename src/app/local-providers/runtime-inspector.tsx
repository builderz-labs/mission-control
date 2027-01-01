import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Evidence, preview, Provider } from '@/lib/local-providers/discovery'

export type RuntimeSummary = {
  inventory: Evidence[]
  registrations: { provider: Provider; count: number }[]
  held: number
  scanDisabled: boolean
}

type Props = RuntimeSummary & {
  disabled: boolean
  route: ReturnType<typeof preview>
  clear: () => void
  scan: () => void
  select: (provider: Provider, model: string, effort: string | null) => void
}

const scope: Record<Provider, string> = {
  claude: 'Claude Code owns the login. Assigned tasks can resume an agent session.',
  codex: 'Codex owns the login. Each assigned task starts a separate run.',
  opencode: 'Only executable presence is checked here. Session history stays on the host.',
  hermes: 'Only executable presence is checked here. Profiles stay on the host.',
  openclaw: 'The gateway manages effort. A bound session keeps its existing model.',
  local: 'The host supplies the endpoint and approved model names. This check sends no model request.',
}
const selectStyle = 'block w-full min-w-0 min-h-11 rounded-md border border-border bg-background px-2 text-base focus-visible:outline-2 focus-visible:outline-ring'
const answer = (value: boolean | null) => value === null ? 'Unknown' : value ? 'Yes' : 'No'

export function RuntimeInspector(props: Props) {
  const [selected, setSelected] = useState<Provider>('claude')
  const item = props.inventory.find(entry => entry.provider === selected)
  if (!item) return null
  const reason = item.reason ?? (props.scanDisabled ? 'Host scans are disabled by the operator.'
    : !item.checkedAt ? 'Scan the host before choosing a model.' : null)
  const registration = props.registrations.find(entry => entry.provider === selected)
  const route = props.route?.runtime_type === (selected === 'local' ? 'custom' : selected) ? props.route.config : null
  const facts = [
    ['Installed', selected === 'local' ? 'Endpoint' : answer(item.installed)],
    ['Signed in', answer(item.authenticated)],
    ['Provider reachable', answer(item.reachable)],
    ['Task adapter', item.supported ? 'Supported' : 'Unavailable'],
    ['Launch from here', 'Disabled'],
  ]
  return <section aria-labelledby="runtime-title" className="grid gap-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 id="runtime-title" className="text-lg font-semibold">Host runtimes</h2>
        <p className="text-muted-foreground">{props.held} {props.held === 1 ? 'task awaits' : 'tasks await'} owner review in this workspace</p>
      </div>
      <Button className="h-auto min-h-11 whitespace-normal" disabled={props.disabled || props.scanDisabled} onClick={props.scan}>Scan host</Button>
    </div>
    <div className="grid min-w-0 border-y border-border md:grid-cols-[14rem_minmax(0,1fr)]">
      <div className="grid content-start gap-1 border-b border-border py-3 md:border-r md:border-b-0 md:pr-3" role="group" aria-label="Inspect a runtime">
        {props.inventory.map(entry => <button key={entry.provider} type="button" aria-pressed={selected === entry.provider}
          disabled={props.disabled && !props.scanDisabled && !!entry.checkedAt}
          onClick={() => { props.clear(); setSelected(entry.provider) }}
          className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-2 rounded-md px-3 py-2 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-secondary aria-pressed:font-semibold aria-pressed:text-secondary-foreground">
          <span>{entry.name}</span>
          <span className="text-xs font-normal text-muted-foreground">{!entry.supported ? 'Inspect only' : entry.reason || props.scanDisabled ? 'Unavailable' : entry.checkedAt ? 'Preview' : 'Unchecked'}</span>
        </button>)}
      </div>
      <div className="grid min-w-0 content-start gap-4 py-5 md:pl-6" key={selected}>
        <div aria-live="polite">
          <h3 className="font-semibold">{item.name}</h3>
          <p className="mt-1 text-muted-foreground">{scope[selected]}</p>
          {selected !== 'local' && <p className="mt-1 text-xs text-muted-foreground">Registered agents · {registration?.count ?? 0}</p>}
        </div>
        <dl className="divide-y divide-border">
          {facts.map(([label, value]) => <div key={label} className="flex flex-wrap justify-between gap-x-3 py-2">
            <dt className="text-muted-foreground">{label}</dt><dd className="font-medium">{value}</dd>
          </div>)}
        </dl>
        {reason ? <p>{reason}</p> : <form className="grid min-w-0 gap-3" onChange={props.clear} onSubmit={event => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          props.select(selected, String(fields.get('model')), fields.get('effort') as string | null)
        }}>
          <label className="grid min-w-0 gap-1">Model<select className={selectStyle} required name="model" defaultValue="" disabled={props.disabled}>
            <option value="" disabled>Choose a model</option>{item.models.map(model => <option key={model}>{model}</option>)}
          </select></label>
          {item.efforts.length > 0 && <label className="grid min-w-0 gap-1">Effort<select className={selectStyle} required name="effort" defaultValue="" disabled={props.disabled}>
            <option value="" disabled>Choose effort</option>{item.efforts.map(effort => <option key={effort}>{effort}</option>)}
          </select></label>}
          <p className="text-muted-foreground">Switching providers can lose conversation context. Pending approvals stay in place.</p>
          <Button className="h-auto min-h-11 whitespace-normal justify-self-start" variant="outline" disabled={props.disabled}>Preview route</Button>
          {route && <output className="break-all">Preview · {route.dispatchModel}{'dispatchEffort' in route && route.dispatchEffort ? ' · ' + route.dispatchEffort : ''}. No settings changed or job started.</output>}
        </form>}
      </div>
    </div>
  </section>
}
