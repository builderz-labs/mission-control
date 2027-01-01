'use client'

import {
  QuickAction,
  SpawnActionIcon,
  LogActionIcon,
  MemoryActionIcon,
  SessionIcon,
  PipelineActionIcon,
  type DashboardData,
} from '../widget-primitives'

/** Pick contextual actions based on current fleet/task state */
function getContextualActions(data: DashboardData): Array<{
  label: string
  desc: string
  tab: string
  icon: React.ReactNode
  priority: number
}> {
  const {
    isLocal,
    errorCount,
    agents,
    dbStats,
  } = data

  const actions: Array<{
    label: string
    desc: string
    tab: string
    icon: React.ReactNode
    priority: number
  }> = []

  const agentTotal = dbStats?.agents.total ?? agents.length

  // High priority: errors need attention
  if (errorCount > 0) {
    actions.push({
      label: 'Check Error Logs',
      desc: `${errorCount} error${errorCount !== 1 ? 's' : ''} detected`,
      tab: 'logs',
      icon: <LogActionIcon />,
      priority: 100,
    })
  }

  // No agents at all — guide to setup
  if (!isLocal && agentTotal === 0) {
    actions.push({
      label: 'Create First Agent',
      desc: 'Set up your agent fleet',
      tab: 'spawn',
      icon: <SpawnActionIcon />,
      priority: 80,
    })
  }

  // Default navigation actions (always available, lower priority)
  if (isLocal) {
    actions.push({
      label: 'Sessions',
      desc: 'Claude + Codex + Hermes',
      tab: 'sessions',
      icon: <SessionIcon />,
      priority: 30,
    })
  } else {
    actions.push({
      label: 'Agents',
      desc: 'Fleet management',
      tab: 'agents',
      icon: <PipelineActionIcon />,
      priority: 30,
    })
  }

  actions.push({
    label: 'View Logs',
    desc: 'Realtime viewer',
    tab: 'logs',
    icon: <LogActionIcon />,
    priority: 20,
  })

  actions.push({
    label: 'Memory',
    desc: 'Knowledge + recall',
    tab: 'memory',
    icon: <MemoryActionIcon />,
    priority: 10,
  })

  // Sort by priority descending, deduplicate by key
  const seen = new Set<string>()
  return actions
    .sort((a, b) => b.priority - a.priority)
    .filter((a) => {
      const key = a.tab
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 5)
}

export function QuickActionsWidget({ data }: { data: DashboardData }) {
  const { navigateToPanel } = data
  const actions = getContextualActions(data)

  return (
    <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
      {actions.map((action) => (
        <QuickAction
          key={`${action.tab}-${action.label}`}
          label={action.label}
          desc={action.desc}
          tab={action.tab}
          icon={action.icon}
          onNavigate={navigateToPanel}
        />
      ))}
    </section>
  )
}
