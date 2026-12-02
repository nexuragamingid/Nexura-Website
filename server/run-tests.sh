#!/usr/bin/env bash
# Fresh local database, local server, full check run.
#   ./run-tests.sh                  the API checks
#   ./run-tests.sh pages <folder>   ...then the real pages in Chrome, screenshots into <folder>
# PORT and MOCK_PORT choose the ports (default 8787 and 8799), so two checkouts can run at once;
# only the server this script started is ever stopped.
set -euo pipefail
cd "$(dirname "$0")"
export CI=1 WRANGLER_SEND_METRICS=false NO_PROXY=localhost,127.0.0.1
PEPPER="dev-only-pepper-not-for-production"
PORT=${PORT:-8787}
SERVER_PID=""
BASE="http://localhost:$PORT"

stop_server() { # the server runs in its own process group (setsid), so its workerd goes with it
  if [ -n "$SERVER_PID" ]; then kill -- -"$SERVER_PID" 2>/dev/null || true; SERVER_PID=""; sleep 1; fi
}
start_server() { # $1: extra lines for .dev.vars
  stop_server
  printf 'SENSI_PEPPER="%s"\n%s\n' "$PEPPER" "${1:-}" > .dev.vars
  setsid npx wrangler dev --local --port $PORT --inspector-port $((PORT + 1000)) >> out/dev.log 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 40); do curl -s -o /dev/null --noproxy '*' "$BASE/api/me" && return; sleep 1; done
  echo "server did not start"; exit 1
}
trap stop_server EXIT

rm -rf .wrangler out && mkdir -p out
SENSI_PEPPER=$PEPPER node scripts/gen-codes.mjs test01 jeje 5 > /dev/null
SENSI_PEPPER=$PEPPER node scripts/shared-code.mjs NEXURA-SENSI-2026 "Kemasan 2026" > out/shared.sql

# The database starts empty: the server builds its own tables and catalogue on the first request.
start_server 'DEMO_PAYMENTS="no"'
npx wrangler d1 execute nexura-staging --local --command "INSERT OR IGNORE INTO sensi_players (id, name, role, image, settings) VALUES ('jeje', 'Pemain Uji', 'Tes', 'x', '[]')" > /dev/null
for f in out/test01-jeje.sql out/shared.sql; do npx wrangler d1 execute nexura-staging --local --file "$f" > /dev/null; done
node test/api.test.mjs "$BASE" "$(sed -n 2p out/test01-jeje.csv)" "$(sed -n 3p out/test01-jeje.csv)" NEXURA-SENSI-2026
# Trips to the database per sign-in and sign-up (the Worker's code against an in-memory database).
node --no-warnings test/round-trips.test.mjs

# The payment gateway, against a stand-in Duitku (test/mock-duitku.mjs) with made-up keys.
MOCK_PORT=${MOCK_PORT:-8799}; MOCK="http://localhost:$MOCK_PORT"; DCODE="DTEST"; DKEY="kunci-tes-bukan-asli"
node test/mock-duitku.mjs $MOCK_PORT $DCODE $DKEY "$BASE" >> out/mock.log 2>&1 &
MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null || true; stop_server' EXIT
GATEWAY_VARS="DUITKU_MERCHANT_CODE=\"$DCODE\"
DUITKU_API_KEY=\"$DKEY\"
DUITKU_BASE_URL=\"$MOCK\""
start_server "$GATEWAY_VARS"
npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
node test/duitku.test.mjs "$BASE" "$MOCK" $DCODE $DKEY

# A production Worker with no gateway keys and the practice setting wrongly left on.
start_server 'ENVIRONMENT="production"
DEMO_PAYMENTS="yes"'
node test/production.test.mjs "$BASE"

if [ "${1:-}" = "pages" ]; then
  # Practice payments on, as on a developer's computer, so the flow can be paid through.
  start_server 'DEMO_PAYMENTS="yes"'
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/account-pages.mjs "$BASE" "$2"
  node test/shop-pages.mjs "$BASE" "$2"
  node test/variant-pages.mjs "$BASE" "$2"
  node test/address-pages.mjs "$BASE" "$2"
  node test/payment-pages.mjs "$BASE" "$2"
  node test/reorder-pages.mjs "$BASE" "$2"
  node test/honest-pages.mjs "$BASE" "$2"
  node test/admin-pages.mjs "$BASE" "$2"
  node test/layout-pages.mjs "$BASE" "$2"
  node test/policy-pages.mjs "$BASE" "$2"
  node test/notfound-pages.mjs "$BASE" "$2"
  node test/shots.mjs "$BASE" "$2"
  start_server "$GATEWAY_VARS"
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/duitku-pages.mjs "$BASE" "$MOCK" "$2"
  node test/csp-pages.mjs "$BASE"
fi
