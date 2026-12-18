import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/config', () => ({ config: { openclawStateDir: '/srv/openclaw' } }))

import { checkAgentConfigWorkspace, checkWorkspaceOverride } from '@/lib/agent-workspace'

describe('checkWorkspaceOverride', () => {
  it('allows empty values for any role', () => {
    expect(checkWorkspaceOverride('operator', undefined)).toBeNull()
    expect(checkWorkspaceOverride('operator', '')).toBeNull()
  })
  it('allows operators to use locations inside the state dir', () => {
    expect(checkWorkspaceOverride('operator', 'workspace-bot')).toBeNull()
    expect(checkWorkspaceOverride('operator', '/srv/openclaw/workspaces/bot')).toBeNull()
  })
  it('rejects operator paths that leave the state dir', () => {
    for (const v of ['/etc', '/root/.ssh', '../outside', 'a/../../outside', '/srv/openclaw-evil/x', '/srv/openclaw/../etc']) {
      expect(checkWorkspaceOverride('operator', v), v).not.toBeNull()
    }
  })
  it('rejects whitespace-padded paths that leave the state dir once trimmed', () => {
    for (const v of [' /etc', '\t/etc', '/etc ', '\n/root/.ssh', '\u00a0/etc', '\ufeff/etc', ' ../outside', ' /srv/victim']) {
      expect(checkWorkspaceOverride('operator', v), JSON.stringify(v)).not.toBeNull()
    }
    expect(checkWorkspaceOverride('operator', '   ')).toBeNull()
    expect(checkWorkspaceOverride('operator', ' workspace-bot ')).toBeNull()
  })
  it('rejects non-strings and NUL bytes', () => {
    expect(checkWorkspaceOverride('operator', { a: 1 })).not.toBeNull()
    expect(checkWorkspaceOverride('admin', 'a\0b')).not.toBeNull()
  })
  it('lets admins point anywhere', () => {
    expect(checkWorkspaceOverride('admin', '/etc')).toBeNull()
  })
  it('checks the workspace key of an agent config object', () => {
    expect(checkAgentConfigWorkspace('operator', { workspace: '/etc' })).not.toBeNull()
    expect(checkAgentConfigWorkspace('operator', { model: 'x' })).toBeNull()
    expect(checkAgentConfigWorkspace('operator', null)).toBeNull()
  })
})
