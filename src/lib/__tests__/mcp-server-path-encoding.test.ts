import { describe, expect, it } from 'vitest'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'

const MCP = path.resolve(process.cwd(), 'scripts/mc-mcp-server.cjs')

function callTool(port: number, name: string, args: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [MCP], {
      env: { ...process.env, MC_URL: `http://127.0.0.1:${port}`, MC_API_KEY: 'k', HOME: '/nonexistent' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')) }, 15000)
    child.on('close', () => { clearTimeout(timer); resolve() })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) + '\n')
    setTimeout(() => child.stdin.end(), 1500)
  })
}

describe('MCP server path parameters', () => {
  it.each([
    ['mc_get_agent', { id: '../admin/users' }],
    ['mc_heartbeat', { id: '../../x?y=1#z' }],
    ['mc_get_task', { id: '1/../../admin' }],
  ])('%s percent-encodes the id so it stays one path segment', async (tool, args) => {
    const seen: string[] = []
    const server = http.createServer((req, res) => {
      seen.push(req.url || '')
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as any).port
    try {
      await callTool(port, tool, args)
    } finally {
      server.close()
    }
    expect(seen.length).toBeGreaterThan(0)
    for (const url of seen) {
      const pathname = url.split('?')[0]
      expect(pathname).not.toMatch(/\.\.\//)
      expect(pathname.split('/').filter(Boolean).length, url).toBeLessThanOrEqual(4)
      expect(url).toContain('%2F')
    }
  })
})
