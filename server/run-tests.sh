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
  # Email is off unless a run asks for the outbox (wrangler.toml turns it on for staging).
  local mail='MAIL_OUTBOX="no"'
  case "${1:-}" in *MAIL_OUTBOX*) mail='';; esac
  # Likewise the shop's share of shipping: only the run that tests it turns it on.
  local ship='FREE_SHIPPING=""'
  case "${1:-}" in *FREE_SHIPPING*) ship='';; esac
  printf 'SENSI_PEPPER="%s"\n%s\n%s\n%s\n' "$PEPPER" "$mail" "$ship" "${1:-}" > .dev.vars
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
# Job applications: checks, the hand-over to the Google Sheet (a stand-in), and deletion.
node --no-warnings test/karier.test.mjs

# Shipping the shop pays for (src/free-shipping.js), as staging has it.
node --no-warnings test/free-shipping.test.mjs rules
start_server 'DEMO_PAYMENTS="yes"
FREE_SHIPPING="99000:20000, 150000:30000"
FREE_SHIPPING_ITEMS="iceglow, vortex/merah, vortex/biru, vortex/ungu"'
npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
node --no-warnings test/free-shipping.test.mjs "$BASE"

# The payment gateway, against a stand-in Duitku (test/mock-duitku.mjs) with made-up keys.
MOCK_PORT=${MOCK_PORT:-8799}; MOCK="http://localhost:$MOCK_PORT"; DCODE="DTEST"; DKEY="kunci-tes-bukan-asli"
start_mock_duitku() { node test/mock-duitku.mjs $MOCK_PORT $DCODE $DKEY "$BASE" >> out/mock.log 2>&1 & MOCK_PID=$!; }
start_mock_duitku
trap 'kill $MOCK_PID 2>/dev/null || true; stop_server' EXIT
GATEWAY_VARS="DUITKU_MERCHANT_CODE=\"$DCODE\"
DUITKU_API_KEY=\"$DKEY\"
DUITKU_BASE_URL=\"$MOCK\""
start_server "$GATEWAY_VARS"
npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
node test/duitku.test.mjs "$BASE" "$MOCK" $DCODE $DKEY
# Email with it off (as above): nothing is sent or logged, the reset and change of email refuse.
node test/mail.test.mjs off "$BASE" "$MOCK"

# Email into the outbox (test/mail.test.mjs reads it), with the gateway stand-in for payments.
MAIL_VARS="MAIL_OUTBOX=\"yes\"
ORDER_ALERT_TO=\"tim.toko@example.com, gudang@example.com\""
start_server "$GATEWAY_VARS
$MAIL_VARS"
npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
node test/mail.test.mjs on "$BASE" "$MOCK"
# The real sending code with a stand-in binding (the Worker's code run directly).
node --no-warnings test/mail-send.test.mjs

# A production Worker with no gateway keys and the practice setting wrongly left on.
start_server 'ENVIRONMENT="production"
DEMO_PAYMENTS="yes"'
node test/production.test.mjs "$BASE"

