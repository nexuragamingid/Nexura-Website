// How many trips to the database signing in and signing up take.   node test/round-trips.test.mjs
// On the live site every trip is a network call of 100-200 ms, so the count is what the visitor
// waits for. The Worker's own code runs here against an in-memory SQLite that counts each
// first/run/all/batch as one trip, the way D1 bills them. Needs src/generated.js (any build).
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };

// The part of D1's interface the Worker uses.
const sqlite = new DatabaseSync(':memory:');
let trips = 0;
const reads = (q) => /^\s*(SELECT|WITH)\b/i.test(q);
function statement(q, params = []) {
  const exec = () => {
    const st = sqlite.prepare(q);
    if (reads(q)) return { results: st.all(...params).map((r) => ({ ...r })), meta: { changes: 0 } };
    return { results: [], meta: { changes: Number(st.run(...params).changes) } };
  };
  return {
    exec,
    bind: (...p) => statement(q, p),
    first: async () => { trips += 1; return exec().results[0] ?? null; },
    all: async () => { trips += 1; return exec(); },
    run: async () => { trips += 1; return exec(); },
  };
}
const db = {
  prepare: (q) => statement(q),
  async batch(list) { // one trip, one transaction
    trips += 1;
    sqlite.exec('BEGIN');
    try { const out = list.map((s) => s.exec()); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  },
};
const env = { DB: db };
const BASE = 'http://localhost';

function browser() {
  const jar = new Map();
  return async function call(method, path, body) {
    const before = trips;
    const res = await worker.fetch(new Request(BASE + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body ? JSON.stringify(body) : undefined,
    }), env);
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (pair.slice(i + 1) === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    call.jar = jar;
    return { status: res.status, data: await res.json(), trips: trips - before };
  };
}
const count = (q, ...p) => sqlite.prepare(q).get(...p).n;
const addr = { name: 'Ani Wijaya', phone: '081234567890', street: 'Jl. Kemang Raya No. 12', city: 'Jakarta Selatan', postal: '12730' };
const cart = { items: [{ id: 'iceglow', variant: 'ungu', qty: 1 }], courier: 'reguler', insured: false, pay: 'qris', address: addr, email: 'tamu@example.com' };

await browser()('GET', '/api/me'); // the first request builds the tables; not part of any count below

console.log('Sign-up');
const ani = browser();
let r = await ani('POST', '/api/auth/signup', { name: 'Ani Wijaya', email: 'ani@example.com', password: 'rahasia-ani-1' });
check('a new account: 2 trips (the limit, then everything else at once)', r.status === 201 && r.trips === 2, `${r.status}, ${r.trips} trips`);
check('...and the browser is signed in', (await ani('GET', '/api/me')).data.user?.email === 'ani@example.com');
check('...and the attempt was counted', count("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'signup:local'") === 1);

const tamu = browser();
r = await tamu('POST', '/api/orders', cart);
const guestOrder = r.data.order.id;
r = await tamu('POST', '/api/auth/signup', { name: 'Budi Santoso', email: 'budi@example.com', password: 'rahasia-budi-1' });
check('a guest with an order signing up: still 2 trips', r.status === 201 && r.trips === 2, `${r.status}, ${r.trips} trips`);
r = await tamu('GET', '/api/orders');
check('...their order moved into the account, and the guest id is given up', r.data.orders.length === 1 && r.data.orders[0].id === guestOrder && !tamu.jar.has('nx_guest') && tamu.jar.has('nx_session'));

const dupe = browser();
r = await dupe('POST', '/api/orders', cart);
const dupeOrder = r.data.order.id;
const [users, sessions, events] = [count('SELECT COUNT(*) AS n FROM users'), count('SELECT COUNT(*) AS n FROM sessions'), count("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'signup:local'")];
r = await dupe('POST', '/api/auth/signup', { name: 'Ani Palsu', email: 'ANI@example.com', password: 'apa-saja-123' });
check('an email already in use: refused, nothing made', r.status === 409 && r.data.error === 'email_exists' && count('SELECT COUNT(*) AS n FROM users') === users && count('SELECT COUNT(*) AS n FROM sessions') === sessions, JSON.stringify(r.data));
check('...the attempt still counts towards the limit', count("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'signup:local'") === events + 1);
check('...and the browser keeps its guest id and gets no session', dupe.jar.has('nx_guest') && !dupe.jar.has('nx_session') && (await dupe('GET', `/api/orders/${dupeOrder}`)).status === 200);

console.log('Sign-in');
const laptop = browser();
r = await laptop('POST', '/api/auth/login', { email: 'ani@example.com', password: 'rahasia-ani-1' });
check('the right password: 2 trips (limits and account, then the session)', r.status === 200 && r.trips === 2, `${r.status}, ${r.trips} trips`);
check('...and the browser is signed in', (await laptop('GET', '/api/me')).data.user?.email === 'ani@example.com');
r = await dupe('POST', '/api/auth/login', { email: 'ani@example.com', password: 'rahasia-ani-1' });
check('a guest with an order signing in: still 2 trips, and the order moves', r.status === 200 && r.trips === 2 && (await dupe('GET', '/api/orders')).data.orders.some((o) => o.id === dupeOrder) && !dupe.jar.has('nx_guest'), `${r.status}, ${r.trips} trips`);
const wrong = await browser()('POST', '/api/auth/login', { email: 'budi@example.com', password: 'tebakan' });
const unknown = await browser()('POST', '/api/auth/login', { email: 'tidak.ada@example.com', password: 'tebakan' });
check('a wrong password: 2 trips, no session', wrong.status === 401 && wrong.trips === 2, `${wrong.status}, ${wrong.trips} trips`);
check('an unknown email: the same answer in the same number of trips', unknown.status === 401 && unknown.data.error === wrong.data.error && unknown.trips === wrong.trips, `${unknown.status}, ${unknown.trips} trips`);
check('...each noted against the email-and-address pair and against the address', count("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'login:budi@example.com|local'") === 1 && count("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'login:ip:local'") === 2);
for (let i = 0; i < 4; i += 1) await browser()('POST', '/api/auth/login', { email: 'budi@example.com', password: `tebakan-${i}` });
r = await browser()('POST', '/api/auth/login', { email: 'budi@example.com', password: 'rahasia-budi-1' });
check('past the limit: cut off in 1 trip, even with the right password', r.status === 429 && r.trips === 1, `${r.status}, ${r.trips} trips`);
r = await browser()('POST', '/api/auth/login', { email: 'tidak.ada.2@example.com', password: 'x' });
check('...while another email from the same place is still answered', r.status === 401);
sqlite.exec("DELETE FROM rate_events WHERE bucket LIKE 'login:mail:%'");
const n = count("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = 'login:ip:local'");
sqlite.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${30 - n}) INSERT INTO rate_events (bucket, at) SELECT 'login:ip:local', ${Date.now()} FROM c`);
r = await browser()('POST', '/api/auth/login', { email: 'ani@example.com', password: 'rahasia-ani-1' });
check('30 misses from one address: that address is cut off whatever the email', r.status === 429, String(r.status));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
