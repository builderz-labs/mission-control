import { createHash } from 'node:crypto'
import { z } from 'zod'

// This bundled list is the trust root. Keep reviewed versions newest first
// for rollback. Remove withdrawn versions to invalidate their grants at use.
export const capabilities = {
  'agent-security': 'security.reports.read',
  payments: 'payments.preview',
} as const

export type ExtensionId = keyof typeof capabilities
export type Capability = typeof capabilities[ExtensionId]
export const extensionId = z.enum(['agent-security', 'payments'])

const manifest = z.object({
  schemaVersion: z.literal(1),
  id: extensionId,
  publisher: z.literal('mission-control'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  capability: z.enum(['security.reports.read', 'payments.preview']),
  adapter: z.object({
    operation: z.enum(['read-local-report', 'preview-offline']),
    role: z.literal('admin'),
    onDisable: z.enum(['revoke', 'retain']),
  }).strict(),
}).strict()

export function pin(input: unknown) {
  const data = manifest.parse(input)
  if (capabilities[data.id] !== data.capability) throw new Error('Invalid adapter permission')
  if (data.adapter.operation !== operations[data.id]) throw new Error('Invalid adapter operation')
  // The entire extension is declarative. Pin the policy and operation in fixed
  // schema order. The host implementation ships with Mission Control itself.
  return { ...data, digest: createHash('sha256').update(JSON.stringify(data)).digest('hex') }
}

const operations = {
  'agent-security': 'read-local-report',
  payments: 'preview-offline',
} as const

export function releases(id: ExtensionId) {
  const base = { schemaVersion: 1, id, publisher: 'mission-control', capability: capabilities[id] }
  const adapter = { operation: operations[id], role: 'admin' }
  return [
    pin({ ...base, version: '1.1.0', adapter: { ...adapter, onDisable: 'retain' } }),
    pin({ ...base, version: '1.0.0', adapter: { ...adapter, onDisable: 'revoke' } }),
  ]
}
