import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'

type DB = Database.Database
type Scope = { workspaceId: number; actorId: number }

// Decoded x402 v2 PAYMENT-REQUIRED fixture. Deliberately invalid account
// placeholders and a reserved origin keep this outside any real transport.
export const terms = {
  scheme: 'exact',
  network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  asset: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  amount: '250000',
  payTo: 'synthetic-seller',
  maxTimeoutSeconds: 300,
  extra: { feePayer: 'synthetic-sponsor' },
} as const

export function sellerOffer(scope: Scope, request: string) {
  return {
    ...scope,
    request: z.string().uuid().parse(request),
    expires: Date.now() + terms.maxTimeoutSeconds * 1000,
    method: 'GET',
    required: {
      x402Version: 2,
      resource: { url: 'https://seller.invalid/sample', description: 'Sample report', mimeType: 'text/plain' },
      accepts: [terms],
    },
  }
}

type Offer = ReturnType<typeof sellerOffer>
function digest(offer: Offer) {
  return createHash('sha256').update(JSON.stringify(offer)).digest('hex')
}

// No transaction bytes, private material or pluggable external callbacks.
function syntheticSigner(offer: Offer) {
  return { accepted: offer.required.accepts[0], proof: digest(offer) }
}

function syntheticFacilitator(db: DB, binding: string, payload: ReturnType<typeof syntheticSigner>) {
  if (payload.proof !== binding || JSON.stringify(payload.accepted) !== JSON.stringify(terms)) {
    throw new Error('Unverified preview')
  }
  db.prepare(`INSERT INTO payment_preview_evidence VALUES (?, ?, 'finalized', 1)`)
    .run(binding, 'preview-' + binding)
}

export function previewHistory(db: DB, { workspaceId, actorId }: Scope) {
  return db.prepare(`
    SELECT r.request, r.binding, r.amount, r.approved_at, s.reference, s.confirmed_at,
           s.reconciled_by, f.delivered_at
    FROM payment_reservations r
    LEFT JOIN payment_settlement_receipts s USING(binding)
    LEFT JOIN payment_fulfillment_receipts f USING(binding)
    WHERE r.workspace = ? AND r.actor = ? ORDER BY r.approved_at DESC
  `).all(workspaceId, actorId) as Array<{
    request: string; binding: string; amount: number; approved_at: number
    reference: string | null; confirmed_at: number | null
    reconciled_by: number | null; delivered_at: number | null
  }>
}

function confirm(db: DB, binding: string, reviewer: number | null) {
  const result = db.prepare(`
    INSERT INTO payment_settlement_receipts
    SELECT binding, reference, ?, ? FROM payment_preview_evidence
    WHERE binding = ? AND reference = ? AND commitment = 'finalized' AND succeeded = 1
    ON CONFLICT(binding) DO NOTHING
  `).run(Date.now(), reviewer, binding, 'preview-' + binding)
  return result.changes === 1
}

export function approvePreview(db: DB, scope: Scope, offer: Offer, simulateLostResponse = false) {
  if (db.inTransaction) throw new Error('Reservation requires a durable commit')
  const expected = sellerOffer(scope, offer.request)
  const binding = digest(offer)
  if (digest({ ...expected, expires: offer.expires }) !== binding ||
      !Number.isSafeInteger(offer.expires) || offer.expires > expected.expires) {
    throw new Error('Offer changed')
  }

  // Commit before the first adapter call. No retry path can acquire this
  // request again, even if the process exits before recording evidence.
  const claim = db.transaction(() => {
    const prior = db.prepare('SELECT binding FROM payment_reservations WHERE workspace=? AND request=?')
      .get(scope.workspaceId, offer.request) as { binding: string } | undefined
    if (prior) return prior.binding === binding ? 'duplicate' : 'conflict'
    const now = Date.now()
    if (now >= offer.expires) return 'expired'
    const amount = Number(terms.amount)
    const result = db.prepare(`
      INSERT INTO payment_reservations
      SELECT ?, ?, ?, ?, ?, ? WHERE ? BETWEEN 1 AND 250000 AND
        (SELECT COALESCE(SUM(amount), 0) FROM payment_reservations WHERE workspace=?) + ? <= 1000000
    `).run(scope.workspaceId, offer.request, scope.actorId, binding, amount, now,
      amount, scope.workspaceId, amount)
    return result.changes ? 'reserved' : 'limit'
  }).immediate()
  if (claim !== 'reserved') return claim
  try {
    syntheticFacilitator(db, binding, syntheticSigner(offer))
    if (!simulateLostResponse && confirm(db, binding, null)) return 'confirmed'
  } catch {
    // A missing acknowledgement is never permission to submit again.
  }
  return 'uncertain'
}

export function reviewPreview(db: DB, scope: Scope, binding: string, action: 'reconcile' | 'fulfill') {
  return db.transaction(() => {
    const owned = db.prepare('SELECT 1 FROM payment_reservations WHERE workspace=? AND actor=? AND binding=?')
      .get(scope.workspaceId, scope.actorId, binding)
    if (!owned) return 'unavailable'
    if (action === 'reconcile') return confirm(db, binding, scope.actorId) ? 'confirmed' : 'unchanged'
    if (action !== 'fulfill') return 'unavailable'
    // Delivery only records access to the static sample. No task or execution grant.
    const result = db.prepare(`
      INSERT INTO payment_fulfillment_receipts
      SELECT binding, ?, ? FROM payment_settlement_receipts WHERE binding=?
      ON CONFLICT(binding) DO NOTHING
    `).run(Date.now(), scope.actorId, binding)
    return result.changes ? 'delivered' : 'unchanged'
  }).immediate()
}
