import type { Context, Hono, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { AUTO_SUBMIT, AUTO_SUBMIT_HASH, EMAIL_NOT_CONFIGURED, emailConfigured, esc, mayJoin, normalizeEmail, randomToken, roleIn, sendMail, sha256, validEmail, welcome, type Env } from "./auth";

const LOGIN_MS = 15 * 60_000;
const SESSION_MS = 7 * 24 * 3600_000;
const COOKIE = "orqestra_web";
const safe = (s: string) => esc(s);
const layout = (title: string, body: string, email = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(title)} · Orqestra</title><style>
:root{color-scheme:light dark;--bg:#f2f2ef;--card:#fff;--text:#17181a;--muted:#5f6670;--line:#e2e2dd;--accent:#a8681a} @media(prefers-color-scheme:dark){:root{--bg:#131417;--card:#1a1c20;--text:#ecedef;--muted:#9097a1;--line:#26292e;--accent:#e3a44a}}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,sans-serif}header{padding:16px max(24px,calc((100% - 860px)/2));border-bottom:1px solid var(--line);display:flex;gap:20px;align-items:center}main{max-width:860px;margin:40px auto;padding:0 24px}a{color:var(--accent)}nav{display:flex;gap:16px}nav a{text-decoration:none}section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}h1{font-size:24px}h2{font-size:17px}.muted{color:var(--muted)}input,select{background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:7px;padding:10px;font:inherit;max-width:100%;box-sizing:border-box}button{background:var(--accent);color:white;border:0;border-radius:7px;padding:10px 16px;font:600 13px system-ui;cursor:pointer}form{display:flex;gap:10px;flex-wrap:wrap;align-items:center}li{margin:8px 0}pre{background:var(--bg);border:1px solid var(--line);border-radius:7px;padding:12px;overflow:auto}code,pre{font-family:ui-monospace,monospace;font-size:13px}
</style></head><body><header><strong>ORQESTRA</strong>${email ? `<nav><a href="/web/users">Users</a><a href="/web/memory">Memory</a></nav><span style="margin-left:auto">${safe(email)}</span><form method="post" action="/web/logout"><button>Sign out</button></form>` : ""}</header><main>${body}</main></body></html>`;
const html = (s: string, status = 200) => new Response(s, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src ${AUTO_SUBMIT_HASH}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` } });
const error = (message: string, status: number) => html(layout("Error", `<section><h1>${safe(message)}</h1><a href="/web/login">Back</a></section>`), status);
const sameOrigin = (url: string, origin: string | undefined) => origin === new URL(url).origin;

// The team's memory lives in each user's own private git repository; this
// server only explains the conventions. It never stores, uploads or shows a
// note, so this page has no form and /web/memory accepts no POST.
const MEMORY = `<h1>Memory</h1>
<section><h2>Where memory lives</h2>
<p>Orqestra keeps no notes on this server. Your memory is a <strong>private git repository you own</strong> (for example on GitHub, GitLab or your own git host), cloned on each device you work from. Agents read it from the local checkout; nothing on this page reads, stores, uploads or displays its contents.</p>
<p class="muted">The conventions below follow the "second-brain" note-taking style: a small set of rules that keep the repository readable by people and agents alike.</p></section>
<section><h2>Rules</h2><ol>
<li><strong>Private repository.</strong> Keep it private and give access only to the people who should read it.</li>
<li><strong>One folder per project or area</strong>, each with a <code>README.md</code> that is the index: a table of its notes and the question each one answers. Read the README first, then open only the note you need.</li>
<li><strong>File names</strong> are <code>YYYY_MM_DD-slug.md</code>, e.g. <code>2026_01_15-billing-retry-decision.md</code>.</li>
<li><strong>Frontmatter</strong> on every note:<pre>---
title: Billing retry decision
date: 2026-01-15
tags: [billing, decision]
status: active
---</pre></li>
<li><strong>At most 400 lines per file.</strong> Split a longer note and link the parts from the folder README.</li>
<li><strong>Superseded notes stay</strong>: set <code>status: superseded</code> together with <code>superseded_by: &lt;file name of the newer note&gt;</code>. A <code>superseded</code> note without <code>superseded_by</code> is invalid.</li>
<li><strong>Never secrets.</strong> No passwords, tokens, API keys or private keys; refer to where a secret is kept (a secret manager, an env var name) instead.</li>
</ol></section>
<section><h2>What belongs there</h2><p>Decisions, incidents and lessons that cannot be read from the code: why something was chosen, what broke and how it was fixed, what to check next time. Code facts belong in the code.</p></section>`;

