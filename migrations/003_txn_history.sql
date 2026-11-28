-- History table for manual transaction changes.
--
-- Apply with:  npm run db:migrate:history        (remote)
--              npm run db:migrate:history:local  (local wrangler dev)
--
-- Idempotent (CREATE ... IF NOT EXISTS only), so re-running is harmless.
-- schema.sql carries the same definition for fresh installs.

-- Audit trail for manual changes to transactions: adds, amount corrections,
-- envelope moves and deletions made through the bot. Bank-captured inserts are
-- not logged here; their record is the transaction row itself.
--
-- No foreign key to transactions: a history row must outlive the charge it
-- describes, so merchant and occurred_at are snapshotted. Categories are
-- recorded by name (NULL = main budget) so a deleted envelope stays legible.
CREATE TABLE IF NOT EXISTS txn_history (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  txn_id       INTEGER NOT NULL,
  action       TEXT    NOT NULL,           -- 'add' | 'set_amount' | 'set_category' | 'delete'
  merchant     TEXT,
  occurred_at  TEXT,
  old_amount   REAL,                       -- NULL on 'add'
  new_amount   REAL,                       -- NULL on 'delete'
  old_category TEXT,
  new_category TEXT,
  changed_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_hist_txn ON txn_history (txn_id);
CREATE INDEX IF NOT EXISTS idx_hist_changed ON txn_history (changed_at);
