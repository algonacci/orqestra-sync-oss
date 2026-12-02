-- Mobile relay. Idempotent: run after accounts.sql and schema.sql with
--   npx wrangler d1 execute orqestra-sync --remote --file sql/relay.sql
-- A tool approval waiting on one desktop, which the phone may answer, and a
-- job (message to a chat, new chat) the phone asks one desktop to do.

-- state: open → answered (by the phone; answered_by = mobile:<device_id>)
-- or closed (by the desktop; closed_as = answered_local|expired|cancelled).
CREATE TABLE IF NOT EXISTS relay_approvals (
  ws TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_uid TEXT NOT NULL,
  device TEXT NOT NULL,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'closed')),
  decision TEXT CHECK (decision IN ('allow', 'deny')),
  answered_by TEXT,
  closed_as TEXT,
  PRIMARY KEY (ws, id)
);
CREATE INDEX IF NOT EXISTS relay_approvals_state ON relay_approvals (ws, state, created_ms);

-- state: pending → claimed (by the target device, claimed_by = its device
-- id) → done | failed. chat_uid of a new_chat is filled in by done.
CREATE TABLE IF NOT EXISTS relay_jobs (
  ws TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'new_chat')),
  chat_uid TEXT,
  project_id TEXT,
  runtime TEXT,
  device TEXT NOT NULL,
  text TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'done', 'failed')),
  claimed_by TEXT,
  claimed_ms INTEGER,
  error TEXT,
  PRIMARY KEY (ws, id)
);
CREATE INDEX IF NOT EXISTS relay_jobs_claim ON relay_jobs (ws, device, state, created_ms);
CREATE INDEX IF NOT EXISTS relay_jobs_updated ON relay_jobs (ws, updated_ms);
