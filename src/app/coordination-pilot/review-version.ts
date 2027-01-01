import { createHash } from 'node:crypto'
import type { snapshot } from './access'

export function reviewVersion(review: Awaited<ReturnType<typeof snapshot>>['review']) {
  // A heartbeat, a receipt or the passage of time does not change authority.
  // Keep the live session bit: expiration is different from stale telemetry.
  const { version, tenant, workspace, admin, enabled, policy, changes, devices } = review
  return createHash('sha256').update(JSON.stringify({
    version, tenant, workspace, admin, enabled, policy, changes,
    devices: devices.map(({ id, owner, generation, approved, approver, revoked, revoker, mine, active }) =>
      [id, owner, generation, approved, approver, revoked, revoker, mine, active]),
  })).digest('hex')
}
