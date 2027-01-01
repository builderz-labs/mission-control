// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { approvePreview, previewHistory, reviewPreview, sellerOffer } from './index'
import { paymentMigration } from './migration'

const scope = { actorId: 7, workspaceId: 2 }
let directory: string
let path: string
let db: Database.Database

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mc-preview-'))
  path = join(directory, 'test.db')
  db = new Database(path)
  paymentMigration.up(db)
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  rmSync(directory, { recursive: true })
})

it('rejects altered terms, resource, scope and expired approvals before reservation', () => {
  vi.useFakeTimers()
  const origin = sellerOffer(scope, randomUUID())
  for (const change of [{ network: 'mainnet' }, { payTo: 'other' }, { amount: '1' },
    { asset: 'SOL' }, { scheme: 'upto' }, { extra: { feePayer: 'other' } }]) {
    const changed = structuredClone(origin)
    Object.assign(changed.required.accepts[0], change)
    expect(() => approvePreview(db, scope, changed)).toThrow('Offer changed')
  }
  expect(() => approvePreview(db, { ...scope, actorId: 9 }, origin)).toThrow('Offer changed')
  const altered = structuredClone(origin)
  altered.required.resource.url += '/different'
  expect(() => approvePreview(db, scope, altered)).toThrow('Offer changed')
  vi.advanceTimersByTime(300000)
  expect(approvePreview(db, scope, origin)).toBe('expired')
  expect(previewHistory(db, scope)).toEqual([])
})

it('retains a lost response across reopen, then reconciles and delivers separately exactly once', () => {
  const offer = sellerOffer(scope, randomUUID())
  expect(approvePreview(db, scope, offer, true)).toBe('uncertain')
  db.close()
  db = new Database(path)
  paymentMigration.up(db)
  db.exec("CREATE TRIGGER no_retry BEFORE INSERT ON payment_preview_evidence BEGIN SELECT RAISE(FAIL,'retry'); END")
  expect(approvePreview(db, scope, offer)).toBe('duplicate')
  expect(approvePreview(db, scope, { ...offer, expires: offer.expires - 1 })).toBe('conflict')
  const [{ binding, reference }] = previewHistory(db, scope)
  expect(reference).toBeNull()
  expect(reviewPreview(db, scope, binding, 'fulfill')).toBe('unchanged')
  for (const other of [{ ...scope, workspaceId: 5 }, { ...scope, actorId: 3 }]) {
    expect(reviewPreview(db, other, binding, 'reconcile')).toBe('unavailable')
    expect(previewHistory(db, other)).toEqual([])
  }
  expect(reviewPreview(db, scope, binding, 'reconcile')).toBe('confirmed')
  expect(reviewPreview(db, scope, binding, 'reconcile')).toBe('unchanged')
  expect(previewHistory(db, scope)).toMatchObject([{ reference: 'preview-' + binding, delivered_at: null }])
  expect(reviewPreview(db, scope, binding, 'fulfill')).toBe('delivered')
  expect(reviewPreview(db, scope, binding, 'fulfill')).toBe('unchanged')
})

it('holds missing, mismatched, unfinalized or failed evidence for manual review', () => {
  expect(approvePreview(db, scope, sellerOffer(scope, randomUUID()), true)).toBe('uncertain')
  const [{ binding }] = previewHistory(db, scope)
  for (const sql of ["UPDATE payment_preview_evidence SET commitment='confirmed'",
    "UPDATE payment_preview_evidence SET commitment='finalized', succeeded=0",
    "UPDATE payment_preview_evidence SET succeeded=1, reference='other'",
    'DELETE FROM payment_preview_evidence']) {
    db.exec(sql)
    expect(reviewPreview(db, scope, binding, 'reconcile')).toBe('unchanged')
  }
  expect(previewHistory(db, scope)[0].confirmed_at).toBeNull()
})

it('counts uncertain reservations against the same hard workspace limit across connections', () => {
  const other = new Database(path)
  try {
    for (let i = 0; i < 5; i++) {
      const actor = { ...scope, actorId: i + 1 }
      expect(approvePreview(i % 2 ? db : other, actor, sellerOffer(actor, randomUUID()), i === 0))
        .toBe(i === 0 ? 'uncertain' : i === 4 ? 'limit' : 'confirmed')
    }
    const separate = { ...scope, workspaceId: 3 }
    expect(approvePreview(db, separate, sellerOffer(separate, randomUUID()))).toBe('confirmed')
  } finally {
    other.close()
  }
})
