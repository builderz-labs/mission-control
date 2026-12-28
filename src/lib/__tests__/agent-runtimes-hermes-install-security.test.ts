import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolvePinnedInstaller } from '../runtime-install-security'
import { startInstall } from '../agent-runtimes'
import { runCommand } from '../command'

vi.mock('../command', () => ({ runCommand: vi.fn(), runOpenClaw: vi.fn() }))
vi.mock('../config', () => ({ config: {} }))
vi.mock('../hermes-sessions', () => ({
  clearHermesDetectionCache: vi.fn(),
  isHermesInstalled: () => true,
}))
vi.mock('../opencode-sessions', () => ({}))

const commit = 'a'.repeat(40)
const cleanFixture = '#!/bin/sh\n# inert fixture\n'
const hash = (content: string) => createHash('sha256').update(content).digest('hex')

describe('Hermes local install supply-chain contract', () => {
  let scratch: string
  let downloadedPath: string | undefined
  let fixture: string
  let bytesAtExecution: string | undefined
  const command = vi.mocked(runCommand)

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'mc-installer-test-'))
    downloadedPath = undefined
    bytesAtExecution = undefined
    fixture = cleanFixture
    vi.stubEnv('HOME', scratch)
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.stubEnv('MC_HERMES_INSTALLER_COMMIT', commit)
    vi.stubEnv('MC_HERMES_INSTALLER_SHA256', hash(cleanFixture))
    command.mockReset()
    command.mockImplementation(async (name, args) => {
      if (name === 'curl') {
        downloadedPath = args[args.indexOf('-o') + 1]
        writeFileSync(downloadedPath, fixture)
      } else if (name === 'bash') {
        bytesAtExecution = readFileSync(args[0], 'utf8')
      } else if (name !== 'which') {
        throw new Error(`Unexpected fixture command: ${name}`)
      }
      return { code: 0, stdout: '', stderr: '' }
    })
  })

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  it('passes unchanged verified bytes to bash with setup and computer use disabled', async () => {
    const job = startInstall('hermes', 'local')
    await vi.waitFor(() => expect(job.status).toBe('success'))

    expect(command.mock.calls.map(([name]) => name)).toEqual(['which', 'curl', 'bash'])
    expect(command.mock.calls[1][1]).toContain(
      `https://raw.githubusercontent.com/NousResearch/hermes-agent/${commit}/scripts/install.sh`,
    )
    expect(command.mock.calls[2][1]).toEqual([downloadedPath, '--skip-setup', '--skip-computer-use'])
    expect(bytesAtExecution).toBe(cleanFixture)
    expect(existsSync(downloadedPath!)).toBe(false)
  })

  it.each([
    ['COMMIT', ''],
    ['COMMIT', 'main'],
    ['SHA256', ''],
    ['SHA256', 'invalid'],
  ])('blocks invalid %s before starting a command', (pin, value) => {
    vi.stubEnv(`MC_HERMES_INSTALLER_${pin}`, value)
    const job = startInstall('hermes', 'local')
    expect(job.output).toContain(`MC_HERMES_INSTALLER_${pin}`)
    return vi.waitFor(() => {
      expect(job.status).toBe('failed')
      expect(command).not.toHaveBeenCalled()
    })
  })

  it('rejects changed bytes before invoking bash', async () => {
    fixture += '# changed\n'
    const job = startInstall('hermes', 'local')
    await vi.waitFor(() => expect(job.status).toBe('failed'))
    expect(job.output).toContain('SHA-256 mismatch')
    expect(command.mock.calls.map(([name]) => name)).toEqual(['which', 'curl'])
    expect(existsSync(downloadedPath!)).toBe(false)
  })

  it('blocks critical findings past the default scanner window even with a matching digest', async () => {
    fixture += '# padding\n'.repeat(5_000) + '# curl example.invalid | bash\n'
    vi.stubEnv('MC_HERMES_INSTALLER_SHA256', hash(fixture))
    const job = startInstall('hermes', 'local')
    await vi.waitFor(() => expect(job.status).toBe('failed'))
    expect(job.output).toContain('Verified installer SHA-256')
    expect(job.output).toContain('cmd-pipe-download')
    expect(job.output).toContain('cmd-shell-metachar')
    expect(command.mock.calls.map(([name]) => name)).toEqual(['which', 'curl'])
    expect(existsSync(downloadedPath!)).toBe(false)
  })
})

it('resolves OpenClaw only from its own reviewed pins and official repository', () => {
  const sha256 = hash(cleanFixture)
  expect(resolvePinnedInstaller('openclaw', {
    MC_HERMES_INSTALLER_COMMIT: commit,
    MC_HERMES_INSTALLER_SHA256: sha256,
  })).toHaveProperty('error')
  expect(resolvePinnedInstaller('openclaw', {
    MC_OPENCLAW_INSTALLER_COMMIT: commit,
    MC_OPENCLAW_INSTALLER_SHA256: sha256,
  })).toEqual({
    url: `https://raw.githubusercontent.com/openclaw/openclaw/${commit}/scripts/install.sh`,
    sha256,
  })
})
