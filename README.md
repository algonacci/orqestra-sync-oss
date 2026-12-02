# orqestra-sync-oss

Self-hosted sync and relay server for [Orqestra](https://github.com/algonacci/orqestra-oss),
running on your own Cloudflare account: one Worker ([Hono](https://hono.dev)),
one D1 database and one R2 bucket. It fits in the Workers free plan for a
small team.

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

## Setup on Cloudflare

You need a Cloudflare account, Node.js 20+ and, for real sign-in mail, a
[Resend](https://resend.com) account with a verified sending domain.

```sh
git clone https://github.com/algonacci/orqestra-sync-oss
cd orqestra-sync-oss
npm install
npx wrangler login
```

1. **Create the D1 database** and copy the printed `database_id`:

   ```sh
   npx wrangler d1 create orqestra-sync
   ```

2. **Create the R2 bucket**:

   ```sh
   npx wrangler r2 bucket create orqestra-sync
   ```

3. **Write `wrangler.toml`** from the example (it is git-ignored) and fill in
   `database_id`, `EMAIL_FROM` (an address on your Resend domain) and,
   optionally, `APP_URL` and a custom domain route:

   ```sh
   cp wrangler.toml.example wrangler.toml
   ```

4. **Create the tables** (every file is idempotent; keep this order):

   ```sh
   for f in schema accounts records relay web; do
     npx wrangler d1 execute orqestra-sync --remote --file sql/$f.sql
   done
   ```

5. **Set the secrets**:

   ```sh
   npx wrangler secret put OWNER_EMAIL      # your address; its first sign-in creates the workspace
   npx wrangler secret put RESEND_API_KEY   # from the Resend dashboard
   ```

6. **Deploy**:

   ```sh
   npx wrangler deploy
   curl https://orqestra-sync.<your-subdomain>.workers.dev/health   # {"ok":true}
   ```

7. **Custom domain (optional)**: uncomment `routes` in `wrangler.toml` with a
   hostname on a zone in your account, set `APP_URL` to it, and deploy again.

Then enter the URL in the desktop app and the phone app and sign in with
`OWNER_EMAIL`. Invite other people from `/web/users` (browser sign-in by email
link) or `POST /v1/workspaces/:ws/invites`.

### Configuration

| Name | Kind | Purpose |
|---|---|---|
| `OWNER_EMAIL` | secret | the first owner; their first sign-in creates the workspace |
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
printf 'EMAIL_DEV=1\nOWNER_EMAIL=you@example.com\n' > .dev.vars
for f in schema accounts records relay web; do
  npx wrangler d1 execute orqestra-sync --local --file sql/$f.sql
done
npx wrangler dev --local
```

Sign in from a client pointed at `http://localhost:8787`, then read the link
with `curl 'http://localhost:8787/dev/outbox?email=you@example.com'`.

### Tests

```sh
npm run typecheck
npm test            # sh scripts/test-local.sh
```

`npm test` starts three local Workers under `.test/` (EMAIL_DEV, no email,
Resend against a local mock), creates the tables, and runs `node --test test/`:
sign-in (link GET alone signs no one in, token issued once, rate limit),
invites and roles, chats/sessions/leases, records (newer wins), relay
(answer/close race, one claim per job, done only from the claiming device,
idempotent job IDs, messages routed to the chat's device), web sign-in and
the Memory page, and the three email configurations. To run the contract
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
