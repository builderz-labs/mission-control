'use client'

import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import { useAgentRows, useAgentScope } from './agent-scope'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { useSmartPoll } from '@/lib/use-smart-poll'
import { createClientLogger } from '@/lib/client-logger'
import { AgentStatus, useDirectConnections, type DirectConnection } from './agent-connection'
import { AgentAvatar } from '@/components/ui/agent-avatar'
import {
  OverviewTab,
  SoulTab,
  MemoryTab,
  TasksTab,
  ActivityTab,
  ConfigTab,
  FilesTab,
  ToolsTab,
  ChannelsTab,
  CronTab,
  ModelsTab,
  CreateAgentModal
} from './agent-detail-tabs'
import { formatModelName, buildTaskStatParts } from '@/lib/agent-card-helpers'
import { apiFetch, ApiError } from '@/lib/api-client'
import { navigateWithFullReload } from '@/lib/full-page-navigation'
import type { Agent } from '@/store'

const log = createClientLogger('AgentSquadPhase3')

interface WorkItem {
  type: string
  count: number
  items: any[]
}

interface HeartbeatResponse {
  status: 'HEARTBEAT_OK' | 'WORK_ITEMS_FOUND'
  agent: string
  checked_at: number
  work_items?: WorkItem[]
  total_items?: number
  message?: string
}

interface SoulTemplate {
  name: string
  description: string
  size: number
}

function formatUpdated(timestamp?: number) {
  if (!timestamp) return 'time unknown'

  const now = Date.now()
  const diffMs = now - (timestamp * 1000)
  const diffMinutes = Math.floor(diffMs / (1000 * 60))
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60))
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))

  if (diffMinutes < 1) return 'Just now'
  if (diffMinutes < 60) return `${diffMinutes}m ago`
  if (diffHours < 24) return `${diffHours}h ago`
  if (diffDays < 7) return `${diffDays}d ago`

  return new Date(timestamp * 1000).toLocaleDateString()
}

export function AgentSquadPanelPhase3() {
  return <ScopedSquad key={useAgentScope()} />
}

