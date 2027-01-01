/**
 * MC_DISABLE_RUNTIME_SCAN=1 skips executing local binaries for version and
 * auth probes. Use it for demo instances, screenshots, and CI, or wherever
 * the dashboard should not read tool versions off the host machine.
 */
export function runtimeScanDisabled(): boolean {
  const raw = (process.env.MC_DISABLE_RUNTIME_SCAN || '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}
