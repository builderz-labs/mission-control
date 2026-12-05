import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { resolveHermesProfileDir } from '@/lib/hermes-profile'

describe('resolveHermesProfileDir', () => {
  const home = '/home/mc'
  it('maps ordinary names to a direct child of the profiles root', () => {
    expect(resolveHermesProfileDir(home, 'my-agent')).toBe(path.join(home, '.hermes', 'profiles', 'my-agent'))
    expect(resolveHermesProfileDir(home, 'Agent 7.v2')).toBe(path.join(home, '.hermes', 'profiles', 'Agent 7.v2'))
  })
  it.each(['..', '../x', 'a/../../etc', '/etc/cron.d', 'a/b', 'a\\b', '.', '', 'x\0y'])('rejects %j', (name) => {
    expect(() => resolveHermesProfileDir(home, name)).toThrow()
  })
})
