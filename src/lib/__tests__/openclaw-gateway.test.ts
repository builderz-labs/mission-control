import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayNotSentError } from '../gateway-not-sent'
import { WebSocketServer } from 'ws'

const mocks = vi.hoisted(() => ({
  port: 19876,
  requestFrames: [] as any[],
  connectFrames: [] as any[],
}))

vi.mock('@/lib/config', () => ({
  config: {
    gatewayHost: '127.0.0.1',
    gatewayPort: mocks.port,
  },
}))

vi.mock('@/lib/gateway-runtime', () => ({
  getDetectedGatewayToken: () => 'test-token',
}))

import { SUPPORTED_PROTOCOL } from '@/lib/websocket-utils'
import { callOpenClawGateway, parseGatewayJsonOutput, isUnknownMethodError } from '@/lib/openclaw-gateway'

let server: WebSocketServer

beforeAll(async () => {
  server = new WebSocketServer({ host: '127.0.0.1', port: mocks.port })
  server.on('connection', (ws) => {
    ws.send(JSON.stringify({
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce: 'nonce-1' },
    }))

    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (frame.method === 'connect') {
        mocks.connectFrames.push(frame)
        ws.send(JSON.stringify({
          type: 'res',
          id: frame.id,
          ok: true,
          result: { protocol: 3 },
        }))
        return
      }

      mocks.requestFrames.push(frame)
      ws.send(JSON.stringify({
        type: 'res',
        id: frame.id,
        ok: true,
        result: { ok: true, echo: frame.params, expectFinal: frame.expectFinal === true },
      }))
    })
  })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('connect handshake protocol range (issues #1027, #997, #955)', () => {
  it('advertises the shared 3..4 negotiation window instead of a single pinned version', async () => {
    mocks.connectFrames.length = 0
    await callOpenClawGateway('health', {})
    expect(mocks.connectFrames.length).toBeGreaterThan(0)
    const params = mocks.connectFrames[0].params
    expect(params.minProtocol).toBe(SUPPORTED_PROTOCOL.min)
    expect(params.maxProtocol).toBe(SUPPORTED_PROTOCOL.max)
    expect(params.maxProtocol).toBeGreaterThan(params.minProtocol)
  })
})

describe('isUnknownMethodError (issue #645)', () => {
  it('detects the sessions_spawn removal error from newer gateways', () => {
    expect(isUnknownMethodError(new Error('unknown method: sessions_spawn'))).toBe(true)
    expect(isUnknownMethodError(new Error('Gateway error: method not found'))).toBe(true)
    expect(isUnknownMethodError('no such method: sessions_spawn')).toBe(true)
    expect(isUnknownMethodError(new Error('unsupported method'))).toBe(true)
  })

  it('does not misclassify unrelated gateway errors', () => {
    expect(isUnknownMethodError(new Error('connection refused'))).toBe(false)
    expect(isUnknownMethodError(new Error('unknown field: tools.profile'))).toBe(false)
    expect(isUnknownMethodError(new Error('timeout after 15000ms'))).toBe(false)
    expect(isUnknownMethodError(null)).toBe(false)
    expect(isUnknownMethodError(undefined)).toBe(false)
  })
})

describe('parseGatewayJsonOutput', () => {
  it('parses embedded object payloads', () => {
    expect(parseGatewayJsonOutput('warn\n{"status":"started","runId":"abc"}\n')).toEqual({
      status: 'started',
      runId: 'abc',
    })
  })

  it('parses embedded array payloads', () => {
    expect(parseGatewayJsonOutput('note\n[{"id":1},{"id":2}]')).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('returns null for non-json output', () => {
    expect(parseGatewayJsonOutput('plain text only')).toBeNull()
  })
})

describe('callOpenClawGateway', () => {
  beforeEach(() => {
    mocks.requestFrames = []
  })

  it('sends params over the programmatic websocket RPC path', async () => {
    const result = await callOpenClawGateway(
      'agent',
      { message: 'hello', deliver: false },
      5000,
      { expectFinal: true },
    )

    expect(result).toEqual({
      ok: true,
      expectFinal: true,
      echo: {
        message: 'hello',
        deliver: false,
      },
    })
    expect(mocks.requestFrames).toHaveLength(1)
    expect(mocks.requestFrames[0]).toMatchObject({
      type: 'req',
      method: 'agent',
      expectFinal: true,
      params: {
        message: 'hello',
        deliver: false,
      },
    })
  })

  it.each([false, true])('distinguishes disconnect after request = %s from failed handshake', async afterRequest => {
    server.once('connection', ws => {
      ws.removeAllListeners('message')
      ws.on('message', raw => {
        const frame = JSON.parse(raw.toString())
        if (frame.method === 'connect' && afterRequest) {
          ws.send(JSON.stringify({ type: 'status' }))
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true }))
          return
        }
        if (frame.method !== 'connect') mocks.requestFrames.push(frame)
        ws.close()
      })
    })
    const request = callOpenClawGateway('agent', { message: 'synthetic' }, 2000)
    if (afterRequest) await expect(request).rejects.not.toBeInstanceOf(GatewayNotSentError)
    else await expect(request).rejects.toBeInstanceOf(GatewayNotSentError)
    expect(mocks.requestFrames).toHaveLength(afterRequest ? 1 : 0)
  })

  it('sends no method frame after the claim changes during connect', async () => {
    await expect(callOpenClawGateway('agent', {}, 2000, { beforeSend: () => false }))
      .rejects.toBeInstanceOf(GatewayNotSentError)
    expect(mocks.requestFrames).toHaveLength(0)
  })

  it('rejects gateway RPC errors', async () => {
    server.once('connection', (ws) => {
      ws.removeAllListeners('message')
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.method === 'connect') {
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, result: {} }))
        } else {
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: false, error: { message: 'boom' } }))
        }
      })
    })

    await expect(callOpenClawGateway('agent', {
      message: 'hello',
      deliver: false,
    }, 5000)).rejects.toThrow('boom')
  })
})
