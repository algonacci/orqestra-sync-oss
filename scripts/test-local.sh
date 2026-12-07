#!/bin/sh
# Run the contract tests against local Workers. Needs Node 20+ and
# `npm install`; never talks to Cloudflare (wrangler dev --local, D1 and R2
# simulated under .test/).
#
# Three Workers, one per email configuration:
#   8787  EMAIL_DEV=1 (mail kept in dev_outbox), plus a shared SYNC_TOKEN
#   8788  no email configuration at all
#   8789  Resend, with RESEND_API_URL pointing at a mock on 8790
#   8791  no users yet, for the claim tests (no setup code), and its database
#         is left EMPTY: the Worker creates its own tables on the first request
#   8792  no users yet, SETUP_CODE=letmein
#   8793  no users yet, no setup code: the claim-by-host tests (host.test.mjs)
set -eu
cd "$(dirname "$0")/.."
WORK=.test
OWNER=owner@example.com
WRANGLER="node node_modules/wrangler/bin/wrangler.js"
rm -rf "$WORK"
mkdir -p "$WORK"
cat sql/schema.sql sql/accounts.sql sql/records.sql sql/relay.sql sql/web.sql > "$WORK/all.sql"

pids=""
cleanup() {
  for p in $pids; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

start() { # name port inspector-port vars...
  name=$1 port=$2 insp=$3
  shift 3
  $WRANGLER d1 execute orqestra-sync --local -c test/wrangler.toml --persist-to "$WORK/$name" --file "$WORK/all.sql" > "$WORK/$name-sql.log" 2>&1
  run "$name" "$port" "$insp" "$@"
}

# startempty is start without applying the SQL: the Worker must create its own
# tables, which is what a fresh deploy has to do.
startempty() {
  name=$1 port=$2 insp=$3
  shift 3
  run "$name" "$port" "$insp" "$@"
}

run() { # name port inspector-port vars...
  name=$1 port=$2 insp=$3
  shift 3
  # shellcheck disable=SC2086
  $WRANGLER dev -c test/wrangler.toml --local --persist-to "$WORK/$name" --ip 127.0.0.1 --port "$port" \
    --inspector-port "$insp" --show-interactive-dev-session=false "$@" > "$WORK/$name.log" 2>&1 &
  pids="$pids $!"
}

start dev 8787 9237 --var EMAIL_DEV:1 --var OWNER_EMAIL:$OWNER --var SYNC_TOKEN:shared-test-token
start nomail 8788 9238 --var OWNER_EMAIL:$OWNER
start resend 8789 9239 --var OWNER_EMAIL:$OWNER --var RESEND_API_KEY:test-key \
  --var EMAIL_FROM:noreply@example.com --var RESEND_API_URL:http://127.0.0.1:8790
# No users and no tables at all: POST /auth/claim wins it, and the schema is
# the Worker's own doing.
startempty claim 8791 9241 --var EMAIL_DEV:1 --var OWNER_EMAIL:$OWNER
start claimcode 8792 9242 --var EMAIL_DEV:1 --var OWNER_EMAIL:$OWNER --var SETUP_CODE:letmein
startempty host 8793 9243 --var EMAIL_DEV:1 --var OWNER_EMAIL:$OWNER

for port in 8787 8788 8789 8791 8792 8793; do
  i=0
  until curl -sf "http://127.0.0.1:$port/health" > /dev/null; do
    i=$((i + 1))
    if [ "$i" -gt 90 ]; then
      echo "Worker on $port did not start; see $WORK/*.log" >&2
      exit 1
    fi
    sleep 1
  done
done

ORQ_URL=http://127.0.0.1:8787 ORQ_OWNER=$OWNER ORQ_SYNC_TOKEN=shared-test-token \
ORQ_URL_NOMAIL=http://127.0.0.1:8788 ORQ_URL_RESEND=http://127.0.0.1:8789 ORQ_RESEND_MOCK_PORT=8790 \
ORQ_URL_CLAIM=http://127.0.0.1:8791 ORQ_URL_CLAIMCODE=http://127.0.0.1:8792 \
ORQ_URL_HOST=http://127.0.0.1:8793 \
  node --test test/