export function mountWeb(app: Hono<Env>) {
  app.get("/", async (c) => {
    const token = getCookie(c, COOKIE);
    const session = token ? await c.env.DB.prepare("SELECT 1 FROM web_sessions WHERE token_hash = ? AND expires_ms > ?").bind(await sha256(token), Date.now()).first() : null;
    return c.redirect(session ? "/web/users" : "/web/login", 303);
  });
  app.get("/web/login", (c) => html(layout("Sign in", `<h1>Sign in to Orqestra</h1><section><p>A sign-in link is sent to your email. Web sign-in is separate from your device tokens.</p><form method="post" action="/web/login"><input type="email" name="email" required maxlength="254" placeholder="name@example.com" autocomplete="email"><button>Send sign-in link</button></form></section>`)));
  app.post("/web/login", async (c) => {
    if (!sameOrigin(c.req.url, c.req.header("origin"))) return error("Invalid request", 403);
    if (!emailConfigured(c.env)) return error(EMAIL_NOT_CONFIGURED, 503);
    const form = await c.req.parseBody();
    const email = normalizeEmail(String(form.email ?? ""));
    if (!validEmail(email)) return error("Invalid email", 400);
    const now = Date.now();
    const recent = await c.env.DB.prepare("SELECT count(*) AS n, max(created_ms) AS last FROM web_logins WHERE email = ? AND created_ms > ?").bind(email, now - 3600_000).first<{ n: number; last: number | null }>();
    if ((recent?.n ?? 0) >= 6 || (recent?.last && now - recent.last < 30_000)) return error("Wait a moment before trying again", 429);
    const link = randomToken();
    const id = crypto.randomUUID();
    await c.env.DB.prepare("INSERT INTO web_logins (id, email, link_hash, code, created_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?)").bind(id, email, await sha256(link), "", now, now + LOGIN_MS).run();
    if (await mayJoin(c.env, email)) {
      const base = (c.env.APP_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
      const url = `${base}/web/verify?t=${link}`;
      try {
        await sendMail(c.env, email, "Sign in to Orqestra web", `Sign in to Orqestra web:\n${url}\n\nValid for 15 minutes. Ignore this email if it was not you.`, `<p>Sign in to Orqestra web:</p><p><a href="${safe(url)}">Sign in</a></p><p>The link is valid for 15 minutes.</p>`);
      } catch (e) {
        console.error("web mail", String(e));
        return error("The email could not be sent; try again later", 502);
      }
    }
    return html(layout("Check your email", `<h1>Check your email</h1><section><p>If this address has access, a sign-in link is on its way. Open the link in that email; it is valid for 15 minutes.</p></section>`));
  });
  app.get("/web/verify", async (c) => {
    const t = c.req.query("t") ?? "";
    const row = /^[a-f0-9]{64}$/.test(t) ? await c.env.DB.prepare("SELECT email, expires_ms, used_ms FROM web_logins WHERE link_hash = ?").bind(await sha256(t)).first<{ email: string; expires_ms: number; used_ms: number | null }>() : null;
    if (!row || row.expires_ms < Date.now() || row.used_ms) return error("This link is no longer valid", 410);
    return html(layout("Confirm sign-in", `<h1>Signing in…</h1><section><p>${safe(row.email)}</p><form method="post" action="/web/verify"><input type="hidden" name="t" value="${safe(t)}"><button>Sign in</button></form></section>${AUTO_SUBMIT}`));
  });
  app.post("/web/verify", async (c) => {
    if (!sameOrigin(c.req.url, c.req.header("origin"))) return error("Invalid request", 403);
    const form = await c.req.parseBody();
    const t = String(form.t ?? "");
    const now = Date.now();
    const row = /^[a-f0-9]{64}$/.test(t) ? await c.env.DB.prepare("SELECT id, email FROM web_logins WHERE link_hash = ? AND used_ms IS NULL AND expires_ms > ?").bind(await sha256(t), now).first<{ id: string; email: string }>() : null;
    if (!row) return error("This link is no longer valid", 410);
    if (!(await mayJoin(c.env, row.email))) return error("This account has no access yet", 403);
    const claimed = await c.env.DB.prepare("UPDATE web_logins SET used_ms = ? WHERE id = ? AND used_ms IS NULL AND expires_ms > ?").bind(now, row.id, now).run();
    if (claimed.meta.changes !== 1) return error("This link was already used", 410);
    const user = await welcome(c.env, row.email, now);
    const token = randomToken();
    await c.env.DB.prepare("INSERT INTO web_sessions (token_hash, user_id, created_ms, expires_ms) VALUES (?, ?, ?, ?)").bind(await sha256(token), user, now, now + SESSION_MS).run();
    setCookie(c, COOKIE, token, { httpOnly: true, secure: new URL(c.req.url).protocol === "https:", sameSite: "Lax", path: "/web", maxAge: SESSION_MS / 1000 });
    return c.redirect("/web/users", 303);
  });
  app.use("/web/users", webSession);
  app.use("/web/memory", webSession);
  app.use("/web/invite", webSession);
  app.use("/web/logout", webSession);
  app.post("/web/logout", async (c) => {
    if (!sameOrigin(c.req.url, c.req.header("origin"))) return error("Invalid request", 403);
    await c.env.DB.prepare("DELETE FROM web_sessions WHERE token_hash = ?").bind(await sha256(getCookie(c, COOKIE) ?? "")).run();
    deleteCookie(c, COOKIE, { path: "/web" });
    return c.redirect("/web/login", 303);
  });
  app.get("/web/users", async (c) => {
    const userId = c.get("webUser").id;
    const ws = await c.env.DB.prepare("SELECT w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?").bind(userId).all<{ id: string; name: string; role: string }>();
    const blocks = await Promise.all(ws.results.map(async (w) => {
      const [members, invites] = await c.env.DB.batch([
        c.env.DB.prepare("SELECT u.email, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY u.email").bind(w.id),
        c.env.DB.prepare("SELECT email, role FROM invites WHERE workspace_id = ? AND accepted_ms IS NULL AND revoked_ms IS NULL ORDER BY created_ms DESC").bind(w.id),
      ]);
      return `<section><h2>${safe(w.name)} · ${safe(w.role)}</h2><h3>Members</h3><ul>${members.results.map((m: any) => `<li>${safe(m.email)} · ${safe(m.role)}</li>`).join("") || "<li>None</li>"}</ul><h3>Open invites</h3><ul>${invites.results.map((i: any) => `<li>${safe(i.email)} · ${safe(i.role)}</li>`).join("") || "<li>None</li>"}</ul>${w.role === "owner" || w.role === "admin" ? `<h3>Invite a user</h3><form method="post" action="/web/invite"><input type="hidden" name="ws" value="${safe(w.id)}"><input type="email" name="email" placeholder="name@example.com" required><select name="role"><option value="member">Member</option>${w.role === "owner" ? '<option value="admin">Admin</option>' : ""}</select><button>Create invite</button></form><p class="muted">An invite lets that address request a sign-in link; the user joins this workspace on first sign-in. Per-entity access is not enforced yet: members reach no chats or records.</p>` : ""}</section>`;
    }));
    return html(layout("Users", `<h1>Users</h1>${blocks.join("") || "<section>No workspace yet.</section>"}`, c.get("webUser").email));
  });
  app.post("/web/invite", async (c) => {
    if (!sameOrigin(c.req.url, c.req.header("origin"))) return error("Invalid request", 403);
    const form = await c.req.parseBody();
    const ws = String(form.ws ?? "");
    const email = normalizeEmail(String(form.email ?? ""));
    const role = form.role === "admin" ? "admin" : "member";
    const userId = c.get("webUser").id;
    const current = await roleIn(c.env, ws, userId);
    if (current !== "owner" && current !== "admin") return error("You do not have access", 403);
    if (role === "admin" && current !== "owner") return error("Only an owner can invite admins", 403);
    if (!validEmail(email)) return error("Invalid email", 400);
    await c.env.DB.prepare("INSERT INTO invites (id, workspace_id, email, role, entities, invited_by, created_ms) VALUES (?, ?, ?, ?, '[]', ?, ?)").bind(crypto.randomUUID(), ws, email, role, userId, Date.now()).run();
    return c.redirect("/web/users", 303);
  });
  app.get("/web/memory", (c) => html(layout("Memory", MEMORY, c.get("webUser").email)));
}

async function webSession(c: Context<Env>, next: Next) {
  const token = getCookie(c, COOKIE);
  const row = token ? await c.env.DB.prepare("SELECT u.id, u.email FROM web_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_ms > ?").bind(await sha256(token), Date.now()).first<{ id: string; email: string }>() : null;
  if (!row) return c.redirect("/web/login", 303);
  c.set("webUser", row);
  await next();
}
