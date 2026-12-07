// First-device claim on a public host (SECURITY-v2 section 3). A server with
// no SETUP_CODE may only be claimed from the owner's own machine or network:
// localhost, a private or CGNAT/Tailscale IPv4, or a .local / .ts.net name.
// Anywhere else the claim is refused and GET /auth/status says a setup code is
// required, so the desktop asks for one.
//
// Runs against the Worker on 8793 (scripts/test-local.sh): no users, no setup
// code, its own database. fetch() cannot set the Host header, so the requests
// go through node:http.
//
//   ORQ_URL_HOST=http://127.0.0.1:8793 ORQ_OWNER=owner@example.com \
//   node --test test/host.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, callHost } from "./helpers.mjs";

const base = process.env.ORQ_URL_HOST;
const skip = !base ? "set ORQ_URL_HOST (scripts/test-local.sh does)" : false;

const private_ = [
  "localhost",
  "localhost:8787",
  "127.0.0.1",
  "127.0.0.1:8787",
  // A bracketed IPv6 host is only routed by wrangler dev with its port on.
  "[::1]:8787",
  "10.1.2.3",
  "172.16.0.1",
  "172.31.255.254",
  "192.168.1.5",
  "100.64.0.1", // CGNAT, and Tailscale's own range
  "100.127.255.254",
  "desktop.local",
  "box.tailnet.ts.net",
];

const public_ = [
  "sync.example.com",
  "orqestra-sync.someone.workers.dev",
  "8.8.8.8",
  "1.1.1.1",
  "172.15.0.1", // just below 172.16/12
  "172.32.0.1", // just above it
  "100.63.0.1", // just below 100.64/10
  "100.128.0.1", // just above it
  "11.0.0.1",
  "192.169.0.1",
  "169.254.1.1",
  "example.local.evil.com", // only a name that ends in .local counts
  "ts.net.example.com",
];

test("claim by host", { skip }, async (t) => {
  await t.test("status: a public host asks for a setup code, the owner's network does not", async () => {
    for (const host of public_) {
      const r = await callHost(base, "GET", "/auth/status", host);
      assert.equal(r.status, 200, host);
      assert.deepEqual(r.data, { claimed: false, setup_code_required: true }, host);
    }
    for (const host of private_) {
      const r = await callHost(base, "GET", "/auth/status", host);
      assert.equal(r.status, 200, host);
      assert.deepEqual(r.data, { claimed: false, setup_code_required: false }, host);
    }
  });

  await t.test("claim: a public host is refused and claims nothing", async () => {
    for (const host of public_) {
      const r = await callHost(base, "POST", "/auth/claim", host, { json: { device: "desktop" } });
      assert.equal(r.status, 403, `${host}: ${r.text}`);
      assert.deepEqual(r.data, { error: "set SETUP_CODE to claim this server" }, host);
    }
    const st = await call(base, "GET", "/auth/status");
    assert.equal(st.data.claimed, false, "a refused claim took the server");
  });

  await t.test("claim: the owner's own network may still claim it", async () => {
    const r = await callHost(base, "POST", "/auth/claim", "192.168.1.5", { json: { device: "desktop" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, "ok");
    assert.ok(r.data.token && r.data.device_id);
    const me = await call(base, "GET", "/v1/me", { token: r.data.token });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.data.user.email, process.env.ORQ_OWNER);
  });

  await t.test("status: a claimed server no longer asks, whatever the host", async () => {
    for (const host of ["sync.example.com", "127.0.0.1"]) {
      const r = await callHost(base, "GET", "/auth/status", host);
      assert.deepEqual(r.data, { claimed: true, setup_code_required: false }, host);
    }
  });
});
