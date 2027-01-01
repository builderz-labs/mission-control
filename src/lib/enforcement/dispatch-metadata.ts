import { NextResponse } from 'next/server'
import type { User } from '@/lib/auth'
import { isConfinedAgent } from './workspace-scope'

/**
 * Task metadata keys that the dispatcher trusts: tool allowlist, budget and
 * working directory of a host CLI run, the session a prompt is sent to, and the
 * run whose output completes the task. Setting one is an operator decision.
 */
const DISPATCH_KEYS = [
  'dispatchAllowedTools', 'dispatch_allowed_tools',
  'dispatchMaxBudgetUsd', 'dispatch_max_budget_usd',
  'dispatchCwd', 'dispatch_cwd',
  'target_session', 'dispatch_session_id',
  'decision_revision', 'dispatch_claim', 'async_state', 'dispatch_run_id', 'dispatchRunId', 'runId',
] as const

type Metadata = Record<string, unknown>

function parseMetadata(raw: unknown): Metadata {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? (raw as Metadata) : {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Refuse a confined agent that sets or changes a dispatch key. Sending back the
 * stored value is allowed, so read-modify-write clients keep working.
 */
export function denyDispatchMetadataChange(
  user: User,
  next: Metadata | undefined,
  stored?: unknown,
): NextResponse | null {
  if (!next || !isConfinedAgent(user)) return null
  const current = parseMetadata(stored)
  const key = DISPATCH_KEYS.find(
    (name) => next[name] !== undefined && JSON.stringify(next[name]) !== JSON.stringify(current[name]),
  )
  if (!key) return null
  return NextResponse.json(
    { error: `Access denied: agent keys may not change metadata.${key}.` },
    { status: 403 },
  )
}

/**
 * Dispatch keys are granted for one agent's work. Refuse a confined agent that
 * hands such a task, and its own prompt text, to another agent.
 */
export function denyDispatchTaskReassignment(
  user: User,
  nextAssignee: string | null | undefined,
  stored: { assigned_to?: string | null; metadata?: unknown },
): NextResponse | null {
  if (!isConfinedAgent(user) || nextAssignee === undefined) return null
  if ((nextAssignee || null) === (stored.assigned_to || null)) return null
  const current = parseMetadata(stored.metadata)
  if (!DISPATCH_KEYS.some((name) => current[name] !== undefined)) return null
  return NextResponse.json(
    { error: 'Access denied: agent keys may not reassign a task that has dispatch settings.' },
    { status: 403 },
  )
}

/**
 * Metadata updates replace the whole object. Carry dispatch keys over for a
 * confined agent, so leaving one out cannot lift an operator's restriction.
 */
export function keepDispatchMetadata(user: User, next: Metadata, stored: unknown): Metadata {
  const current = parseMetadata(stored)
  // Replacing ordinary metadata must not orphan an active scheduler claim.
  if (!isConfinedAgent(user)) {
    return { ...next, dispatch_claim: current.dispatch_claim, decision_revision: current.decision_revision }
  }
  const kept = DISPATCH_KEYS.filter((name) => current[name] !== undefined).map((name) => [name, current[name]])
  return { ...next, ...Object.fromEntries(kept) }
}
