import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { Agent } from '@/store'

export interface DirectConnection {
  id: number
  agent_id: number
  status: string
  created_at: number
  updated_at: number
  last_heartbeat: number | null
  advanced?: boolean
}

// Display age only. This is not a disconnect timeout.
const freshnessSeconds = 10 * 60

export function useDirectConnections() {
  const [records, setRecords] = useState<Map<number, DirectConnection> | null>(null)
  const [checked, setChecked] = useState<Date | null>(null)
  const previous = useRef<{ checked: number; rows: Map<number, DirectConnection> } | null>(null)
  const request = useRef<AbortController | null>(null)

  // A snapshot on mount or explicit refresh only. Agent polling is independent.
  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    try {
      const data = await apiFetch<{ connections: DirectConnection[] }>('/api/connect', {
        signal: controller.signal, cache: 'no-store', redirectOnUnauthenticated: false,
      })
      if (controller.signal.aborted) return
      const received = new Date()
      const now = Math.floor(received.getTime() / 1000)
      const latest = new Map<number, DirectConnection>()
      for (const row of data.connections) {
        // Each connect retires the prior row. Creation times can tie within a second.
        if (row.id > (latest.get(row.agent_id)?.id ?? 0)) {
          const { id, agent_id, status, created_at, updated_at, last_heartbeat } = row
          const baseline = previous.current
          const prior = baseline?.rows.get(agent_id)
          // A persisted row or seeded timestamp is history, even on a fresh page
          // load. A later check must see this same connection advance after the
          // previous observation. Never extend freshness from receipt time.
          const advanced = baseline !== null && status === 'connected' && prior?.status === 'connected'
            && prior.id === id && prior.created_at === created_at
            && Number.isSafeInteger(created_at) && created_at > 0
            && last_heartbeat !== null && Number.isSafeInteger(last_heartbeat)
            && last_heartbeat === updated_at && last_heartbeat <= now
            && last_heartbeat > Math.max(created_at, baseline.checked, prior.last_heartbeat ?? 0)
          latest.set(agent_id, { id, agent_id, status, created_at, updated_at, last_heartbeat, advanced })
        }
      }
      previous.current = { checked: now, rows: latest }
      setRecords(latest)
      setChecked(received)
    } catch {
      if (controller.signal.aborted) return
      previous.current = null
      setRecords(null)
      setChecked(null)
    }
  }, [])

  useEffect(() => {
    void refresh()
    return () => request.current?.abort()
  }, [refresh])

  return { records, checked, refresh }
}

function directLabel(record?: DirectConnection) {
  const now = Math.floor(Date.now() / 1000)
  const eventTime = record?.status === 'disconnected' ? record.updated_at : record?.last_heartbeat
  if (!eventTime || !Number.isSafeInteger(eventTime) || eventTime < 0 || eventTime > now) {
    return 'Direct connection unknown'
  }
  const time = new Date(eventTime * 1000).toLocaleString()
  if (record?.status === 'disconnected') return `Direct disconnect recorded · ${time}`
  if (record?.status !== 'connected' || !Number.isSafeInteger(record.created_at) || record.created_at <= 0 || eventTime < record.created_at) return 'Direct connection unknown'

  // POST /api/connect seeds last_heartbeat at creation, before any follow-up.
  const event = eventTime > record.created_at ? 'Direct heartbeat' : 'Direct connection recorded'
  return now - eventTime > freshnessSeconds
    ? `${event} · over 10 min old · ${time}`
    : `${event} · ${time}`
}

// The direct registration endpoint also writes "online" into the status
// column. It is not a task report or a current presence signal.
export function reportedStatus(status: string) {
  return ['idle', 'busy', 'offline', 'error'].includes(status) ? status : 'unknown'
}

export function AgentStatus({ agent, record }: { agent: Agent; record?: DirectConnection }) {
  // Expire the label even if the agent list is paused. No network request.
  const [, setExpired] = useState<number>()
  useEffect(() => {
    if (record?.status !== 'connected' || !record.last_heartbeat) return
    const expires = (record.last_heartbeat + freshnessSeconds + 1) * 1000
    const delay = expires - Date.now()
    if (delay <= 0 || delay > (freshnessSeconds + 1) * 1000) return
    const timer = setTimeout(() => setExpired(expires), delay)
    return () => clearTimeout(timer)
  }, [record])

  const age = Math.floor(Date.now() / 1000) - (record?.last_heartbeat ?? 0)
  const recent = record?.advanced && age >= 0 && age <= freshnessSeconds
  return (
    <div className="flex flex-col gap-1 text-xs text-foreground">
      <div className="flex flex-wrap gap-x-3">
        <span>Registered</span>
        <span>Reported status: {reportedStatus(agent.status)}</span>
      </div>
      <p>{directLabel(record)}</p>
      <p>{recent ? 'Presence: recent direct heartbeat' : 'Presence unknown'}</p>
    </div>
  )
}
