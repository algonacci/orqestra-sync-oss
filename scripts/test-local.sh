#!/bin/sh
# Run the contract tests against local Workers. Needs Node 20+ and
# `npm install`; never talks to Cloudflare (wrangler dev --local, D1 and R2
# simulated under .test/).
#
# Three Workers, one per email configuration:
#   8787  EMAIL_DEV=1 (mail kept in dev_outbox), plus a shared SYNC_TOKEN
#   8788  no email configuration at all
#   8789  Resend, with RESEND_API_URL pointing at a mock on 8790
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
  # shellcheck disable=SC2086
  $WRANGLER dev -c test/wrangler.toml --local --persist-to "$WORK/$name" --ip 127.0.0.1 --port "$port" \
    --inspector-port "$insp" --show-interactive-dev-session=false "$@" > "$WORK/$name.log" 2>&1 &
  pids="$pids $!"
}

start dev 8787 9237 --var EMAIL_DEV:1 --var OWNER_EMAIL:$OWNER --var SYNC_TOKEN:shared-test-token
start nomail 8788 9238 --var OWNER_EMAIL:$OWNER
start resend 8789 9239 --var OWNER_EMAIL:$OWNER --var RESEND_API_KEY:test-key \
  --var EMAIL_FROM:noreply@example.com --var RESEND_API_URL:http://127.0.0.1:8790

for port in 8787 8788 8789; do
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
  node --test test/