function ScopedSquad() {
  const t = useTranslations('agentSquadPhase3')
  const { agents, publish: publishAgents, unscoped } = useAgentRows()
  const mounted = useRef(false)
  const pending = useRef<AbortController | null>(null)
  const setAgents = useCallback((rows: Agent[]) => {
    if (mounted.current) publishAgents(rows)
  }, [publishAgents])
  useLayoutEffect(() => {
    mounted.current = true
    // The global preload has no scope tag. Wait for this scope's own response.
    publishAgents([])
    return () => { mounted.current = false }
  }, [publishAgents])
  const direct = useDirectConnections()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(null)
  const [showCreateModal, setShowCreateModal] = useState(false)
  const [showQuickSpawnModal, setShowQuickSpawnModal] = useState(false)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [syncToast, setSyncToast] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)

  const linkedId = useSearchParams()?.get('agentId') ?? null
  const validLink = linkedId !== null && /^[1-9]\d*$/.test(linkedId) && Number.isSafeInteger(Number(linkedId))
  const [resolved, setResolved] = useState<{ id: string; hidden: boolean } | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const clearLink = () => {
    if (linkedId === null) return
    const url = new URL(window.location.href)
    url.searchParams.delete('agentId')
    window.history.replaceState(null, '', url.pathname + url.search + url.hash)
  }
  const closeDetails = () => {
    setSelectedAgent(null)
    clearLink()
    if (linkedId !== null) requestAnimationFrame(() => heading.current?.focus())
  }
  const openDetails = (row: Agent) => {
    clearLink()
    setSelectedAgent(row)
  }

  // Sync agents from gateway config or local disk
  const syncFromConfig = async (source?: 'local') => {
    setSyncing(true)
    setSyncToast(null)
    try {
      const url = source === 'local' ? '/api/agents/sync?source=local' : '/api/agents/sync'
      // raw:true keeps the original Response-based branching (apiFetch only throws
      // on 401/403/404/5xx; a 400 with {error} must still surface as a thrown error
      // exactly as before). redirectOnUnauthenticated:false preserves this site's
      // custom /login?next= redirect on 401 instead of apiFetch's /login?from=.
      let response: Response
      try {
        response = await apiFetch<Response>(url, {
          method: 'POST',
          raw: true,
          redirectOnUnauthenticated: false,
        })
      } catch (apiErr) {
        if (apiErr instanceof ApiError) {
          if (apiErr.code === 'UNAUTHENTICATED') {
            navigateWithFullReload('/login?next=%2Fagents')
            return
          }
          if (apiErr.code === 'FORBIDDEN') {
            throw new Error('Admin access required for agent sync')
          }
          // SERVER_ERROR / NOT_FOUND / NETWORK_ERROR / PARSE_ERROR — surface the message
          const payload = apiErr.payload
          const payloadError =
            payload && typeof payload === 'object' && 'error' in payload
              ? (payload as { error?: string }).error
              : undefined
          throw new Error(payloadError || apiErr.message || 'Sync failed')
        }
        throw apiErr
      }
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Sync failed')
      if (source === 'local') {
        setSyncToast(data.message || 'Local agent sync complete')
      } else {
        setSyncToast(`Synced ${data.synced} agents (${data.created} new, ${data.updated} updated)`)
      }
      fetchAgents()
      setTimeout(() => setSyncToast(null), 5000)
    } catch (err: any) {
      setSyncToast(`Sync failed: ${err.message}`)
      setTimeout(() => setSyncToast(null), 5000)
    } finally {
      setSyncing(false)
    }
  }

  // Fetch agents
  const fetchAgents = useCallback(async () => {
    if (!mounted.current) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    try {
      setError(null)
      if (agents.length === 0) setLoading(true)

      const url = showHidden || validLink ? '/api/agents?show_hidden=true' : '/api/agents'
      // raw:true preserves the original Response branching (apiFetch only throws on
      // 401/403/404/5xx; a 400 with {error} must still surface as before).
      // redirectOnUnauthenticated:false keeps this site's /login?next= redirect.
      let response: Response
      try {
        response = await apiFetch<Response>(url, {
          signal: controller.signal,
          raw: true,
          redirectOnUnauthenticated: false,
        })
      } catch (apiErr) {
        if (!mounted.current || controller.signal.aborted) return
        if (apiErr instanceof ApiError) {
          if (apiErr.code === 'UNAUTHENTICATED' || apiErr.code === 'FORBIDDEN') {
            setAgents([])
            setResolved(null)
            setSelectedAgent(null)
          }
          if (apiErr.code === 'UNAUTHENTICATED') {
            navigateWithFullReload('/login?next=%2Fagents')
            return
          }
          if (apiErr.code === 'FORBIDDEN') {
            throw new Error('Access denied')
          }
          const payload = apiErr.payload
          const payloadError =
            payload && typeof payload === 'object' && 'error' in payload
              ? (payload as { error?: string }).error
              : undefined
          throw new Error(payloadError || apiErr.message || 'Failed to fetch agents')
        }
        throw apiErr
      }
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || 'Failed to fetch agents')
      }

      const data = await response.json()
      if (!mounted.current || controller.signal.aborted) return
      const rows: Agent[] = data.agents || []
      // A linked result can lie beyond the first list page. Only inspect
      // additional authorized rows when the current page is incomplete.
      if (validLink && !rows.some(row => row.id === Number(linkedId)) && data.total > rows.length) {
        const extra = await apiFetch<{ agent?: Agent }>(`/api/agents/${linkedId}`, {
          signal: controller.signal, redirectOnUnauthenticated: false,
        }).catch(() => null)
        if (!mounted.current || controller.signal.aborted) return
        if (extra?.agent?.id === Number(linkedId)) rows.push(extra.agent)
      }
      setAgents(showHidden ? rows : rows.filter(row => !row.hidden))
      if (linkedId !== null) {
        const match = validLink ? rows.find(row => row.id === Number(linkedId)) : undefined
        const hidden = !!match?.hidden && !showHidden
        setResolved({ id: linkedId, hidden })
      }
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return
      setError(err instanceof Error ? err.message : 'An error occurred')
    } finally {
      if (pending.current === controller) pending.current = null
      if (mounted.current && !controller.signal.aborted) setLoading(false)
    }
  }, [agents.length, setAgents, showHidden, linkedId, validLink])

  // Smart polling with visibility pause
  useSmartPoll(fetchAgents, 30000, { enabled: autoRefresh, pauseWhenSseConnected: true })

  // An SSE creation or a late shell preload can replace the tagged rows.
  // Revalidate through the scoped endpoint before trusting a different writer.
  const observed = useRef(unscoped)
  useEffect(() => {
    if (observed.current === unscoped) return
    observed.current = unscoped
    if (unscoped) void fetchAgents()
  }, [unscoped, fetchAgents])

  // Update agent status
  const updateAgentStatus = async (agentName: string, status: Agent['status'], activity?: string) => {
    try {
      // apiFetch throws on any non-2xx, matching the original's single generic
      // failure path. redirectOnUnauthenticated:false preserves the original
      // behavior (a 401 here surfaced as a generic error, not a redirect).
      await apiFetch('/api/agents', {
        method: 'PUT',
        body: JSON.stringify({
          name: agentName,
          status,
          last_activity: activity || `Status changed to ${status}`
        }),
        redirectOnUnauthenticated: false,
      })

      // Update store state
      setAgents(agents.map(agent =>
        agent.name === agentName
          ? {
              ...agent,
              status,
              last_activity: activity || `Status changed to ${status}`,
              last_seen: Math.floor(Date.now() / 1000),
              updated_at: Math.floor(Date.now() / 1000)
            }
          : agent
      ))
      return true
    } catch (error) {
      log.error('Failed to update agent status:', error)
      setError('Failed to update agent status')
      return false
    }
  }

  // Wake agent via session_send
  const wakeAgent = async (agentName: string, sessionKey: string) => {
    try {
      // apiFetch throws on any non-2xx; the existing catch below sets a fixed
      // error message (it never used data.error), so the throw is sufficient.
      // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
      await apiFetch(`/api/agents/${agentName}/wake`, {
        method: 'POST',
        body: JSON.stringify({
          message: `🤖 **Wake Up Call**\n\nAgent ${agentName}, you have been manually woken up.\nCheck Mission Control for any pending tasks or notifications.\n\n⏰ ${new Date().toLocaleString()}`
        }),
        redirectOnUnauthenticated: false,
      })

      await updateAgentStatus(agentName, 'idle', 'Manually woken via session')
    } catch (error) {
      log.error('Failed to wake agent:', error)
      setError('Failed to wake agent')
    }
  }

  // useSmartPoll owns bootstrap, including when SSE is already connected.
  const previous = useRef({ showHidden, linkedId })
  useEffect(() => {
    const prior = previous.current
    previous.current = { showHidden, linkedId }
    if (prior.linkedId !== linkedId) {
      pending.current?.abort()
      if (linkedId !== null) setSelectedAgent(null)
      setResolved(null)
    }
    if (prior.showHidden !== showHidden || prior.linkedId !== linkedId) {
      void fetchAgents()
    }
  }, [fetchAgents, linkedId, showHidden])

  const linked = resolved?.id === linkedId && validLink && !resolved.hidden
    ? agents.find(row => row.id === Number(linkedId)) : undefined
  const detail = linkedId === null ? selectedAgent : linked

  const toggleAgentHidden = async (agentId: number, hide: boolean) => {
    try {
      // apiFetch throws on any non-2xx; the catch below sets a fixed error message.
      // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
      await apiFetch(`/api/agents/${agentId}/hide`, {
        method: hide ? 'POST' : 'DELETE',
        redirectOnUnauthenticated: false,
      })
      fetchAgents()
    } catch (error) {
      log.error('Failed to toggle agent visibility:', error)
      setError('Failed to update agent visibility')
    }
  }

  const deleteAgent = async (agentId: number, removeWorkspace: boolean) => {
    const previousAgents = agents
    setAgents(agents.filter((agent) => agent.id !== agentId))

    // raw:true keeps the original Response branching so the error body (payload.error)
    // is read on any non-ok status, exactly as before. apiFetch throws on 401/403/404/5xx
    // before returning, so the catch reproduces the optimistic-update rollback + rethrow.
    // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
    let response: Response
    try {
      response = await apiFetch<Response>(`/api/agents/${agentId}`, {
        method: 'DELETE',
        body: JSON.stringify({ remove_workspace: removeWorkspace }),
        raw: true,
        redirectOnUnauthenticated: false,
      })
    } catch (apiErr) {
      setAgents(previousAgents)
      if (apiErr instanceof ApiError) {
        const payload = apiErr.payload
        const payloadError =
          payload && typeof payload === 'object' && 'error' in payload
            ? (payload as { error?: string }).error
            : undefined
        throw new Error(payloadError || 'Failed to delete agent')
      }
      throw apiErr
    }

    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      setAgents(previousAgents)
      throw new Error(payload?.error || 'Failed to delete agent')
    }

    setSyncToast(
      removeWorkspace
        ? `Deleted agent and workspace: ${payload?.deleted || agentId}`
        : `Deleted agent: ${payload?.deleted || agentId}`,
    )
    await fetchAgents()
    setTimeout(() => setSyncToast(null), 5000)
  }

  if (loading && agents.length === 0) {
    return <Loader variant="panel" label="Loading agents" />
  }

  return (
    <div className="min-w-0 max-w-full wrap-anywhere md:h-full md:overflow-y-auto">
      {/* Header */}
      <div className="flex flex-wrap justify-between items-center gap-2 p-2 sm:p-4 border-b border-border shrink-0">
        <div>
          <h2 ref={heading} tabIndex={-1} className="text-lg sm:text-xl font-bold text-foreground">{t('title')} ({agents.length})</h2>
          <p className="text-xs text-muted-foreground" role="status">
            {direct.checked ? `Direct connections checked ${direct.checked.toLocaleString()} · Refresh to update` : 'Direct connections unknown · Refresh to check'}
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap items-start gap-2">
          <Button
            onClick={() => { void fetchAgents(); void direct.refresh() }}
            variant="outline"
            className="h-auto min-h-[44px] max-w-full whitespace-normal text-foreground"
            size="sm"
          >
            {t('refresh')}
          </Button>
          <details className="min-w-0">
            <summary className="cursor-pointer rounded-md min-h-[44px] px-2 py-2 text-xs sm:text-sm font-medium text-foreground hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring ring-inset">
              Manage{showHidden && ' · Showing hidden'}{!autoRefresh && ' · Manual refresh'}
            </summary>
            <div className="flex min-w-0 flex-wrap gap-2 [&>button]:max-w-full [&>button]:h-auto [&>button]:min-h-8 [&>button]:whitespace-normal">
              <Button
                onClick={() => setAutoRefresh(!autoRefresh)}
                variant={autoRefresh ? 'success' : 'secondary'}
                size="sm"
              >
                Agent list · {autoRefresh ? t('live') : t('manual')}
              </Button>
              <Button
                onClick={() => syncFromConfig()}
                disabled={syncing}
                size="sm"
                className="bg-cyan-500/20 text-cyan-400 border border-cyan-500/30 hover:bg-cyan-500/30"
              >
                {syncing ? t('syncing') : t('syncConfig')}
              </Button>
              <Button
                onClick={() => syncFromConfig('local')}
                disabled={syncing}
                size="sm"
                className="bg-violet-500/20 text-violet-400 border border-violet-500/30 hover:bg-violet-500/30"
              >
                {t('syncLocal')}
              </Button>
              <Button
                onClick={() => setShowHidden(!showHidden)}
                variant={showHidden ? 'success' : 'secondary'}
                size="sm"
              >
                {showHidden ? 'Showing hidden' : 'Show hidden'}
              </Button>
              <Button
                onClick={() => setShowCreateModal(true)}
                size="sm"
              >
                {t('addAgent')}
              </Button>
            </div>
          </details>
        </div>
      </div>

      {/* Sync Toast */}
      {syncToast && (
        <div className={`p-3 m-4 rounded-lg text-sm ${syncToast.includes('failed') ? 'bg-red-500/10 border border-red-500/20 text-red-400' : 'bg-green-500/10 border border-green-500/20 text-green-400'}`}>
          {syncToast}
        </div>
      )}

      {/* Error Display */}
      {error && (
        <div className="bg-red-500/10 border border-red-500/20 text-red-400 p-3 m-4 rounded-lg text-sm flex items-center justify-between">
          <span>{error}</span>
          <Button
            onClick={() => setError(null)}
            variant="ghost"
            size="icon-sm"
            className="text-red-400/60 hover:text-red-400 ml-2"
          >
            ×
          </Button>
        </div>
      )}

      {linkedId !== null && resolved?.id === linkedId && !linked && (
        <div role="status" className="flex flex-wrap items-center gap-2 p-3 text-sm">
          {resolved.hidden ? 'This agent is hidden by the current filter.' : 'Agent unavailable in this list.'}
          {resolved.hidden && <Button onClick={() => setShowHidden(true)}>Show agent</Button>}
          <Button variant="ghost" onClick={closeDetails}>Dismiss</Button>
        </div>
      )}

      {/* Agent Grid */}
      <div className="p-2 sm:p-4 md:flex-1 md:overflow-y-auto">
        {agents.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-muted-foreground/50">
            <div className="w-12 h-12 rounded-full bg-surface-2 flex items-center justify-center mb-3">
              <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <circle cx="8" cy="5" r="3" />
                <path d="M2 14c0-3.3 2.7-6 6-6s6 2.7 6 6" />
              </svg>
            </div>
            <p className="text-sm font-medium">{t('noAgents')}</p>
            <p className="text-xs text-muted-foreground/70 mt-1 max-w-xs text-center">
              {t('noAgentsHint')}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {agents.map(agent => {
              const modelName = formatModelName(agent.config)
              const taskStatsLine = buildTaskStatParts(agent.taskStats)

              return (
                <div
                  key={agent.id}
                  className="group relative overflow-hidden rounded-xl border border-border/70 bg-card p-3 sm:p-4 transition-all duration-200 ease-out hover:-translate-y-0.5 hover:border-border hover:shadow-lg cursor-pointer"
                  onClick={() => openDetails(agent)}
                >
                  {/* Header: avatar + name + status */}
                  <div className="flex items-start justify-between mb-2">
                    <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                      <div className="hidden sm:block"><AgentAvatar name={agent.name} size="md" /></div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h3 className="min-w-0 font-semibold text-foreground">
                            <button className="block max-w-full wrap-anywhere text-left hover:underline" onClick={event => {
                              event.stopPropagation()
                              openDetails(agent)
                            }}>{agent.name}</button>
                          </h3>
                          {agent.hidden ? <span className="text-xs text-muted-foreground">hidden</span> : null}
                          {(agent as any).source && (agent as any).source !== 'manual' && (
                            <span className={`text-2xs px-1.5 py-0.5 rounded-full border ${
                              (agent as any).source === 'local'
                                ? 'bg-violet-500/15 text-violet-300 border-violet-500/30'
                                : (agent as any).source === 'gateway'
                                  ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                  : 'bg-slate-500/15 text-slate-300 border-slate-500/30'
                            }`}>
                              {(agent as any).source}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground wrap-anywhere">
                          {agent.role}{modelName && <> · <span className="font-mono text-muted-foreground/80">{modelName}</span></>}
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="mb-2">
                    <AgentStatus agent={agent} record={direct.records?.get(agent.id)} />
                  </div>

                  {/* Task stats — inline */}
                  {taskStatsLine && (
                    <div className="text-xs text-muted-foreground mb-2 pl-0.5">
                      {taskStatsLine.map((part, i) => (
                        <span key={part.label}>
                          {i > 0 && <span className="mx-1 text-muted-foreground/40">·</span>}
                          <span className={part.color || 'text-foreground/80'}>{part.count}</span>
                          {' '}{part.label}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Footer: last seen + actions */}
                  <div className="flex flex-wrap items-center justify-between gap-1 mt-2 pt-2 border-t border-border/30">
                    <span className="text-xs text-muted-foreground">
                      Record updated {formatUpdated(agent.updated_at)}
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {agent.session_key?.trim() && (
                        <Button
                          onClick={(e) => {
                            e.stopPropagation()
                            wakeAgent(agent.name, agent.session_key!)
                          }}
                          size="xs"
                          variant="ghost"
                          className="h-6 text-foreground"
                          title="Wake agent via session"
                        >
                          {t('wake')}
                        </Button>
                      )}
                      <Button
                        onClick={(e) => {
                          e.stopPropagation()
                          openDetails(agent)
                          setShowQuickSpawnModal(true)
                        }}
                        size="xs"
                        variant="ghost"
                        className="h-6 text-foreground"
                      >
                        {t('spawn')}
                      </Button>
                      <Button
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleAgentHidden(agent.id, !agent.hidden)
                        }}
                        size="xs"
                        variant="ghost"
                        className="h-6 text-foreground"
                      >
                        {agent.hidden ? 'Unhide' : 'Hide'}
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Agent Detail Modal */}
      {detail && !showQuickSpawnModal && (
        <AgentDetailModalPhase3
          checked={direct.checked}
          record={direct.records?.get(detail.id)}
          key={detail.id}
          agent={detail}
          onClose={closeDetails}
          onUpdate={fetchAgents}
          onStatusUpdate={updateAgentStatus}
          onWakeAgent={wakeAgent}
          onDelete={deleteAgent}
        />
      )}

      {/* Create Agent Modal */}
      {showCreateModal && (
        <CreateAgentModal
          onClose={() => setShowCreateModal(false)}
          onCreated={fetchAgents}
        />
      )}

      {/* Quick Spawn Modal */}
      {showQuickSpawnModal && selectedAgent && (
        <QuickSpawnModal
          agent={selectedAgent}
          onClose={() => {
            setShowQuickSpawnModal(false)
            setSelectedAgent(null)
          }}
          onSpawned={fetchAgents}
        />
      )}
    </div>
  )
}

// Enhanced Agent Detail Modal with Tabs
function AgentDetailModalPhase3({
  agent,
  record,
  checked,
  onClose,
  onUpdate,
  onStatusUpdate,
  onWakeAgent,
  onDelete
}: {
  agent: Agent
  checked: Date | null
  record?: DirectConnection
  onClose: () => void
  onUpdate: () => void
  onStatusUpdate: (name: string, status: Agent['status'], activity?: string) => Promise<boolean>
  onWakeAgent: (name: string, sessionKey: string) => Promise<void>
  onDelete: (agentId: number, removeWorkspace: boolean) => Promise<void>
}) {
  const [agentState, setAgentState] = useState<Agent & { config?: any; working_memory?: string }>(agent as Agent & { config?: any; working_memory?: string })
  const [activeTab, setActiveTab] = useState<'overview' | 'soul' | 'memory' | 'config' | 'tasks' | 'activity' | 'files' | 'tools' | 'channels' | 'cron' | 'models'>('overview')
  const [editing, setEditing] = useState(false)
  const [formData, setFormData] = useState({
    role: agent.role,
    session_key: agent.session_key || '',
    soul_content: agent.soul_content || '',
    working_memory: agent.working_memory || '',
    model: (() => { const p = (agent as any).config?.model?.primary; return (typeof p === 'string' ? p : p?.primary) || '' })(),
  })
  const [workspaceFiles, setWorkspaceFiles] = useState<{ identityMd: string; agentMd: string }>({
    identityMd: '',
    agentMd: '',
  })
  const [soulTemplates, setSoulTemplates] = useState<SoulTemplate[]>([])
  const [heartbeatData, setHeartbeatData] = useState<HeartbeatResponse | null>(null)
  const [loadingHeartbeat, setLoadingHeartbeat] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [showDeleteMenu, setShowDeleteMenu] = useState(false)
  const dialogRef = useFocusTrap(() => {
    if (deleteBusy) return
    if (showDeleteMenu) setShowDeleteMenu(false)
    else onClose()
  })
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [saveBusy, setSaveBusy] = useState(false)
  const deleteMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (deleteBusy) return
      if (deleteMenuRef.current && !deleteMenuRef.current.contains(e.target as Node)) {
        setShowDeleteMenu(false)
      }
    }
    if (showDeleteMenu) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [showDeleteMenu, deleteBusy])

  useEffect(() => {
    if (editing) return
    setAgentState(agent as Agent & { config?: any; working_memory?: string })
    setFormData({
      role: agent.role,
      session_key: agent.session_key || '',
      soul_content: agent.soul_content || '',
      working_memory: (agent as any).working_memory || '',
      model: (() => { const p = (agent as any).config?.model?.primary; return (typeof p === 'string' ? p : p?.primary) || '' })(),
    })
  }, [agent, editing])

  useEffect(() => {
    const loadCanonicalAgentData = async () => {
      // This loader degrades gracefully: each response is checked with .ok and only
      // applied on success; partial failures are silently tolerated. apiFetch throws
      // on 401/403/404/5xx, which would reject Promise.all and break that partial-
      // success contract — so each request uses raw:true and swallows the ApiError,
      // yielding null (treated as "not ok"). redirectOnUnauthenticated:false preserves
      // the original no-redirect behavior on auth failure.
      const rawGet = (path: string): Promise<Response | null> =>
        apiFetch<Response>(path, { raw: true, redirectOnUnauthenticated: false }).catch(() => null)
      try {
        const [agentRes, soulRes, memoryRes, filesRes] = await Promise.all([
          rawGet(`/api/agents/${agent.id}`),
          rawGet(`/api/agents/${agent.id}/soul`),
          rawGet(`/api/agents/${agent.id}/memory`),
          rawGet(`/api/agents/${agent.id}/files`),
        ])

        if (agentRes?.ok) {
          const payload = await agentRes.json()
          if (payload?.agent) {
            const freshAgent = payload.agent as Agent & { config?: any; working_memory?: string }
            setAgentState((prev) => ({ ...prev, ...freshAgent }))
            setFormData((prev) => ({
              ...prev,
              role: freshAgent.role || prev.role,
              session_key: freshAgent.session_key || '',
              model: (freshAgent as any).config?.model?.primary || prev.model,
            }))
          }
        }

        if (soulRes?.ok) {
          const payload = await soulRes.json()
          setFormData((prev) => ({ ...prev, soul_content: String(payload?.soul_content || '') }))
        }

        if (memoryRes?.ok) {
          const payload = await memoryRes.json()
          setFormData((prev) => ({ ...prev, working_memory: String(payload?.working_memory || '') }))
        }

        if (filesRes?.ok) {
          const payload = await filesRes.json()
          setWorkspaceFiles({
            identityMd: String(payload?.files?.['identity.md']?.content || ''),
            agentMd: String(payload?.files?.['agent.md']?.content || ''),
          })
        }
      } catch (error) {
        log.error('Failed to load canonical agent data:', error)
      }
    }

    loadCanonicalAgentData()
  }, [agent.id])

  // Load SOUL templates
  useEffect(() => {
    const loadTemplates = async () => {
      try {
        // Graceful: only applied when response.ok; non-ok is silently ignored.
        // raw:true keeps the .ok check; redirectOnUnauthenticated:false preserves
        // the original no-redirect behavior on auth failure.
        const response = await apiFetch<Response>(`/api/agents/${agent.name}/soul`, {
          method: 'PATCH',
          raw: true,
          redirectOnUnauthenticated: false,
        })
        if (response.ok) {
          const data = await response.json()
          setSoulTemplates(data.templates || [])
        }
      } catch (error) {
        log.error('Failed to load SOUL templates:', error)
      }
    }
    
    if (activeTab === 'soul') {
      loadTemplates()
    }
  }, [activeTab, agent.name])

  // Perform heartbeat check
  const performHeartbeat = async () => {
    setLoadingHeartbeat(true)
    try {
      // Graceful: only applied when response.ok. raw:true keeps the .ok check;
      // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
      const response = await apiFetch<Response>(`/api/agents/${agent.name}/heartbeat`, {
        raw: true,
        redirectOnUnauthenticated: false,
      })
      if (response.ok) {
        const data = await response.json()
        setHeartbeatData(data)
      }
    } catch (error) {
      log.error('Failed to perform heartbeat:', error)
    } finally {
      setLoadingHeartbeat(false)
    }
  }

  const handleSave = async () => {
    setSaveBusy(true)
    try {
      // apiFetch throws on any non-2xx, matching the original throw-on-not-ok.
      // The catch below only logs. redirectOnUnauthenticated:false preserves the
      // original no-redirect behavior on auth failure.
      await apiFetch('/api/agents', {
        method: 'PUT',
        body: JSON.stringify({
          name: agentState.name,
          ...formData
        }),
        redirectOnUnauthenticated: false,
      })

      setEditing(false)
      onUpdate()
    } catch (error) {
      log.error('Failed to update agent:', error)
    } finally {
      setSaveBusy(false)
    }
  }

  const handleSoulSave = async (content: string, templateName?: string) => {
    try {
      // apiFetch throws on any non-2xx, matching the original throw-on-not-ok.
      // The catch below only logs. redirectOnUnauthenticated:false preserves the
      // original no-redirect behavior on auth failure.
      await apiFetch(`/api/agents/${agentState.id}/soul`, {
        method: 'PUT',
        body: JSON.stringify({
          soul_content: content,
          template_name: templateName
        }),
        redirectOnUnauthenticated: false,
      })

      setFormData(prev => ({ ...prev, soul_content: content }))
      setAgentState(prev => ({ ...prev, soul_content: content }))
      onUpdate()
    } catch (error) {
      log.error('Failed to update SOUL:', error)
    }
  }

  const handleMemorySave = async (content: string, append: boolean = false) => {
    try {
      // apiFetch throws on any non-2xx (matching throw-on-not-ok) and returns the
      // parsed JSON body directly on success. The catch below only logs.
      // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
      const data = await apiFetch<{ working_memory: string }>(`/api/agents/${agentState.id}/memory`, {
        method: 'PUT',
        body: JSON.stringify({
          working_memory: content,
          append
        }),
        redirectOnUnauthenticated: false,
      })

      setFormData(prev => ({ ...prev, working_memory: data.working_memory }))
      setAgentState(prev => ({ ...prev, working_memory: data.working_memory }))
      onUpdate()
    } catch (error) {
      log.error('Failed to update memory:', error)
    }
  }

  const handleWorkspaceFileSave = async (file: 'identity.md' | 'agent.md', content: string) => {
    // raw:true keeps the original Response branching so the error body (payload.error)
    // is read on any non-ok status, exactly as before. apiFetch throws on 401/403/404/5xx
    // before returning, so the catch rethrows with the same payload-derived message.
    // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
    let response: Response
    try {
      response = await apiFetch<Response>(`/api/agents/${agentState.id}/files`, {
        method: 'PUT',
        body: JSON.stringify({ file, content }),
        raw: true,
        redirectOnUnauthenticated: false,
      })
    } catch (apiErr) {
      if (apiErr instanceof ApiError) {
        const payload = apiErr.payload
        const payloadError =
          payload && typeof payload === 'object' && 'error' in payload
            ? (payload as { error?: string }).error
            : undefined
        throw new Error(payloadError || `Failed to save ${file}`)
      }
      throw apiErr
    }
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new Error(payload?.error || `Failed to save ${file}`)
    }
    setWorkspaceFiles((prev) => ({
      ...prev,
      ...(file === 'identity.md' ? { identityMd: content } : { agentMd: content }),
    }))
  }

  const tabs = [
    { id: 'overview', label: 'Overview', icon: 'O' },
    { id: 'files', label: 'Files', icon: 'F' },
    { id: 'tools', label: 'Tools', icon: 'W' },
    { id: 'models', label: 'Models', icon: 'P' },
    { id: 'channels', label: 'Channels', icon: 'H' },
    { id: 'cron', label: 'Cron', icon: 'R' },
    { id: 'soul', label: 'SOUL', icon: 'S' },
    { id: 'memory', label: 'Memory', icon: 'M' },
    { id: 'tasks', label: 'Tasks', icon: 'T' },
    { id: 'config', label: 'Config', icon: 'C' },
    { id: 'activity', label: 'Activity', icon: 'A' }
  ]

  const handleDelete = async (removeWorkspace: boolean) => {
    const scope = removeWorkspace ? 'agent and workspace' : 'agent'
    const confirmed = window.confirm(`Delete ${scope} for "${agentState.name}"? This cannot be undone.`)
    if (!confirmed) return

    setDeleteBusy(true)
    setDeleteError(null)
    try {
      await onDelete(agentState.id, removeWorkspace)
      onClose()
    } catch (error: any) {
      setDeleteError(error?.message || `Failed to delete ${scope}`)
    } finally {
      setDeleteBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-md flex items-center justify-center p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={agentState.name}
        className="bg-card border border-border/80 rounded-lg shadow-2xl shadow-black/40 max-w-5xl w-full max-h-[90vh] overflow-y-auto md:flex md:flex-col md:overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-3 pt-3 md:px-5 md:pt-5 pb-0 border-b border-border">
          <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
            <div className="flex flex-wrap items-center gap-3 min-w-0 max-w-full">
              <AgentAvatar name={agent.name} size="md" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-lg font-semibold text-foreground leading-tight wrap-anywhere">{agentState.name}</h3>
                </div>
                <div className="flex flex-wrap items-center gap-2 mt-0.5">
                  <span className="text-sm text-muted-foreground wrap-anywhere">{agentState.role}</span>
                  <span className="hidden sm:inline text-xs text-muted-foreground/60">·</span>
                  <span className="text-xs text-muted-foreground wrap-anywhere">Updated {formatUpdated(agentState.updated_at)}</span>
                </div>
              </div>
            </div>
            <div className="ml-auto flex items-center gap-1.5">
              <Button
                onClick={onClose}
                aria-label="Close agent details"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
              >
                <svg className="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </Button>
              <div className="relative" ref={deleteMenuRef}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-rose-400"
                  title="Delete agent"
                  onClick={() => setShowDeleteMenu(prev => !prev)}
                >
                  <svg className="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2 4h12M5.33 4V2.67a1.33 1.33 0 0 1 1.34-1.34h2.66a1.33 1.33 0 0 1 1.34 1.34V4M12.67 4v9.33a1.33 1.33 0 0 1-1.34 1.34H4.67a1.33 1.33 0 0 1-1.34-1.34V4" />
                  </svg>
                </Button>
                {showDeleteMenu && (
                  <div className="absolute right-0 top-full mt-1 flex flex-col gap-1 bg-card border border-border rounded-md shadow-xl p-1.5 z-10 min-w-[180px]">
                    <button
                      onClick={() => handleDelete(false)}
                      disabled={deleteBusy}
                      className="text-left text-xs px-2.5 py-1.5 rounded text-rose-300 hover:bg-rose-500/10 transition-colors disabled:opacity-50"
                    >
                      {deleteBusy ? (
                        <span className="flex items-center gap-1.5">
                          <svg className="w-3 h-3 animate-spin" viewBox="0 0 16 16" fill="none">
                            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" strokeDasharray="28" strokeDashoffset="8" />
                          </svg>
                          Deleting...
                        </span>
                      ) : 'Delete agent'}
                    </button>
                    <button
                      onClick={() => handleDelete(true)}
                      disabled={deleteBusy}
                      className="text-left text-xs px-2.5 py-1.5 rounded text-rose-400 hover:bg-rose-500/10 transition-colors disabled:opacity-50"
                    >
                      {deleteBusy ? (
                        <span className="flex items-center gap-1.5">
                          <svg className="w-3 h-3 animate-spin" viewBox="0 0 16 16" fill="none">
                            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="2" strokeDasharray="28" strokeDashoffset="8" />
                          </svg>
                          Deleting...
                        </span>
                      ) : 'Delete agent + workspace'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {deleteError && (
            <div className="mb-3 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {deleteError}
            </div>
          )}

          <div className="mb-3">
            <AgentStatus agent={agentState} record={record} />
            {checked && <p className="mt-1 text-xs text-muted-foreground">Checked {checked.toLocaleString()}</p>}
          </div>
          {/* Tab Navigation */}
          <div className="flex gap-0 overflow-x-auto -mb-px">
            {tabs.map(tab => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id as any)}
                className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  activeTab === tab.id
                    ? 'border-primary text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground hover:border-border'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab Content */}
        <div className="md:flex-1 md:overflow-y-auto">
          {activeTab === 'overview' && (
            <OverviewTab
              agent={agentState}
              editing={editing}
              formData={formData}
              setFormData={setFormData}
              onSave={handleSave}
              saveBusy={saveBusy}
              onStatusUpdate={async (name, status) => {
                if (!await onStatusUpdate(name, status)) return
                setAgentState(prev => ({ ...prev, status, updated_at: Math.floor(Date.now() / 1000) }))
              }}
              onWakeAgent={onWakeAgent}
              onEdit={() => setEditing(true)}
              onCancel={() => setEditing(false)}
              heartbeatData={heartbeatData}
              loadingHeartbeat={loadingHeartbeat}
              onPerformHeartbeat={performHeartbeat}
            />
          )}
          
          {activeTab === 'soul' && (
            <SoulTab
              agent={agentState}
              soulContent={formData.soul_content}
              templates={soulTemplates}
              onSave={handleSoulSave}
            />
          )}
          
          {activeTab === 'memory' && (
            <MemoryTab
              agent={agentState}
              workingMemory={formData.working_memory}
              onSave={handleMemorySave}
            />
          )}
          
          {activeTab === 'tasks' && (
            <TasksTab agent={agentState} />
          )}
          
          {activeTab === 'config' && (
            <ConfigTab
              agent={agentState}
              workspaceFiles={workspaceFiles}
              onSaveWorkspaceFile={handleWorkspaceFileSave}
              onSave={onUpdate}
            />
          )}

          {activeTab === 'files' && (
            <FilesTab agent={agentState} />
          )}

          {activeTab === 'tools' && (
            <ToolsTab agent={agentState} />
          )}

          {activeTab === 'channels' && (
            <ChannelsTab agent={agentState} />
          )}

          {activeTab === 'cron' && (
            <CronTab agent={agentState} />
          )}

          {activeTab === 'models' && (
            <ModelsTab agent={agentState} />
          )}

          {activeTab === 'activity' && (
            <ActivityTab agent={agentState} />
          )}
        </div>
      </div>
    </div>
  )
}

// Quick Spawn Modal Component
function QuickSpawnModal({
  agent,
  onClose,
  onSpawned
}: {
  agent: Agent
  onClose: () => void
  onSpawned: () => void
}) {
  const [spawnData, setSpawnData] = useState({
    task: '',
    model: 'sonnet',
    label: `${agent.name}-subtask-${Date.now()}`,
    timeoutSeconds: 300
  })
  const [isSpawning, setIsSpawning] = useState(false)
  const [spawnResult, setSpawnResult] = useState<any>(null)

  // Cost labels are input/output USD per MILLION tokens ("/1K" was a
  // mislabel — these were always per-MTok prices). Values match MODEL_CATALOG.
  const models = [
    { id: 'haiku', name: 'Claude Haiku', cost: '$1/$5 per MTok', speed: 'Ultra Fast' },
    { id: 'sonnet', name: 'Claude Sonnet', cost: '$3/$15 per MTok', speed: 'Fast' },
    { id: 'opus', name: 'Claude Opus', cost: '$5/$25 per MTok', speed: 'Slow' },
    { id: 'groq-fast', name: 'Groq Llama 8B', cost: '$0.05/$0.08 per MTok', speed: '840 tok/s' },
    { id: 'groq', name: 'Groq Llama 70B', cost: '$0.59/$0.79 per MTok', speed: '150 tok/s' },
    { id: 'deepseek', name: 'DeepSeek R1', cost: 'FREE', speed: 'Local' },
  ]

  const handleSpawn = async () => {
    if (!spawnData.task.trim()) {
      alert('Please enter a task description')
      return
    }

    setIsSpawning(true)
    try {
      // Graceful: a non-ok response is surfaced via alert(result.error), NOT thrown,
      // and must not fall into the "Network error occurred" catch. raw:true keeps the
      // original Response branching; the inner catch reproduces the else-branch alert
      // for the statuses apiFetch throws on (401/403/404/5xx) using the error payload.
      // redirectOnUnauthenticated:false preserves the original no-redirect behavior.
      let response: Response
      try {
        response = await apiFetch<Response>('/api/spawn', {
          method: 'POST',
          body: JSON.stringify({
            ...spawnData,
            parentAgent: agent.name,
            sessionKey: agent.session_key
          }),
          raw: true,
          redirectOnUnauthenticated: false,
        })
      } catch (apiErr) {
        if (apiErr instanceof ApiError && apiErr.code !== 'NETWORK_ERROR') {
          const payload = apiErr.payload
          const payloadError =
            payload && typeof payload === 'object' && 'error' in payload
              ? (payload as { error?: string }).error
              : undefined
          alert(payloadError || 'Failed to spawn agent')
          return
        }
        throw apiErr
      }

      const result = await response.json()
      if (response.ok) {
        setSpawnResult(result)
        onSpawned()

        // Auto-close after 2 seconds if successful
        setTimeout(() => {
          onClose()
        }, 2000)
      } else {
        alert(result.error || 'Failed to spawn agent')
      }
    } catch (error) {
      log.error('Spawn failed:', error)
      alert('Network error occurred')
    } finally {
      setIsSpawning(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      <div className="bg-card border border-border rounded-lg max-w-md w-full p-6">
        <div className="flex justify-between items-center mb-4">
          <h3 className="text-lg font-bold text-foreground">
            Quick Spawn for {agent.name}
          </h3>
          <Button onClick={onClose} variant="ghost" size="icon-sm" className="text-2xl">×</Button>
        </div>

        {spawnResult ? (
          <div className="space-y-4">
            <div className="bg-green-500/10 border border-green-500/20 text-green-400 p-3 rounded-lg text-sm">
              Agent spawned successfully!
            </div>
            <div className="text-sm text-foreground/80">
              <p><strong>Agent ID:</strong> {spawnResult.agentId}</p>
              <p><strong>Session:</strong> {spawnResult.sessionId}</p>
              <p><strong>Model:</strong> {spawnResult.model}</p>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Task Description */}
            <div>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                Task Description *
              </label>
              <textarea
                value={spawnData.task}
                onChange={(e) => setSpawnData(prev => ({ ...prev, task: e.target.value }))}
                placeholder={`Delegate a subtask to ${agent.name}...`}
                className="w-full h-24 px-3 py-2 bg-surface-1 border border-border rounded text-foreground placeholder-muted-foreground focus:border-primary/50 focus:ring-1 focus:ring-primary/50 resize-none"
              />
            </div>

            {/* Model Selection */}
            <div>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                Model
              </label>
              <select
                value={spawnData.model}
                onChange={(e) => setSpawnData(prev => ({ ...prev, model: e.target.value }))}
                className="w-full px-3 py-2 bg-surface-1 border border-border rounded text-foreground focus:border-primary/50 focus:ring-1 focus:ring-primary/50"
              >
                {models.map(model => (
                  <option key={model.id} value={model.id}>
                    {model.name} - {model.cost} ({model.speed})
                  </option>
                ))}
              </select>
            </div>

            {/* Agent Label */}
            <div>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                Agent Label
              </label>
              <input
                type="text"
                value={spawnData.label}
                onChange={(e) => setSpawnData(prev => ({ ...prev, label: e.target.value }))}
                className="w-full px-3 py-2 bg-surface-1 border border-border rounded text-foreground focus:border-primary/50 focus:ring-1 focus:ring-primary/50"
              />
            </div>

            {/* Timeout */}
            <div>
              <label className="block text-sm font-medium text-foreground/80 mb-2">
                Timeout (seconds)
              </label>
              <input
                type="number"
                value={spawnData.timeoutSeconds}
                onChange={(e) => setSpawnData(prev => ({ ...prev, timeoutSeconds: parseInt(e.target.value) }))}
                min={30}
                max={3600}
                className="w-full px-3 py-2 bg-surface-1 border border-border rounded text-foreground focus:border-primary/50 focus:ring-1 focus:ring-primary/50"
              />
            </div>

            {/* Action Buttons */}
            <div className="flex gap-3 pt-4">
              <Button
                onClick={handleSpawn}
                disabled={isSpawning || !spawnData.task.trim()}
                className="flex-1"
              >
                {isSpawning ? 'Spawning...' : 'Spawn Agent'}
              </Button>
              <Button
                onClick={onClose}
                variant="secondary"
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default AgentSquadPanelPhase3
