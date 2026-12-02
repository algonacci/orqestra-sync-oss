// Mobile relay: the phone runs no agent. It
// answers a tool approval waiting on a desktop, and asks a desktop to send a
// message to a chat or start a new one. Tables in relay.sql.
//
// Every transition out of a state is one conditional UPDATE, so of two
// racing requests exactly one changes the row; the loser
// gets 409 with the row as it is.
import type { Context, Hono } from "hono";
import type { Env } from "./auth";

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const UID = /^[a-f0-9-]{8,64}$/;
const DEVICE = /^[A-Za-z0-9._ -]{1,64}$/;
const RUNTIME = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_TEXT = 32 << 10;
const MAX_SUMMARY = 2000;
const MAX_ERROR = 2000;
const PAGE = 200;
const RECLAIM_MS = 30 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 24 * 3600 * 1000;

type Who = { ws: string; deviceId: string };

type ApprovalRow = {
  id: string; chat_uid: string; device: string; tool: string; summary: string; created_ms: number;
  expires_ms: number; updated_ms: number; state: string; decision: string | null; answered_by: string | null; closed_as: string | null;
};

const APPROVAL_COLS = "id, chat_uid, device, tool, summary, created_ms, expires_ms, updated_ms, state, decision, answered_by, closed_as";
const JOB_COLS = "id, kind, chat_uid, project_id, runtime, device, text, created_by, created_ms, updated_ms, state, claimed_by, claimed_ms, error";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

const who = (c: Context<Env>): Who => c.get("relay");

async function approval(c: Context<Env>, id: string) {
  return c.env.DB.prepare(`SELECT ${APPROVAL_COLS} FROM relay_approvals WHERE ws = ? AND id = ?`)
    .bind(who(c).ws, id).first<ApprovalRow>();
}

async function job(c: Context<Env>, id: string) {
  return c.env.DB.prepare(`SELECT ${JOB_COLS} FROM relay_jobs WHERE ws = ? AND id = ?`).bind(who(c).ws, id).first();
}

