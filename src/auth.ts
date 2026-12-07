// Accounts: passwordless sign-in by email link, one token per device.
//
// A desktop or phone app has no browser session to put a cookie in, so a
// sign-in is a request the device makes and the email link approves:
//   1. POST /auth/start {email, device} -> the device gets a request ID and a
//      poll secret; the email gets a link.
//   2. The link opens a page that confirms itself with a script-submitted
//      POST, so one click signs in. Mail scanners that only fetch the link
//      run no script and sign no one in; without JavaScript the page shows
//      the button.
//   3. The device polls POST /auth/poll and receives its token once.
// A server with no users yet has no one to email, so the first device claims
// it instead: POST /auth/status says whether that is still possible and
// POST /auth/claim makes that device the owner in one conditional INSERT.
// Only SHA-256 hashes of the link, poll secret and device token reach D1.
// Links live 15 minutes and work once. Mail goes through the Resend HTTP API,
// or into the dev_outbox table when EMAIL_DEV=1.
import type { Context, Hono } from "hono";

export type Bindings = {
  DB: D1Database;
  BLOBS: R2Bucket;
  SYNC_TOKEN?: string; // the old shared token, until every device signed in
  OWNER_EMAIL?: string; // the first owner; creates the first workspace
  SETUP_CODE?: string; // secret a device must send to claim a server with no users yet
  APP_URL?: string; // where email links point, e.g. https://sync.example.com
  RESEND_API_KEY?: string; // secret
  RESEND_API_URL?: string; // optional, defaults to https://api.resend.com
  EMAIL_FROM?: string; // a sender address on a domain verified in Resend
  EMAIL_FROM_NAME?: string; // optional display name, defaults to "Orqestra"
  EMAIL_DEV?: string; // "1": keep mail in dev_outbox instead of sending (wrangler dev only)
};

export type Auth = { userId: string; email: string; deviceId: string; legacy: boolean };
export type Env = {
  Bindings: Bindings;
  Variables: { auth: Auth; webUser: { id: string; email: string }; relay: { ws: string; deviceId: string } };
};

const LINK_MS = 15 * 60 * 1000;
const SEEN_EVERY_MS = 10 * 60 * 1000;
const DEVICE = /^[A-Za-z0-9._ -]{1,64}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// localHost: the request came from the owner's own machine or network, where
// the first device may claim a server that has no SETUP_CODE. A public host
// gets no free claim: whoever finds the URL first would otherwise become the
// owner, so such a deploy must set the code.
export function localHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return false;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  if (h.endsWith(".local") || h.endsWith(".ts.net")) return true;
  const m = IPV4.exec(h);
  if (!m) return false;
  const o = m.slice(1, 5).map(Number);
  if (o.some((n) => n > 255)) return false;
  return (
    o[0] === 10 || // 10/8
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || // 172.16/12
    (o[0] === 192 && o[1] === 168) || // 192.168/16
    (o[0] === 100 && o[1] >= 64 && o[1] <= 127) // 100.64/10, CGNAT and Tailscale
  );
}

// claimable: no code is needed when the request stays on the owner's network.
const claimable = (c: Context<Env>) => !!c.env.SETUP_CODE || localHost(new URL(c.req.url).hostname);

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const sha256 = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
export const normalizeEmail = (v: string) => v.trim().toLowerCase();
export const validEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254;
// One click: the confirm form submits itself. The CSP allows exactly this
// script by hash (printf '%s' 'document.forms[0].submit()' | openssl dgst -sha256 -binary | base64).
export const AUTO_SUBMIT = "<script>document.forms[0].submit()</script>";
export const AUTO_SUBMIT_HASH = "'sha256-ePniVEkSivX/c7XWBGafqh8tSpiRrKiqYeqbG7N1TOE='";
export const esc = (v: string) =>
  v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");

function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// mayJoin: the owner, anyone who is already a member, or has an open invite.
export async function mayJoin(env: Bindings, email: string): Promise<boolean> {
  if (env.OWNER_EMAIL && normalizeEmail(env.OWNER_EMAIL) === email) return true;
  const row = await env.DB.prepare(
    `SELECT 1 FROM users u JOIN members m ON m.user_id = u.id WHERE u.email = ?
     UNION SELECT 1 FROM invites WHERE email = ? AND accepted_ms IS NULL AND revoked_ms IS NULL LIMIT 1`,
  ).bind(email, email).first();
  return !!row;
}

