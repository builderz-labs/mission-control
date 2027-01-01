import { describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/agents/[id]/dispatch-preview/route'
import { resolveDispatchRoute } from '../dispatch-route'

const state = vi.hoisted(() => ({ confined: false, strict: false, reads: vi.fn() }))
vi.mock('../auth', () => ({ requireRole: () => ({ user: { workspace_id: 7 } }) }))
vi.mock('../enforcement/workspace-scope', () => ({ denyConfinedAgent: () => state.confined ? new Response(null, { status: 403 }) : null }))
vi.mock('../workspace-isolation', () => ({ denyUnscopedResourceForStrictWorkspace: () => state.strict ? new Response(null, { status: 403 }) : null }))
vi.mock('../db', () => ({ getDatabase: () => ({ prepare: (sql: string) => ({
  get: (...args: unknown[]) => {
    state.reads(sql, ...args)
    if (sql.includes('FROM agents')) return { name: 'Test', config: '{"model":"sonnet","private":"hidden"}' }
    if (args[0] === 11) return { title: 'Private task', target: 'hidden session' }
  },
}) }) }))
vi.mock('../task-dispatch', () => ({
  previewDispatch: (task: Parameters<typeof resolveDispatchRoute>[0], target: boolean) =>
    resolveDispatchRoute(task, { gateway: false, claude: () => false, codex: () => false, openai: true, minimax: false, anthropic: true, local: true }, target),
}))

const preview = (draft: object) => POST(new NextRequest('http://localhost/api/agents/5/dispatch-preview', {
  method: 'POST', body: JSON.stringify(draft),
}), { params: Promise.resolve({ id: '5' }) })

describe('dispatch preview', () => {
  it('scopes both reads and returns only route metadata', async () => {
    const response = await preview({ taskId: 11 })
    expect(state.reads).toHaveBeenCalledWith(expect.stringContaining('workspace_id = ?'), '5', 7)
    expect(state.reads).toHaveBeenCalledWith(expect.stringContaining('workspace_id = ? AND assigned_to = ?'), 11, 7, 'Test')
    const result = await response.json()
    expect(result.route.source).toBe('session')
    expect(JSON.stringify(result)).not.toMatch(/hidden|Private task/)
    expect((await preview({ taskId: 12 })).status).toBe(404)
  })
  it('overlays draft preferences without committing them', async () => {
    expect((await (await preview({ dispatchModel: 'openai/gpt-4.1' })).json()).route.provider).toBe('openai')
    expect((await (await preview({})).json()).route.provider).toBe('anthropic')
  })
  it('refuses arbitrary config, confined and strict requests before reading the host', async () => {
    state.reads.mockClear()
    expect((await preview({ key: 'synthetic' })).status).toBe(400)
    state.confined = true
    expect((await preview({})).status).toBe(403)
    state.confined = false
    state.strict = true
    expect((await preview({})).status).toBe(403)
    state.strict = false
    expect(state.reads).not.toHaveBeenCalled()
  })
})
