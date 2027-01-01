'use client'

import { useState, useRef, useEffect, useCallback, useLayoutEffect } from 'react'
import { useTranslations } from 'next-intl'
import { useMissionControl, type ConnectionStatus } from '@/store'
import { extractWsHost } from '@/lib/agent-card-helpers'
import { useWebSocket } from '@/lib/websocket'
import { useNavigateToPanel, usePrefetchPanel } from '@/lib/navigation'
import { allowShellShortcut, composing, hasOpenLayer } from '@/components/ui/shell-keyboard'
import { AgentAvatar } from '@/components/ui/agent-avatar'
import { Button } from '@/components/ui/button'
import { ThemeSelector } from '@/components/ui/theme-selector'
import { LanguageSwitcher } from '@/components/ui/language-switcher'
import { DigitalClock } from '@/components/ui/digital-clock'
import { getNavigationMetrics, navigationMetricEventName } from '@/lib/navigation-metrics'

interface SearchResult {
  type: string
  id: number
  title: string
  project_id?: number | null
  subtitle?: string
  excerpt?: string
  created_at: number
  panel?: string
  source?: 'command' | 'entity'
}

const QUICK_NAV_COMMANDS: Array<{ panel: string; titleKey: string; title: string; aliases: string[] }> = [
  { panel: 'overview', titleKey: 'goToOverview', title: 'Go to Overview', aliases: ['home', 'dashboard'] },
  { panel: 'chat', titleKey: 'goToChat', title: 'Go to Chat', aliases: ['sessions', 'messages'] },
  { panel: 'tasks', titleKey: 'goToTasks', title: 'Go to Tasks', aliases: ['task board', 'tickets'] },
  { panel: 'agents', titleKey: 'goToAgents', title: 'Go to Agents', aliases: ['agent squad', 'workers'] },
  { panel: 'activity', titleKey: 'goToActivityFeed', title: 'Go to Activity Feed', aliases: ['events', 'feed'] },
  { panel: 'notifications', titleKey: 'goToNotifications', title: 'Go to Notifications', aliases: ['alerts inbox'] },
  { panel: 'tokens', titleKey: 'goToTokenUsage', title: 'Go to Token Usage', aliases: ['cost', 'spend'] },
  { panel: 'logs', titleKey: 'goToLogs', title: 'Go to Logs', aliases: ['log viewer'] },
  { panel: 'memory', titleKey: 'goToMemoryBrowser', title: 'Go to Memory Browser', aliases: ['knowledge', 'notes'] },
  { panel: 'integrations', titleKey: 'goToIntegrations', title: 'Go to Integrations', aliases: ['providers', 'api keys'] },
  { panel: 'settings', titleKey: 'goToSettings', title: 'Go to Settings', aliases: ['preferences', 'config'] },
  { panel: 'gateways', titleKey: 'goToGateways', title: 'Go to Gateways', aliases: ['gateway manager'] },
  { panel: 'github', titleKey: 'goToGithubSync', title: 'Go to GitHub Sync', aliases: ['github', 'sync'] },
  { panel: 'office', titleKey: 'goToOffice', title: 'Go to Office', aliases: ['workspace', 'team'] },
  { panel: 'skills', titleKey: 'goToSkills', title: 'Go to Skills', aliases: ['skill packs', 'agent skills'] },
]

function searchScope() {
  const { currentUser, activeTenant, activeProject } = useMissionControl.getState()
  return JSON.stringify([currentUser?.id, currentUser?.workspace_id, currentUser?.tenant_id, activeTenant?.id, activeProject?.id])
}