// welcome makes the user, then applies the owner bootstrap and open invites.
// owner forces the bootstrap: the claim route's first device is the owner
// even when OWNER_EMAIL is unset.
export async function welcome(env: Bindings, email: string, now: number, owner = false): Promise<string> {
  let user = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>();
  if (!user) {
    user = { id: crypto.randomUUID() };
    await env.DB.prepare("INSERT INTO users (id, email, created_ms, last_login_ms) VALUES (?, ?, ?, ?)")
      .bind(user.id, email, now, now).run();
  } else {
    await env.DB.prepare("UPDATE users SET last_login_ms = ? WHERE id = ?").bind(now, user.id).run();
  }
  if (owner || (env.OWNER_EMAIL && normalizeEmail(env.OWNER_EMAIL) === email)) {
    const ws = await env.DB.prepare("SELECT id FROM workspaces LIMIT 1").first<{ id: string }>();
    if (!ws) {
      const id = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO workspaces (id, name, created_ms) VALUES (?, 'Default', ?)").bind(id, now),
        env.DB.prepare("INSERT INTO members (workspace_id, user_id, role, created_ms) VALUES (?, ?, 'owner', ?)").bind(id, user.id, now),
      ]);
    }
  }
  const invites = await env.DB.prepare(
    "SELECT id, workspace_id, role, entities FROM invites WHERE email = ? AND accepted_ms IS NULL AND revoked_ms IS NULL",
  ).bind(email).all<{ id: string; workspace_id: string; role: string; entities: string }>();
  for (const inv of invites.results) {
    const stmts = [
      env.DB.prepare("INSERT OR IGNORE INTO members (workspace_id, user_id, role, created_ms) VALUES (?, ?, ?, ?)")
        .bind(inv.workspace_id, user.id, inv.role, now),
      env.DB.prepare("UPDATE invites SET accepted_ms = ? WHERE id = ?").bind(now, inv.id),
    ];
    for (const e of JSON.parse(inv.entities || "[]") as string[]) {
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO entity_access (workspace_id, user_id, entity_id) VALUES (?, ?, ?)")
        .bind(inv.workspace_id, user.id, e));
    }
    await env.DB.batch(stmts);
  }
  return user.id;
}

export const emailConfigured = (env: Bindings) => env.EMAIL_DEV === "1" || !!(env.RESEND_API_KEY && env.EMAIL_FROM);
export const EMAIL_NOT_CONFIGURED =
  "email is not configured on this server: set the RESEND_API_KEY secret and the EMAIL_FROM var, or EMAIL_DEV=1 for local development";

