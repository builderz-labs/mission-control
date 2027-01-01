'use client'

import { formatTokensShort, type DashboardData } from '../widget-primitives'

export function BriefingBarWidget({ data, visibleWidgets = [] }: { data: DashboardData; visibleWidgets?: string[] }) {
  const {
    isLocal, activeSessions, onlineAgents, errorCount, claudeStats, sessions, connection,
    isSessionsLoading, isClaudeLoading, subscriptionLabel, subscriptionPrice, navigateToPanel, dbStats,
  } = data
  const tokens = (claudeStats?.total_input_tokens ?? 0) + (claudeStats?.total_output_tokens ?? 0)
  const cost = subscriptionLabel
    ? (subscriptionPrice ? `$${subscriptionPrice}/mo` : 'Included')
    : claudeStats?.total_estimated_cost != null ? `$${claudeStats.total_estimated_cost.toFixed(2)}` : null

  const showFleetLink = !visibleWidgets.includes('fleet-status') && !visibleWidgets.includes('quick-actions')
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {isLocal ? (
        <span>{isSessionsLoading ? 'Loading sessions…' : `Active sessions · ${activeSessions} of ${sessions.length}`}</span>
      ) : (
        <>
          <span>{dbStats ? `Agents online · ${onlineAgents} of ${dbStats.agents.total}` : 'Agent count unavailable'}</span>
          <span>Gateway {connection.isConnected ? 'connected' : 'disconnected'}</span>
        </>
      )}
      {showFleetLink && (
        <button type="button" className="min-h-11 underline" onClick={() => navigateToPanel(isLocal ? 'sessions' : 'agents')}>
          {isLocal ? 'Sessions' : 'Agents'}
        </button>
      )}
      {errorCount > 0 && (
        <button type="button" className="min-h-11 underline" onClick={() => navigateToPanel('logs')}>
          View {errorCount} {errorCount === 1 ? 'error' : 'errors'} in Logs
        </button>
      )}
      {isLocal && !isClaudeLoading && (tokens > 0 || cost) && (
        <details>
          <summary className="min-h-11 cursor-pointer py-3">Claude usage</summary>
          {tokens > 0 && <p>{formatTokensShort(tokens)} tokens</p>}
          {cost && <p>Cost · {cost}</p>}
        </details>
      )}
    </div>
  )
}
