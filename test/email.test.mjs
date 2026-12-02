// Email configuration: Resend, or no email at all. EMAIL_DEV=1 is covered by
// contract.test.mjs. Each needs its own local Worker (scripts/test-local.sh):
//   ORQ_URL_NOMAIL  started without RESEND_API_KEY, EMAIL_FROM or EMAIL_DEV
//   ORQ_URL_RESEND  started with RESEND_API_URL pointing at ORQ_RESEND_MOCK_PORT
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { call, linkToken, stamp } from "./helpers.mjs";

const owner = process.env.ORQ_OWNER;
const nomail = process.env.ORQ_URL_NOMAIL;
const resend = process.env.ORQ_URL_RESEND;
const mockPort = Number(process.env.ORQ_RESEND_MOCK_PORT || 0);

test("no email configured: sign-in is refused with a clear error", { skip: !nomail || !owner }, async () => {
  for (const email of [owner, `nobody-${stamp()}@example.com`]) {
    const r = await call(nomail, "POST", "/auth/start", { json: { email, device: "laptop" } });
    assert.equal(r.status, 503, r.text);
    assert.match(r.data.error, /RESEND_API_KEY/);
    assert.match(r.data.error, /EMAIL_DEV/);
  }
  assert.equal((await call(nomail, "GET", `/dev/outbox?email=${owner}`)).status, 404);
  const web = await call(nomail, "POST", "/web/login", { form: { email: owner }, headers: { origin: new URL(nomail).origin } });
  assert.equal(web.status, 503);
  assert.match(web.text, /RESEND_API_KEY/);
});

const sent = [];
let failNext = false;
let server;

before(async () => {
  if (!resend || !mockPort) return;
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      sent.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
      res.writeHead(failNext ? 500 : 200, { "content-type": "application/json" });
      res.end(failNext ? '{"message":"boom"}' : '{"id":"mock"}');
      failNext = false;
    });
  });
  await new Promise((ok) => server.listen(mockPort, "127.0.0.1", ok));
});

after(() => server?.close());

test("Resend: the link is sent through the Resend API", { skip: !resend || !mockPort || !owner }, async () => {
  const r = await call(resend, "POST", "/auth/start", { json: { email: owner, device: "laptop" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.equal(m.method, "POST");
  assert.equal(m.url, "/emails");
  assert.match(m.auth, /^Bearer \S+/);
  assert.equal(m.body.from, "Orqestra <noreply@example.com>");
  assert.deepEqual(m.body.to, [owner]);
  assert.match(m.body.subject, /Sign in to Orqestra on laptop/);
  assert.ok(linkToken(m.body.text, "/auth/verify"), "text has the link");
  assert.ok(linkToken(m.body.html, "/auth/verify"), "html has the link");

  const unknown = await call(resend, "POST", "/auth/start", { json: { email: `nobody-${stamp()}@example.com`, device: "laptop" } });
  assert.equal(unknown.status, 200);
  assert.equal(sent.length, 1, "mail sent to an address without access");

  assert.equal((await call(resend, "GET", `/dev/outbox?email=${owner}`)).status, 404, "dev outbox open outside EMAIL_DEV");

  failNext = true;
  const web = await call(resend, "POST", "/web/login", { form: { email: owner }, headers: { origin: new URL(resend).origin } });
  assert.equal(web.status, 502, "a Resend failure is reported");
});
