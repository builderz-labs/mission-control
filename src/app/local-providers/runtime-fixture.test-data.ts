// Synthetic responses for the component and the shared offline browser checks.
export function runtimeFixture() {
  const providers = [
    ['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['opencode', 'OpenCode'],
    ['hermes', 'Hermes Agent'], ['openclaw', 'OpenClaw'], ['local', 'Local models'],
  ].map(([provider, name]) => ({
    provider, name, checkedAt: Date.now(), supported: !['hermes', 'opencode'].includes(provider),
    installed: provider === 'local' ? null : true,
    authenticated: ['claude', 'codex'].includes(provider) ? true : null,
    reachable: null, authorized: false,
    reason: provider === 'opencode' ? 'OpenCode supports session inspection only.'
      : provider === 'hermes' ? 'Hermes supports profile setup only.' : null,
    models: [provider + '/fixture-model'], efforts: provider === 'codex' ? ['low', 'medium', 'high'] : [],
  }))
  const inventory = providers.map(p => ({ ...p, checkedAt: null, installed: null, authenticated: null }))
  const state = {
    host: 'fixture-host', account: 'fixture-profile', admin: true, checkedAt: Date.now(),
    registrations: [{ provider: 'claude', count: 2 }], held: 1, scanDisabled: false,
    devices: [], snapshot: null, code: null, inventory,
  }
  return { state, providers }
}
