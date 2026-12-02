-- Index of chats (bodies live in R2) and per-chat leases. Idempotent:
--   npx wrangler d1 execute orqestra-sync --remote --file sql/schema.sql
CREATE TABLE IF NOT EXISTS chats (
  uid TEXT PRIMARY KEY,
  updated_ms INTEGER NOT NULL,
  device TEXT NOT NULL,
  size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chats_updated ON chats (updated_ms);
CREATE TABLE IF NOT EXISTS leases (
  uid TEXT PRIMARY KEY,
  device TEXT NOT NULL,
  expires_ms INTEGER NOT NULL
);