# Jubelio, against a stand-in (test/mock-jubelio.mjs) with made-up login and webhook key. It
# runs after the suites that set stock by hand, because it takes over the stock of the items
# it maps. The stand-in uses the port the Duitku one had, and hands it back at the end.
jubelio_checks() { # $1: the screenshot folder, when the pages are checked too
  kill $MOCK_PID 2>/dev/null || true; sleep 1
  JEMAIL="web@tes.invalid"; JPASS="sandi-tes-bukan-asli"; JKEY="kunci-webhook-tes-bukan-asli"
  node test/mock-jubelio.mjs $MOCK_PORT "$JEMAIL" "$JPASS" "$JKEY" "$BASE" >> out/mock-jubelio.log 2>&1 &
  MOCK_PID=$!
  # First with no Jubelio settings at all: nothing may reach the stand-in.
  start_server 'DEMO_PAYMENTS="yes"'
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node --no-warnings test/jubelio.test.mjs off "$BASE" "$MOCK" "$JKEY"
  if [ -n "${1:-}" ]; then node test/jubelio-pages.mjs off "$BASE" "$MOCK" "$1"; fi
  # The test map: three mapped rows, two rows sharing one SKU, one SKU Jubelio does not have.
  # The stand-in's location is called "Website" (with a "Website Lama" beside it, to catch a
  # loose name match); on the live shop JUBELIO_LOCATION is "Pusat", the marketplaces' stock.
  local JVARS="DEMO_PAYMENTS=\"yes\"
JUBELIO_EMAIL=\"$JEMAIL\"
JUBELIO_PASSWORD=\"$JPASS\"
JUBELIO_WEBHOOK_SECRET=\"$JKEY\"
JUBELIO_BASE_URL=\"$MOCK\"
JUBELIO_TIMEOUT_MS=\"3000\"
MAIL_OUTBOX=\"yes\"
JUBELIO_SKU_MAP_TEST='{\"vortex/merah\":\"SJP-RED-01\",\"vortex/biru\":\"SJP-BLUE-02\",\"vortex/ungu\":\"SJP-PURPLE-03\",\"hydrogel-matte/fullscreen\":\"T-SHARED\",\"hydrogel-matte/case-friendly\":\"T-SHARED\",\"iceglow/hitam\":\"FCI-HITAM\",\"iceglow/pink\":\"T-NOT-IN-JUBELIO\"}'"
  # First with no stock buffer, so the stock arithmetic is checked on Jubelio's own numbers.
  start_server "$JVARS
JUBELIO_LOCATION=\"Website\"
JUBELIO_STOCK_BUFFER=\"0\""
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node --no-warnings test/jubelio.test.mjs on "$BASE" "$MOCK" "$JKEY" "$JEMAIL" "$JPASS"
  if [ -n "${1:-}" ]; then
    npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
    node test/jubelio-pages.mjs on "$BASE" "$MOCK" "$1"
  fi
  # Then with JUBELIO_STOCK_BUFFER unset: the default buffer of 2 left to the marketplaces, and
  # the location "Pusat" as on the live shop (id -1 at the stand-in, as on the real account).
  start_server "$JVARS
JUBELIO_LOCATION=\"Pusat\""
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node --no-warnings test/jubelio.test.mjs buffer "$BASE" "$MOCK" "$JKEY"
  if [ -n "${1:-}" ]; then node test/jubelio-pages.mjs buffer "$BASE" "$MOCK" "$1"; fi
  kill $MOCK_PID 2>/dev/null || true; sleep 1
  start_mock_duitku
}

# TikTok Shop figures for the admin page (src/tiktok.js), against a stand-in data repository
# (test/mock-datarepo.mjs) with a made-up token. It has its own port, so it disturbs nothing else.
tiktok_checks() { # $1: the screenshot folder, when the page is checked too
  local DATA_PORT=${DATA_PORT:-8798}; local DATA="http://localhost:$DATA_PORT"; local DTOKEN="token-tes-bukan-asli"
  node test/mock-datarepo.mjs $DATA_PORT "$DTOKEN" tes/data-tes >> out/mock-datarepo.log 2>&1 &
  DATA_PID=$!
  trap 'kill $DATA_PID 2>/dev/null || true; kill $MOCK_PID 2>/dev/null || true; stop_server' EXIT
  # First with no token: the tab is off and nothing may reach the stand-in.
  start_server "DATA_REPO=\"tes/data-tes\"
DATA_REPO_BASE_URL=\"$DATA\""
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/tiktok.test.mjs off "$BASE" "$DATA"
  if [ -n "${1:-}" ]; then node test/tiktok-pages.mjs off "$BASE" "$DATA" "$1"; fi
  start_server "DATA_REPO_TOKEN=\"$DTOKEN\"
DATA_REPO=\"tes/data-tes\"
DATA_REPO_BASE_URL=\"$DATA\""
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/tiktok.test.mjs on "$BASE" "$DATA"
  if [ -n "${1:-}" ]; then node test/tiktok-pages.mjs on "$BASE" "$DATA" "$1"; fi
  kill $DATA_PID 2>/dev/null || true
  trap 'kill $MOCK_PID 2>/dev/null || true; stop_server' EXIT
}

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
  node test/karier-pages.mjs "$BASE" "$2"
  node test/shots.mjs "$BASE" "$2"
  start_server "$GATEWAY_VARS"
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/duitku-pages.mjs "$BASE" "$MOCK" "$2"
  # Lupa password, Ganti Email and the admin's Email tab with email on (into the outbox).
  start_server "DEMO_PAYMENTS=\"yes\"
$MAIL_VARS"
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/mail-pages.mjs "$BASE" "$2"
  tiktok_checks "$2"
  jubelio_checks "$2"
  # Last: every page once more under the content policy (Jubelio off again, as on the live shop today).
  start_server "$GATEWAY_VARS"
  npx wrangler d1 execute nexura-staging --local --command "DELETE FROM rate_events" > /dev/null
  node test/csp-pages.mjs "$BASE"
else
  tiktok_checks
  jubelio_checks
fi
