// Small HTTP helpers shared by the contract tests. No dependencies: Node's
// fetch and node:test only.
import assert from "node:assert/strict";
import http from "node:http";

export async function call(base, method, path, { token, json, form, headers = {}, body } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (json !== undefined) {
    h["content-type"] = "application/json";
    body = JSON.stringify(json);
  }
  if (form !== undefined) {
    h["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + path, { method, headers: h, body, redirect: "manual" });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, text, headers: res.headers };
}

export async function outbox(base, email) {
  const r = await call(base, "GET", `/dev/outbox?email=${encodeURIComponent(email)}`);
  return r.status === 200 ? r.text : null;
}

// callHost is call with a made-up Host header: the claim routes decide by the
// host they were reached on, and fetch cannot change it (undici keeps the
// real one), so this goes through node:http.
export function callHost(base, method, path, host, { json } = {}) {
  const u = new URL(base);
  const body = json === undefined ? undefined : JSON.stringify(json);
  const headers = { host };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, data, text });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

export const linkToken = (mail, path) => {
  const m = new RegExp(`${path}\\?t=([a-f0-9]{64})`).exec(mail ?? "");
  return m ? m[1] : null;
};

// signIn runs the device flow: start, open the emailed link, poll the token.
export async function signIn(base, email, device) {
  const start = await call(base, "POST", "/auth/start", { json: { email, device } });
  assert.equal(start.status, 200, `start ${email}: ${start.text}`);
  const t = linkToken(await outbox(base, email), "/auth/verify");
  assert.ok(t, `no sign-in link mailed to ${email}`);
  const verify = await call(base, "POST", "/auth/verify", { form: { t } });
  assert.equal(verify.status, 200, verify.text);
  const poll = await call(base, "POST", "/auth/poll", {
    json: { request_id: start.data.request_id, poll_token: start.data.poll_token },
  });
  assert.equal(poll.data?.status, "ok", poll.text);
  return { token: poll.data.token, deviceId: poll.data.device_id, me: poll.data };
}

export const stamp = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
// A chat UID as the clients make it: lowercase hex and dashes.
let seq = 0;
export const chatUid = () => `a1b2c3d4-0000-4000-8000-${(Date.now() * 1000 + seq++).toString(16).slice(-12)}`;
