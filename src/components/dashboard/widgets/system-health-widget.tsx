'use client'

import { HealthRow, formatUptime, type DashboardData } from '../widget-primitives'

export function SystemHealthWidget({ data }: { data: DashboardData }) {
  const {
    memPct,
    systemStats,
    isSystemLoading,
    localOsStatus,
    claudeHealth,
    codexHealth,
    hermesHealth,
    mcHealth,
    connection,
    isLocal,
    gatewayHealthStatus,
  } = data

  if (isSystemLoading) {
    return (
      <div className="rounded-xl border border-border bg-card/80 px-4 py-2.5">
        <span className="text-2xs text-muted-foreground">Loading system health...</span>
      </div>
    )
  }

  const cpuPct = systemStats?.cpu?.usage != null
    ? Math.round(systemStats.cpu.usage)
    : null

  const uptimeStr = systemStats?.uptime != null ? formatUptime(systemStats.uptime) : null

  return (
    <details className="rounded-xl border border-border bg-card/80">
      <summary className="min-h-11 cursor-pointer p-3 text-sm font-semibold focus-visible:outline-2">
        System diagnostics
      </summary>
      <div className="space-y-2.5 border-t border-border/50 p-3">
        {cpuPct != null && <p className="text-sm">CPU {cpuPct}%</p>}
        {uptimeStr && <p className="text-sm">Uptime {uptimeStr}</p>}
        {isLocal ? (
          <>
            <HealthRow label="Local OS" value={localOsStatus.value} status={localOsStatus.status} />
            <HealthRow label="Claude Runtime" value={claudeHealth.value} status={claudeHealth.status} />
            <HealthRow label="Codex Runtime" value={codexHealth.value} status={codexHealth.status} />
            <HealthRow label="Hermes Runtime" value={hermesHealth.value} status={hermesHealth.status} />
            <HealthRow label="Mission Control" value={mcHealth.value} status={mcHealth.status} />
          </>
        ) : (
          <>
            <HealthRow label="Gateway" value={connection.isConnected ? 'Connected' : 'Disconnected'} status={gatewayHealthStatus} />
            <HealthRow label="Mission Control" value={mcHealth.value} status={mcHealth.status} />
          </>
        )}
        {memPct != null && (
          <HealthRow label="Memory" value={`${memPct}%`} status={memPct > 90 ? 'bad' : memPct > 70 ? 'warn' : 'good'} bar={memPct} />
        )}
        {systemStats?.disk && (
          <HealthRow label="Disk" value={systemStats.disk.usage || 'N/A'} status={parseInt(systemStats.disk.usage) > 90 ? 'bad' : 'good'} />
        )}
      </div>
    </details>
  )
}
