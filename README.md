# orqestra-sync-oss

Self-hosted sync and relay server for [Orqestra](https://github.com/algonacci/orqestra-oss),
running on your own Cloudflare account: one Worker ([Hono](https://hono.dev)),
one D1 database and one R2 bucket. It fits in the Workers free plan for a
small team.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/algonacci/orqestra-sync-oss)

The button clones this repo into your account, provisions the D1 database and
the R2 bucket from `wrangler.toml.example`, deploys the Worker and asks for the
secrets. The Worker creates its own tables on the first request, so nothing
else is needed; then open the desktop app and enter the Worker's URL
(Settings → Sync). The first device to reach a server with no users becomes its
owner.

## How it fits together

| Repo | Runs on | Role |
|---|---|---|
| [`orqestra-oss`](https://github.com/algonacci/orqestra-oss) | your computers | the desktop app; runs the coding agents |
| `orqestra-sync-oss` (this repo) | your Cloudflare account | shares chats, agent sessions and records between devices; relays the phone's requests |
| `orqestra-mobile-oss` | your phone | answers tool approvals, sends messages and starts chats on a desktop; runs no agent itself |

Nothing syncs until you enter this server's URL in the desktop app
(Settings → Sync) or on the phone's sign-in screen; neither app has a default
server. Both sign in with an email link, so the server needs a way to send
mail (Resend) or dev mode for local testing.

What the server keeps:

- **D1**: users, devices (only SHA-256 hashes of tokens), workspaces, members
  and invites; the chat index and per-chat leases; records (entities,
  domains, projects, session context, runs, events) as opaque JSON; relay
  approvals and jobs.
- **R2**: chat bodies and agent session files (Claude `<id>.jsonl`, opencode
  export).

The tables live in `sql/*.sql` (idempotent, one file per area); the Worker
runs them itself on the first request, so a new database needs no setup step.

## Setup on Cloudflare

The quickest way is the **Deploy to Cloudflare** button above: it provisions
the D1 database and the R2 bucket, deploys the Worker and asks for the secrets.
Doing it by hand is the same few steps.

You need a Cloudflare account, Node.js 20+ and, for real sign-in mail, a
[Resend](https://resend.com) account with a verified sending domain.

```sh
git clone https://github.com/algonacci/orqestra-sync-oss
cd orqestra-sync-oss
npm install
npx wrangler login
```

1. **Write `wrangler.toml`** from the example (it is git-ignored). Its
   bindings carry no resource IDs: the first deploy provisions the D1 database
   `orqestra-sync` and the R2 bucket `orqestra-sync` for you. Fill in
   `EMAIL_FROM` (an address on your Resend domain) and, optionally, `APP_URL`
   and a custom domain route:

   ```sh
   cp wrangler.toml.example wrangler.toml
   ```

   To bind a database you already have, add its `database_id` to the
   `[[d1_databases]]` block.

2. **Set the secrets**:

   ```sh
   npx wrangler secret put OWNER_EMAIL      # your address; its first sign-in creates the workspace
   npx wrangler secret put RESEND_API_KEY   # from the Resend dashboard
   ```

   Optional but recommended: `npx wrangler secret put SETUP_CODE` makes the
   first device send that code before it may claim the server. On an
   internet-facing deploy (anything but localhost, a private or Tailscale
   address, or a `.local` / `.ts.net` name) the claim is refused until you set
   it — see [Claim a brand-new
   server](#claim-a-brand-new-server).

3. **Deploy**:

   ```sh
   npx wrangler deploy
   curl https://orqestra-sync.<your-subdomain>.workers.dev/health   # {"ok":true}
   ```

   The first request creates the tables (`src/init.ts` runs the idempotent
   `sql/*.sql` statements once per isolate), so there is no `wrangler d1
   execute` step. `npm run schema` regenerates `src/schema.ts` after a change to
   a `.sql` file, and the tests fail if it is stale.

4. **Custom domain (optional)**: uncomment `routes` in `wrangler.toml` with a
   hostname on a zone in your account, set `APP_URL` to it, and deploy again.

Then enter the URL in the desktop app and the phone app and sign in with
`OWNER_EMAIL`. Invite other people from `/web/users` (browser sign-in by email
link) or `POST /v1/workspaces/:ws/invites`.

### Configuration

| Name | Kind | Purpose |
|---|---|---|
| `OWNER_EMAIL` | secret | the first owner; their first sign-in creates the workspace |
| `SETUP_CODE` | secret, optional | a device must send this to claim a server that has no users yet; **required** when the server is reachable on a public host |
| `RESEND_API_KEY` | secret | Resend API key |
| `EMAIL_FROM` | var | sender address on a domain verified in Resend |
| `EMAIL_FROM_NAME` | var, optional | sender name, default `Orqestra` |
| `APP_URL` | var, optional | base URL in email links; default: the URL the request came in on |
| `RESEND_API_URL` | var, optional | Resend API base, default `https://api.resend.com` (the tests point it at a mock) |
| `EMAIL_DEV` | var, local only | `1` keeps mail in the `dev_outbox` table, readable at `GET /dev/outbox?email=` |
| `SYNC_TOKEN` | secret, optional | a shared bearer token accepted for chats, sessions and leases only (never records or relay); leave unset unless an old client needs it |

Without `RESEND_API_KEY` + `EMAIL_FROM` and without `EMAIL_DEV=1`,
`POST /auth/start` and the web sign-in answer **503** with an error naming
the missing settings, instead of pretending to send a link.

## Local development

`wrangler dev` needs Node.js (Bun alone cannot run it: "can't forward
requests ... Run this using Node.js"). Everything below stays on your machine.

```sh
npm install
cp wrangler.toml.example wrangler.toml       # placeholders are fine locally
cp .dev.vars.example .dev.vars               # EMAIL_DEV=1, a local owner address
npx wrangler dev --local      # the tables are created on the first request
```

Sign in from a client pointed at `http://localhost:8787`, then read the link
with `curl 'http://localhost:8787/dev/outbox?email=you@example.com'`.

### Tests

```sh
npm run typecheck
npm test            # sh scripts/test-local.sh
```

`npm test` starts six local Workers under `.test/` (EMAIL_DEV, no email,
Resend against a local mock, and three that have no users yet for the claim
tests: two with an empty database, one with `SETUP_CODE`), and runs `node
--test test/`: sign-in (link GET alone signs no one in, token issued once,
rate limit), invites and roles, chats/sessions/leases, records (newer wins),
relay (answer/close race, one claim per job, done only from the claiming
device, idempotent job IDs, messages routed to the chat's device), web sign-in
and the Memory page, the three email configurations, the claim routes on a
fresh database (including two racing claims and every host class), QR pairing
(claim, nonce, approve/deny, one token), and `src/schema.ts` matching
`sql/*.sql`. To run the contract
tests against a Worker you started yourself:

```sh
ORQ_URL=http://127.0.0.1:8787 ORQ_OWNER=you@example.com node --test test/contract.test.mjs
```

(on a fresh database, with `EMAIL_DEV=1`; the test invites and signs in
`admin-b@`, `phone@` and `member@example.com`).

## API

Every `/v1` route needs `Authorization: Bearer <device token>`. Device tokens
come from the email sign-in; only their SHA-256 hash is stored. Chats,
sessions, leases, records and relay need an **owner or admin**; a member gets
403 until per-entity filtering exists.

### Sign-in

| Route | Body / query | Result |
|---|---|---|
| `POST /auth/start` | `{email, device}` | `{request_id, poll_token, expires_ms}`; emails a link to the owner, members and invited addresses only (others get the same answer and no mail); at most 6 per address per hour, 30 s apart; 503 without email configuration |
| `GET /auth/verify?t=` | | confirm page; submits itself by script, so a mail scanner's GET signs no one in |
| `POST /auth/verify` | form `t` | approves the request |
| `POST /auth/poll` | `{request_id, poll_token}` | `{status: pending\|expired}` or, once, `{status: "ok", token, device_id, user, workspaces, devices}` |
| `GET /v1/me` | | `{device_id, user, workspaces, devices}` |
| `POST /v1/logout` | | revokes this device |
| `POST /v1/devices/:id/revoke` | | revokes another of your own devices |
| `POST /v1/workspaces/:ws/invites` | `{email, role: admin\|member, entities?}` | owner/admin; only owners invite admins |
| `GET /v1/workspaces/:ws/members` | | members, open invites, entity access |

### Claim a brand-new server

A server that has no users yet has no one to email a link to, so the first
device that reaches it becomes the owner: the desktop only needs the server
URL, and the pairing QR follows. This works **only while the server has no
user at all**; afterwards every sign-in goes through the email flow above.

Without `SETUP_CODE` a claim is allowed only from the owner's own machine or
network: a host that is `localhost`, `127.0.0.1`, `::1`, a private IPv4
(`10/8`, `172.16/12`, `192.168/16`), a CGNAT/Tailscale IPv4 (`100.64/10`), or
ends in `.local` or `.ts.net`. On any other host (a `workers.dev` URL, a
custom domain) the claim is refused with **403** `{error: "set SETUP_CODE to
claim this server"}`, and `GET /auth/status` reports `setup_code_required:
true` so the desktop asks for the code. **Set `SETUP_CODE` on any
internet-facing deploy**: otherwise the first stranger who finds the URL takes
the server.

| Route | Body / query | Result |
|---|---|---|
| `GET /auth/status` | (no auth) | `{claimed, setup_code_required}`: whether a claim can still win, and whether it needs `SETUP_CODE` (set on the server, or required because the request host is public) |
| `POST /auth/claim` | `{device, setup_code?}` (no auth) | `{status: "ok", token, device_id, user, workspaces, devices}` exactly like a successful `POST /auth/poll`; 403 `{error: "wrong setup code"}` when `SETUP_CODE` is set and does not match; 403 `{error: "set SETUP_CODE to claim this server"}` when it is unset and the host is public; 409 `{error: "already claimed"}` once any user exists; 400 for a bad device name |

The owner's address is `OWNER_EMAIL` when set, else `owner@local`. The claim
creates the user, the workspace and the device token in one conditional
insert, so of two racing claims exactly one wins and the other gets 409.

### Pair a phone with a QR code

A signed-in desktop shows a QR code; the phone scans it and signs in without
typing the server URL or waiting for an email. A pair request is a
`login_requests` row with `code = 'pair'` and lives **120 seconds**; the QR
carries only the request ID and a single-use poll secret, never a token. The
phone's `nonce` for the check code lives in `pair_nonces`, created with the
other tables.

| Route | Body / query | Result |
|---|---|---|
| `POST /v1/pair` | `{}` (bearer token, any signed-in user) | `{request_id, poll_token, expires_ms}`; at most 10 per user per hour, then 429; the shared `SYNC_TOKEN` gets 400 |
| `POST /auth/pair/claim` | `{request_id, poll_token, device, nonce}` (no auth) | `{status: "claimed"}` once; `nonce` is 64 lowercase hex the phone picks; wrong secret, expired and already claimed all answer 404 `{status: "invalid"}`; 400 for a bad device name or nonce |
| `GET /v1/pair/:id` | bearer token of the creator | `{status: pending\|claimed\|approved\|expired, device?, nonce?}`; `device` and `nonce` only once a phone claimed |
| `POST /v1/pair/:id/approve` | bearer token of the creator | `{status: "approved"}`; 409 unless claimed, unexpired and undecided |
| `POST /v1/pair/:id/deny` | bearer token of the creator | `{status: "denied"}` and the request ends now; same 409 rule |

The desktop encodes
`orqestra://pair?v=1&s=<urlencoded server base URL>&r=<request_id>&p=<poll_token>`.
The QR alone carries no check code: the phone picks a `nonce` (32 random bytes,
hex) when it claims, and both sides compute the code the owner compares as the
first 6 hex characters of `sha256(poll_token + ":" + nonce)`, uppercase. The
server never sends the code, and the desktop only shows it after a claim, so a
code photographed from the QR tells the owner nothing about who is claiming.
After approval the phone calls `POST /auth/poll` with `{request_id,
poll_token}` exactly like the email flow and gets its device token once.

### Chats, sessions, leases

| Route | Purpose |
|---|---|
| `GET /v1/chats?since=<ms>` | `{chats, leases, now}`: chats changed after `since` (index only, 500 max) and leases still running |
| `GET /v1/chats/:uid` | chat body |
| `PUT /v1/chats/:uid` | chat body with headers `x-updated-ms`, `x-device`; an older write gets 409 `stale` |
| `GET/PUT /v1/sessions/:uid/:agent/:session` | agent session file (64 MiB max) |
| `DELETE /v1/sessions/:uid` | a deleted chat's session files and lease |
| `POST /v1/leases/:uid` | `{device, ttl_s}`: one device runs a chat at a time; 409 `held` with the holder |
| `DELETE /v1/leases/:uid?device=` | release |

### Records

| Route | Purpose |
|---|---|
| `GET /v1/records?since=<rev>` | `{ws, rev, more, records}`: changes after `rev`, oldest first, 500 a page |
| `POST /v1/records` | `{device, records: [{kind, id, updated_ms, deleted, body}]}`, up to 200; each kept only if newer than the server's copy; `{kept, refused}` |

### Mobile relay

| Route | Body / query | Result |
|---|---|---|
| `POST /v1/relay/approvals` | `{id, chat_uid, device, tool, summary, expires_ms}` | `{approval}`; same ID again is a no-op; expiry clamped to now+1 min…24 h |
| `GET /v1/relay/approvals` | `?state=open` (default), `answered`, `closed`, `all` | `{approvals, now}`, 200 max |
| `GET /v1/relay/approvals/:id` | | `{approval}` |
| `POST /v1/relay/approvals/:id/answer` | `{decision: allow\|deny}` | 200 while open and unexpired, else 409 with the row as it is |
| `POST /v1/relay/approvals/:id/close` | `{status: answered_local\|expired\|cancelled, decision?}` | 200 while open, else 409 with the phone's answer |
| `POST /v1/relay/jobs` | `{id, kind: message\|new_chat, chat_uid?, project_id?, runtime?, device?, text}` | `{job}`; same ID returns the existing job; text 32 KiB max |
| `GET /v1/relay/jobs` | `?since=<updated_ms>` | `{jobs, now}`, 200 max |
| `POST /v1/relay/jobs/claim` | `{device}` | `{job}` or `{job: null}`; `device` must be this token's device name (403) |
| `POST /v1/relay/jobs/:id/done` | `{status: ok\|failed, chat_uid?, error?}` | 200 only from the device that claimed it, else 409 |

A `message` job goes to the device that last wrote the chat; a `new_chat` job
to the device the phone names. A job claimed and left for 30 minutes can be
claimed again, by the same device only. Every state change is one conditional
`UPDATE`, so of two racing requests exactly one wins.

### Web portal and other routes

| Route | Purpose |
|---|---|
| `GET /health` | `{ok: true}` |
| `GET /` | redirects to `/web/login` or `/web/users` |
| `GET/POST /web/login`, `GET/POST /web/verify`, `POST /web/logout` | browser sign-in by email link; 7-day HttpOnly cookie; forms require same-origin |
| `GET /web/users`, `POST /web/invite` | members and open invites; owners/admins invite |
| `GET /web/memory` | how to keep team memory in your own private git repository (below) |
| `GET /dev/outbox?email=` | only with `EMAIL_DEV=1`: the last mail to that address |

### Memory

The server stores no notes. `/web/memory` explains the convention Orqestra
agents expect: memory is a **private git repository you own**, cloned on each
device, following the "second-brain" note style:

- one folder per project or area, each with a `README.md` index (which note
  answers which question);
- notes named `YYYY_MM_DD-slug.md` with `title`, `date`, `tags`, `status`
  frontmatter;
- at most 400 lines per file;
- `status: superseded` requires `superseded_by`;
- never secrets.

The Worker never stores, uploads or shows note contents; `/web/memory` has no
form and accepts no POST.

## Free-plan quota

Workers free plan: **100,000 requests/day per account** (shared by all your
Workers), D1 5 M rows read and 100,000 rows written per day, R2 10 GB storage,
1 M class A and 10 M class B operations per month. Check
[Cloudflare's current limits](https://developers.cloudflare.com/workers/platform/limits/)
before you deploy.

Requests per day, roughly:

| Source | Formula | Example: 2 desktops × 10 h, phone open 1 h |
|---|---|---|
| desktop job claim, every 15 s while sync is on | 240 × desktops × hours | 240 × 2 × 10 = **4,800** |
| desktop chat + records pull, every 3 min | 2 × 20 × desktops × hours | 2 × 20 × 2 × 10 = 800 |
| desktop approval poll, every 3 s only while one is open | 20 per minute open | 10 min/day = 200 |
| turns: lease + release + chat PUT + session PUT | 4 × turns | 4 × 200 = 800 |
| phone sync, every 20 s while open (~5 requests each) | 900 × hours open | 900 × 1 = 900 |
| sign-ins, `/v1/me`, web pages | | < 100 |
| **total** | | **≈ 7,600 (7.6 % of 100,000)** |

The claim loop dominates: 4 desktops × 12 h is 240 × 4 × 12 = 11,520/day on
its own. A claim with no job writes no D1 row. D1 writes are about 2 rows per
turn plus one per changed record; R2 class A writes about 2 per turn.

## License

MIT, see [LICENSE](LICENSE).
