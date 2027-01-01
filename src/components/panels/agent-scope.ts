import { useCallback, useLayoutEffect, useState } from 'react'
import { useMissionControl, type Agent } from '@/store'

// Reset selection, drafts, snapshots and pending reads together on access changes.
export function useAgentScope() {
  const { currentUser, activeTenant } = useMissionControl()
  return JSON.stringify([currentUser?.id, currentUser?.role, currentUser?.workspace_id, currentUser?.tenant_id, activeTenant?.id])
}

// Only accept lists published by this workspace's squad. Shell preloads and
// other panels also write the global list and carry no access-scope receipt.
// A symbol survives the store's immutable SSE updates but never goes to JSON.
const scopeKey = Symbol('agent panel scope')
type ScopedAgent = Agent & { [scopeKey]?: string }

export function useAgentRows() {
  const scope = useAgentScope()
  const { agents, setAgents } = useMissionControl()
  const [rows, setRows] = useState<Agent[]>([])
  useLayoutEffect(() => {
    const scoped = agents.filter((row: ScopedAgent) => row[scopeKey] === scope)
    if (!agents.length || scoped.length) setRows(scoped)
  }, [agents, scope])
  const publish = useCallback((list: Agent[]) => {
    setAgents(list.map(row => ({ ...row, [scopeKey]: scope })))
  }, [scope, setAgents])
  const unscoped = agents.some((row: ScopedAgent) => row[scopeKey] !== scope) ? agents : null
  return { agents: rows, publish, unscoped }
}
