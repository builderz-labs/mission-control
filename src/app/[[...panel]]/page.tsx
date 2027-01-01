'use client'

import { createElement, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import dynamic from 'next/dynamic'
import { NavRail } from '@/components/layout/nav-rail'
import { HeaderBar } from '@/components/layout/header-bar'
import { LiveFeed } from '@/components/layout/live-feed'
import { Dashboard } from '@/components/dashboard/dashboard'
import { ChatPanel } from '@/components/chat/chat-panel'
import { STORAGE_GATEWAY_URL } from '@/lib/device-identity'
import { getPluginPanel } from '@/lib/plugins'
import { shouldRedirectDashboardToHttps } from '@/lib/browser-security'
import { useTranslations } from 'next-intl'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { LocalModeBanner } from '@/components/layout/local-mode-banner'
import { UpdateBanner } from '@/components/layout/update-banner'
import { OpenClawUpdateBanner } from '@/components/layout/openclaw-update-banner'
import { OpenClawDoctorBanner } from '@/components/layout/openclaw-doctor-banner'
import { panelDisplayName } from '@/lib/panel-display-name'
import { OnboardingWizard } from '@/components/onboarding/onboarding-wizard'
import { Loader } from '@/components/ui/loader'
import { ProjectManagerModal } from '@/components/modals/project-manager-modal'
import { ExecApprovalOverlay } from '@/components/modals/exec-approval-overlay'
import { useWebSocket } from '@/lib/websocket'
import { useSharedRead } from '@/lib/use-shared-read'
import { useServerEvents } from '@/lib/use-server-events'
import { completeNavigationTiming } from '@/lib/navigation-metrics'
import { panelHref, useNavigateToPanel } from '@/lib/navigation'
import { clearOnboardingDismissedThisSession, clearOnboardingReplayFromStart, getOnboardingSessionDecision, markOnboardingReplayFromStart, readOnboardingDismissedThisSession } from '@/lib/onboarding-session'
import { Button } from '@/components/ui/button'
import { useMissionControl, type Agent, type Project, type CurrentUser } from '@/store'
import { apiFetch, ApiError } from '@/lib/api-client'

// Panels are code-split: only the active panel's JS is loaded, keeping the
// initial dashboard bundle small (32 panels were previously bundled eagerly).
const panelLoading = () => <Loader variant="panel" />
const LogViewerPanel = dynamic(() => import('@/components/panels/log-viewer-panel').then(mod => mod.LogViewerPanel), { loading: panelLoading })
const CronManagementPanel = dynamic(() => import('@/components/panels/cron-management-panel').then(mod => mod.CronManagementPanel), { loading: panelLoading })
const MemoryBrowserPanel = dynamic(() => import('@/components/panels/memory-browser-panel').then(mod => mod.MemoryBrowserPanel), { loading: panelLoading })
const PerformancePanel = dynamic(() => import('@/components/panels/performance-panel').then(mod => mod.PerformancePanel), { loading: panelLoading })
const CostTrackerPanel = dynamic(() => import('@/components/panels/cost-tracker-panel').then(mod => mod.CostTrackerPanel), { loading: panelLoading })
const MissionsPanel = dynamic(() => import('@/components/panels/missions-panel').then(mod => mod.MissionsPanel), { loading: panelLoading })
const TaskBoardPanel = dynamic(() => import('@/components/panels/task-board-panel').then(mod => mod.TaskBoardPanel), { loading: panelLoading })
const ActivityFeedPanel = dynamic(() => import('@/components/panels/activity-feed-panel').then(mod => mod.ActivityFeedPanel), { loading: panelLoading })
const AgentSquadPanelPhase3 = dynamic(() => import('@/components/panels/agent-squad-panel-phase3').then(mod => mod.AgentSquadPanelPhase3), { loading: panelLoading })
const AgentCommsPanel = dynamic(() => import('@/components/panels/agent-comms-panel').then(mod => mod.AgentCommsPanel), { loading: panelLoading })
const StandupPanel = dynamic(() => import('@/components/panels/standup-panel').then(mod => mod.StandupPanel), { loading: panelLoading })
const OrchestrationBar = dynamic(() => import('@/components/panels/orchestration-bar').then(mod => mod.OrchestrationBar), { loading: panelLoading })
const NotificationsPanel = dynamic(() => import('@/components/panels/notifications-panel').then(mod => mod.NotificationsPanel), { loading: panelLoading })
const UserManagementPanel = dynamic(() => import('@/components/panels/user-management-panel').then(mod => mod.UserManagementPanel), { loading: panelLoading })
const AuditTrailPanel = dynamic(() => import('@/components/panels/audit-trail-panel').then(mod => mod.AuditTrailPanel), { loading: panelLoading })
const WebhookPanel = dynamic(() => import('@/components/panels/webhook-panel').then(mod => mod.WebhookPanel), { loading: panelLoading })
const SettingsPanel = dynamic(() => import('@/components/panels/settings-panel').then(mod => mod.SettingsPanel), { loading: panelLoading })
const GatewayConfigPanel = dynamic(() => import('@/components/panels/gateway-config-panel').then(mod => mod.GatewayConfigPanel), { loading: panelLoading })
const IntegrationsPanel = dynamic(() => import('@/components/panels/integrations-panel').then(mod => mod.IntegrationsPanel), { loading: panelLoading })
const AlertRulesPanel = dynamic(() => import('@/components/panels/alert-rules-panel').then(mod => mod.AlertRulesPanel), { loading: panelLoading })
const MultiGatewayPanel = dynamic(() => import('@/components/panels/multi-gateway-panel').then(mod => mod.MultiGatewayPanel), { loading: panelLoading })
const GatewayControlPanel = dynamic(() => import('@/components/panels/gateway-control-panel').then(mod => mod.GatewayControlPanel), { loading: panelLoading })
const SuperAdminPanel = dynamic(() => import('@/components/panels/super-admin-panel').then(mod => mod.SuperAdminPanel), { loading: panelLoading })
const OfficePanel = dynamic(() => import('@/components/panels/office-panel').then(mod => mod.OfficePanel), { loading: panelLoading })
const GitHubSyncPanel = dynamic(() => import('@/components/panels/github-sync-panel').then(mod => mod.GitHubSyncPanel), { loading: panelLoading })
const SkillsPanel = dynamic(() => import('@/components/panels/skills-panel').then(mod => mod.SkillsPanel), { loading: panelLoading })
const LocalAgentsDocPanel = dynamic(() => import('@/components/panels/local-agents-doc-panel').then(mod => mod.LocalAgentsDocPanel), { loading: panelLoading })
const ChannelsPanel = dynamic(() => import('@/components/panels/channels-panel').then(mod => mod.ChannelsPanel), { loading: panelLoading })
const DebugPanel = dynamic(() => import('@/components/panels/debug-panel').then(mod => mod.DebugPanel), { loading: panelLoading })
const SecurityAuditPanel = dynamic(() => import('@/components/panels/security-audit-panel').then(mod => mod.SecurityAuditPanel), { loading: panelLoading })
const NodesPanel = dynamic(() => import('@/components/panels/nodes-panel').then(mod => mod.NodesPanel), { loading: panelLoading })
const ExecApprovalPanel = dynamic(() => import('@/components/panels/exec-approval-panel').then(mod => mod.ExecApprovalPanel), { loading: panelLoading })
const SystemMonitorPanel = dynamic(() => import('@/components/panels/system-monitor-panel').then(mod => mod.SystemMonitorPanel), { loading: panelLoading })
const ChatPagePanel = dynamic(() => import('@/components/panels/chat-page-panel').then(mod => mod.ChatPagePanel), { loading: panelLoading })

interface GatewaySummary {
  id: number
  is_primary: number
}

interface CapabilitiesResponse {
  subscription?: { type: string; provider?: string; rateLimitTier?: string } | null
  processUser?: string
  interfaceMode?: 'essential' | 'full' | string
  gateway?: boolean
  claudeHome?: unknown
}

const STEP_KEYS = ['auth', 'capabilities', 'config', 'connect', 'agents', 'sessions', 'projects', 'memory', 'skills'] as const

const bootLabelKeys: Record<string, string> = {
  auth: 'authenticatingOperator',
  capabilities: 'detectingStationMode',
  config: 'loadingControlConfig',
  connect: 'connectingRuntimeLinks',
  agents: 'syncingAgentRegistry',
  sessions: 'loadingActiveSessions',
  projects: 'hydratingWorkspaceBoard',
  memory: 'mappingMemoryGraph',
  skills: 'indexingSkillCatalog',
}

function renderPluginPanel(panelId: string) {
  const pluginPanel = getPluginPanel(panelId)
  return pluginPanel ? createElement(pluginPanel) : <Dashboard />
}

export default function Home() {
  const router = useRouter()
  const { connect } = useWebSocket()
  const tb = useTranslations('boot')
  const tp = useTranslations('page')
  const tc = useTranslations('common')
  const { activeTab, setActiveTab, setCurrentUser, setDashboardMode, setGatewayAvailable, setLocalSessionsAvailable, setCapabilitiesChecked, setSubscription, setDefaultOrgName, setUpdateAvailable, setOpenclawUpdate, showOnboarding, setShowOnboarding, liveFeedOpen, toggleLiveFeed, showProjectManagerModal, setShowProjectManagerModal, currentUser, setChatPanelOpen, bootComplete, setBootComplete, setAgents, setSessions, setProjects, setInterfaceMode, setMemoryGraphAgents, setSkillsData } = useMissionControl()

  // Sync URL → Zustand activeTab
  const pathname = usePathname()
  const panelFromUrl = pathname === '/' ? 'overview' : pathname.slice(1)
  const normalizedPanel = panelFromUrl === 'sessions' ? 'chat' : panelFromUrl

  useEffect(() => {
    completeNavigationTiming(pathname)
  }, [pathname])

  useEffect(() => {
    completeNavigationTiming(panelHref(activeTab))
  }, [activeTab])

  useEffect(() => {
    setActiveTab(normalizedPanel)
    if (normalizedPanel === 'chat') {
      setChatPanelOpen(false)
    }
    if (panelFromUrl === 'sessions') {
      router.replace('/chat')
    }
  }, [panelFromUrl, normalizedPanel, router, setActiveTab, setChatPanelOpen])

  // Connect to SSE for real-time local DB events (tasks, agents, chat, etc.)
  useServerEvents()
  const [isClient, setIsClient] = useState(false)
  const [stepStatuses, setStepStatuses] = useState<Record<string, 'pending' | 'done'>>(
    () => Object.fromEntries(STEP_KEYS.map(k => [k, 'pending']))
  )

  // Keep the same subscriptions through lazy panel mount. Panels own the
  // polling cadence. The squad alone publishes its scoped and filtered rows.
  const agentPanel = normalizedPanel === 'agents'
  const authenticated = stepStatuses.auth === 'done' && !!currentUser
  const registry = useSharedRead<{ agents: Agent[] }>(
    authenticated && !agentPanel ? '/api/agents' : null, null,
  )
  const { data: projectData, error: projectError, refresh: refreshProjects } =
    useSharedRead<{ projects: Project[] }>(authenticated ? '/api/projects' : null, null)

  useEffect(() => {
    if (!agentPanel) setAgents(Array.isArray(registry.data?.agents) ? registry.data.agents : [])
  }, [agentPanel, registry.data, setAgents])

  useEffect(() => {
    setProjects(Array.isArray(projectData?.projects) ? projectData.projects : [])
  }, [projectData, setProjects])

  // Shared reads pause while hidden. Let the shell finish boot and receive
  // the visibility recovery snapshot instead of blocking on a paused read.
  const [hidden, setHidden] = useState(false)
  useEffect(() => {
    if (bootComplete) return
    const syncVisibility = () => setHidden(document.hidden)
    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)
    return () => document.removeEventListener('visibilitychange', syncVisibility)
  }, [bootComplete])
  const skipWait = hidden || (stepStatuses.auth === 'done' && !currentUser)
  const agentsReady = skipWait || agentPanel || registry.data !== undefined || !!registry.error
  const projectsReady = skipWait || projectData !== undefined || !!projectError
  const initSteps = useMemo(() =>
    STEP_KEYS.map(key => ({
      key,
      label: tb(bootLabelKeys[key] as Parameters<typeof tb>[0]),
      status: (key === 'agents' && agentsReady) || (key === 'projects' && projectsReady)
        ? 'done' as const : stepStatuses[key],
    })),
    [tb, stepStatuses, agentsReady, projectsReady]
  )

  const markStep = (key: string) => {
    setStepStatuses(prev => ({ ...prev, [key]: 'done' }))
  }

  useEffect(() => {
    if (!bootComplete && initSteps.every(s => s.status === 'done')) {
      setBootComplete()
    }
  }, [initSteps, bootComplete, setBootComplete])

  // Security console warning (anti-self-XSS)
  useEffect(() => {
    if (!bootComplete) return
    if (typeof window === 'undefined') return
    const key = 'mc-console-warning'
    if (sessionStorage.getItem(key)) return
    sessionStorage.setItem(key, '1')

    console.log(
      '%c  Stop!  ',
      'color: #fff; background: #e53e3e; font-size: 40px; font-weight: bold; padding: 4px 16px; border-radius: 4px;'
    )
    console.log(
      '%cThis is a browser feature intended for developers.\n\nIf someone told you to copy-paste something here to enable a feature or "hack" an account, it is a scam and will give them access to your account.',
      'font-size: 14px; color: #e2e8f0; padding: 8px 0;'
    )
    console.log(
      '%cLearn more: https://en.wikipedia.org/wiki/Self-XSS',
      'font-size: 12px; color: #718096;'
    )
  }, [bootComplete])

  useEffect(() => {
    if (shouldRedirectDashboardToHttps({
      protocol: window.location.protocol,
      hostname: window.location.hostname,
      forceHttps: process.env.NEXT_PUBLIC_FORCE_HTTPS === '1',
    })) {
      const secureUrl = new URL(window.location.href)
      secureUrl.protocol = 'https:'
      window.location.replace(secureUrl.toString())
      return
    }

    setIsClient(true)

    const connectWithEnvFallback = (localGatewayUrl: string | null) => {
      // localStorage user choice takes priority over env vars
      const explicitWsUrl = localGatewayUrl || process.env.NEXT_PUBLIC_GATEWAY_URL || ''
      if (explicitWsUrl) {
        connect(explicitWsUrl)
        return
      }
      const gatewayPort = process.env.NEXT_PUBLIC_GATEWAY_PORT || '18789'
      const gatewayHost = process.env.NEXT_PUBLIC_GATEWAY_HOST || window.location.hostname
      const gatewayProto =
        process.env.NEXT_PUBLIC_GATEWAY_PROTOCOL ||
        (window.location.protocol === 'https:' ? 'wss' : 'ws')
      const wsUrl = `${gatewayProto}://${gatewayHost}:${gatewayPort}`
      connect(wsUrl)
    }

    const connectWithPrimaryGateway = async (preferredWsUrl?: string | null): Promise<{ attempted: boolean; connected: boolean }> => {
      try {
        // Non-2xx (or non-JSON body) → graceful "no gateways" result, matching the
        // original `!gatewaysRes.ok` / `.json().catch(() => ({}))` degradation.
        let gatewaysJson: { gateways?: unknown } | null
        try {
          gatewaysJson = await apiFetch<{ gateways?: unknown }>('/api/gateways')
        } catch (err) {
          if (err instanceof ApiError) return { attempted: false, connected: false }
          throw err
        }
        const gateways = Array.isArray(gatewaysJson?.gateways) ? gatewaysJson.gateways as GatewaySummary[] : []
        if (gateways.length === 0) return { attempted: false, connected: false }

        const primaryGateway = gateways.find(gw => Number(gw?.is_primary) === 1) || gateways[0]
        if (!primaryGateway?.id) return { attempted: true, connected: false }

        // Non-2xx (or non-JSON body) → graceful "attempted but not connected", matching
        // the original `!connectRes.ok` / `.json().catch(() => ({}))` degradation.
        let payload: { ws_url?: unknown; token?: unknown } | null
        try {
          payload = await apiFetch<{ ws_url?: unknown; token?: unknown }>('/api/gateways/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: primaryGateway.id }),
          })
        } catch (err) {
          if (err instanceof ApiError) return { attempted: true, connected: false }
          throw err
        }
        const resolvedWsUrl = typeof payload?.ws_url === 'string' ? payload.ws_url : ''
        const wsUrl = preferredWsUrl?.trim() || resolvedWsUrl
        const wsToken = typeof payload?.token === 'string' ? payload.token : ''
        if (!wsUrl) return { attempted: true, connected: false }

        connect(wsUrl, wsToken)
        return { attempted: true, connected: true }
      } catch {
        return { attempted: false, connected: false }
      }
    }

    // Fetch current user.
    // Suppress apiFetch's built-in /login?from=… redirect: this site uses a different
    // redirect (`/login?next=…`) and must drive it from the 401 branch itself.
    const auth = new AbortController()
    apiFetch<{ user?: CurrentUser }>('/api/auth/me', { redirectOnUnauthenticated: false, signal: auth.signal })
      .then(data => {
        if (auth.signal.aborted) return
        setCurrentUser(data?.user ?? null)
        markStep('auth')
      })
      .catch((err: unknown) => {
        if (auth.signal.aborted) return
        // A failed check cannot validate a user retained across remounts.
        setCurrentUser(null)
        if (err instanceof ApiError && err.status === 401) {
          router.replace(`/login?next=${encodeURIComponent(pathname)}`)
        }
        markStep('auth')
      })

    // Check for available updates.
    // Non-ok previously yielded data=null (no update applied); apiFetch throws instead,
    // caught by the existing no-op .catch — same net effect (no update banner shown).
    apiFetch<{ updateAvailable?: boolean; latestVersion: string; releaseUrl: string; releaseNotes: string }>('/api/releases/check')
      .then(data => {
        if (data?.updateAvailable) {
          setUpdateAvailable({
            latestVersion: data.latestVersion,
            releaseUrl: data.releaseUrl,
            releaseNotes: data.releaseNotes,
          })
        }
      })
      .catch(() => {})

    // Check for OpenClaw updates.
    // Original mapped non-ok → data=null → the `else` branch cleared the update
    // (setOpenclawUpdate(null)). Reproduce that on thrown ApiError in the catch so a
    // failed/no-update check still clears any stale banner.
    apiFetch<{ updateAvailable?: boolean; installed: string; latest: string; releaseUrl: string; releaseNotes: string; updateCommand: string }>('/api/openclaw/version')
      .then(data => {
        if (data?.updateAvailable) {
          setOpenclawUpdate({
            installed: data.installed,
            latest: data.latest,
            releaseUrl: data.releaseUrl,
            releaseNotes: data.releaseNotes,
            updateCommand: data.updateCommand,
          })
        } else {
          setOpenclawUpdate(null)
        }
      })
      .catch(() => { setOpenclawUpdate(null) })

    // Check capabilities, then conditionally connect to gateway.
    // Original: a non-ok response mapped to data=null and still ran the success path
    // (which attempts connectWithPrimaryGateway); only a fetch-level network failure hit
    // the .catch (env fallback). apiFetch throws on non-ok too, so map non-network
    // ApiErrors back to null data to preserve that branch split; let NETWORK_ERROR (and
    // anything else) propagate to the existing .catch env-fallback.
    apiFetch<CapabilitiesResponse | null>('/api/status?action=capabilities')
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.code !== 'NETWORK_ERROR') return null
        throw err
      })
      .then(async data => {
        const localGatewayUrl = localStorage.getItem(STORAGE_GATEWAY_URL)

        if (data?.subscription) {
          setSubscription(data.subscription)
        }
        if (data?.processUser) {
          setDefaultOrgName(data.processUser)
        }
        if (data?.interfaceMode === 'essential' || data?.interfaceMode === 'full') {
          setInterfaceMode(data.interfaceMode)
        }

        // User's explicit gateway URL choice (localStorage) takes PRIORITY over server's gateway flag.
        // If user chose a URL from login page, always connect to it.
        if (localGatewayUrl) {
          // User explicitly chose a gateway URL — always set full mode
          setDashboardMode('full')
          setGatewayAvailable(true)
          if (data?.claudeHome) {
            setLocalSessionsAvailable(true)
          }
          setCapabilitiesChecked(true)
          markStep('capabilities')
          const primaryConnect = await connectWithPrimaryGateway(localGatewayUrl)
          if (!primaryConnect.connected) {
            connect(localGatewayUrl)
          }
          markStep('connect')
          return
        }

        // No user-chosen URL — use server's gateway flag to decide
        if (data && data.gateway === false) {
          setDashboardMode('local')
          setGatewayAvailable(false)
          setCapabilitiesChecked(true)
          markStep('capabilities')
          markStep('connect')
          // Skip WebSocket connect — no gateway to talk to
          return
        }
        if (data && data.gateway === true) {
          setDashboardMode('full')
          setGatewayAvailable(true)
        }
        if (data?.claudeHome) {
          setLocalSessionsAvailable(true)
        }
        setCapabilitiesChecked(true)
        markStep('capabilities')

        // No user choice + server gateway flag false → try primary gateway / env fallback
        const primaryConnect = await connectWithPrimaryGateway()
        if (!primaryConnect.connected && !primaryConnect.attempted) {
          connectWithEnvFallback(null)
        }
        markStep('connect')
      })
      .catch(() => {
        // If capabilities check fails, still try to connect
        setCapabilitiesChecked(true)
        markStep('capabilities')
        markStep('connect')
        connectWithEnvFallback(null)
      })

    // Check onboarding state.
    // Original mapped non-ok → data=null → getOnboardingSessionDecision with all-false
    // flags → shouldOpen:false (no-op) → markStep('config'). apiFetch throws on non-ok
    // instead, hitting the .catch that also marks 'config' — same net effect (onboarding
    // stays closed, boot step completes).
    apiFetch<{ isAdmin?: boolean; showOnboarding?: boolean; completed?: boolean; skipped?: boolean }>('/api/onboarding')
      .then(data => {
        const decision = getOnboardingSessionDecision({
          isAdmin: data?.isAdmin === true,
          serverShowOnboarding: data?.showOnboarding === true,
          completed: data?.completed === true,
          skipped: data?.skipped === true,
          dismissedThisSession: readOnboardingDismissedThisSession(),
        })

        if (decision.shouldOpen) {
          clearOnboardingDismissedThisSession()
          if (decision.replayFromStart) {
            markOnboardingReplayFromStart()
          } else {
            clearOnboardingReplayFromStart()
          }
          setShowOnboarding(true)
        }
        markStep('config')
      })
      .catch(() => { markStep('config') })
    // Preload workspace data in parallel.
    // Each call previously mapped non-ok → null data → the `data?.…` guard skipped the
    // setter. apiFetch throws on non-ok instead; the rejection is absorbed by
    // Promise.allSettled and the guarded .then is skipped — same net effect (no setter,
    // step still marked via .finally / pre-fetch markStep). Panels lazy-load as fallback.
    Promise.allSettled([
      // Sessions can be slow with many JSONL files — don't block boot
      (() => {
        markStep('sessions')
        return apiFetch<{ sessions?: unknown }>('/api/sessions')
          .then((sessionsData) => {
            if (sessionsData?.sessions) setSessions(sessionsData.sessions as Parameters<typeof setSessions>[0])
          })
      })(),
      // Memory graph can be slow — don't block boot
      (() => {
        markStep('memory')
        return apiFetch<{ agents?: unknown }>('/api/memory/graph?agent=all')
          .then((graphData) => {
            if (graphData?.agents) setMemoryGraphAgents(graphData.agents as Parameters<typeof setMemoryGraphAgents>[0])
          })
      })(),
      apiFetch<{ skills?: unknown; groups?: unknown; total?: unknown }>('/api/skills')
        .then((skillsData) => {
          if (skillsData?.skills) setSkillsData(skillsData.skills as Parameters<typeof setSkillsData>[0], (skillsData.groups || []) as Parameters<typeof setSkillsData>[1], (skillsData.total || 0) as number)
        })
        .finally(() => { markStep('skills') }),
    ]).catch(() => { /* panels will lazy-load as fallback */ })

    return () => auth.abort()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- boot once on mount, not on every pathname change
  }, [connect, router, setCurrentUser, setDashboardMode, setGatewayAvailable, setLocalSessionsAvailable, setCapabilitiesChecked, setSubscription, setUpdateAvailable, setShowOnboarding, setSessions, setInterfaceMode, setMemoryGraphAgents, setSkillsData])

  const wasOnboarding = useRef(showOnboarding)
  useEffect(() => {
    if (wasOnboarding.current && !showOnboarding) void refreshProjects()
    wasOnboarding.current = showOnboarding
  }, [showOnboarding, refreshProjects])

  // The store survives remounts. Wait for this mount's user before panels
  // subscribe, or they read once under the prior user and again after auth.
  if (!isClient || !bootComplete || stepStatuses.auth !== 'done') {
    return <Loader variant="page" steps={isClient ? initSteps : undefined} />
  }

  return (
    <div className="flex h-dvh flex-col md:flex-row bg-background overflow-hidden">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:bg-primary focus:text-primary-foreground focus:rounded-md focus:text-sm focus:font-medium">
        {tc('skipToMainContent')}
      </a>

      {/* Left: Icon rail navigation (hidden on mobile, shown as bottom bar instead) */}
      {!showOnboarding && <NavRail projectsManaged />}

      {/* Center: Header + Content */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {!showOnboarding && (
          <>
            <HeaderBar />
            <LocalModeBanner />
            <UpdateBanner />
            <OpenClawUpdateBanner />
            <OpenClawDoctorBanner />
          </>
        )}
        <main
          id="main-content"
          className={`flex-1 overflow-auto ${showOnboarding ? 'pointer-events-none select-none blur-[2px] opacity-30' : ''}`}
          role="main"
          aria-hidden={showOnboarding}
        >
          <div aria-live="polite" className="flex flex-col min-h-full">
            <ErrorBoundary key={activeTab}>
              <ContentRouter tab={activeTab} />
            </ErrorBoundary>
          </div>
{/* Footer removed — attribution moved to nav sidebar */}
        </main>
      </div>

      {/* Right: Live feed (hidden on mobile) */}
      {!showOnboarding && liveFeedOpen && (
        <div className="hidden lg:flex h-full">
          <LiveFeed />
        </div>
      )}

      {/* Floating button to reopen LiveFeed when closed */}
      {!showOnboarding && !liveFeedOpen && (
        <button
          onClick={toggleLiveFeed}
          className="hidden lg:flex fixed right-0 top-1/2 -translate-y-1/2 z-30 w-6 h-12 items-center justify-center bg-card border border-r-0 border-border rounded-l-md text-muted-foreground hover:text-foreground hover:bg-secondary transition-all duration-200"
          title={tp('showLiveFeed')}
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M10 3l-5 5 5 5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}

      {/* Chat panel overlay */}
      {!showOnboarding && <ChatPanel />}

      {/* Global exec approval overlay (shown regardless of active panel) */}
      {!showOnboarding && <ExecApprovalOverlay />}

      {/* Global Project Manager Modal */}
      {!showOnboarding && showProjectManagerModal && (
        <ProjectManagerModal
          onClose={() => setShowProjectManagerModal(false)}
          onChanged={async () => { await refreshProjects() }}
        />
      )}

      <OnboardingWizard />
    </div>
  )
}

const ESSENTIAL_PANELS = new Set([
  'overview', 'agents', 'tasks', 'chat', 'activity', 'logs', 'settings',
])

function ContentRouter({ tab }: { tab: string }) {
  const tp = useTranslations('page')
  const tn = useTranslations('nav')
  const { dashboardMode, interfaceMode, setInterfaceMode } = useMissionControl()
  const navigateToPanel = useNavigateToPanel()
  const isLocal = dashboardMode === 'local'
  const panelName = panelDisplayName(tab, (key) => (tn.has(key) ? tn(key) : null))

  // Guard: show nudge for non-essential panels in essential mode
  if (interfaceMode === 'essential' && !ESSENTIAL_PANELS.has(tab)) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-12 text-center gap-4">
        <p className="text-sm text-muted-foreground">
          {tp('availableInFullMode', { panel: panelName })}
        </p>
        <div className="flex flex-wrap justify-center items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              setInterfaceMode('full')
              try { await apiFetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { 'general.interface_mode': 'full' } }) }) } catch {}
            }}
          >
            {tp('switchToFull')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigateToPanel('overview')}
          >
            {tp('goToOverview')}
          </Button>
        </div>
      </div>
    )
  }

  switch (tab) {
    case 'overview':
      return (
        <>
          <Dashboard />
          {!isLocal && (
            <div className="mt-4 mx-4 mb-4 rounded-lg border border-border bg-card overflow-hidden">
              <AgentCommsPanel />
            </div>
          )}
        </>
      )
    case 'missions':
      return <MissionsPanel />
    case 'tasks':
      return <TaskBoardPanel />
    case 'agents':
      return (
        <>
          <OrchestrationBar />
          {isLocal && <LocalAgentsDocPanel />}
          <AgentSquadPanelPhase3 />
        </>
      )
    case 'notifications':
      return <NotificationsPanel />
    case 'standup':
      return <StandupPanel />
    case 'sessions':
      return <ChatPagePanel />
    case 'logs':
      return <LogViewerPanel />
    case 'cron':
      return <CronManagementPanel />
    case 'memory':
      return <MemoryBrowserPanel />
    case 'performance':
      return <PerformancePanel />
    case 'cost-tracker':
    case 'tokens':
    case 'agent-costs':
      return <CostTrackerPanel />
    case 'users':
      return <UserManagementPanel />
    case 'history':
    case 'activity':
      return <ActivityFeedPanel />
    case 'audit':
      return <AuditTrailPanel />
    case 'webhooks':
      return <WebhookPanel />
    case 'alerts':
      return <AlertRulesPanel />
    case 'gateways':
      if (isLocal) return <GatewayControlPanel />
      return <MultiGatewayPanel />
    case 'gateway-config':
      if (isLocal) return <LocalModeUnavailable panel={tab} />
      return <GatewayConfigPanel />
    case 'integrations':
      return <IntegrationsPanel />
    case 'settings':
      return <SettingsPanel />
    case 'super-admin':
      return <SuperAdminPanel />
    case 'github':
      return <GitHubSyncPanel />
    case 'office':
      return <OfficePanel />
    case 'monitor':
      return <SystemMonitorPanel />
    case 'skills':
      return <SkillsPanel />
    case 'channels':
      if (isLocal) return <LocalModeUnavailable panel={tab} />
      return <ChannelsPanel />
    case 'nodes':
      if (isLocal) return <LocalModeUnavailable panel={tab} />
      return <NodesPanel />
    case 'security':
      return <SecurityAuditPanel />
    case 'debug':
      return <DebugPanel />
    case 'exec-approvals':
      if (isLocal) return <LocalModeUnavailable panel={tab} />
      return <ExecApprovalPanel />
    case 'chat':
      return <ChatPagePanel />
    default: {
      return renderPluginPanel(tab)
    }
  }
}

function LocalModeUnavailable({ panel }: { panel: string }) {
  const tp = useTranslations('page')
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <p className="text-sm text-muted-foreground">
        {tp('requiresGateway', { panel })}
      </p>
      <p className="text-xs text-muted-foreground mt-1">
        {tp('configureGateway')}
      </p>
    </div>
  )
}
