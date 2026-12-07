// QR pairing: a phone signs in by scanning a code shown by a desktop that is
// already signed in, instead of typing the server URL and an email address.
//
// A pair request is a login_requests row with code = 'pair' (accounts.sql):
//   1. POST /v1/pair (the signed-in desktop) makes the row and gets a poll
//      secret. The QR carries the request ID and that secret; nothing
//      long-lived, and only their SHA-256 hashes reach D1.
//   2. POST /auth/pair/claim (the phone, no auth) names the device it becomes
//      and sends a nonce it picked; both sides derive the check code from that
//      nonce and the poll secret, so the code cannot be read off the QR.
//   3. The desktop sees who is claiming and approves or denies.
//   4. The phone polls the existing POST /auth/poll and gets its token once.
// A pair row lives 2 minutes. Every transition is one conditional UPDATE, so
// of two racing requests exactly one changes the row.
import type { Context, Hono } from "hono";
import { randomToken, sha256, type Env } from "./auth";

const PAIR_MS = 120_000;
const PAIR_PER_HOUR = 10;
const DEVICE = /^[A-Za-z0-9._ -]{1,64}$/;
const ID = /^[a-f0-9-]{8,64}$/;
const NONCE = /^[a-f0-9]{64}$/;

type PairRow = { email: string; device: string; expires_ms: number; approved_ms: number | null; nonce: string | null };

// The QR payload carries only these, so an unclaimed row is nothing anyone
// could use; the poll secret is the phone's half of the handshake.
const statusOf = (r: PairRow, at: number) =>
  r.approved_ms ? "approved" : r.expires_ms <= at ? "expired" : r.device ? "claimed" : "pending";

const LEGACY = "the shared SYNC_TOKEN cannot pair a device";

export function mountPair(app: Hono<Env>) {
  const find = (c: Context<Env>, id: string) =>
    c.env.DB.prepare(
      `SELECT r.email, r.device, r.expires_ms, r.approved_ms, n.nonce
       FROM login_requests r LEFT JOIN pair_nonces n ON n.request_id = r.id
       WHERE r.id = ? AND r.code = 'pair'`,
    ).bind(id).first<PairRow>();

  // Only the user who made the request reads it or decides on it.
  const mine = async (c: Context<Env>, id: string): Promise<PairRow | null> => {
    if (!ID.test(id)) return null;
    const r = await find(c, id);
    return r && r.email === c.get("auth").email ? r : null;
  };

  app.post("/v1/pair", async (c) => {
    const a = c.get("auth");
    if (a.legacy) return c.json({ error: LEGACY }, 400);
    const at = Date.now();
    const recent = await c.env.DB.prepare(
      "SELECT count(*) AS n FROM login_requests WHERE email = ? AND code = 'pair' AND created_ms > ?",
    ).bind(a.email, at - 3600_000).first<{ n: number }>();
    if ((recent?.n ?? 0) >= PAIR_PER_HOUR) return c.json({ error: "too many pairing requests; wait an hour" }, 429);
    const id = crypto.randomUUID();
    const poll = randomToken();
    const expires = at + PAIR_MS;
    // link_hash is unused by the pair flow but the column is NOT NULL UNIQUE,
    // so it gets a random hash that matches no link.
    await c.env.DB.prepare(
      `INSERT INTO login_requests (id, email, link_hash, poll_hash, code, device, ip, created_ms, expires_ms)
       VALUES (?, ?, ?, ?, 'pair', '', ?, ?, ?)`,
    ).bind(id, a.email, await sha256(randomToken()), await sha256(poll), c.req.header("cf-connecting-ip") ?? "", at, expires).run();
    return c.json({ request_id: id, poll_token: poll, expires_ms: expires });
  });

  // The phone picks the nonce and sends it with the claim: the check code the
  // owner compares is derived from it and the poll secret, so a code taken
  // from the QR alone tells nothing about which phone is claiming.
  app.post("/auth/pair/claim", async (c) => {
    const { request_id, poll_token, device, nonce } =
      await c.req.json<{ request_id?: string; poll_token?: string; device?: string; nonce?: string }>().catch(() => ({} as never));
    const name = (device ?? "").trim();
    if (!request_id || !poll_token || !DEVICE.test(name)) return c.json({ error: "invalid request or device name" }, 400);
    if (!nonce || !NONCE.test(nonce)) return c.json({ error: "invalid nonce" }, 400);
    const at = Date.now();
    const pollHash = await sha256(poll_token);
    const res = await c.env.DB.prepare(
      "UPDATE login_requests SET device = ? WHERE id = ? AND poll_hash = ? AND code = 'pair' AND device = '' AND expires_ms > ?",
    ).bind(name, request_id, pollHash, at).run();
    // A wrong secret, an expired row and an already claimed one answer the
    // same: a scanner learns nothing about another phone's request. The nonce
    // is stored only for the claim that won, so a second attempt with the
    // same secret cannot swap in a code of its own.
    if (res.meta.changes !== 1) return c.json({ status: "invalid" }, 404);
    await c.env.DB.prepare("INSERT OR REPLACE INTO pair_nonces (request_id, nonce) VALUES (?, ?)")
      .bind(request_id, nonce).run();
    return c.json({ status: "claimed" });
  });

  app.get("/v1/pair/:id", async (c) => {
    const a = c.get("auth");
    if (a.legacy) return c.json({ error: LEGACY }, 400);
    const r = await mine(c, c.req.param("id"));
    if (!r) return c.json({ status: "invalid" }, 404);
    // The nonce is the phone's, so it is only handed back once one claimed.
    const claimed = r.device && r.nonce ? { device: r.device, nonce: r.nonce } : {};
    return c.json({ status: statusOf(r, Date.now()), ...claimed });
  });

  // Approve signs the phone in at its next poll; deny ends the request now.
  // Both need a claimed, unexpired, undecided row; anything else is 409.
  const decide = async (c: Context<Env>, column: "approve" | "deny") => {
    const a = c.get("auth");
    if (a.legacy) return c.json({ error: LEGACY }, 400);
    const id = c.req.param("id");
    const at = Date.now();
    const sql = column === "approve"
      ? "UPDATE login_requests SET approved_user = ?, approved_ms = ? WHERE id = ? AND code = 'pair' AND email = ? AND device != '' AND approved_ms IS NULL AND expires_ms > ?"
      : "UPDATE login_requests SET expires_ms = ? WHERE id = ? AND code = 'pair' AND email = ? AND device != '' AND approved_ms IS NULL AND expires_ms > ?";
    const stmt = c.env.DB.prepare(sql);
    const res = await (column === "approve" ? stmt.bind(a.userId, at, id, a.email, at) : stmt.bind(at, id, a.email, at)).run();
    if (res.meta.changes === 1) return c.json({ status: column === "approve" ? "approved" : "denied" });
    const r = await mine(c, id);
    return r ? c.json({ status: statusOf(r, at) }, 409) : c.json({ status: "invalid" }, 404);
  };

  app.post("/v1/pair/:id/approve", (c) => decide(c, "approve"));
  app.post("/v1/pair/:id/deny", (c) => decide(c, "deny"));
}
