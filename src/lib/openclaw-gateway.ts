import WebSocket from 'ws'
import { GatewayNotSentError } from './gateway-not-sent'
import { APP_VERSION } from './version'
import { config } from './config'
import { buildGatewayWebSocketUrl } from './gateway-url'
import { getDetectedGatewayToken } from './gateway-runtime'
import { buildProtocolNegotiation } from './websocket-utils'

const GATEWAY_CLIENT_ID = process.env.GATEWAY_CLIENT_ID || 'gateway-client'
const GATEWAY_SCOPES = ['operator.admin', 'operator.write', 'operator.read']

interface GatewayFrame {
  type?: string
  event?: string
  method?: string
  id?: string
  params?: unknown
  payload?: any
  ok?: boolean
  result?: any
  error?: { message?: string; code?: string; details?: any; [key: string]: any } | string
  expectFinal?: boolean
}

interface CallGatewayOptions {
  threadGateway?: { port: number; token: string }
  observe?: (event: string, payload: unknown) => boolean
  expectFinal?: boolean
  beforeSend?: () => boolean
}

export function parseGatewayJsonOutput(raw: string): unknown | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return null

  const objectStart = trimmed.indexOf('{')
  const arrayStart = trimmed.indexOf('[')
  const hasObject = objectStart >= 0
  const hasArray = arrayStart >= 0

  let start = -1
  let end = -1

  if (hasObject && hasArray) {
    if (objectStart < arrayStart) {
      start = objectStart
      end = trimmed.lastIndexOf('}')
    } else {
      start = arrayStart
      end = trimmed.lastIndexOf(']')
    }
  } else if (hasObject) {
    start = objectStart
    end = trimmed.lastIndexOf('}')
  } else if (hasArray) {
    start = arrayStart
    end = trimmed.lastIndexOf(']')
  }

  if (start < 0 || end < start) return null

  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return null
  }
}

/**
 * Detect a gateway "unknown method" / method-removed error. Newer OpenClaw
 * builds dropped legacy RPC methods (e.g. sessions_spawn), so callers that
 * target a method which may no longer exist can use this to fall back to a
 * supported invocation path (issue #645).
 */
export function isUnknownMethodError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase()
  return (
    msg.includes('unknown method') ||
    msg.includes('method not found') ||
    msg.includes('unknown command') ||
    msg.includes('no such method') ||
    (msg.includes('unsupported') && msg.includes('method'))
  )
}

export async function callOpenClawGateway<T = unknown>(
  method: string,
  params: unknown,
  timeoutMs = 10000,
  options: CallGatewayOptions = {},
): Promise<T> {
  const boundedTimeoutMs = Math.max(1000, Math.floor(timeoutMs))
  const url = buildGatewayWebSocketUrl({
    host: options.threadGateway ? '127.0.0.1' : config.gatewayHost,
    port: options.threadGateway?.port ?? config.gatewayPort,
  })
  const token = options.threadGateway?.token ?? getDetectedGatewayToken()

  return new Promise<T>((resolve, reject) => {
    let settled = false
    let attempted = false
    let connected = false
    let connectSent = false
    const requestId = `mc-rpc-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const connectId = `${requestId}-connect`
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch (cause) {
      reject(new GatewayNotSentError('Gateway connection failed', { cause }))
      return
    }

    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(connectFallback)
      ws.removeAllListeners()
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close()
        }
      } catch {
        // ignore close races
      }
    }

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }

    const fail = (message: string, cause?: unknown) => {
      const error = cause instanceof Error ? cause : new Error(message)
      if (!(cause instanceof Error) && cause !== undefined) {
        ;(error as any).cause = cause
      }
      finish(() => reject(attempted ? error : new GatewayNotSentError(error.message, { cause: error })))
    }

    const sendFrame = (frame: GatewayFrame) => {
      ws.send(JSON.stringify(frame))
    }

    const sendConnect = (_nonce?: string) => {
      if (connectSent || settled || ws.readyState !== WebSocket.OPEN) return
      connectSent = true
      sendFrame({
        type: 'req',
        method: 'connect',
        id: connectId,
        params: {
          ...buildProtocolNegotiation(),
          client: {
            id: GATEWAY_CLIENT_ID,
            displayName: 'Mission Control',
            version: APP_VERSION,
            platform: 'server',
            mode: 'backend',
            instanceId: `mc-server-${process.pid}`,
          },
          role: 'operator',
          scopes: GATEWAY_SCOPES,
          caps: ['tool-events'],
          auth: token ? { token } : undefined,
        },
      })
    }

    const sendRequest = () => {
      if (attempted || settled) return
      const frame: GatewayFrame = {
        type: 'req',
        method,
        id: requestId,
        params: params ?? {},
      }
      if (options.expectFinal) frame.expectFinal = true
      try {
        if (options.beforeSend && !options.beforeSend()) {
          fail('Dispatch claim changed before gateway request')
          return
        }
        attempted = true
        sendFrame(frame)
      } catch (error) { fail('Gateway request failed', error) }
    }

    const timeout = setTimeout(() => {
      fail(`Gateway method ${method} timed out after ${boundedTimeoutMs}ms`)
    }, boundedTimeoutMs)

    const connectFallback = setTimeout(() => {
      sendConnect()
    }, 100)

    ws.on('open', () => {
      // Newer gateways send connect.challenge first. The short fallback above
      // covers older/test gateways that accept connect immediately.
    })

    ws.on('message', (raw) => {
      let frame: GatewayFrame
      try {
        frame = JSON.parse(raw.toString()) as GatewayFrame
      } catch {
        return
      }

      if (frame.type === 'event' && frame.event === 'connect.challenge') {
        connectSent = false
        sendConnect(frame.payload?.nonce)
        return
      }

      if (connected && options.observe && frame.type === 'event' && frame.event) {
        try {
          if (options.observe(frame.event, frame.payload)) finish(() => resolve(null as T))
        } catch { fail('Gateway observer failed') }
        return
      }

      if (frame.type === 'res' && frame.id === connectId) {
        if (!frame.ok) {
          fail(`Gateway connect failed: ${formatGatewayError(frame.error)}`, frame.error)
          return
        }
        if (connected) return
        connected = true
        sendRequest()
        return
      }

      if (frame.type === 'res' && frame.id === requestId) {
        if (!frame.ok) {
          fail(`Gateway method ${method} failed: ${formatGatewayError(frame.error)}`, frame.error)
          return
        }
        const payload = frame.result ?? frame.payload ?? null
        if (options.observe) {
          try {
            if (!options.observe('response', payload)) return
          } catch { fail('Gateway observer failed'); return }
        }
        if (options.expectFinal && String(payload?.status || '').toLowerCase() === 'accepted') {
          return
        }
        finish(() => resolve(payload as T))
        return
      }

      if (!connected && frame.type === 'status') {
        connected = true
        sendRequest()
      }
    })

    ws.on('error', (err) => {
      fail(`Gateway websocket error for method ${method}: ${err.message}`, err)
    })

    ws.on('close', () => {
      if (!settled) fail(`Gateway websocket closed before method ${method} completed`)
    })
  })
}

function formatGatewayError(error: GatewayFrame['error']): string {
  if (!error) return 'unknown error'
  if (typeof error === 'string') return error
  return error.message || error.code || JSON.stringify(error)
}
