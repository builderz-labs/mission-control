import { NextRequest, NextResponse } from 'next/server'
import { readFile } from 'fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'path'
import { z } from 'zod'
import { config, ensureDirExists } from '@/lib/config'
import { requireRole } from '@/lib/auth'
import { agentLabelAccess } from '@/lib/enforcement/agent-sessions'
import { isConfinedAgent, requireAgentTaskAccess } from '@/lib/enforcement/workspace-scope'
import { getAllGatewaySessions } from '@/lib/sessions'
import { logger } from '@/lib/logger'
import { getDatabase } from '@/lib/db'
import { calculateTokenCost } from '@/lib/token-pricing'
import { getProviderSubscriptionFlags } from '@/lib/provider-subscriptions'
import { buildTaskCostReport, type TaskCostMetadata } from '@/lib/task-costs'
import { getWorkspaceIsolation } from '@/lib/workspace-isolation'
import { atomicReplaceFileSync } from '@/lib/atomic-file'

const DATA_PATH = config.tokensPath
const MAX_TOKEN_COUNT = Number.MAX_SAFE_INTEGER
const tokenUsagePostSchema = z.object({
  model: z.string().trim().min(1).max(200),
  sessionId: z.string().trim().min(1).max(512),
  inputTokens: z.number().finite().int().nonnegative().max(MAX_TOKEN_COUNT),
  outputTokens: z.number().finite().int().nonnegative().max(MAX_TOKEN_COUNT),
  operation: z.string().trim().min(1).max(100).default('chat_completion'),
  duration: z.number().finite().nonnegative().max(7 * 24 * 60 * 60 * 1000).optional(),
  taskId: z.union([
    z.number().finite(),
    z.string().trim().max(32),
  ]).nullish(),
}).refine(
  ({ inputTokens, outputTokens }) => inputTokens + outputTokens <= MAX_TOKEN_COUNT,
  { message: 'Combined token count exceeds the supported range' },
)

interface TokenUsageRecord {
  id: string
  model: string
  sessionId: string
  agentName: string
  timestamp: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cost: number
  operation: string
  taskId?: number | null
  workspaceId?: number
  duration?: number
}

interface TokenStats {
  totalTokens: number
  totalCost: number
  requestCount: number
  avgTokensPerRequest: number
  avgCostPerRequest: number
}

interface ExportData {
  usage: TokenUsageRecord[]
  summary: TokenStats
  models: Record<string, TokenStats>
  sessions: Record<string, TokenStats>
}

interface TaskMetadataRow extends TaskCostMetadata {}

function extractAgentName(sessionId: string): string {
  const trimmed = sessionId.trim()
  if (!trimmed) return 'unknown'
  const [agent] = trimmed.split(':')
  return agent?.trim() || 'unknown'
}

interface DbTokenUsageRow {
  id: number
  model: string
  session_id: string
  input_tokens: number
  output_tokens: number
  task_id?: number | null
  workspace_id?: number
  created_at: number
}

function loadTokenDataFromDb(workspaceId: number, providerSubscriptions: Record<string, boolean>): TokenUsageRecord[] {
  try {
    const db = getDatabase()
    const rows = db.prepare(`
      SELECT id, model, session_id, input_tokens, output_tokens, task_id, workspace_id, created_at
      FROM token_usage
      WHERE workspace_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 10000
    `).all(workspaceId) as DbTokenUsageRow[]

    return rows.map((row) => {
      const totalTokens = row.input_tokens + row.output_tokens
      return {
        id: `db-${row.id}`,
        model: row.model,
        sessionId: row.session_id,
        agentName: extractAgentName(row.session_id),
        timestamp: row.created_at * 1000,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        totalTokens,
        cost: calculateTokenCost(row.model, row.input_tokens, row.output_tokens, { providerSubscriptions }),
        operation: 'heartbeat',
        taskId: row.task_id ?? null,
        workspaceId: row.workspace_id ?? workspaceId,
      }
    })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to load token usage from database')
    return []
  }
}

