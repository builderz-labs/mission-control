import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/hermes-sessions', () => ({
  isHermesInstalled: vi.fn(() => false),
  isHermesGatewayRunning: vi.fn(() => false),
  clearHermesDetectionCache: vi.fn(),
}))

vi.mock('@/lib/opencode-sessions', () => ({
  isOpenCodeInstalled: vi.fn(() => true),
  getOpenCodeVersion: vi.fn(() => '1.4.3'),
  scanOpenCodeSessions: vi.fn(() => [{ isActive: true }]),
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/config', () => ({ config: { openclawConfigPath: '', openclawBin: 'openclaw', gatewayHost: '127.0.0.1', gatewayPort: 18789, homeDir: '/tmp', dataDir: '/tmp' } }))

describe('detectRuntime(opencode)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  it('does not probe an installed runtime when scanning is disabled', async () => {
    vi.stubEnv('MC_DISABLE_RUNTIME_SCAN', '1')
    const { detectRuntime } = await import('@/lib/agent-runtimes')
    const probes = await import('@/lib/opencode-sessions')
    expect(detectRuntime('opencode')).toMatchObject({
      scanDisabled: true, installed: false, running: false, authenticated: false, version: null,
    })
    expect(probes.isOpenCodeInstalled).not.toHaveBeenCalled()
    expect(probes.getOpenCodeVersion).not.toHaveBeenCalled()
    expect(probes.scanOpenCodeSessions).not.toHaveBeenCalled()
  })

  it('reports OpenCode as installed and running when active sessions exist', async () => {
    const { detectRuntime } = await import('@/lib/agent-runtimes')
    vi.stubEnv('MC_DISABLE_RUNTIME_SCAN', '0')
    const runtime = detectRuntime('opencode')
    expect(runtime).toMatchObject({
      id: 'opencode',
      installed: true,
      version: '1.4.3',
      running: true,
      authenticated: true,
    })
  })
})
