import { expect, it } from 'vitest'
import { runtimeEvidence } from '../runtime-evidence'
import type { RuntimeStatus } from '../agent-runtimes'

const status: RuntimeStatus = { id: 'codex', name: 'Codex', description: '', authRequired: true, authHint: '', installed: true, authenticated: true, running: false, version: null }
it('keeps scan, configuration, authentication and service checks independent', () => {
  expect(runtimeEvidence(status)).toMatchObject({ installed: true, configured: true, authenticated: null, reachable: null, ready: null })
  expect(runtimeEvidence({ ...status, scanDisabled: true })).toMatchObject({ installed: null, configured: null, ready: null })
  expect(runtimeEvidence({ ...status, installed: false }).ready).toBe(false)
  expect(runtimeEvidence({ ...status, loginVerified: true, reachable: false }).ready).toBe(false)
  expect(runtimeEvidence({ ...status, loginVerified: true, reachable: true }).ready).toBe(true)
  expect(runtimeEvidence({ ...status, id: 'openclaw', configured: true, installed: false })).toMatchObject({ configured: true, installed: false, authenticated: null })
})
