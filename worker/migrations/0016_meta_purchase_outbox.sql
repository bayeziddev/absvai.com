-- Durable, idempotent queue for real website/landing purchases. It is populated atomically
-- with the first New → Confirmed transition; test and manually-entered orders are excluded.
CREATE TABLE meta_purchase_outbox (
  id                 INTEGER PRIMARY KEY,
  order_id           INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  event_id           TEXT NOT NULL UNIQUE,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
  attempts           INTEGER NOT NULL DEFAULT 0,
  next_attempt_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  lease_until        TEXT,
  last_error         TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  sent_at            TEXT
);
CREATE INDEX idx_meta_purchase_pending ON meta_purchase_outbox(status, next_attempt_at, id);
