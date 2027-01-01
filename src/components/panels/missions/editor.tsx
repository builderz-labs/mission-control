import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Command, Mission, MissionData, Plan } from '@/lib/missions/plan'

const field = 'block w-full min-w-0 mt-1 rounded border border-input bg-background px-3 py-2 text-base'
const blank = { id: 0, name: '' }

export function Editor({ data, mission, save, cancel }: {
  data: MissionData
  mission?: Mission
  save: (command: Command) => void
  cancel: () => void
}) {
  const [requestId] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join(''))
  const [plan, setPlan] = useState<Plan>(mission?.plan ?? {
    goal: '', project: data.projects[0] ?? blank, budgetUsd: null, steps: [],
  })
  const { goal, steps, project, budgetUsd } = plan
  const update = (patch: Partial<Plan>) => setPlan({ ...plan, ...patch })
  const change = (i: number, patch: Partial<Plan['steps'][number]>) =>
    update({ steps: steps.map((step, index) => i === index ? { ...step, ...patch } : step) })
  const started = Boolean(mission?.tasks.length)
  const validProject = data.projects.some(p => p.id === project.id && p.name === project.name)
  return <form className="flex flex-col gap-5" onSubmit={event => {
    event.preventDefault()
    if (!steps.length) {
      update({ steps: ['Define acceptance criteria', goal.trim(), 'Verify the result against the criteria']
        .map((title, i) => ({ title, agent: null, after: i ? [i - 1] : [] })) })
      return
    }
    save(mission
      ? { action: 'edit', id: mission.id, version: mission.version, revision: mission.revision, plan }
      : { action: 'create', plan, requestId })
  }}>
    {started ? <p>Choose the project for future tasks. Existing tasks stay in place. The revised plan needs approval before restarting.</p> : <label className="block">Goal
      <textarea className={field} required maxLength={500} value={goal} onChange={e => update({ goal: e.target.value })} />
    </label>}
    <div className="grid gap-4 @lg:grid-cols-2">
      <label className="min-w-0">Project
        <select className={field} required value={validProject ? project.id : ''} onChange={e =>
          update({ project: data.projects.find(p => p.id === Number(e.target.value)) ?? blank })}>
          <option value="">Select an active project</option>
          {data.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      {!started && <label className="min-w-0">Budget in USD (optional)
        <input className={field} type="number" min="0" max="1000000000" step="0.01" value={budgetUsd ?? ''}
          onChange={e => update({ budgetUsd: e.target.value === '' ? null : Number(e.target.value) })} />
      </label>}
    </div>
    {!data.projects.length && <p role="alert">Create an active project on the task board first.</p>}
    {!started && <p className="text-muted-foreground">The budget is a planning target. Leave it blank if unknown. Agents are suggestions until you assign tasks on the board.</p>}
    {!started && steps.map((step, i) => {
      const known = data.agents.some(a => a.id === step.agent?.id && a.name === step.agent.name)
      return <fieldset key={i} className="min-w-0 border-t border-border pt-3 flex flex-col gap-3">
        <legend className="pr-3 font-medium">Step {i + 1}</legend>
        <div className="grid gap-3 @lg:grid-cols-[2fr_1fr]">
          <label className="min-w-0">Task title
            <input className={field} required pattern=".*\S.*" maxLength={500} value={step.title}
              onChange={e => change(i, { title: e.target.value })} />
          </label>
          <label className="min-w-0">Proposed agent
            <select className={field} required value={step.agent ? known ? step.agent.id : '' : 'none'}
              onChange={e => change(i, { agent: data.agents.find(a => a.id === Number(e.target.value)) ?? null })}>
              {step.agent && !known && <option value="">Agent unavailable</option>}
              <option value="none">Unassigned</option>
              {data.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
        </div>
        {i > 0 && <fieldset className="flex flex-wrap gap-x-4">
          <legend>Wait for</legend>
          {steps.slice(0, i).map((_, j) => <label key={j} className="inline-flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={step.after.includes(j)} onChange={e => change(i, {
              after: e.target.checked ? [...step.after, j] : step.after.filter(n => n !== j),
            })} />Step {j + 1}
          </label>)}
        </fieldset>}
      </fieldset>
    })}
    {!started && steps.length > 0 && <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" disabled={steps.length >= 20} onClick={() =>
        update({ steps: [...steps, { title: '', after: [steps.length - 1], agent: null }] })}>Add step</Button>
      <Button type="button" variant="ghost" disabled={steps.length === 1} onClick={() =>
        update({ steps: steps.slice(0, -1) })}>Remove last step</Button>
    </div>}
    {mission?.status === 'approved' && <p>Saving a new version clears approval.</p>}
    <div className="flex flex-wrap gap-2">
      <Button disabled={!goal.trim() || !validProject} type="submit">{steps.length ? 'Save draft' : 'Propose steps from template'}</Button>
      <Button variant="ghost" type="button" onClick={cancel}>Cancel</Button>
    </div>
  </form>
}
