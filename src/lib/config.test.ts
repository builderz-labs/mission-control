import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

async function loadConfigWithEnv(env: Record<string, string | undefined>) {
  vi.resetModules()

  const original = Object.keys(env).map(key => [key, process.env[key]] as const)
  function set(key: string, value: string | undefined) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  try {
    for (const [key, value] of Object.entries(env)) set(key, value)
    return (await import('./config')).config
  } finally {
    for (const [key, value] of original) set(key, value)
  }
}

describe('config data paths', () => {
  let scratch: string
  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'mc-config-'))
    vi.spyOn(os, 'tmpdir').mockReturnValue(scratch)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(scratch, { recursive: true, force: true })
  })

  it('restores build overrides even when the config import fails', async () => {
    const original = process.env.MISSION_CONTROL_BUILD_DATA_DIR
    const blocked = path.join(scratch, 'file')
    writeFileSync(blocked, '')
    await expect(loadConfigWithEnv({
      NEXT_PHASE: 'phase-production-build',
      MISSION_CONTROL_BUILD_DATA_DIR: blocked,
    })).rejects.toMatchObject({ code: 'EEXIST' })
    expect(process.env.MISSION_CONTROL_BUILD_DATA_DIR).toBe(original)
  })

  it('derives db and token paths from MISSION_CONTROL_DATA_DIR', async () => {
    const config = await loadConfigWithEnv({
      MISSION_CONTROL_DATA_DIR: '/tmp/mission-control-data',
      MISSION_CONTROL_DB_PATH: undefined,
      MISSION_CONTROL_TOKENS_PATH: undefined,
    })

    expect(config.dataDir).toBe('/tmp/mission-control-data')
    expect(config.dbPath).toBe('/tmp/mission-control-data/mission-control.db')
    expect(config.tokensPath).toBe('/tmp/mission-control-data/mission-control-tokens.json')
  })

  it('respects explicit db and token path overrides', async () => {
    const config = await loadConfigWithEnv({
      MISSION_CONTROL_DATA_DIR: '/tmp/mission-control-data',
      MISSION_CONTROL_DB_PATH: '/tmp/custom.db',
      MISSION_CONTROL_TOKENS_PATH: '/tmp/custom-tokens.json',
    })

    expect(config.dataDir).toBe('/tmp/mission-control-data')
    expect(config.dbPath).toBe('/tmp/custom.db')
    expect(config.tokensPath).toBe('/tmp/custom-tokens.json')
  })

  it('uses a build-scoped worker data dir during next build', async () => {
    const config = await loadConfigWithEnv({
      NEXT_PHASE: 'phase-production-build',
      MISSION_CONTROL_DATA_DIR: '/tmp/runtime-data',
      MISSION_CONTROL_BUILD_DATA_DIR: path.join(scratch, 'build-scratch'),
      MISSION_CONTROL_BUILD_DB_PATH: undefined,
      MISSION_CONTROL_BUILD_TOKENS_PATH: undefined,
      MISSION_CONTROL_DB_PATH: undefined,
      MISSION_CONTROL_TOKENS_PATH: undefined,
    })

    expect(path.dirname(config.dataDir)).toBe(path.join(scratch, 'build-scratch'))
    expect(path.basename(config.dataDir)).toMatch(/^worker-[^/]+$/)
    expect(config.dbPath).toBe(path.join(config.dataDir, 'mission-control.db'))
    expect(config.tokensPath).toBe(path.join(config.dataDir, 'mission-control-tokens.json'))
  })

  it('allocates a distinct private scratch directory for each build worker', async () => {
    const env = {
      NEXT_PHASE: 'phase-production-build',
      MISSION_CONTROL_BUILD_DATA_DIR: path.join(scratch, 'build-scratch'),
      MISSION_CONTROL_BUILD_DB_PATH: undefined,
      MISSION_CONTROL_BUILD_TOKENS_PATH: undefined,
    }

    const first = await loadConfigWithEnv(env)
    const second = await loadConfigWithEnv(env)

    expect(first.dataDir).not.toBe(second.dataDir)
  })

  it('prefers build-specific db and token overrides during next build', async () => {
    const config = await loadConfigWithEnv({
      NEXT_PHASE: 'phase-production-build',
      MISSION_CONTROL_DATA_DIR: '/tmp/runtime-data',
      MISSION_CONTROL_BUILD_DATA_DIR: undefined,
      MISSION_CONTROL_DB_PATH: '/tmp/runtime.db',
      MISSION_CONTROL_TOKENS_PATH: '/tmp/runtime-tokens.json',
      MISSION_CONTROL_BUILD_DB_PATH: '/tmp/build.db',
      MISSION_CONTROL_BUILD_TOKENS_PATH: '/tmp/build-tokens.json',
    })

    const expectedBuildRoot = path.join(os.tmpdir(), 'mission-control-build')
    expect(config.dataDir).toMatch(new RegExp(`^${expectedBuildRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/worker-[^/]+$`))
    expect(config.dbPath).toBe('/tmp/build.db')
    expect(config.tokensPath).toBe('/tmp/build-tokens.json')
  })
})
