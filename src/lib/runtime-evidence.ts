import type { RuntimeStatus } from './agent-runtimes'

export type RuntimeEvidence = {
  installed: boolean | null
  configured: boolean | null
  authenticated: boolean | null
  reachable: boolean | null
  ready: boolean | null
  reason: string
}

export function runtimeEvidence(status: RuntimeStatus): RuntimeEvidence {
  if (status.scanDisabled) return {
    installed: null, configured: null, authenticated: null, reachable: null, ready: null,
    reason: 'Host scanning is disabled.',
  }
  const { installed, id } = status
  const configured = id === 'openclaw' ? status.configured ?? null
    : status.authRequired && status.authenticated ? true : null
  const authenticated = status.loginVerified ?? null
  const reachable = status.reachable ?? null
  return {
    installed, configured, authenticated, reachable,
    ready: !installed || authenticated === false || reachable === false ? false :
      authenticated && reachable && configured ? true : null,
    reason: !installed ? 'Runtime was not detected on the host.'
      : id === 'openclaw' ? 'Gateway configuration and CLI detection are separate. Run Doctor to check connectivity.'
      : id === 'opencode' ? 'Local session history does not verify provider access.'
      : authenticated === true ? 'CLI login confirmed. Provider connectivity has not been tested.'
      : configured ? 'Local configuration detected. Provider access has not been verified.'
      : 'No confirmed login. Check the runtime configuration.',
  }
}
