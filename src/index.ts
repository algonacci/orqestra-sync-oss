// orqestra-sync-oss: chats, agent sessions, records and the mobile relay
// shared between one team's devices.
//
// D1 holds a small index (which chat changed when, by which device) and the
// per-chat leases; R2 holds the bodies: the chat as Orqestra shows it and the
// agent's own session file (Claude jsonl, opencode export), which can be MBs.
// Every /v1 route needs a bearer token: a signed-in device (auth.ts) or the
// optional shared SYNC_TOKEN (chats, sessions and leases only).
import { Hono } from "hono";
import { authenticate, mountAuth, mountDev, type Env } from "./auth";
import { ensureSchema } from "./init";
import { mountPair } from "./pair";
import { mountRecords } from "./records";
import { mountRelay } from "./relay";
import { mountWeb } from "./web";

const app = new Hono<Env>();

const MAX_CHAT = 8 << 20; // a chat body as Orqestra shows it
const MAX_SESSION = 64 << 20; // an agent session file
const UID = /^[a-f0-9-]{8,64}$/;
const NAME = /^[A-Za-z0-9._-]{1,128}$/;

app.use("*", async (c, next) => {
  // Every route touches the database, so the tables exist before any of them
  // runs: a fresh deploy with an empty D1 database works on its first request.
  await ensureSchema(c.env);
  await next();
});

app.use("/v1/*", async (c, next) => {
  const auth = await authenticate(c);
  if (!auth) return c.json({ error: "unauthorized" }, 401);
  c.set("auth", auth);
  await next();
});

// Chats are not scoped to a workspace yet: only the shared token
// and owners/admins reach them, never a member limited to some entities.
const full = async (c: any, next: () => Promise<void>) => {
  const a = c.get("auth");
  if (!a.legacy) {
    const r = await c.env.DB.prepare("SELECT 1 FROM members WHERE user_id = ? AND role IN ('owner', 'admin') LIMIT 1").bind(a.userId).first();
    if (!r) return c.json({ error: "forbidden" }, 403);
  }
  await next();
};
app.use("/v1/chats/*", full);
app.use("/v1/chats", full);
app.use("/v1/sessions/*", full);
app.use("/v1/leases/*", full);

mountAuth(app);
mountPair(app);
mountDev(app);
mountWeb(app);
mountRecords(app);
mountRelay(app);

app.get("/health", (c) => c.json({ ok: true }));

// Index of chats changed after `since` (ms), oldest first, and the leases
// still running, so a device sees which chats another one is working in
// without a request of its own (Workers requests are the scarce quota).
app.get("/v1/chats", async (c) => {
  const since = Number(c.req.query("since") ?? "0") || 0;
  const now = Date.now();
  const [chats, leases] = await c.env.DB.batch([
    c.env.DB.prepare(
      "SELECT uid, updated_ms, device, size FROM chats WHERE updated_ms > ? ORDER BY updated_ms LIMIT 500",
    ).bind(since),
    c.env.DB.prepare("SELECT uid, device, expires_ms FROM leases WHERE expires_ms > ?").bind(now),
  ]);
  return c.json({ chats: chats.results, leases: leases.results, now });
});

app.get("/v1/chats/:uid", async (c) => {
  const uid = c.req.param("uid");
  if (!UID.test(uid)) return c.json({ error: "bad uid" }, 400);
  const obj = await c.env.BLOBS.get(`chats/${uid}.json`);
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, { headers: { "content-type": "application/json" } });
});

