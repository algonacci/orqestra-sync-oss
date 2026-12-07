// API contract against a local Worker started with EMAIL_DEV=1 (see
// scripts/test-local.sh). These are the checks the desktop and phone clients
// rely on: sign-in, chats, sessions, leases, records, relay and the web portal.
//
//   ORQ_URL=http://127.0.0.1:8787 ORQ_OWNER=owner@example.com ORQ_SYNC_TOKEN=... node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, chatUid, linkToken, outbox, signIn, stamp } from "./helpers.mjs";

const base = process.env.ORQ_URL;
const owner = process.env.ORQ_OWNER;
const legacy = process.env.ORQ_SYNC_TOKEN;
const skip = !base || !owner ? "set ORQ_URL and ORQ_OWNER (scripts/test-local.sh does)" : false;

test("contract", { skip }, async (t) => {
  let a, b, phone, member, ws;

  await t.test("health", async () => {
    const r = await call(base, "GET", "/health");
    assert.deepEqual(r.data, { ok: true });
  });

  await t.test("sign-in: unknown address gets the same answer and no mail", async () => {
    const email = `nobody-${stamp()}@example.com`;
    const r = await call(base, "POST", "/auth/start", { json: { email, device: "laptop" } });
    assert.equal(r.status, 200);
    assert.ok(r.data.request_id && r.data.poll_token);
    assert.equal(await outbox(base, email), null);
  });

  await t.test("sign-in: owner, link GET alone signs no one in", async () => {
    const start = await call(base, "POST", "/auth/start", { json: { email: owner, device: "desk-a" } });
    assert.equal(start.status, 200, start.text);
    const t1 = linkToken(await outbox(base, owner), "/auth/verify");
    assert.ok(t1);
    const page = await call(base, "GET", `/auth/verify?t=${t1}`);
    assert.equal(page.status, 200);
    const poll = { request_id: start.data.request_id, poll_token: start.data.poll_token };
    assert.equal((await call(base, "POST", "/auth/poll", { json: poll })).data.status, "pending");
    assert.equal((await call(base, "POST", "/auth/verify", { form: { t: t1 } })).status, 200);
    const ok = await call(base, "POST", "/auth/poll", { json: poll });
    assert.equal(ok.data.status, "ok");
    assert.equal((await call(base, "POST", "/auth/poll", { json: poll })).status, 404, "token issued twice");
    a = { token: ok.data.token, deviceId: ok.data.device_id };
    const again = await call(base, "POST", "/auth/start", { json: { email: owner, device: "desk-a" } });
    assert.equal(again.status, 429, "second request within 30 s");
  });

  await t.test("me, invites, members", async () => {
    const me = await call(base, "GET", "/v1/me", { token: a.token });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, owner);
    assert.equal(me.data.workspaces[0].role, "owner");
    ws = me.data.workspaces[0].id;
    for (const [email, role] of [["admin-b@example.com", "admin"], ["phone@example.com", "admin"], ["member@example.com", "member"]]) {
      const r = await call(base, "POST", `/v1/workspaces/${ws}/invites`, { token: a.token, json: { email, role } });
      assert.equal(r.status, 200, r.text);
    }
    const m = await call(base, "GET", `/v1/workspaces/${ws}/members`, { token: a.token });
    assert.equal(m.data.invites.length >= 3, true);
    b = await signIn(base, "admin-b@example.com", "desk-b");
    phone = await signIn(base, "phone@example.com", "phone");
    member = await signIn(base, "member@example.com", "member-laptop");
    const mi = await call(base, "POST", `/v1/workspaces/${ws}/invites`, { token: b.token, json: { email: "x@example.com", role: "admin" } });
    assert.equal(mi.status, 403, "admin invited an admin");
  });

  await t.test("tokens: wrong token, shared token, member", async () => {
    assert.equal((await call(base, "GET", "/v1/chats?since=0", { token: "wrong" })).status, 401);
    assert.equal((await call(base, "GET", "/v1/chats?since=0")).status, 401);
    assert.equal((await call(base, "GET", "/v1/chats?since=0", { token: member.token })).status, 403);
    assert.equal((await call(base, "GET", "/v1/records?since=0", { token: member.token })).status, 403);
    if (legacy) {
      assert.equal((await call(base, "GET", "/v1/chats?since=0", { token: legacy })).status, 200);
      assert.equal((await call(base, "GET", "/v1/records?since=0", { token: legacy })).status, 403);
      assert.equal((await call(base, "GET", "/v1/relay/approvals", { token: legacy })).status, 403);
    }
  });

  await t.test("chats, sessions, leases", async () => {
    const uid = chatUid();
    const now = Date.now();
    const put = (tok, dev, ms, body) =>
      call(base, "PUT", `/v1/chats/${uid}`, { token: tok, headers: { "x-updated-ms": String(ms), "x-device": dev, "content-type": "application/json" }, body });
    assert.equal((await put(a.token, "desk-a", now, '{"title":"x"}')).status, 200);
    const stale = await put(b.token, "desk-b", now - 1000, "{}");
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error, "stale");
    const idx = await call(base, "GET", `/v1/chats?since=${now - 1}`, { token: b.token });
    assert.ok(idx.data.now > 0);
    const last = idx.data.chats.at(-1);
    assert.equal(last.uid, uid);
    assert.equal(last.device, "desk-a");
    assert.equal((await call(base, "GET", `/v1/chats/${uid}`, { token: b.token })).text, '{"title":"x"}');

    const sp = `/v1/sessions/${uid}/claude/s-1`;
    assert.equal((await call(base, "PUT", sp, { token: a.token, body: "l1\nl2\n" })).status, 200);
    assert.equal((await call(base, "GET", sp, { token: b.token })).text, "l1\nl2\n");

    const lease = (tok, device, ttl_s) => call(base, "POST", `/v1/leases/${uid}`, { token: tok, json: { device, ttl_s } });
    assert.equal((await lease(a.token, "desk-a", 600)).status, 200);
    const held = await lease(b.token, "desk-b", 60);
    assert.equal(held.status, 409);
    assert.equal(held.data.device, "desk-a");
    const pull = await call(base, "GET", `/v1/chats?since=${now}`, { token: b.token });
    assert.ok(pull.data.leases.some((l) => l.uid === uid && l.device === "desk-a"), "pull shows the lease");
    assert.equal((await call(base, "DELETE", `/v1/leases/${uid}?device=desk-a`, { token: a.token })).status, 200);
    assert.equal((await lease(b.token, "desk-b", 60)).status, 200, "after release");
    await call(base, "DELETE", `/v1/leases/${uid}?device=desk-b`, { token: b.token });

    const del = await call(base, "DELETE", `/v1/sessions/${uid}`, { token: a.token });
    assert.equal(del.data.removed, 1);
    assert.equal((await call(base, "GET", sp, { token: b.token })).status, 404);
  });

  await t.test("records: newer wins, pages by rev", async () => {
    const id = `ent-${stamp()}`;
    const now = Date.now();
    const push = (tok, device, updated_ms, body) =>
      call(base, "POST", "/v1/records", { token: tok, json: { device, records: [{ kind: "entity", id, updated_ms, deleted: false, body }] } });
    const start = (await call(base, "GET", "/v1/records?since=0", { token: b.token })).data.rev;
    assert.equal((await push(a.token, "desk-a", now, '{"name":"Acme"}')).data.kept, 1);
    assert.equal((await push(b.token, "desk-b", now - 5, '{"name":"old"}')).data.refused, 1);
    assert.equal((await push(b.token, "desk-b", now + 5, '{"name":"Acme Ltd"}')).data.kept, 1);
    const got = await call(base, "GET", `/v1/records?since=${start}`, { token: a.token });
    assert.equal(got.data.ws, ws);
    const rec = got.data.records.find((r) => r.id === id);
    assert.equal(rec.body, '{"name":"Acme Ltd"}');
    assert.equal(rec.device, "desk-b");
    assert.equal(rec.deleted, false);
    assert.equal(got.data.more, false);
    const bad = await call(base, "POST", "/v1/records", { token: a.token, json: { device: "desk-a", records: [{ kind: "BAD KIND", id, updated_ms: now }] } });
    assert.equal(bad.status, 400);
  });

  await t.test("relay: approvals", async () => {
    const s = stamp();
    const ap = { id: `ap-${s}`, chat_uid: "a1b2c3d4-0000-4000-8000-000000000001", device: "desk-a", tool: "Bash", summary: "ls", expires_ms: Date.now() + 3600_000 };
    const pub = await call(base, "POST", "/v1/relay/approvals", { token: a.token, json: ap });
    assert.equal(pub.data.approval.state, "open");
    const again = await call(base, "POST", "/v1/relay/approvals", { token: a.token, json: { ...ap, summary: "changed" } });
    assert.equal(again.data.approval.summary, "ls", "republish is a no-op");
    const always = await call(base, "POST", `/v1/relay/approvals/${ap.id}/answer`, { token: phone.token, json: { decision: "always" } });
    assert.equal(always.status, 400);
    const open = await call(base, "GET", "/v1/relay/approvals", { token: phone.token });
    assert.ok(open.data.approvals.some((x) => x.id === ap.id));

    // Answer and close at the same time, ten times: exactly one wins each.
    for (let i = 0; i < 10; i++) {
      const id = `race-${s}-${i}`;
      await call(base, "POST", "/v1/relay/approvals", { token: a.token, json: { ...ap, id } });
      const [ans, close] = await Promise.all([
        call(base, "POST", `/v1/relay/approvals/${id}/answer`, { token: phone.token, json: { decision: "allow" } }),
        call(base, "POST", `/v1/relay/approvals/${id}/close`, { token: a.token, json: { status: "answered_local", decision: "deny" } }),
      ]);
      assert.deepEqual([ans.status, close.status].sort(), [200, 409], `race ${i}: ${ans.status} ${close.status}`);
      const got = (await call(base, "GET", `/v1/relay/approvals/${id}`, { token: a.token })).data.approval;
      if (ans.status === 200) {
        assert.equal(got.state, "answered");
        assert.equal(got.decision, "allow");
        assert.equal(got.answered_by, `mobile:${phone.deviceId}`);
        assert.equal(close.data.approval.decision, "allow", "the loser sees the winner's row");
      } else {
        assert.equal(got.state, "closed");
        assert.equal(got.decision, "deny");
      }
    }
  });

  await t.test("relay: jobs", async () => {
    const s = stamp();
    const job = { id: `job-${s}`, kind: "new_chat", project_id: "p-1", runtime: "claude", device: "desk-a", text: "hello" };
    const j1 = (await call(base, "POST", "/v1/relay/jobs", { token: phone.token, json: job })).data.job;
    assert.equal(j1.state, "pending");
    const j2 = (await call(base, "POST", "/v1/relay/jobs", { token: phone.token, json: { ...job, text: "other" } })).data.job;
    assert.equal(j2.created_ms, j1.created_ms);
    assert.equal(j2.text, "hello", "retry made another job");
    const spoof = await call(base, "POST", "/v1/relay/jobs/claim", { token: b.token, json: { device: "desk-a" } });
    assert.equal(spoof.status, 403, "claim under another device's name");

    const claims = await Promise.all([0, 1, 2, 3].map((i) =>
      call(base, "POST", "/v1/relay/jobs/claim", i % 2 ? { token: b.token, json: { device: "desk-b" } } : { token: a.token, json: { device: "desk-a" } })));
    const won = claims.map((r, i) => [i, r.data.job]).filter(([, j]) => j && j.id === job.id);
    assert.equal(won.length, 1, "job claimed once");
    assert.equal(won[0][0] % 2, 0, "device B claimed A's job");

    const done = (tok, body) => call(base, "POST", `/v1/relay/jobs/${job.id}/done`, { token: tok, json: body });
    assert.equal((await done(b.token, { status: "ok" })).status, 409, "done from a device that did not claim");
    assert.equal((await done(a.token, { status: "failed", error: "project folder missing on this device" })).status, 200);
    assert.equal((await done(a.token, { status: "ok" })).status, 409, "finished twice");

    // A message goes to the device that last wrote the chat.
    const uid = chatUid();
    await call(base, "PUT", `/v1/chats/${uid}`, { token: b.token, headers: { "x-updated-ms": String(Date.now()), "x-device": "desk-b" }, body: "{}" });
    const m = (await call(base, "POST", "/v1/relay/jobs", { token: phone.token, json: { id: `msg-${s}`, kind: "message", chat_uid: uid, device: "desk-a", text: "go on" } })).data.job;
    assert.equal(m.device, "desk-b");
    const ca = (await call(base, "POST", "/v1/relay/jobs/claim", { token: a.token, json: { device: "desk-a" } })).data.job;
    assert.notEqual(ca?.id, m.id, "A claimed a message for B's chat");
    const cb = (await call(base, "POST", "/v1/relay/jobs/claim", { token: b.token, json: { device: "desk-b" } })).data.job;
    assert.equal(cb?.id, m.id);
    const unknown = await call(base, "POST", "/v1/relay/jobs", { token: phone.token, json: { id: `x-${s}`, kind: "message", chat_uid: chatUid(), text: "?" } });
    assert.equal(unknown.status, 404);

    const list = await call(base, "GET", `/v1/relay/jobs?since=${j1.created_ms - 1}`, { token: phone.token });
    const failed = list.data.jobs.find((x) => x.id === job.id);
    assert.equal(failed.state, "failed");
    assert.ok(failed.error);
  });

  await t.test("devices: logout and revoke", async () => {
    const other = await call(base, "POST", `/v1/devices/${member.deviceId}/revoke`, { token: b.token });
    assert.equal(other.status, 404, "revoked another user's device");
    assert.equal((await call(base, "POST", "/v1/logout", { token: member.token })).status, 200);
    assert.equal((await call(base, "GET", "/v1/me", { token: member.token })).status, 401);
  });

  await t.test("pair: a phone signs in by scanning a QR code", async () => {
    const pair = (token) => call(base, "POST", "/v1/pair", { token, json: {} });
    const claim = (id, poll_token, device, nonce = "a".repeat(64)) =>
      call(base, "POST", "/auth/pair/claim", { json: { request_id: id, poll_token, device, nonce } });
    const show = (id, token) => call(base, "GET", `/v1/pair/${id}`, { token });
    const decide = (id, token, what) => call(base, "POST", `/v1/pair/${id}/${what}`, { token });

    // Any signed-in user may pair a device, members included.
    const inv = await call(base, "POST", `/v1/workspaces/${ws}/invites`, { token: a.token, json: { email: "member2@example.com", role: "member" } });
    assert.equal(inv.status, 200, inv.text);
    const pairMember = await signIn(base, "member2@example.com", "desk-c");
    const fromMember = await pair(pairMember.token);
    assert.equal(fromMember.status, 200, fromMember.text);

    const p = await pair(a.token);
    assert.equal(p.status, 200, p.text);
    assert.equal(p.data.request_id.length, 36);
    assert.equal(p.data.poll_token.length, 64);
    assert.ok(p.data.expires_ms > Date.now() && p.data.expires_ms <= Date.now() + 121_000);
    const id = p.data.request_id;

    // Nothing is claimed yet, so there is nothing to approve.
    assert.deepEqual((await show(id, a.token)).data, { status: "pending" });
    assert.equal((await decide(id, a.token, "approve")).status, 409, "approved before a phone claimed it");

    // Another user cannot see or decide on it.
    assert.equal((await show(id, b.token)).status, 404);
    assert.equal((await decide(id, b.token, "approve")).status, 404);
    assert.equal((await decide(id, b.token, "deny")).status, 404);

    // A wrong secret and a bad device name are refused.
    const wrong = await claim(id, "0".repeat(64), "phone-qr");
    assert.equal(wrong.status, 404);
    assert.equal(wrong.data.status, "invalid");
    assert.equal((await claim(id, p.data.poll_token, "bad/name")).status, 400);

    // The nonce is the phone's, and required: without it there is no code to
    // compare on the desktop.
    const noNonce = await call(base, "POST", "/auth/pair/claim", { json: { request_id: id, poll_token: p.data.poll_token, device: "phone-qr" } });
    assert.equal(noNonce.status, 400, noNonce.text);
    for (const bad of ["", "xyz", "A".repeat(64), "a".repeat(63), "a".repeat(65)]) {
      assert.equal((await claim(id, p.data.poll_token, "phone-qr", bad)).status, 400, `nonce ${JSON.stringify(bad)}`);
    }
    // A refused claim stores no nonce and claims nothing.
    assert.deepEqual((await show(id, a.token)).data, { status: "pending" });

    const nonce = "0123456789abcdef".repeat(4);
    const c1 = await claim(id, p.data.poll_token, "phone-qr", nonce);
    assert.equal(c1.status, 200);
    assert.equal(c1.data.status, "claimed");
    const c2 = await claim(id, p.data.poll_token, "phone-qr", "b".repeat(64));
    assert.equal(c2.status, 404, "claimed twice");
    assert.deepEqual((await show(id, a.token)).data, { status: "claimed", device: "phone-qr", nonce });
    // Another user still cannot read it, nonce included.
    assert.equal((await show(id, b.token)).status, 404);

    assert.equal((await decide(id, a.token, "approve")).data.status, "approved");
    assert.equal((await decide(id, a.token, "approve")).status, 409, "approved twice");
    assert.equal((await decide(id, a.token, "deny")).status, 409, "denied after approval");
    assert.equal((await show(id, a.token)).data.status, "approved");

    // The phone gets its token once, then signs in like the email flow.
    const poll = { request_id: id, poll_token: p.data.poll_token };
    const ok = await call(base, "POST", "/auth/poll", { json: poll });
    assert.equal(ok.data.status, "ok", ok.text);
    assert.equal(ok.data.token.length, 64);
    const me = await call(base, "GET", "/v1/me", { token: ok.data.token });
    assert.equal(me.data.user.email, owner);
    assert.ok(me.data.devices.some((d) => d.id === ok.data.device_id && d.name === "phone-qr"), "the phone's device name");
    assert.equal((await call(base, "POST", "/auth/poll", { json: poll })).status, 404, "token issued twice");

    // Deny ends the request at once: expired, so claim and approve both fail.
    const d = await pair(a.token);
    assert.equal((await claim(d.data.request_id, d.data.poll_token, "phone-denied")).status, 200);
    assert.equal((await decide(d.data.request_id, a.token, "deny")).data.status, "denied");
    assert.equal((await show(d.data.request_id, a.token)).data.status, "expired");
    assert.equal((await claim(d.data.request_id, d.data.poll_token, "phone-denied")).status, 404, "claimed after deny");
    assert.equal((await decide(d.data.request_id, a.token, "approve")).status, 409, "approved after deny");
    const expired = await call(base, "POST", "/auth/poll", { json: { request_id: d.data.request_id, poll_token: d.data.poll_token } });
    assert.equal(expired.data.status, "expired");

    // Unknown IDs and malformed ones answer 404, never a token.
    assert.equal((await show("no-such-request", a.token)).status, 404);
    assert.equal((await claim("nope", "x", "phone", "c".repeat(64))).status, 404);

    if (legacy) {
      assert.equal((await pair(legacy)).status, 400, "the shared token cannot pair a device");
      assert.equal((await show(id, legacy)).status, 400);
    }

    // At most 10 pair requests per user per hour.
    for (let i = 0; i < 10; i++) assert.equal((await pair(b.token)).status, 200, `pair ${i}`);
    assert.equal((await pair(b.token)).status, 429);
  });

  await t.test("web: sign-in, users, Memory page has no upload", async () => {
    const origin = new URL(base).origin;
    assert.equal((await call(base, "GET", "/web/memory")).headers.get("location"), "/web/login");
    const bad = await call(base, "POST", "/web/login", { form: { email: owner }, headers: { origin: "https://evil.example" } });
    assert.equal(bad.status, 403);
    const login = await call(base, "POST", "/web/login", { form: { email: owner }, headers: { origin } });
    assert.equal(login.status, 200, login.text);
    const t1 = linkToken(await outbox(base, owner), "/web/verify");
    assert.ok(t1);
    const v = await call(base, "POST", "/web/verify", { form: { t: t1 }, headers: { origin } });
    assert.equal(v.status, 303);
    const cookie = (v.headers.get("set-cookie") ?? "").split(";")[0];
    assert.match(cookie, /^orqestra_web=/);
    const users = await call(base, "GET", "/web/users", { headers: { cookie } });
    assert.match(users.text, /admin-b@example\.com/);
    const mem = await call(base, "GET", "/web/memory", { headers: { cookie } });
    assert.equal(mem.status, 200);
    for (const rule of ["private git repository", "README.md", "YYYY_MM_DD-slug.md", "title:", "date:", "tags:", "status:", "400 lines", "superseded_by", "Never secrets"]) {
      assert.ok(mem.text.includes(rule), `Memory page lacks ${rule}`);
    }
    const forms = mem.text.match(/<form[^>]*>/g) ?? [];
    assert.deepEqual(forms, ['<form method="post" action="/web/logout">'], "Memory page must offer no upload form");
    assert.equal((await call(base, "POST", "/web/memory", { headers: { cookie, origin }, body: "note" })).status, 404);
    assert.equal((await call(base, "PUT", "/web/memory", { headers: { cookie, origin }, body: "note" })).status, 404);
  });
});
