'use client'

import { useRouter, usePathname } from 'next/navigation'
import { startTransition, useCallback, useEffect } from 'react'
import { startNavigationTiming } from '@/lib/navigation-metrics'
import { useMissionControl } from '@/store'

export function panelHref(panel: string): string {
  return panel === 'overview' ? '/' : `/${panel}`
}

const PREFETCHED_ROUTES = new Set<string>()
const DEFAULT_PREFETCH_PANELS = [
  'overview',
  'chat',
  'tasks',
  'agents',
  'activity',
  'notifications',
  'tokens',
]

function safePrefetch(router: ReturnType<typeof useRouter>, href: string) {
  if (PREFETCHED_ROUTES.has(href)) return
  PREFETCHED_ROUTES.add(href)
  router.prefetch(href)
}

export function useNavigateToPanel() {
  const router = useRouter()
  const pathname = usePathname()
  const { setActiveTab, setChatPanelOpen } = useMissionControl()

  useEffect(() => {
    for (const panel of DEFAULT_PREFETCH_PANELS) {
      const href = panelHref(panel)
      if (href !== pathname) safePrefetch(router, href)
    }
  }, [pathname, router])

  return useCallback((panel: string, revealId?: number) => {
    const path = panelHref(panel)
    const parameter = panel === 'tasks' ? 'taskId' : panel === 'agents' ? 'agentId' : null
    const current = path === pathname
    const params = new URLSearchParams(current ? window.location.search : '')
    if (parameter) {
      if (revealId && Number.isSafeInteger(revealId) && revealId > 0) params.set(parameter, String(revealId))
      else params.delete(parameter)
    }
    const href = params.size ? `${path}?${params}` : path
    if (current && href === pathname + window.location.search) return
    safePrefetch(router, path)
    startNavigationTiming(pathname, path)
    setActiveTab(panel === 'sessions' ? 'chat' : panel)
    if (panel === 'chat' || panel === 'sessions') {
      setChatPanelOpen(false)
    }
    startTransition(() => {
      router.push(href, { scroll: false })
    })
  }, [pathname, router, setActiveTab, setChatPanelOpen])
}

export function usePrefetchPanel() {
  const router = useRouter()
  return useCallback((panel: string) => {
    const href = panelHref(panel)
    safePrefetch(router, href)
  }, [router])
}
