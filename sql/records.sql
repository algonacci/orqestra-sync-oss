-- Data that follows the account. Idempotent: run after accounts.sql with
--   npx wrangler d1 execute orqestra-sync --remote --file sql/records.sql
-- One row per synced item of a workspace: an entity, domain, project, the
-- context of a session, a run, an event, an inbox item. body is the item as
-- JSON; rev is a server-wide counter devices pull from ("changes since rev").
-- Last writer wins by updated_ms (the device's change time).
CREATE TABLE IF NOT EXISTS records (
  ws TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  device TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  PRIMARY KEY (ws, kind, id)
);
CREATE INDEX IF NOT EXISTS records_rev ON records (ws, rev);