// Last writer wins by the client's updated_ms; an older write is refused so a
// slow device cannot roll a chat back.
app.put("/v1/chats/:uid", async (c) => {
  const uid = c.req.param("uid");
  const updated = Number(c.req.header("x-updated-ms"));
  const device = c.req.header("x-device") ?? "";
  if (!UID.test(uid) || !Number.isFinite(updated) || !NAME.test(device)) return c.json({ error: "bad request" }, 400);
  const body = await c.req.arrayBuffer();
  if (body.byteLength > MAX_CHAT) return c.json({ error: "too large" }, 413);
  const row = await c.env.DB.prepare("SELECT updated_ms FROM chats WHERE uid = ?").bind(uid).first<{ updated_ms: number }>();
  if (row && row.updated_ms > updated) return c.json({ error: "stale", updated_ms: row.updated_ms }, 409);
  await c.env.BLOBS.put(`chats/${uid}.json`, body, { httpMetadata: { contentType: "application/json" } });
  await c.env.DB.prepare(
    "INSERT INTO chats (uid, updated_ms, device, size) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(uid) DO UPDATE SET updated_ms = excluded.updated_ms, device = excluded.device, size = excluded.size",
  ).bind(uid, updated, device, body.byteLength).run();
  return c.json({ ok: true, updated_ms: updated });
});

// Agent session files, keyed by chat, agent and the agent's session ID.
app.put("/v1/sessions/:uid/:agent/:session", async (c) => {
  const { uid, agent, session } = c.req.param();
  if (!UID.test(uid) || !NAME.test(agent) || !NAME.test(session)) return c.json({ error: "bad request" }, 400);
  const body = await c.req.arrayBuffer();
  if (body.byteLength > MAX_SESSION) return c.json({ error: "too large" }, 413);
  await c.env.BLOBS.put(`sessions/${uid}/${agent}/${session}`, body);
  return c.json({ ok: true, size: body.byteLength });
});

// A deleted chat takes its agent sessions with it; the chat itself stays as
// a small tombstone body so devices that still have it drop it too.
app.delete("/v1/sessions/:uid", async (c) => {
  const uid = c.req.param("uid");
  if (!UID.test(uid)) return c.json({ error: "bad request" }, 400);
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await c.env.BLOBS.list({ prefix: `sessions/${uid}/`, cursor });
    if (page.objects.length) await c.env.BLOBS.delete(page.objects.map((o) => o.key));
    removed += page.objects.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await c.env.DB.prepare("DELETE FROM leases WHERE uid = ?").bind(uid).run();
  return c.json({ ok: true, removed });
});

app.get("/v1/sessions/:uid/:agent/:session", async (c) => {
  const { uid, agent, session } = c.req.param();
  if (!UID.test(uid) || !NAME.test(agent) || !NAME.test(session)) return c.json({ error: "bad request" }, 400);
  const obj = await c.env.BLOBS.get(`sessions/${uid}/${agent}/${session}`);
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body);
});

// One device runs a chat at a time: a lease is free, expired, or already this
// device's. The holder releases it when its turn ends.
app.post("/v1/leases/:uid", async (c) => {
  const uid = c.req.param("uid");
  const { device, ttl_s } = await c.req.json<{ device: string; ttl_s?: number }>();
  if (!UID.test(uid) || !NAME.test(device ?? "")) return c.json({ error: "bad request" }, 400);
  const now = Date.now();
  const expires = now + Math.min(Math.max(ttl_s ?? 1800, 60), 4 * 3600) * 1000;
  const res = await c.env.DB.prepare(
    "INSERT INTO leases (uid, device, expires_ms) VALUES (?, ?, ?) " +
      "ON CONFLICT(uid) DO UPDATE SET device = excluded.device, expires_ms = excluded.expires_ms " +
      "WHERE leases.expires_ms < ? OR leases.device = excluded.device",
  ).bind(uid, device, expires, now).run();
  if (res.meta.changes === 0) {
    const held = await c.env.DB.prepare("SELECT device, expires_ms FROM leases WHERE uid = ?").bind(uid).first();
    return c.json({ error: "held", ...held }, 409);
  }
  return c.json({ ok: true, expires_ms: expires });
});

app.delete("/v1/leases/:uid", async (c) => {
  const uid = c.req.param("uid");
  const device = c.req.query("device") ?? "";
  if (!UID.test(uid) || !NAME.test(device)) return c.json({ error: "bad request" }, 400);
  await c.env.DB.prepare("DELETE FROM leases WHERE uid = ? AND device = ?").bind(uid, device).run();
  return c.json({ ok: true });
});

export default app;