export function mountRelay(app: Hono<Env>) {
  // Owner/admin devices only. The old shared token has no device ID to
  // answer as, and members are not trusted with chats yet.
  app.use("/v1/relay/*", async (c, next) => {
    const a = c.get("auth");
    if (a.legacy) return c.json({ error: "the relay needs a device signed in with an owner or admin account" }, 403);
    const r = await c.env.DB.prepare(
      "SELECT workspace_id FROM members WHERE user_id = ? AND role IN ('owner', 'admin') ORDER BY created_ms LIMIT 1",
    ).bind(a.userId).first<{ workspace_id: string }>();
    if (!r) return c.json({ error: "forbidden" }, 403);
    c.set("relay", { ws: r.workspace_id, deviceId: a.deviceId });
    await next();
  });

  app.post("/v1/relay/approvals", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const id = str(b?.id), chat = str(b?.chat_uid), device = str(b?.device), tool = str(b?.tool), summary = str(b?.summary);
    const expires = Number(b?.expires_ms);
    if (!ID.test(id) || !UID.test(chat) || !DEVICE.test(device) || !tool || tool.length > 128 ||
      summary.length > MAX_SUMMARY || !Number.isFinite(expires)) {
      return c.json({ error: "bad request" }, 400);
    }
    const now = Date.now();
    const exp = Math.min(Math.max(Math.trunc(expires), now + MIN_TTL_MS), now + MAX_TTL_MS);
    await c.env.DB.prepare(
      `INSERT INTO relay_approvals (ws, id, chat_uid, device, tool, summary, created_ms, expires_ms, updated_ms, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open') ON CONFLICT (ws, id) DO NOTHING`,
    ).bind(who(c).ws, id, chat, device, tool, summary, now, exp, now).run();
    return c.json({ approval: await approval(c, id) });
  });

  app.get("/v1/relay/approvals", async (c) => {
    const state = c.req.query("state") ?? "open";
    const now = Date.now();
    let q;
    if (state === "open") {
      q = c.env.DB.prepare(`SELECT ${APPROVAL_COLS} FROM relay_approvals WHERE ws = ? AND state = 'open' AND expires_ms > ? ORDER BY created_ms DESC LIMIT ?`)
        .bind(who(c).ws, now, PAGE);
    } else if (state === "answered" || state === "closed") {
      q = c.env.DB.prepare(`SELECT ${APPROVAL_COLS} FROM relay_approvals WHERE ws = ? AND state = ? ORDER BY updated_ms DESC LIMIT ?`)
        .bind(who(c).ws, state, PAGE);
    } else if (state === "all") {
      q = c.env.DB.prepare(`SELECT ${APPROVAL_COLS} FROM relay_approvals WHERE ws = ? ORDER BY updated_ms DESC LIMIT ?`).bind(who(c).ws, PAGE);
    } else {
      return c.json({ error: "bad state" }, 400);
    }
    const rows = await q.all<ApprovalRow>();
    return c.json({ approvals: rows.results, now });
  });

  app.get("/v1/relay/approvals/:id", async (c) => {
    const id = c.req.param("id");
    if (!ID.test(id)) return c.json({ error: "bad id" }, 400);
    const row = await approval(c, id);
    return row ? c.json({ approval: row }) : c.json({ error: "not found" }, 404);
  });

  // First answer wins: the phone's answer only lands on a request still open
  // and not past its expiry.
  app.post("/v1/relay/approvals/:id/answer", async (c) => {
    const id = c.req.param("id");
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const decision = str(b?.decision);
    if (!ID.test(id) || (decision !== "allow" && decision !== "deny")) return c.json({ error: "decision must be allow or deny" }, 400);
    const now = Date.now();
    const res = await c.env.DB.prepare(
      `UPDATE relay_approvals SET state = 'answered', decision = ?, answered_by = ?, updated_ms = ?
       WHERE ws = ? AND id = ? AND state = 'open' AND expires_ms > ?`,
    ).bind(decision, "mobile:" + who(c).deviceId, now, who(c).ws, id, now).run();
    const row = await approval(c, id);
    if (!row) return c.json({ error: "not found" }, 404);
    return res.meta.changes ? c.json({ approval: row }) : c.json({ error: "conflict", approval: row }, 409);
  });

  app.post("/v1/relay/approvals/:id/close", async (c) => {
    const id = c.req.param("id");
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const status = str(b?.status);
    const decision = b?.decision == null ? null : str(b.decision);
    if (!ID.test(id) || !["answered_local", "expired", "cancelled"].includes(status) ||
      (decision !== null && decision !== "allow" && decision !== "deny")) {
      return c.json({ error: "bad request" }, 400);
    }
    const res = await c.env.DB.prepare(
      `UPDATE relay_approvals SET state = 'closed', closed_as = ?, decision = ?, updated_ms = ?
       WHERE ws = ? AND id = ? AND state = 'open'`,
    ).bind(status, decision, Date.now(), who(c).ws, id).run();
    const row = await approval(c, id);
    if (!row) return c.json({ error: "not found" }, 404);
    return res.meta.changes ? c.json({ approval: row }) : c.json({ error: "conflict", approval: row }, 409);
  });

  app.post("/v1/relay/jobs", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const id = str(b?.id), kind = str(b?.kind), text = str(b?.text);
    if (!ID.test(id) || !text.trim() || bytes(text) > MAX_TEXT) return c.json({ error: "bad request" }, 400);
    const { ws, deviceId } = who(c);
    const existing = await job(c, id);
    if (existing) return c.json({ job: existing });
    let chat: string | null = null, project: string | null = null, runtime: string | null = null, device: string;
    if (kind === "message") {
      chat = str(b?.chat_uid);
      if (!UID.test(chat)) return c.json({ error: "bad chat_uid" }, 400);
      // The device that last wrote the chat has its agent session.
      const row = await c.env.DB.prepare("SELECT device FROM chats WHERE uid = ?").bind(chat).first<{ device: string }>();
      if (!row) return c.json({ error: "unknown chat" }, 404);
      device = row.device;
    } else if (kind === "new_chat") {
      project = str(b?.project_id);
      runtime = str(b?.runtime);
      device = str(b?.device);
      if (!ID.test(project) || !RUNTIME.test(runtime) || !DEVICE.test(device)) return c.json({ error: "bad request" }, 400);
    } else {
      return c.json({ error: "bad kind" }, 400);
    }
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO relay_jobs (ws, id, kind, chat_uid, project_id, runtime, device, text, created_by, created_ms, updated_ms, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT (ws, id) DO NOTHING`,
    ).bind(ws, id, kind, chat, project, runtime, device, text, "mobile:" + deviceId, now, now).run();
    return c.json({ job: await job(c, id) });
  });

  app.get("/v1/relay/jobs", async (c) => {
    const since = Math.max(0, Number(c.req.query("since") ?? "0") || 0);
    const rows = await c.env.DB.prepare(`SELECT ${JOB_COLS} FROM relay_jobs WHERE ws = ? AND updated_ms > ? ORDER BY updated_ms LIMIT ?`)
      .bind(who(c).ws, since, PAGE).all();
    return c.json({ jobs: rows.results, now: Date.now() });
  });

  // The oldest pending job of this device, or one claimed on it and left
  // for 30 minutes (the desktop restarted); never one of another device. The body's
  // device must be the name this token signed in with (devices.name is the
  // same name chats.device carries), so one desktop cannot claim for another.
  app.post("/v1/relay/jobs/claim", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const device = str(b?.device);
    if (!DEVICE.test(device)) return c.json({ error: "bad device" }, 400);
    const { ws, deviceId } = who(c);
    const me = await c.env.DB.prepare("SELECT name FROM devices WHERE id = ?").bind(deviceId).first<{ name: string }>();
    if (!me || me.name !== device) return c.json({ error: "device is not the device of this token" }, 403);
    const now = Date.now();
    const stale = now - RECLAIM_MS;
    const claimable = "ws = ?1 AND device = ?2 AND (state = 'pending' OR (state = 'claimed' AND claimed_ms < ?5))";
    const row = await c.env.DB.prepare(
      `UPDATE relay_jobs SET state = 'claimed', claimed_by = ?3, claimed_ms = ?4, updated_ms = ?4
       WHERE ${claimable} AND id = (SELECT id FROM relay_jobs WHERE ${claimable} ORDER BY created_ms, id LIMIT 1)
       RETURNING ${JOB_COLS}`,
    ).bind(ws, device, deviceId, now, stale).first();
    return c.json({ job: row ?? null });
  });

  app.post("/v1/relay/jobs/:id/done", async (c) => {
    const id = c.req.param("id");
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const status = str(b?.status);
    const chat = b?.chat_uid == null || b.chat_uid === "" ? null : str(b.chat_uid);
    const err = str(b?.error).slice(0, MAX_ERROR);
    if (!ID.test(id) || (status !== "ok" && status !== "failed") || (chat !== null && !UID.test(chat))) {
      return c.json({ error: "bad request" }, 400);
    }
    const { ws, deviceId } = who(c);
    const res = await c.env.DB.prepare(
      `UPDATE relay_jobs SET state = ?, chat_uid = coalesce(chat_uid, ?), error = ?, updated_ms = ?
       WHERE ws = ? AND id = ? AND state = 'claimed' AND claimed_by = ?`,
    ).bind(status === "ok" ? "done" : "failed", chat, err || null, Date.now(), ws, id, deviceId).run();
    const row = await job(c, id);
    if (!row) return c.json({ error: "not found" }, 404);
    return res.meta.changes ? c.json({ job: row }) : c.json({ error: "conflict", job: row }, 409);
  });
}
