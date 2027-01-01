'use client'

import type { DashboardData } from '../widget-primitives'

export function QuickActionsWidget({ data, visibleWidgets = [] }: { data: DashboardData; visibleWidgets?: string[] }) {
  const { isLocal, errorCount, dbStats, navigateToPanel } = data
  // Keep each destination available once, including in customized layouts.
  const actions = []
  if (!isLocal && dbStats?.agents.total === 0) {
    actions.push({ tab: 'spawn', label: 'Create first agent' })
  }
  if (!visibleWidgets.includes('fleet-status')) {
    actions.push(isLocal ? { tab: 'sessions', label: 'Sessions' } : { tab: 'agents', label: 'Agents' })
  }
  if (!errorCount || !visibleWidgets.includes('briefing-bar')) {
    actions.push({ tab: 'logs', label: errorCount ? `View errors in Logs (${errorCount})` : 'View Logs' })
  }
  actions.push({ tab: 'memory', label: 'Memory' })

  return (
    <section aria-label="Quick actions" className="flex flex-wrap gap-x-4 text-sm">
      {actions.map(({ tab, label }) => (
        <button key={tab} type="button" className="min-h-11 underline focus-visible:outline-2"
          onClick={() => navigateToPanel(tab)}>
          {label}
        </button>
      ))}
    </section>
  )
}
