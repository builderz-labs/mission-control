import { z } from 'zod'

const id = z.number().int().positive()
const resource = z.object({ id, name: z.string().min(1) }).strict()
export const planSchema = z.object({
  goal: z.string().trim().min(1).max(500),
  project: resource,
  budgetUsd: z.number().min(0).max(1e9).nullable(),
  steps: z.array(z.object({
    title: z.string().trim().min(1).max(500),
    agent: resource.nullable(),
    after: z.array(z.number().int().nonnegative()).max(19),
  }).strict()).min(1).max(20),
}).strict().refine(({ steps }) => steps.every(({ after }, index) =>
  new Set(after).size === after.length && after.every(parent => parent < index)
), 'Choose distinct earlier steps as dependencies.')

const target = { id, version: id, revision: id }
export const commandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), plan: planSchema, requestId: z.string().regex(/^[a-f0-9]{32}$/) }).strict(),
  z.object({ action: z.literal('edit'), ...target, plan: planSchema }).strict(),
  z.object({ action: z.literal('recover'), ...target, taskId: id }).strict(),
  z.object({ action: z.enum(['approve', 'start', 'pause', 'resume', 'advance']), ...target }).strict(),
])
export type Command = z.infer<typeof commandSchema>
export type Plan = z.infer<typeof planSchema>
export type Resource = Plan['project']
export type TaskLink = { step_index: number; task_id: number; status: string | null; assigned_to: string | null }
export type Mission = {
  id: number
  version: number
  revision: number
  status: 'draft' | 'approved' | 'active' | 'paused' | 'completed'
  plan: Plan
  tasks: TaskLink[]
  approved_by: string | null
  approved_at: number | null
  updated_at: number
  goal: string
  completed: number
  total: number
}
export type MissionData = {
  workspace_id: number
  canEdit: boolean
  projects: Resource[]
  agents: Resource[]
  missions: Mission[]
}

export function readySteps(plan: Plan, tasks: TaskLink[]) {
  const links = new Map(tasks.map(t => [t.step_index, t.status]))
  return plan.steps.flatMap((step, index) =>
    !links.has(index) && step.after.every(i => links.get(i) === 'done') ? [index] : [])
}
