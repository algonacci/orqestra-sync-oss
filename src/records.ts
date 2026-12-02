// Data that follows the account: entities, domains, projects,
// session context, runs, events and inbox items, as one generic table of
// records per workspace (records.sql). Chats and agent session files keep
// their own routes in index.ts.
//
// GET  /v1/records?since=<rev> → changes after rev, oldest first, 500 a page.
// POST /v1/records {device, records: [{kind, id, updated_ms, deleted, body}]}
//      → each record is kept only if newer than the server's copy.
// Only signed-in devices of an owner or admin reach these: the old shared
// token has no workspace, and members limited to some entities are refused
// until records are filtered per entity.
import type { Context, Hono } from "hono";
import type { Env } from "./auth";

const KIND = /^[a-z_]{1,32}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NAME = /^[A-Za-z0-9._ -]{1,64}$/;
const MAX_BODY = 64 << 10;
const MAX_PUSH = 200;
const PAGE = 500;

async function workspace(c: Context<Env>): Promise<string | null> {
  const a = c.get("auth");
  if (a.legacy) return null;
  const r = await c.env.DB.prepare(
    "SELECT workspace_id FROM members WHERE user_id = ? AND role IN ('owner', 'admin') ORDER BY created_ms LIMIT 1",
  ).bind(a.userId).first<{ workspace_id: string }>();
  return r?.workspace_id ?? null;
}

type In = { kind?: unknown; id?: unknown; updated_ms?: unknown; deleted?: unknown; body?: unknown };

export function mountRecords(app: Hono<Env>) {
  app.get("/v1/records", async (c) => {
    const ws = await workspace(c);
    if (!ws) return c.json({ error: "sign in with an owner or admin account to sync records" }, 403);
    const since = Math.max(0, Number(c.req.query("since") ?? "0") || 0);
    const rows = await c.env.DB.prepare(
      "SELECT kind, id, rev, updated_ms, device, deleted, body FROM records WHERE ws = ? AND rev > ? ORDER BY rev LIMIT ?",
    ).bind(ws, since, PAGE + 1).all<{ kind: string; id: string; rev: number; updated_ms: number; device: string; deleted: number; body: string }>();
    const more = rows.results.length > PAGE;
    const page = rows.results.slice(0, PAGE);
    const rev = page.length ? page[page.length - 1].rev : since;
    const records = page.map((r) => ({ ...r, deleted: r.deleted === 1 }));
    return c.json({ ws, rev, more, records });
  });

  app.post("/v1/records", async (c) => {
    const ws = await workspace(c);
    if (!ws) return c.json({ error: "sign in with an owner or admin account to sync records" }, 403);
    const req = await c.req.json<{ device?: unknown; records?: In[] }>().catch(() => null);
    const device = typeof req?.device === "string" ? req.device : "";
    const list = Array.isArray(req?.records) ? req!.records : null;
    if (!NAME.test(device) || !list || list.length > MAX_PUSH) return c.json({ error: "bad request" }, 400);
    const stmts = [];
    for (const r of list) {
      const body = typeof r.body === "string" ? r.body : "";
      if (typeof r.kind !== "string" || !KIND.test(r.kind) || typeof r.id !== "string" || !ID.test(r.id) ||
        typeof r.updated_ms !== "number" || !Number.isFinite(r.updated_ms) || body.length > MAX_BODY) {
        return c.json({ error: "bad record", kind: r.kind, id: r.id }, 400);
      }
      // rev is computed per statement; a D1 batch runs them in order in one
      // transaction, so revs stay unique and increasing.
      stmts.push(c.env.DB.prepare(
        `INSERT INTO records (ws, kind, id, rev, updated_ms, device, deleted, body)
         VALUES (?1, ?2, ?3, (SELECT coalesce(max(rev), 0) + 1 FROM records), ?4, ?5, ?6, ?7)
         ON CONFLICT (ws, kind, id) DO UPDATE SET rev = excluded.rev, updated_ms = excluded.updated_ms,
           device = excluded.device, deleted = excluded.deleted, body = excluded.body
         WHERE excluded.updated_ms > records.updated_ms`,
      ).bind(ws, r.kind, r.id, Math.trunc(r.updated_ms), device, r.deleted ? 1 : 0, body));
    }
    let kept = 0;
    if (stmts.length) {
      const res = await c.env.DB.batch(stmts);
      for (const x of res) kept += x.meta.changes ?? 0;
    }
    return c.json({ ok: true, kept, refused: list.length - kept });
  });
}
