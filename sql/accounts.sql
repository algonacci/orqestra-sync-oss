-- Accounts. Idempotent: run with
--   npx wrangler d1 execute orqestra-sync --remote --file sql/accounts.sql
-- Tokens never enter D1 in the clear: only SHA-256 hashes.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  last_login_ms INTEGER
);

-- One sign-in of one device: the email link approves it, the device polls
-- for its token with a secret only it holds.
CREATE TABLE IF NOT EXISTS login_requests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  link_hash TEXT NOT NULL UNIQUE,
  poll_hash TEXT NOT NULL UNIQUE,
  code TEXT NOT NULL,
  device TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  approved_user TEXT,
  approved_ms INTEGER,
  issued_ms INTEGER
);
CREATE INDEX IF NOT EXISTS login_requests_email ON login_requests (email, created_ms);

-- The phone's half of a pair request: a 32-byte hex nonce it picks when it
-- claims. The check code both sides show is derived from it and the poll
-- secret, so a code read off the QR alone cannot be compared. Kept apart from
-- login_requests, which the email flow uses too.
CREATE TABLE IF NOT EXISTS pair_nonces (
  request_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL
);

-- A signed-in device. Revoking one signs only that device out.
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL,
  revoked_ms INTEGER
);
CREATE INDEX IF NOT EXISTS devices_user ON devices (user_id);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);

-- role: owner (everything, members), admin (everything but owners), member
-- (only the entities granted in entity_access).
CREATE TABLE IF NOT EXISTS members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  entities TEXT NOT NULL DEFAULT '[]',
  invited_by TEXT NOT NULL REFERENCES users(id),
  created_ms INTEGER NOT NULL,
  accepted_ms INTEGER,
  revoked_ms INTEGER
);
CREATE INDEX IF NOT EXISTS invites_email ON invites (email);

CREATE TABLE IF NOT EXISTS entity_access (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id, entity_id)
);
