import type { Migration } from '../migrations'

export const paymentMigration: Migration = {
  id: '066_payment_preview',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS payment_reservations (
        workspace INTEGER NOT NULL,
        request TEXT NOT NULL,
        actor INTEGER NOT NULL,
        binding TEXT NOT NULL UNIQUE,
        amount INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 250000),
        approved_at INTEGER NOT NULL,
        PRIMARY KEY(workspace, request)
      );
      CREATE TABLE IF NOT EXISTS payment_preview_evidence (
        binding TEXT PRIMARY KEY REFERENCES payment_reservations(binding),
        reference TEXT NOT NULL UNIQUE,
        commitment TEXT NOT NULL,
        succeeded INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS payment_settlement_receipts (
        binding TEXT PRIMARY KEY REFERENCES payment_reservations(binding),
        reference TEXT NOT NULL UNIQUE,
        confirmed_at INTEGER NOT NULL,
        reconciled_by INTEGER
      );
      CREATE TABLE IF NOT EXISTS payment_fulfillment_receipts (
        binding TEXT PRIMARY KEY REFERENCES payment_settlement_receipts(binding),
        delivered_at INTEGER NOT NULL,
        actor INTEGER NOT NULL
      );
    `)
  },
}