export function HeaderBar() {
  const { connection, sessions, unreadNotificationCount, currentUser, activeTenant, activeProject, dashboardMode } = useMissionControl()
  const { isConnected, reconnect } = useWebSocket()
  const navigateToPanel = useNavigateToPanel()
  const prefetchPanel = usePrefetchPanel()
  const th = useTranslations('header')

  const tc = useTranslations('common')
  const board = useTranslations('taskBoard')
  const workspace = currentUser?.workspace_id ?? 1
  const workspaceLabel = `${th('workspace')} #${workspace}`
  const activeSessions = sessions.filter(s => s.active).length

  // Search state
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<SearchResult[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchFailed, setSearchFailed] = useState(false)
  const openedScope = useRef('')
  const composingQuery = useRef(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const searchRef = useRef<HTMLDialogElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const resultButtonRefs = useRef<Array<HTMLButtonElement | null>>([])
  const searchVersion = useRef(0)
  const pendingSearch = useRef<AbortController | null>(null)
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const getQuickNavResults = useCallback((q: string): SearchResult[] => {
    const normalized = q.trim().toLowerCase()
    if (!normalized) {
      return QUICK_NAV_COMMANDS.slice(0, 6).map((cmd, index) => ({
        type: 'panel',
        id: -(index + 1),
        title: th(cmd.titleKey),
        subtitle: `/${cmd.panel}`,
        excerpt: th('quickNavigation'),
        created_at: Date.now(),
        panel: cmd.panel,
        source: 'command',
      }))
    }

    const ranked: Array<(SearchResult & { _score: number }) | null> = QUICK_NAV_COMMANDS
      .map((cmd, index) => {
        const translatedTitle = th(cmd.titleKey)
        const haystack = `${translatedTitle} ${cmd.title} ${cmd.panel} ${cmd.aliases.join(' ')}`.toLowerCase()
        if (!haystack.includes(normalized)) return null
        const exactPanel = cmd.panel === normalized
        const startsTitle = translatedTitle.toLowerCase().startsWith(normalized)
        const score = exactPanel ? 3 : startsTitle ? 2 : 1
        return {
          type: 'panel',
          id: -(index + 1),
          title: translatedTitle,
          subtitle: `/${cmd.panel}`,
          excerpt: cmd.aliases.length ? `Aliases: ${cmd.aliases.join(', ')}` : th('quickNavigation'),
          created_at: Date.now(),
          panel: cmd.panel,
          source: 'command' as const,
          _score: score,
        }
      })
    return ranked
      .filter((row): row is SearchResult & { _score: number } => Boolean(row))
      .sort((a, b) => b._score - a._score)
      .map(({ _score, ...row }) => row)
      .slice(0, 8)
  }, [th])

  const invalidateSearch = useCallback(() => {
    clearTimeout(searchTimeoutRef.current)
    searchVersion.current++
    pendingSearch.current?.abort()
  }, [])

  // Never apply an old result to an identically numbered row in another context.
  useLayoutEffect(() => {
    if (!searchOpen) return
    // Observe synchronous A → B → A switches even when React batches both renders.
    const checkScope = () => {
      if (openedScope.current === searchScope()) return
      invalidateSearch()
      searchRef.current?.close()
      setSearchOpen(false)
    }
    const unsubscribe = useMissionControl.subscribe(checkScope)
    checkScope()
    return () => {
      unsubscribe()
      invalidateSearch()
    }
  }, [searchOpen, invalidateSearch])

  const openCommandPalette = useCallback(() => {
    if (hasOpenLayer()) return
    openedScope.current = searchScope()
    composingQuery.current = false
    setSearchFailed(false)
    setSearchQuery('')
    setSearchLoading(false)
    setSearchOpen(true)
    setSearchResults(getQuickNavResults(''))
    setSelectedIndex(0)
  }, [getQuickNavResults])

  const handleResultClick = useCallback((result: SearchResult) => {
    if (openedScope.current !== searchScope()) return
    if (result.panel) {
      prefetchPanel(result.panel)
      navigateToPanel(result.panel)
      searchRef.current?.close()
      setSearchQuery('')
      setSearchResults([])
      return
    }
    const typeToTab: Record<string, string> = {
      task: 'tasks', agent: 'agents', activity: 'activity',
      audit: 'audit', message: 'agents', notification: 'notifications',
      webhook: 'webhooks', pipeline: 'agents', alert_rule: 'alerts',
    }
    if (result.type === 'task' || result.type === 'agent') {
      navigateToPanel(typeToTab[result.type], result.id)
    } else {
      navigateToPanel(typeToTab[result.type] || 'overview')
    }
    searchRef.current?.close()
    setSearchQuery('')
    setSearchResults([])
  }, [navigateToPanel, prefetchPanel])

  // Keyboard shortcut: Cmd/Ctrl+K
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || composing(e)) return
      if (searchOpen) {
        if (composingQuery.current || e.target !== searchInputRef.current || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return
        if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault()
          setSelectedIndex(e.key === 'Home' ? 0 : Math.max(0, searchResults.length - 1))
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          const delta = e.key === 'ArrowDown' ? 1 : -1
          setSelectedIndex(Math.max(0, Math.min(selectedIndex + delta, searchResults.length - 1)))
        } else if (e.key === 'Enter' && !e.repeat && searchResults[selectedIndex]) {
          e.preventDefault()
          handleResultClick(searchResults[selectedIndex])
        }
        return
      }
      const shortcut = e.metaKey || e.ctrlKey ? e.key === 'k' : e.key === '/'
      if (shortcut && allowShellShortcut(e)) {
        e.preventDefault()
        openCommandPalette()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [handleResultClick, openCommandPalette, searchOpen, searchResults, selectedIndex])

  useEffect(() => {
    const dialog = searchRef.current
    if (!searchOpen || !dialog) return
    dialog.showModal()
    searchInputRef.current?.focus()
    return () => dialog.close()
  }, [searchOpen])

  // Prevent background scroll while command palette is open.
  useEffect(() => {
    if (!searchOpen) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [searchOpen])

  useEffect(() => {
    if (!searchOpen) return
    resultButtonRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' })
  }, [searchOpen, selectedIndex, searchResults])

  const handleSearchInput = (value: string) => {
    invalidateSearch()
    const version = searchVersion.current
    const query = value.trim()
    const quickResults = getQuickNavResults(query)
    setSearchFailed(false)
    setSearchQuery(value)
    setSelectedIndex(0)
    setSearchResults(quickResults)
    const shouldFetch = !composingQuery.current && query.length >= 2
    setSearchLoading(shouldFetch)
    if (!shouldFetch) return

    searchTimeoutRef.current = setTimeout(async () => {
      const controller = new AbortController()
      pendingSearch.current = controller
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}&limit=12`, { signal: controller.signal })
        if (!res.ok) throw new Error('Search unavailable')
        const data = await res.json()
        if (version !== searchVersion.current) return
        if (!Array.isArray(data.results) || (data.workspace_id != null && data.workspace_id !== workspace)) {
          throw new Error('Unexpected search response')
        }
        const records = data.results.map((row: SearchResult) => ({ ...row, source: 'entity' }))
        // Commands stay in place while the user moves through them.
        setSearchResults([...quickResults, ...records].slice(0, 16))
        setSearchFailed(data.partial === true)
      } catch {
        if (version === searchVersion.current) setSearchFailed(true)
      } finally {
        if (version === searchVersion.current) setSearchLoading(false)
      }
    }, 250)
  }

  useEffect(() => {
    resultButtonRefs.current = resultButtonRefs.current.slice(0, searchResults.length)
  }, [searchResults.length])

  const typeIcons: Record<string, string> = {
    panel: '>',
    task: 'T', agent: 'A', activity: 'E', audit: 'S',
    message: 'M', notification: 'N', webhook: 'W', pipeline: 'P',
  }
  return (
    <header role="banner" aria-label="Application header" className="@container relative z-50 bg-card border-b border-border/70 px-2 md:px-4 shrink-0">
      <div className="min-h-14 flex flex-wrap items-center gap-1 py-1 md:gap-3">
        {/* Left: Page title + context */}
        <div className="flex min-w-0 items-center gap-2.5 shrink-0">
          {activeProject ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => navigateToPanel('tasks')}
              onMouseEnter={() => prefetchPanel('tasks')}
              onFocus={() => prefetchPanel('tasks')}
              className="hidden @2xl:flex items-center gap-1 text-2xs bg-secondary/50 min-w-0 max-w-[20cqw]"
              title={`Scoped to project: ${activeProject.name}`}
            >
              <span className="text-muted-foreground truncate">{activeTenant?.display_name || 'Default'}</span>
              <span className="text-muted-foreground/40">/</span>
              <span className="font-medium text-foreground truncate">{activeProject.name}</span>
            </Button>
          ) : activeTenant ? (
            <div className="hidden @2xl:flex items-center gap-1 px-2 py-1 rounded-md bg-secondary/40 text-2xs">
              <span className="text-muted-foreground">{th('workspace')}</span>
              <span className="text-muted-foreground/40">/</span>
              <span className="font-medium text-foreground truncate max-w-[16cqw]">{activeTenant.display_name}</span>
            </div>
          ) : null}

          <ModeBadge connection={connection} onReconnect={reconnect} />
        </div>

        {/* Center: wide command search (desktop) */}
        <div className="hidden @md:flex items-center justify-center flex-1 min-w-0 max-w-md lg:max-w-136 xl:max-w-2xl">
          <Button
            variant="ghost"
            size="sm"
            onClick={event => { event.currentTarget.focus(); openCommandPalette() }}
            className="h-9 w-full justify-between bg-secondary hover:bg-muted px-3"
          >
            <span className="flex items-center gap-2 min-w-0">
              <SearchIcon />
              <span className="truncate text-sm text-muted-foreground">{th('jumpToSearch')}</span>
            </span>
            <span className="hidden @4xl:flex items-center gap-1 ml-2 shrink-0">
              <kbd className="text-xs font-mono">&#8984;K</kbd>
              <kbd className="text-xs font-mono">/</kbd>
            </span>
          </Button>
        </div>

        {/* Right: status + actions */}
        <div className="flex items-center justify-end gap-0.5 md:gap-2 min-w-0 shrink-0 ml-auto">
          <div className="hidden @6xl:flex items-center gap-3">
            <Stat label={th('sessions')} value={`${activeSessions}/${sessions.length}`} />
            <NavigationLatencyStat />
            <SseBadge connected={connection.sseConnected ?? false} />
            <DigitalClock />
          </div>

          {/* Mobile search trigger */}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={event => { event.currentTarget.focus(); openCommandPalette() }}
            className="@md:hidden"
            title={tc('search')}
          >
            <SearchIcon />
          </Button>

          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => navigateToPanel('notifications')}
            onMouseEnter={() => prefetchPanel('notifications')}
            onFocus={() => prefetchPanel('notifications')}
            aria-label={th('goToNotifications')}
            className="relative"
          >
            <BellIcon />
            {unreadNotificationCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-primary text-primary-foreground text-2xs flex items-center justify-center font-medium">
                {unreadNotificationCount > 9 ? '9+' : unreadNotificationCount}
              </span>
            )}
          </Button>

          <LanguageSwitcher />
          <ThemeSelector />
        </div>
      </div>

      {searchOpen && (
        <dialog
          ref={searchRef}
          onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
          onClose={() => {
            invalidateSearch()
            setSearchOpen(false)
          }}
          onClick={event => {
            if (event.target === event.currentTarget) searchRef.current?.close()
          }}
          className="m-auto w-[calc(100%-2rem)] max-w-176 rounded-lg bg-card text-foreground shadow-xl backdrop:bg-black/40"
          aria-label={tc('search')}
        >
          <div className="command-palette-in flex max-h-[85dvh] flex-col">
            <div className="flex items-center gap-1 p-2 border-b border-border">
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onCompositionStart={() => {
                  composingQuery.current = true
                  invalidateSearch()
                  setSearchLoading(false)
                }}
                onCompositionEnd={e => {
                  composingQuery.current = false
                  handleSearchInput(e.currentTarget.value)
                }}
                onChange={e => handleSearchInput(e.target.value)}
                placeholder={th('searchPlaceholder')}
                className="min-w-0 flex-1 h-9 px-3 rounded-md bg-secondary border-0 text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-primary"
                aria-label={tc('search')}
                role="combobox"
                aria-expanded={searchOpen}
                aria-controls="mc-command-results"
                aria-activedescendant={searchResults[selectedIndex] ? `mc-command-result-${selectedIndex}` : undefined}
              />
              <Button variant="ghost" size="icon-sm" aria-label={tc('close')} onClick={() => searchRef.current?.close()}>×</Button>
            </div>
            <div className="px-3 py-1 text-xs text-muted-foreground wrap-anywhere">
              {workspaceLabel} · {board('allProjects')}
            </div>
            {searchFailed && (
              <div role="status" className="flex flex-wrap items-center gap-2 p-2 text-sm">
                {th('searchUnavailable')}
                <Button variant="ghost" size="sm" onClick={() => {
                  searchInputRef.current?.focus()
                  handleSearchInput(searchQuery)
                }}>{tc('retry')}</Button>
              </div>
            )}
            {searchLoading && <div role="status" className="px-3 py-1 text-xs text-muted-foreground">{th('searching')}</div>}
            <div id="mc-command-results" role="listbox" className="bg-card overflow-y-auto overscroll-contain">
              {searchResults.length > 0 ? (
                searchResults.map((r, i) => (
                  <Button
                    key={`${r.type}-${r.id}-${i}`}
                    ref={(el) => { resultButtonRefs.current[i] = el }}
                    variant="ghost"
                    onClick={() => handleResultClick(r)}
                    onMouseEnter={() => setSelectedIndex(i)}
                    id={`mc-command-result-${i}`}
                    role="option"
                    aria-selected={i === selectedIndex}
                    tabIndex={-1}
                    className={`w-full text-left px-3 py-2 h-auto rounded-none justify-start items-start gap-2.5 hover:bg-secondary/80 ${
                      i === selectedIndex ? 'bg-secondary' : 'bg-card'
                    }`}
                  >
                    {r.type === 'agent' ? <AgentAvatar name={r.title} size="xs" /> : (
                      <span className="text-2xs font-mono font-semibold w-5 h-5 rounded flex items-center justify-center shrink-0 bg-secondary text-foreground">
                        {typeIcons[r.type] || '?'}
                      </span>
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-foreground whitespace-normal wrap-anywhere">{r.title}</div>
                      {r.source === 'entity' && (
                        <div className="text-xs text-muted-foreground whitespace-normal wrap-anywhere">
                          {workspaceLabel}
                          {r.type === 'task' && ` · ${board('project')} ${r.project_id ? '#' + r.project_id : board('unassigned')}`}
                        </div>
                      )}
                      {r.subtitle && <div className="text-xs text-muted-foreground whitespace-normal wrap-anywhere">{r.subtitle}</div>}
                      {r.excerpt && <div className="text-2xs text-muted-foreground truncate mt-0.5">{r.excerpt}</div>}
                    </div>
                  </Button>
                ))
              ) : searchLoading || searchFailed ? null : searchQuery.trim().length >= 2 ? (
                <div role="status" className="p-4 text-center text-sm text-muted-foreground">{th('noResults')}</div>
              ) : (
                <div role="status" className="p-4 text-center text-sm text-muted-foreground">{th('typeToSearch')}</div>
              )}
            </div>
          </div>
        </dialog>
      )}
    </header>
  )
}

/** Top-left mode + connection badge — visible on all screen sizes. */
function ModeBadge({
  connection,
  onReconnect,
}: {
  connection: ConnectionStatus
  onReconnect: () => void
}) {
  const { dashboardMode } = useMissionControl()
  const th = useTranslations('header')
  const isLocal = dashboardMode === 'local'
  const [showTooltip, setShowTooltip] = useState(false)

  if (isLocal) {
    return (
      <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-foreground">
        <span className="w-1.5 h-1.5 rounded-full bg-primary" />
        <span className="font-semibold text-foreground">{th('local')}</span>
      </div>
    )
  }

  const isConnected = connection.isConnected
  const isReconnecting = !isConnected && connection.reconnectAttempts > 0

  let dotClass: string
  let statusLabel: string

  if (isConnected) {
    dotClass = 'bg-green-500'
    statusLabel = connection.latency != null ? `${connection.latency}ms` : th('connected')
  } else if (isReconnecting) {
    dotClass = 'bg-amber-500 animate-pulse'
    statusLabel = th('retry', { count: connection.reconnectAttempts })
  } else {
    dotClass = 'bg-red-500 animate-pulse'
    statusLabel = th('offline')
  }

  const wsHost = extractWsHost(connection.url)

  return (
    <div
      className="relative"
      onFocus={() => setShowTooltip(true)}
      onBlur={() => setShowTooltip(false)}
      onKeyDown={event => { if (event.key === 'Escape') setShowTooltip(false) }}
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      <button
        aria-describedby={showTooltip ? 'gateway-status' : undefined}
        onClick={() => {
          setShowTooltip(true)
          if (!isConnected) onReconnect()
        }}
        className={`flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-foreground ${
          !isConnected ? 'cursor-pointer hover:brightness-125' : 'cursor-default'
        } transition-all`}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${dotClass}`} />
        <span className="font-semibold">GW</span>
        <span className="font-mono tabular-nums text-muted-foreground">{statusLabel}</span>
      </button>

      {showTooltip && (
        <div id="gateway-status" role="tooltip" className="absolute top-full left-0 mt-1.5 z-50 w-56 max-w-[90vw] max-h-[70dvh] overflow-auto rounded-lg border border-border bg-card/95 backdrop-blur-md p-3 shadow-xl text-xs">
          <div className="font-medium text-foreground mb-2">{th('gatewayConnection')}</div>
          <div className="space-y-1.5 text-muted-foreground">
            <div className="flex justify-between">
              <span>{th('status')}</span>
              <span className={isConnected ? 'text-green-400' : isReconnecting ? 'text-amber-400' : 'text-red-400'}>
                {isConnected ? th('connected') : isReconnecting ? th('reconnecting') : th('disconnected')}
              </span>
            </div>
            <div className="flex justify-between">
              <span>{th('host')}</span>
              <span className="font-mono text-foreground/80 truncate ml-2">{wsHost}</span>
            </div>
            {connection.latency != null && (
              <div className="flex justify-between">
                <span>{th('latency')}</span>
                <span className="font-mono text-foreground/80">{connection.latency}ms</span>
              </div>
            )}
            <div className="flex justify-between">
              <span>{th('webSocket')}</span>
              <span className={isConnected ? 'text-green-400' : 'text-red-400'}>
                {isConnected ? th('live') : th('down')}
              </span>
            </div>
            <div className="flex justify-between">
              <span>{th('sse')}</span>
              <span className={connection.sseConnected ? 'text-green-400' : 'text-muted-foreground/50'}>
                {connection.sseConnected ? th('live') : th('off')}
              </span>
            </div>
            {!isConnected && connection.reconnectAttempts > 0 && (
              <div className="flex justify-between">
                <span>{th('retries')}</span>
                <span className="text-amber-400">{connection.reconnectAttempts}</span>
              </div>
            )}
          </div>
          {!isConnected && (
            <div className="mt-2 pt-2 border-t border-border/40 text-muted-foreground text-[10px]">
              {th('clickToReconnect')}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Stat({ label, value, status }: { label: string; value: string; status?: 'success' | 'error' | 'warning' }) {
  const statusColor = status === 'success' ? 'text-green-400' : status === 'error' ? 'text-red-400' : status === 'warning' ? 'text-amber-400' : 'text-foreground'

  return (
    <div className="flex items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className={`font-medium font-mono-tight ${statusColor}`}>{value}</span>
    </div>
  )
}

function NavigationLatencyStat() {
  const [latestMs, setLatestMs] = useState<number | null>(null)
  const [avgMs, setAvgMs] = useState<number | null>(null)

  useEffect(() => {
    const initial = getNavigationMetrics()
    setLatestMs(initial.latestMs)
    setAvgMs(initial.avgMs)

    const eventName = navigationMetricEventName()
    const update = () => {
      const metrics = getNavigationMetrics()
      setLatestMs(metrics.latestMs)
      setAvgMs(metrics.avgMs)
    }
    window.addEventListener(eventName, update as EventListener)
    return () => window.removeEventListener(eventName, update as EventListener)
  }, [])

  if (latestMs == null) return null
  const latest = `${Math.round(latestMs)}ms`
  const avg = avgMs == null ? '' : ` (${Math.round(avgMs)} avg)`
  return <Stat label="Nav" value={`${latest}${avg}`} />
}

function SseBadge({ connected }: { connected: boolean }) {
  const th = useTranslations('header')
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">{th('events')}</span>
      <span className={`w-1.5 h-1.5 rounded-full ${connected ? 'bg-blue-500' : 'bg-muted-foreground/30'}`} />
      <span className={`font-medium font-mono-tight ${connected ? 'text-blue-400' : 'text-muted-foreground'}`}>
        {connected ? th('live') : th('off')}
      </span>
    </div>
  )
}

function SearchIcon() {
  return (
    <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  )
}

function BellIcon() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 13h4M3.5 10c0-1-1-2-1-4a5.5 5.5 0 0111 0c0 2-1 3-1 4H3.5z" />
    </svg>
  )
}