export async function sendMail(env: Bindings, to: string, subject: string, text: string, html: string) {
  if (env.EMAIL_DEV === "1") {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS dev_outbox (email TEXT, body TEXT, at INTEGER)").run();
    await env.DB.prepare("INSERT INTO dev_outbox (email, body, at) VALUES (?, ?, ?)").bind(to, text, Date.now()).run();
    return;
  }
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) throw new Error(EMAIL_NOT_CONFIGURED);
  const base = (env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "");
  const from = `${(env.EMAIL_FROM_NAME || "Orqestra").replace(/[<>"]/g, "")} <${env.EMAIL_FROM}>`;
  const res = await fetch(`${base}/emails`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text, html }),
  });
  if (!res.ok) throw new Error(`Resend returned ${res.status}`);
}

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Orqestra</title><style>
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--text:#1b1b1a;--muted:#6b6b66;--line:#e3e3de;--accent:#4f46e5}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--text:#ededea;--muted:#a3a39d;--line:#33332f;--accent:#8b85ff}}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
main{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px;max-width:440px;width:100%}
h1{font-size:20px;margin:0 0 8px}p{color:var(--muted);margin:8px 0}.code{font:600 26px ui-monospace,monospace;letter-spacing:4px;color:var(--text)}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:10px 18px;font:600 15px system-ui;cursor:pointer;margin-top:12px}
.brand{font:600 11px ui-monospace,monospace;color:var(--accent);letter-spacing:1px}</style></head>
<body><main><div class="brand">ORQESTRA</div>${body}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src ${AUTO_SUBMIT_HASH}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` } });
}

// authenticate resolves the bearer token to a device of a user, or the old
// shared token (legacy: the owner's devices before they signed in).
export async function authenticate(c: Context<Env>): Promise<Auth | null> {
  const got = (c.req.header("authorization") ?? "").replace(/^Bearer /, "");
  if (!got) return null;
  if (c.env.SYNC_TOKEN && equal(got, c.env.SYNC_TOKEN)) return { userId: "", email: "", deviceId: "", legacy: true };
  const row = await c.env.DB.prepare(
    `SELECT d.id, d.user_id, d.last_seen_ms, u.email FROM devices d JOIN users u ON u.id = d.user_id
     WHERE d.token_hash = ? AND d.revoked_ms IS NULL`,
  ).bind(await sha256(got)).first<{ id: string; user_id: string; last_seen_ms: number; email: string }>();
  if (!row) return null;
  const now = Date.now();
  if (now - row.last_seen_ms > SEEN_EVERY_MS) {
    c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE devices SET last_seen_ms = ? WHERE id = ?").bind(now, row.id).run());
  }
  return { userId: row.user_id, email: row.email, deviceId: row.id, legacy: false };
}

export function mountAuth(app: Hono<Env>) {
  // GET /auth/status (no auth): does this server have an owner yet, and does
  // claiming it need the setup code? A desktop that has only the server URL
  // asks this first, then either claims or falls back to the email sign-in.
  // A public host without SETUP_CODE says yes while it is unclaimed: its claim
  // is refused until the owner sets one, and the desktop may as well ask.
  app.get("/auth/status", async (c) => {
    const row = await c.env.DB.prepare("SELECT 1 FROM users LIMIT 1").first();
    return c.json({ claimed: !!row, setup_code_required: !row && (!!c.env.SETUP_CODE || !claimable(c)) });
  });

  // POST /auth/claim (no auth): the first device to reach a brand-new server
  // becomes its owner, with no email to type. That is safe only while the
  // server has no user at all, so the whole claim is one conditional INSERT:
  // of two racing claims exactly one inserts a row and the other gets 409.
  // Off the owner's own network it needs SETUP_CODE, or anyone who finds the
  // URL would take the server.
  app.post("/auth/claim", async (c) => {
    const body = await c.req.json<{ device?: string; setup_code?: string }>().catch(() => ({} as { device?: string; setup_code?: string }));
    const device = (body.device ?? "").trim();
    if (!DEVICE.test(device)) return c.json({ error: "invalid device name" }, 400);
    if (!c.env.SETUP_CODE && !localHost(new URL(c.req.url).hostname)) {
      return c.json({ error: "set SETUP_CODE to claim this server" }, 403);
    }
    if (c.env.SETUP_CODE && !equal(String(body.setup_code ?? ""), c.env.SETUP_CODE)) {
      return c.json({ error: "wrong setup code" }, 403);
    }
    const now = Date.now();
    const email = c.env.OWNER_EMAIL ? normalizeEmail(c.env.OWNER_EMAIL) : "owner@local";
    const userId = crypto.randomUUID();
    const ins = await c.env.DB.prepare(
      "INSERT INTO users (id, email, created_ms, last_login_ms) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)",
    ).bind(userId, email, now, now).run();
    if (ins.meta.changes !== 1) return c.json({ error: "already claimed" }, 409);
    await welcome(c.env, email, now, true); // the workspace, exactly as the first sign-in makes it
    const token = randomToken();
    const deviceId = crypto.randomUUID();
    await c.env.DB.prepare(
      "INSERT INTO devices (id, user_id, name, token_hash, created_ms, last_seen_ms) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(deviceId, userId, device, await sha256(token), now, now).run();
    return c.json({ status: "ok", token, device_id: deviceId, ...(await me(c.env, userId)) });
  });

  app.post("/auth/start", async (c) => {
    const body = await c.req.json<{ email?: string; device?: string }>().catch(() => ({} as { email?: string; device?: string }));
    const raw = body.email ?? "";
    const device = (body.device ?? "").trim();
    const email = normalizeEmail(raw);
    // Refuse loudly: otherwise unknown and known addresses alike would get a
    // request ID and no mail would ever arrive.
    if (!emailConfigured(c.env)) return c.json({ error: EMAIL_NOT_CONFIGURED }, 503);
    if (!validEmail(email) || !DEVICE.test(device)) return c.json({ error: "invalid email or device name" }, 400);
    const now = Date.now();
    const recent = await c.env.DB.prepare(
      "SELECT count(*) AS n, max(created_ms) AS last FROM login_requests WHERE email = ? AND created_ms > ?",
    ).bind(email, now - 3600_000).first<{ n: number; last: number | null }>();
    if ((recent?.n ?? 0) >= 6 || (recent?.last && now - recent.last < 30_000)) {
      return c.json({ error: "too many requests; wait a moment and try again" }, 429);
    }
    const id = crypto.randomUUID();
    const link = randomToken();
    const poll = randomToken();
    await c.env.DB.prepare(
      `INSERT INTO login_requests (id, email, link_hash, poll_hash, code, device, ip, created_ms, expires_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, email, await sha256(link), await sha256(poll), "", device, c.req.header("cf-connecting-ip") ?? "", now, now + LINK_MS).run();
    // Unknown addresses get the same answer and no email: nothing to learn
    // about who has an account.
    if (await mayJoin(c.env, email)) {
      const base = (c.env.APP_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
      const url = `${base}/auth/verify?t=${link}`;
      const text = `Sign in to Orqestra on ${device}:\n\n${url}\n\nThe link is valid for 15 minutes and works once. Ignore this email if you are not signing in.`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto;padding:28px;color:#1b1b1a">
<p style="color:#4f46e5;font-weight:700;letter-spacing:1px">ORQESTRA</p><h2>Sign in on ${esc(device)}</h2>
<p style="margin:24px 0"><a href="${esc(url)}" style="background:#4f46e5;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">Sign in to Orqestra</a></p>
<p style="font-size:12px;color:#6b6b66">The link is valid for 15 minutes and works once. Ignore this email if you are not signing in.</p></div>`;
      try {
        await sendMail(c.env, email, `Sign in to Orqestra on ${device}`, text, html);
      } catch (e) {
        console.error("mail", String(e));
        return c.json({ error: "the email could not be sent; try again later" }, 502);
      }
    }
    return c.json({ request_id: id, poll_token: poll, expires_ms: now + LINK_MS });
  });

  const pending = async (env: Bindings, link: string) =>
    env.DB.prepare(
      "SELECT id, email, device, expires_ms, approved_ms FROM login_requests WHERE link_hash = ?",
    ).bind(await sha256(link)).first<{ id: string; email: string; device: string; expires_ms: number; approved_ms: number | null }>();

  app.get("/auth/verify", async (c) => {
    const t = c.req.query("t") ?? "";
    const r = /^[a-f0-9]{64}$/.test(t) ? await pending(c.env, t) : null;
    if (!r || r.expires_ms < Date.now()) return page("Link expired", "<h1>This link is no longer valid</h1><p>Request a new link from the Orqestra app.</p>", 410);
    if (r.approved_ms) return page("Signed in", `<h1>Signed in</h1><p>Orqestra on <b>${esc(r.device)}</b> is ready. You can close this tab.</p>`);
    return page("Sign in", `<h1>Signing in ${esc(r.device)}…</h1><p>${esc(r.email)}</p>
<form method="post" action="/auth/verify"><input type="hidden" name="t" value="${esc(t)}"><button type="submit">Sign in on ${esc(r.device)}</button></form>${AUTO_SUBMIT}`);
  });

  app.post("/auth/verify", async (c) => {
    const form = await c.req.parseBody();
    const t = String(form.t ?? "");
    const r = /^[a-f0-9]{64}$/.test(t) ? await pending(c.env, t) : null;
    const now = Date.now();
    if (!r || r.expires_ms < now) return page("Link expired", "<h1>This link is no longer valid</h1><p>Request a new link from the Orqestra app.</p>", 410);
    if (!r.approved_ms) {
      if (!(await mayJoin(c.env, r.email))) return page("No access", "<h1>No access yet</h1><p>Ask the workspace owner for an invite.</p>", 403);
      const userId = await welcome(c.env, r.email, now);
      await c.env.DB.prepare("UPDATE login_requests SET approved_user = ?, approved_ms = ? WHERE id = ? AND approved_ms IS NULL")
        .bind(userId, now, r.id).run();
    }
    return page("Signed in", `<h1>Signed in</h1><p>Orqestra on <b>${esc(r.device)}</b> will be signed in within a few seconds. You can close this tab.</p>`);
  });

  // The device's token is issued once, to the holder of the poll secret.
  app.post("/auth/poll", async (c) => {
    const { request_id, poll_token } = await c.req.json<{ request_id?: string; poll_token?: string }>().catch(() => ({} as never));
    if (!request_id || !poll_token) return c.json({ error: "bad request" }, 400);
    const r = await c.env.DB.prepare(
      "SELECT id, device, expires_ms, approved_user, issued_ms FROM login_requests WHERE id = ? AND poll_hash = ?",
    ).bind(request_id, await sha256(poll_token)).first<{ id: string; device: string; expires_ms: number; approved_user: string | null; issued_ms: number | null }>();
    const now = Date.now();
    if (!r || r.issued_ms) return c.json({ status: "invalid" }, 404);
    if (!r.approved_user) return c.json({ status: r.expires_ms < now ? "expired" : "pending" });
    const token = randomToken();
    const deviceId = crypto.randomUUID();
    const claimed = await c.env.DB.prepare("UPDATE login_requests SET issued_ms = ? WHERE id = ? AND issued_ms IS NULL").bind(now, r.id).run();
    if (claimed.meta.changes !== 1) return c.json({ status: "invalid" }, 404);
    await c.env.DB.prepare(
      "INSERT INTO devices (id, user_id, name, token_hash, created_ms, last_seen_ms) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(deviceId, r.approved_user, r.device, await sha256(token), now, now).run();
    return c.json({ status: "ok", token, device_id: deviceId, ...(await me(c.env, r.approved_user)) });
  });

  app.get("/v1/me", async (c) => {
    const a = c.get("auth");
    if (a.legacy) return c.json({ legacy: true });
    return c.json({ device_id: a.deviceId, ...(await me(c.env, a.userId)) });
  });

  app.post("/v1/logout", async (c) => {
    const a = c.get("auth");
    if (a.legacy) return c.json({ error: "the shared SYNC_TOKEN cannot sign out" }, 400);
    await c.env.DB.prepare("UPDATE devices SET revoked_ms = ? WHERE id = ?").bind(Date.now(), a.deviceId).run();
    return c.json({ ok: true });
  });

  // A user signs out one of their own devices (a lost laptop).
  app.post("/v1/devices/:id/revoke", async (c) => {
    const a = c.get("auth");
    const res = await c.env.DB.prepare("UPDATE devices SET revoked_ms = ? WHERE id = ? AND user_id = ? AND revoked_ms IS NULL")
      .bind(Date.now(), c.req.param("id"), a.userId).run();
    return res.meta.changes ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
  });

  // Owners and admins invite by email; the invite applies at first sign-in.
  app.post("/v1/workspaces/:ws/invites", async (c) => {
    const a = c.get("auth");
    const ws = c.req.param("ws");
    const role = await roleIn(c.env, ws, a.userId);
    if (role !== "owner" && role !== "admin") return c.json({ error: "forbidden" }, 403);
    const body = await c.req.json<{ email?: string; role?: string; entities?: string[] }>().catch(() => ({} as never));
    const email = normalizeEmail(body.email ?? "");
    const r = body.role === "admin" ? "admin" : "member";
    if (!validEmail(email)) return c.json({ error: "invalid email" }, 400);
    if (r === "admin" && role !== "owner") return c.json({ error: "only an owner can invite admins" }, 403);
    const entities = (body.entities ?? []).filter((e) => typeof e === "string" && e.length <= 64);
    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      "INSERT INTO invites (id, workspace_id, email, role, entities, invited_by, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, ws, email, r, JSON.stringify(entities), a.userId, Date.now()).run();
    return c.json({ ok: true, id });
  });

  app.get("/v1/workspaces/:ws/members", async (c) => {
    const a = c.get("auth");
    const ws = c.req.param("ws");
    if (!(await roleIn(c.env, ws, a.userId))) return c.json({ error: "forbidden" }, 403);
    const [members, invites, access] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT u.id, u.email, u.name, m.role, u.last_login_ms FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_ms").bind(ws),
      c.env.DB.prepare("SELECT id, email, role, entities, created_ms FROM invites WHERE workspace_id = ? AND accepted_ms IS NULL AND revoked_ms IS NULL").bind(ws),
      c.env.DB.prepare("SELECT user_id, entity_id FROM entity_access WHERE workspace_id = ?").bind(ws),
    ]);
    return c.json({ members: members.results, invites: invites.results, access: access.results });
  });
}

export async function roleIn(env: Bindings, ws: string, userId: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT role FROM members WHERE workspace_id = ? AND user_id = ?").bind(ws, userId).first<{ role: string }>();
  return r?.role ?? null;
}

async function me(env: Bindings, userId: string) {
  const [user, ws, devices] = await env.DB.batch([
    env.DB.prepare("SELECT id, email, name FROM users WHERE id = ?").bind(userId),
    env.DB.prepare("SELECT w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?").bind(userId),
    env.DB.prepare("SELECT id, name, created_ms, last_seen_ms FROM devices WHERE user_id = ? AND revoked_ms IS NULL ORDER BY created_ms").bind(userId),
  ]);
  return { user: user.results[0], workspaces: ws.results, devices: devices.results };
}

export function mountDev(app: Hono<Env>) {
  // wrangler dev only (EMAIL_DEV=1 in .dev.vars): the last mail to an address.
  app.get("/dev/outbox", async (c) => {
    if (c.env.EMAIL_DEV !== "1") return c.notFound();
    const r = await c.env.DB.prepare("SELECT body FROM dev_outbox WHERE email = ? ORDER BY at DESC LIMIT 1")
      .bind(normalizeEmail(c.req.query("email") ?? "")).first<{ body: string }>().catch(() => null);
    return r ? c.text(r.body) : c.notFound();
  });
}
