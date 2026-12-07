// Claiming a brand-new server: the first device becomes the owner, with no
// email to type. Runs against two Workers that start with no users at all
// (scripts/test-local.sh): 8791 without a setup code, 8792 with SETUP_CODE.
//
//   ORQ_URL_CLAIM=http://127.0.0.1:8791 ORQ_URL_CLAIMCODE=http://127.0.0.1:8792 \
//   ORQ_OWNER=owner@example.com node --test test/claim.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, callHost, signIn } from "./helpers.mjs";

const base = process.env.ORQ_URL_CLAIM;
const coded = process.env.ORQ_URL_CLAIMCODE;
const owner = process.env.ORQ_OWNER;
const skip = !base || !coded || !owner
  ? "set ORQ_URL_CLAIM and ORQ_URL_CLAIMCODE (scripts/test-local.sh does)"
  : false;

const claim = (at, json) => call(at, "POST", "/auth/claim", { json });

// The order below matters: the first two groups claim the two Workers, so a
// later group cannot expect an empty server again.
test("claim", { skip }, async (t) => {
  let ws, first;

  await t.test("status: a brand-new server has no owner", async () => {
    const r = await call(base, "GET", "/auth/status");
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { claimed: false, setup_code_required: false });
  });

  await t.test("claim: a public host with no SETUP_CODE is refused", async () => {
    const r = await callHost(base, "POST", "/auth/claim", "sync.example.com", { json: { device: "desktop" } });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.data.error, "set SETUP_CODE to claim this server");
    const st = await callHost(base, "GET", "/auth/status", "sync.example.com");
    assert.deepEqual(st.data, { claimed: false, setup_code_required: true });
    assert.equal((await call(base, "GET", "/auth/status")).data.claimed, false, "a refused claim took the server");
  });

  await t.test("claim: the first device becomes the owner", async () => {
    const r = await claim(base, { device: "desktop" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, "ok");
    assert.ok(r.data.token, "no device token");
    assert.ok(r.data.device_id, "no device id");
    assert.equal(r.data.user.email, owner, "OWNER_EMAIL should be the claimed address");
    assert.equal(r.data.workspaces.length, 1);
    assert.equal(r.data.workspaces[0].role, "owner");
    assert.equal(r.data.devices.length, 1);
    assert.equal(r.data.devices[0].name, "desktop");
    ws = r.data.workspaces[0].id;
    first = { token: r.data.token, deviceId: r.data.device_id };
    const me = await call(base, "GET", "/v1/me", { token: first.token });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.data.user.email, owner);
    assert.equal(me.data.device_id, first.deviceId);
    assert.equal(me.data.workspaces[0].id, ws);
  });

  await t.test("claim: a bad device name is refused", async () => {
    const r = await claim(base, { device: "" });
    assert.equal(r.status, 400, r.text);
  });

  await t.test("claim: a second claim is refused", async () => {
    const r = await claim(base, { device: "laptop" });
    assert.equal(r.status, 409, r.text);
    assert.equal(r.data.error, "already claimed");
    const st = await call(base, "GET", "/auth/status");
    assert.deepEqual(st.data, { claimed: true, setup_code_required: false });
  });

  await t.test("claim: email sign-in still works afterwards", async () => {
    const a = await signIn(base, owner, "desk-a");
    const me = await call(base, "GET", "/v1/me", { token: a.token });
    assert.equal(me.data.user.email, owner);
    assert.equal(me.data.workspaces.length, 1, "a second workspace was made");
    assert.equal(me.data.workspaces[0].id, ws);
    assert.equal(me.data.devices.length, 2);
    // The claiming device's token is still good.
    assert.equal((await call(base, "GET", "/v1/me", { token: first.token })).status, 200);
  });

  await t.test("setup code: a server that asks for one says so", async () => {
    const st = await call(coded, "GET", "/auth/status");
    assert.deepEqual(st.data, { claimed: false, setup_code_required: true });
  });

  await t.test("setup code: missing or wrong is 403 and claims nothing", async () => {
    for (const json of [{ device: "desktop" }, { device: "desktop", setup_code: "" }, { device: "desktop", setup_code: "nope" }]) {
      const r = await claim(coded, json);
      assert.equal(r.status, 403, r.text);
    }
    const st = await call(coded, "GET", "/auth/status");
    assert.equal(st.data.claimed, false, "a refused claim took the server");
  });

  await t.test("setup code: two racing claims with the right code, exactly one wins", async () => {
    const json = { device: "desktop", setup_code: "letmein" };
    // One of the two comes in on a public host: with SETUP_CODE set the host
    // does not matter, the code alone decides.
    const [x, y] = await Promise.all([claim(coded, json), callHost(coded, "POST", "/auth/claim", "sync.example.com", { json })]);
    const statuses = [x.status, y.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], `race: ${x.status} and ${y.status}`);
    const won = x.status === 200 ? x : y;
    assert.ok(won.data.token, "the winner got no token");
    const me = await call(coded, "GET", "/v1/me", { token: won.data.token });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.data.user.email, owner);
    assert.equal(me.data.workspaces[0].role, "owner");
    const st = await call(coded, "GET", "/auth/status");
    assert.equal(st.data.claimed, true);
  });
});