function normalizeTokenRecord(
  record: Partial<TokenUsageRecord>,
  providerSubscriptions: Record<string, boolean>,
): TokenUsageRecord | null {
  if (!record.model || !record.sessionId) return null
  const inputTokens = Number(record.inputTokens ?? 0)
  const outputTokens = Number(record.outputTokens ?? 0)
  const totalTokens = Number(record.totalTokens ?? inputTokens + outputTokens)
  const model = String(record.model)
  return {
    id: String(record.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`),
    model,
    sessionId: String(record.sessionId),
    agentName: String(record.agentName ?? extractAgentName(String(record.sessionId))),
    timestamp: Number(record.timestamp ?? Date.now()),
    inputTokens,
    outputTokens,
    totalTokens,
    cost: Number(record.cost ?? calculateTokenCost(model, inputTokens, outputTokens, { providerSubscriptions })),
    operation: String(record.operation ?? 'chat_completion'),
    taskId: record.taskId != null && Number.isFinite(Number(record.taskId)) ? Number(record.taskId) : null,
    workspaceId: record.workspaceId != null && Number.isFinite(Number(record.workspaceId)) ? Number(record.workspaceId) : 1,
    duration: record.duration,
  }
}

function dedupeTokenRecords(records: TokenUsageRecord[]): TokenUsageRecord[] {
  const seen = new Set<string>()
  const deduped: TokenUsageRecord[] = []

  for (const record of records) {
    // A single POST persists the same usage to BOTH the JSON file and the
    // token_usage table, so the dedup key must match across those two
    // representations of one event. Two fields legitimately differ between them
    // and are therefore EXCLUDED from the key:
    //   - timestamp: JSON keeps full-precision ms (Date.now()); the DB stores
    //     created_at in seconds and reads it back as created_at*1000. Normalize
    //     to whole seconds so both collide.
    //   - operation: the token_usage table has no operation column, so the DB
    //     loader hardcodes 'heartbeat' while the JSON record keeps the real
    //     value (e.g. 'chat_completion'). Excluded entirely.
    //   - duration: likewise has no token_usage column, so the DB copy never has it.
    // Without these adjustments every posted record was double-counted.
    const key = [
      record.sessionId,
      record.model,
      Math.floor(Number(record.timestamp) / 1000),
      record.inputTokens,
      record.outputTokens,
      record.totalTokens,
      record.taskId ?? '',
      record.workspaceId ?? 1,
    ].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(record)
  }

  return deduped
}

async function loadTokenDataFromFile(workspaceId: number, providerSubscriptions: Record<string, boolean>): Promise<TokenUsageRecord[]> {
  try {
    ensureDirExists(dirname(DATA_PATH))
    const data = await readFile(DATA_PATH, 'utf-8')
    const parsed = JSON.parse(data)
    if (!Array.isArray(parsed)) return []

    return parsed
      .map((record: Partial<TokenUsageRecord>) => normalizeTokenRecord(record, providerSubscriptions))
      .filter((record): record is TokenUsageRecord => record !== null)
      .filter((record) => {
        if (record.workspaceId === workspaceId) return true
        // Backward compatibility for pre-workspace records
        return workspaceId === 1 && (!record.workspaceId || record.workspaceId === 1)
      })
  } catch {
    return []
  }
}

/**
 * Load token data from all sources: DB, file, and gateway session stores.
 * All sources are merged and deduplicated so session-derived data is always included.
 */
async function loadTokenData(workspaceId: number, includeGlobalRuntime: boolean): Promise<TokenUsageRecord[]> {
  const providerSubscriptions = getProviderSubscriptionFlags()
  const dbRecords = loadTokenDataFromDb(workspaceId, providerSubscriptions)
  const fileRecords = includeGlobalRuntime ? await loadTokenDataFromFile(workspaceId, providerSubscriptions) : []
  const sessionRecords = includeGlobalRuntime ? deriveFromSessions(workspaceId, providerSubscriptions) : []
  return dedupeTokenRecords([...dbRecords, ...fileRecords, ...sessionRecords])
    .sort((a, b) => b.timestamp - a.timestamp)
}

/**
 * Derive token usage records from OpenClaw session stores.
 * Each session has totalTokens, inputTokens, outputTokens, model, etc.
 */
function deriveFromSessions(workspaceId: number, providerSubscriptions: Record<string, boolean>): TokenUsageRecord[] {
  const sessions = getAllGatewaySessions(Infinity) // Get ALL sessions regardless of age
  const records: TokenUsageRecord[] = []

  for (const session of sessions) {
    const inputTokens = session.inputTokens || 0
    const outputTokens = session.outputTokens || 0
    const totalTokens = inputTokens + outputTokens
    if (totalTokens <= 0 && !session.model) continue // Skip empty sessions
    const cost = calculateTokenCost(session.model || '', inputTokens, outputTokens, { providerSubscriptions })

    records.push({
      id: `session-${session.agent}-${session.key}`,
      model: session.model || 'unknown',
      sessionId: `${session.agent}:${session.chatType}`,
      agentName: session.agent || 'unknown',
      timestamp: session.updatedAt,
      inputTokens,
      outputTokens,
      totalTokens,
      cost,
      operation: session.chatType || 'chat',
      taskId: null,
      workspaceId,
    })
  }

  records.sort((a, b) => b.timestamp - a.timestamp)
  return records
}

async function saveTokenData(data: TokenUsageRecord[]): Promise<void> {
  ensureDirExists(dirname(DATA_PATH))
  atomicReplaceFileSync(DATA_PATH, JSON.stringify(data, null, 2))
}

function calculateStats(records: TokenUsageRecord[]): TokenStats {
  if (records.length === 0) {
    return {
      totalTokens: 0,
      totalCost: 0,
      requestCount: 0,
      avgTokensPerRequest: 0,
      avgCostPerRequest: 0,
    }
  }

  const totalTokens = records.reduce((sum, r) => sum + r.totalTokens, 0)
  const totalCost = records.reduce((sum, r) => sum + r.cost, 0)
  const requestCount = records.length

  return {
    totalTokens,
    totalCost,
    requestCount,
    avgTokensPerRequest: Math.round(totalTokens / requestCount),
    avgCostPerRequest: totalCost / requestCount,
  }
}

function filterByTimeframe(records: TokenUsageRecord[], timeframe: string): TokenUsageRecord[] {
  const now = Date.now()
  let cutoffTime: number

  switch (timeframe) {
    case 'hour':
      cutoffTime = now - 60 * 60 * 1000
      break
    case 'day':
      cutoffTime = now - 24 * 60 * 60 * 1000
      break
    case 'week':
      cutoffTime = now - 7 * 24 * 60 * 60 * 1000
      break
    case 'month':
      cutoffTime = now - 30 * 24 * 60 * 60 * 1000
      break
    case 'all':
    default:
      return records
  }

  return records.filter(record => record.timestamp >= cutoffTime)
}

function loadTaskMetadataById(workspaceId: number, taskIds: number[]): Record<number, TaskCostMetadata> {
  if (taskIds.length === 0) return {}
  const db = getDatabase()
  const placeholders = taskIds.map(() => '?').join(', ')
  const rows = db.prepare(`
    SELECT
      t.id,
      t.title,
      t.status,
      t.priority,
      t.assigned_to,
      t.project_id,
      p.name as project_name,
      p.slug as project_slug,
      p.ticket_prefix as project_prefix,
      t.project_ticket_no
    FROM tasks t
    LEFT JOIN projects p
      ON p.id = t.project_id AND p.workspace_id = t.workspace_id
    WHERE t.workspace_id = ?
      AND t.id IN (${placeholders})
  `).all(workspaceId, ...taskIds) as TaskMetadataRow[]

  const out: Record<number, TaskCostMetadata> = {}
  for (const row of rows) {
    out[row.id] = row
  }
  return out
}

export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    const { searchParams } = new URL(request.url)
    const action = (searchParams.get('action') || 'list').trim().toLowerCase()
    const timeframe = searchParams.get('timeframe') || 'all'
    const format = searchParams.get('format') || 'json'

    const workspaceId = auth.user.workspace_id ?? 1
    const isolation = getWorkspaceIsolation(auth.user)
    if (!isolation) {
      return NextResponse.json({ error: 'Workspace isolation context is unavailable' }, { status: 403 })
    }
    const ownsUsage = agentLabelAccess(auth.user)
    const tokenData = await loadTokenData(workspaceId, isolation === 'shared')
    const filteredData = filterByTimeframe(tokenData, timeframe)
      .filter((record) => ownsUsage(record.agentName || extractAgentName(record.sessionId)))

    if (action === 'list') {
      return NextResponse.json({
        usage: filteredData.slice(0, 100),
        total: filteredData.length,
        timeframe,
      })
    }

    if (action === 'stats') {
      const overallStats = calculateStats(filteredData)

      const modelGroups = filteredData.reduce((acc, record) => {
        if (!acc[record.model]) acc[record.model] = []
        acc[record.model].push(record)
        return acc
      }, {} as Record<string, TokenUsageRecord[]>)

      const modelStats: Record<string, TokenStats> = {}
      for (const [model, records] of Object.entries(modelGroups)) {
        modelStats[model] = calculateStats(records)
      }

      // Preserve newest-first usage order even for integer-like JSON keys.
      const sessionGroups = new Map<string, TokenUsageRecord[]>()
      for (const record of filteredData) {
        const records = sessionGroups.get(record.sessionId)
        if (records) records.push(record)
        else sessionGroups.set(record.sessionId, [record])
      }

      const sessionStats: Record<string, TokenStats> = Object.create(null)
      for (const [sessionId, records] of sessionGroups) {
        sessionStats[sessionId] = calculateStats(records)
      }

      // Agent aggregation: extract agent name from sessionId (format: "agentName:chatType")
      const agentGroups = filteredData.reduce((acc, record) => {
        const agent = record.agentName || extractAgentName(record.sessionId)
        if (!acc[agent]) acc[agent] = []
        acc[agent].push(record)
        return acc
      }, {} as Record<string, TokenUsageRecord[]>)

      const agentStats: Record<string, TokenStats> = {}
      for (const [agent, records] of Object.entries(agentGroups)) {
        agentStats[agent] = calculateStats(records)
      }

      return NextResponse.json({
        summary: overallStats,
        models: modelStats,
        sessions: sessionStats,
        sessionOrder: Array.from(sessionGroups.keys()),
        agents: agentStats,
        timeframe,
        recordCount: filteredData.length,
      })
    }

    if (action === 'agent-costs') {
      const agentGroups = filteredData.reduce((acc, record) => {
        const agent = record.agentName || extractAgentName(record.sessionId)
        if (!acc[agent]) acc[agent] = []
        acc[agent].push(record)
        return acc
      }, {} as Record<string, TokenUsageRecord[]>)

      const agents: Record<string, {
        stats: TokenStats
        models: Record<string, TokenStats>
        sessions: string[]
        timeline: Array<{ date: string; cost: number; tokens: number }>
      }> = {}

      for (const [agent, records] of Object.entries(agentGroups)) {
        const stats = calculateStats(records)

        // Per-agent model breakdown
        const modelGroups = records.reduce((acc, r) => {
          if (!acc[r.model]) acc[r.model] = []
          acc[r.model].push(r)
          return acc
        }, {} as Record<string, TokenUsageRecord[]>)
        const models: Record<string, TokenStats> = {}
        for (const [model, mrs] of Object.entries(modelGroups)) {
          models[model] = calculateStats(mrs)
        }

        // Unique sessions
        const sessions = [...new Set(records.map(r => r.sessionId))]

        // Daily timeline
        const dailyMap = records.reduce((acc, r) => {
          const date = new Date(r.timestamp).toISOString().split('T')[0]
          if (!acc[date]) acc[date] = { cost: 0, tokens: 0 }
          acc[date].cost += r.cost
          acc[date].tokens += r.totalTokens
          return acc
        }, {} as Record<string, { cost: number; tokens: number }>)

        const timeline = Object.entries(dailyMap)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, data]) => ({ date, ...data }))

        agents[agent] = { stats, models, sessions, timeline }
      }

      return NextResponse.json({
        agents,
        timeframe,
        recordCount: filteredData.length,
      })
    }

    if (action === 'task-costs' || action === 'task_costs' || action === 'taskcosts') {
      const attributedTaskIds = [...new Set(
        filteredData
          .map((record) => record.taskId)
          .filter((taskId): taskId is number => Number.isFinite(taskId) && Number(taskId) > 0)
          .map((taskId) => Number(taskId))
      )]
      const taskMetadataById = loadTaskMetadataById(workspaceId, attributedTaskIds)
      const report = buildTaskCostReport(
        filteredData.map((record) => ({
          model: record.model,
          agentName: record.agentName || extractAgentName(record.sessionId),
          timestamp: record.timestamp,
          totalTokens: record.totalTokens,
          cost: record.cost,
          taskId: record.taskId ?? null,
        })),
        taskMetadataById
      )

      return NextResponse.json({
        ...report,
        timeframe,
        recordCount: filteredData.length,
        attributedRecordCount: filteredData.filter((record) => Number.isFinite(record.taskId)).length,
      })
    }

    if (action === 'export') {
      const overallStats = calculateStats(filteredData)
      const modelStats: Record<string, TokenStats> = {}
      const sessionStats: Record<string, TokenStats> = {}

      const modelGroups = filteredData.reduce((acc, record) => {
        if (!acc[record.model]) acc[record.model] = []
        acc[record.model].push(record)
        return acc
      }, {} as Record<string, TokenUsageRecord[]>)

      for (const [model, records] of Object.entries(modelGroups)) {
        modelStats[model] = calculateStats(records)
      }

      const sessionGroups = filteredData.reduce((acc, record) => {
        if (!acc[record.sessionId]) acc[record.sessionId] = []
        acc[record.sessionId].push(record)
        return acc
      }, {} as Record<string, TokenUsageRecord[]>)

      for (const [sessionId, records] of Object.entries(sessionGroups)) {
        sessionStats[sessionId] = calculateStats(records)
      }

      const exportData: ExportData = {
        usage: filteredData,
        summary: overallStats,
        models: modelStats,
        sessions: sessionStats,
      }

      if (format === 'csv') {
        const headers = ['timestamp', 'agentName', 'model', 'sessionId', 'operation', 'inputTokens', 'outputTokens', 'totalTokens', 'cost', 'duration']
        const csvRows = [headers.join(',')]

        filteredData.forEach(record => {
          csvRows.push([
            new Date(record.timestamp).toISOString(),
            record.agentName,
            record.model,
            record.sessionId,
            record.operation,
            record.inputTokens,
            record.outputTokens,
            record.totalTokens,
            record.cost.toFixed(4),
            record.duration || 0,
          ].join(','))
        })

        return new NextResponse(csvRows.join('\n'), {
          headers: {
            'Content-Type': 'text/csv',
            'Content-Disposition': `attachment; filename=token-usage-${timeframe}-${new Date().toISOString().split('T')[0]}.csv`,
          },
        })
      }

      return NextResponse.json(exportData, {
        headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename=token-usage-${timeframe}-${new Date().toISOString().split('T')[0]}.json`,
        },
      })
    }

    if (action === 'trends') {
      const now = Date.now()
      const twentyFourHoursAgo = now - 24 * 60 * 60 * 1000
      const recentData = filteredData.filter(r => r.timestamp >= twentyFourHoursAgo)

      const hourlyTrends: Record<string, { tokens: number; cost: number; requests: number }> = {}

      recentData.forEach(record => {
        const hour = new Date(record.timestamp).toISOString().slice(0, 13) + ':00:00.000Z'
        if (!hourlyTrends[hour]) {
          hourlyTrends[hour] = { tokens: 0, cost: 0, requests: 0 }
        }
        hourlyTrends[hour].tokens += record.totalTokens
        hourlyTrends[hour].cost += record.cost
        hourlyTrends[hour].requests += 1
      })

      const trends = Object.entries(hourlyTrends)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([timestamp, data]) => ({ timestamp, ...data }))

      return NextResponse.json({ trends, timeframe })
    }

    return NextResponse.json({ error: 'Invalid action', action }, { status: 400 })
  } catch (error) {
    logger.error({ err: error }, 'Tokens API error')
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  const auth = requireRole(request, 'operator')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  try {
    const body = await request.json()
    const workspaceId = auth.user.workspace_id ?? 1
    const isolation = getWorkspaceIsolation(auth.user)
    if (!isolation) {
      return NextResponse.json({ error: 'Workspace isolation context is unavailable' }, { status: 403 })
    }
    const isStrictWorkspace = isolation === 'strict'
    const parsedBody = tokenUsagePostSchema.safeParse(body)
    if (!parsedBody.success) {
      return NextResponse.json({ error: 'Invalid token usage record' }, { status: 400 })
    }
    const { model, inputTokens, outputTokens, operation, duration, taskId } = parsedBody.data
    // Usage is attributed by the session id prefix, so an agent key may only
    // report under its own prefix.
    const reportedSession = parsedBody.data.sessionId
    const sessionId = isConfinedAgent(auth.user) && !agentLabelAccess(auth.user)(extractAgentName(reportedSession))
      ? `${auth.user.agent_name}:${reportedSession}`
      : reportedSession

    const totalTokens = inputTokens + outputTokens
    const providerSubscriptions = getProviderSubscriptionFlags()
    const cost = calculateTokenCost(model, inputTokens, outputTokens, { providerSubscriptions })
    const parsedTaskId =
      taskId != null && Number.isFinite(Number(taskId)) && Number(taskId) > 0
        ? Number(taskId)
        : null

    let validatedTaskId: number | null = null
    if (parsedTaskId) {
      const db = getDatabase()
      const taskRow = db.prepare(
        'SELECT id, assigned_to FROM tasks WHERE id = ? AND workspace_id = ?'
      ).get(parsedTaskId, workspaceId) as { id?: number; assigned_to?: string | null } | undefined
      if (taskRow?.id && !requireAgentTaskAccess(auth.user, taskRow.assigned_to ?? null)) validatedTaskId = taskRow.id
    }

    const record: TokenUsageRecord = {
      id: randomUUID(),
      model,
      sessionId,
      agentName: extractAgentName(sessionId),
      timestamp: Date.now(),
      inputTokens,
      outputTokens,
      totalTokens,
      cost,
      operation,
      taskId: validatedTaskId,
      workspaceId,
      duration,
    }

    // Persist only manually posted usage records in the JSON file.
    if (!isStrictWorkspace) {
      const existingData = await loadTokenDataFromFile(workspaceId, providerSubscriptions)
      existingData.unshift(record)

      if (existingData.length > 10000) {
        existingData.splice(10000)
      }

      await saveTokenData(existingData)
    }

    // Also INSERT into the token_usage SQLite table so by-agent / DB-based
    // aggregations (which read from token_usage, not from the JSON file)
    // include externally-posted records. Without this, worker-reported
    // tokens land only in the JSON file and the by-agent dashboard widget
    // stays empty even when usage exists. Failures are non-fatal so the
    // JSON write remains the canonical record.
    try {
      const db = getDatabase()
      // Derive from record.timestamp (not a fresh Date.now()) so the file and DB
      // copies of one event always land in the same dedupe second bucket.
      const createdAtSec = Math.floor(record.timestamp / 1000)
      db.prepare(`
        INSERT INTO token_usage (model, session_id, input_tokens, output_tokens, created_at, workspace_id, task_id, cost_usd, agent_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        model,
        sessionId,
        inputTokens,
        outputTokens,
        createdAtSec,
        workspaceId,
        validatedTaskId,
        cost,
        record.agentName,
      )
    } catch (err) {
      if (isStrictWorkspace) throw err
      logger.warn({ err }, 'token_usage DB insert failed (JSON record persisted)')
    }

    return NextResponse.json({ success: true, record })
  } catch (error) {
    logger.error({ err: error }, 'Error saving token usage')
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
