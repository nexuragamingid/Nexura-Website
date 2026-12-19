// The Jubelio connection, end to end, against the stand-in in test/mock-jubelio.mjs.
//   node test/jubelio.test.mjs off <worker base> <mock base> <webhook key>
//       the Worker has NO Jubelio settings: everything must be as it was, nothing reaches Jubelio
//   node test/jubelio.test.mjs on <worker base> <mock base> <webhook key> <email> <password>
//       the Worker has them, and a test SKU map (see run-tests.sh):
//       vortex merah/biru/ungu -> three items of one group; hydrogel-matte fullscreen AND
//       case-friendly -> the one SKU T-SHARED; iceglow hitam -> an item; iceglow pink -> a SKU
//       Jubelio does not have; everything else unmapped.
//       (run with JUBELIO_STOCK_BUFFER="0", so the numbers below are Jubelio's own)
//   node test/jubelio.test.mjs buffer <worker base> <mock base> <webhook key>
//       after "on", the same settings but JUBELIO_STOCK_BUFFER unset: the default buffer of 2
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';

const [PHASE, BASE, MOCK, KEY, EMAIL, PASSWORD] = process.argv.slice(2);
const sqlRun = (command, json = false) => execSync(`npx wrangler d1 execute nexura-staging --local ${json ? '--json ' : ''}--command "${command}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();
const sql = (command) => sqlRun(command);
const rows = (command) => JSON.parse(sqlRun(command, true))[0].results;
let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Work started behind an answer (a delivery, a sync) is waited for, not guessed at.
async function until(test, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) { const v = await test(); if (v || Date.now() > end) return v; await wait(150); }
}

function browser() {
  const jar = new Map();
  return async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: body !== undefined ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (pair.slice(i + 1) === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    let data = null; try { data = await res.json(); } catch { /* none */ }
    return { status: res.status, data };
  };
}
const mock = async (path, body) => (await fetch(MOCK + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const tick = async () => (await fetch(`${BASE}/cdn-cgi/handler/scheduled`)).status; // the every-5-minutes job
const sign = (text, key = KEY) => createHash('sha256').update(text + key).digest('hex');
// What anyone on the internet can send to the webhook address.
const post = async (text, headers = {}) => { const r = await fetch(`${BASE}/api/jubelio/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: text }); return r.status; };

const stamp = Date.now();
const mail = `opsjubelio.${PHASE}.${stamp}@example.com`;
const addr = { name: 'Sari Wulandari', phone: '081298765432', street: 'Jl. Kenanga No. 12 RT 03/04', city: 'Kota Tangerang', postal: '15111' };
const admin = browser(); const buyer = browser();
await admin('POST', '/api/auth/signup', { name: 'Ops Jubelio', email: mail, password: 'rahasia-ops-1' });
sql(`UPDATE users SET is_admin = 1 WHERE email = '${mail}'`);
await buyer('POST', '/api/auth/signup', { name: 'Sari Wulandari', email: `sari.${PHASE}.${stamp}@example.com`, password: 'rahasia-sari-1' });
const stockRow = async (product, variant) => (await admin('GET', '/api/admin/stock')).data.stock.find((x) => x.product === product && x.variant === variant);
const qty = async (product, variant) => (await stockRow(product, variant)).qty;
const cart = (items, extra = {}) => ({ items, courier: 'reguler', insured: false, pay: 'qris', address: addr, ...extra });
const line = (id, variant, n = 1, phoneModel) => ({ id, ...(variant ? { variant } : {}), qty: n, ...(phoneModel ? { phoneModel } : {}) });
const place = async (who, items, extra) => { const r = await who('POST', '/api/orders', cart(items, extra)); if (r.status !== 201) throw new Error(`order failed: ${r.status} ${JSON.stringify(r.data)}`); return r.data.order; };
const pay = (who, id) => who('POST', '/api/payments/demo/pay', { id });
const adminOrder = async (id) => (await admin('GET', '/api/admin/orders')).data.orders.find((o) => o.id === id);
const state = () => mock('/__state');
const inJubelio = async (id) => (await state()).orders.filter((o) => o.ref_no === id);
const jb = async () => (await admin('GET', '/api/admin/jubelio')).data;
const clearLimits = () => sql('DELETE FROM rate_events');
const OFF_FILE = new URL('../out/jubelio-off-order.txt', import.meta.url);

/* ====================================================================================== */
if (PHASE === 'off') {
  console.log('Without the Jubelio settings');
  const before = (await state()).calls.length;
  let r = await admin('GET', '/api/admin/jubelio');
  check('the admin page is told Jubelio is off, and nothing more', r.status === 200 && JSON.stringify(r.data) === '{"on":false}', JSON.stringify(r.data));
  r = await admin('POST', '/api/admin/jubelio/retry', {});
  check('"Coba lagi" has nothing to do', r.status === 409 && r.data.error === 'jubelio_off', `${r.status}`);
  const body = JSON.stringify({ action: 'update-qty', item_group_id: 9100, item_ids: [], location_id: 7 });
  check('a correctly signed webhook is not accepted', await post(body, { 'webhook-signature': sign(body) }) === 503);
  await admin('PUT', '/api/admin/stock', { items: [{ product: 'vortex', variant: 'merah', qty: 11 }, { product: 'hydrogel-matte', variant: 'fullscreen', qty: 5 }, { product: 'hydrogel-matte', variant: 'case-friendly', qty: 9 }] });
  const row = await stockRow('vortex', 'merah');
  check('stock is typed in by hand as before, for every product', row.qty === 11 && row.jubelio === undefined, JSON.stringify(row));
  const o = await place(buyer, [line('vortex', 'merah'), line('hydrogel-matte', 'fullscreen', 1, 'Poco X6 Pro')]);
  check('two options of one hydrogel keep separate stock', await qty('hydrogel-matte', 'fullscreen') === 4 && await qty('hydrogel-matte', 'case-friendly') === 9);
  r = await pay(buyer, o.id);
  const seen = await adminOrder(o.id);
  check('a paid order carries nothing about Jubelio', r.status === 200 && seen.status === 'paid' && seen.jubelio === undefined, JSON.stringify(seen.jubelio));
  check('the scheduled job runs', await tick() === 200);
  await wait(500);
  check('not one request reached Jubelio', (await state()).calls.length === before, String((await state()).calls.length - before));
  writeFileSync(OFF_FILE, o.id);

  console.log('The pieces on their own');
  const { verifyWebhook, SIGNATURE_HEADERS, configured, skuOf, stockRows, stockBuffer, siteStock } = await import('../src/jubelio.js');
  const env = { JUBELIO_WEBHOOK_SECRET: 'kunci-uji' };
  const H = (h) => new Headers(h);
  const text = '{"action":"update-qty","item_ids":[1]}';
  const hexOf = createHash('sha256').update(text + 'kunci-uji').digest('hex');
  const b64Of = createHash('sha256').update(text + 'kunci-uji').digest('base64');
  check('configured needs all four settings', !configured({}) && !configured({ JUBELIO_EMAIL: 'a', JUBELIO_PASSWORD: 'b', JUBELIO_WEBHOOK_SECRET: 'c' }) && configured({ JUBELIO_EMAIL: 'a', JUBELIO_PASSWORD: 'b', JUBELIO_WEBHOOK_SECRET: 'c', JUBELIO_LOCATION: 'Website' }));
  check('signature: accepted under each assumed header name', (await Promise.all(SIGNATURE_HEADERS.map((h) => verifyWebhook(env, H({ [h]: hexOf }), text)))).every((v) => v.ok));
  check('signature: accepted as hex in capitals and as base64', (await verifyWebhook(env, H({ 'webhook-signature': hexOf.toUpperCase() }), text)).ok && (await verifyWebhook(env, H({ 'webhook-signature': b64Of }), text)).ok);
  check('signature: the body re-serialised is accepted too', (await verifyWebhook(env, H({ 'webhook-signature': hexOf }), '{ "action": "update-qty", "item_ids": [1] }')).ok);
  check('signature: JUBELIO_SIGNATURE_HEADER names the one header to read', (await verifyWebhook({ ...env, JUBELIO_SIGNATURE_HEADER: 'X-Jubelio-Sign' }, H({ 'x-jubelio-sign': hexOf }), text)).ok
    && !(await verifyWebhook({ ...env, JUBELIO_SIGNATURE_HEADER: 'X-Jubelio-Sign' }, H({ 'webhook-signature': hexOf }), text)).ok);
  const refusals = [
    await verifyWebhook(env, H({}), text),
    await verifyWebhook(env, H({ 'webhook-signature': createHash('sha256').update(text).digest('hex') }), text), // no key
    await verifyWebhook(env, H({ 'webhook-signature': hexOf }), text.replace('1', '2')),
    await verifyWebhook(env, H({ 'webhook-signature': hexOf.slice(0, 63) }), text),
    await verifyWebhook({}, H({ 'webhook-signature': createHash('sha256').update(text + 'undefined').digest('hex') }), text),
  ];
  check('signature: missing, keyless, changed body, cut short, or no secret set: all refused', refusals.every((v) => !v.ok) && refusals[0].reason === 'no_signature' && refusals[2].reason === 'wrong_signature', JSON.stringify(refusals));
  const on = { JUBELIO_EMAIL: 'a', JUBELIO_PASSWORD: 'b', JUBELIO_WEBHOOK_SECRET: 'c', JUBELIO_LOCATION: '7' };
  check('JUBELIO_BASE_URL and the test SKU map are honoured for localhost only',
    skuOf({ ...on, JUBELIO_BASE_URL: 'http://localhost:8799', JUBELIO_SKU_MAP_TEST: '{"reflex/merah":"X-1"}' }, 'reflex', 'merah') === 'X-1'
    && skuOf({ ...on, JUBELIO_BASE_URL: 'https://example.com', JUBELIO_SKU_MAP_TEST: '{"reflex/merah":"X-1"}' }, 'reflex', 'merah') === 'SJR-MERAH'
    && skuOf({ ...on, JUBELIO_SKU_MAP_TEST: '{"reflex/merah":"X-1"}' }, 'reflex', 'merah') === 'SJR-MERAH');
  check('with Jubelio off no row has a SKU and every row stands alone', skuOf({}, 'vortex', 'merah') === null && JSON.stringify(stockRows({}, 'hydrogel-clear', 'fullscreen')) === '[["hydrogel-clear","fullscreen"]]');
  // The real map (src/jubelio-skus.js) against the real catalogue (assets/js/data.js).
  const { SKU_MAP } = await import('../src/jubelio-skus.js');
  const win = {}; vm.runInNewContext(readFileSync(new URL('../../assets/js/data.js', import.meta.url), 'utf8'), { window: win });
  const known = new Set(win.NEXURA.products.flatMap((p) => (p.colors?.length ? p.colors.map((c) => `${p.id}/${c.id}`) : [`${p.id}/`])));
  const strangers = Object.keys(SKU_MAP).filter((k) => !known.has(k));
  check('every row of the SKU map is a product and variant the site sells', strangers.length === 0 && Object.keys(SKU_MAP).length > 0, strangers.join(', '));
  const never = ['HDL-PVC-03', 'SJP-UNGU-03', 'SJP-BUNDLE-04', 'FHD-PUTIH-002', 'FHD-UNGU-001'];
check('...none of them the test item or an alternative listing, and every row the site sells is mapped once', !Object.values(SKU_MAP).some((x) => never.includes(x)) && Object.keys(SKU_MAP).length === known.size && new Set(Object.values(SKU_MAP)).size === known.size, `${Object.keys(SKU_MAP).length} of ${known.size}`);
check('...and every SKU in it is a plain item code', Object.values(SKU_MAP).every((s) => typeof s === 'string' && /^[A-Z0-9][A-Z0-9-]{2,30}$/.test(s)));

  // The buffer left to the marketplaces, which sell from the same Jubelio stock ("Pusat").
  check('buffer: available 10, buffer 2 -> the site sells 8', siteStock(10, 2) === 8 && siteStock(10, stockBuffer({ JUBELIO_STOCK_BUFFER: '2' })) === 8);
  check('buffer: available 2, buffer 2 -> 0', siteStock(2, 2) === 0);
  check('buffer: available 1 (or oversold, -1), buffer 2 -> 0, never below', siteStock(1, 2) === 0 && siteStock(-1, 2) === 0 && Object.is(siteStock(1, 2), 0));
  const bufferOf = (v) => stockBuffer(v === undefined ? {} : { JUBELIO_STOCK_BUFFER: v });
  const odd = [undefined, '', '  ', 'dua', '-1', '-5', '1.5', 'NaN', 'Infinity', '2e3', null];
  check('buffer: unset, empty, negative, fractional or not a number -> 2', odd.every((v) => bufferOf(v) === 2), JSON.stringify(odd.map(bufferOf)));
  check('buffer: a valid whole number is used as set, 0 included', bufferOf('0') === 0 && bufferOf(' 5 ') === 5 && bufferOf(3) === 3 && siteStock(10, bufferOf('0')) === 10);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

/* ====================================================================================== */
// Run after "on", on a server restarted WITHOUT JUBELIO_STOCK_BUFFER: the default buffer of 2.
if (PHASE === 'buffer') {
  console.log('The stock buffer left to the marketplaces (default 2), at "Pusat" (id -1, as on the real account)');
  sql("UPDATE orders SET status = 'expired' WHERE status = 'pending'");
  const PUSAT = -1;
  const setStock = (sku, available) => mock('/__stock', { sku, available, location: PUSAT });
  const hook = (body) => mock('/__webhook', { location: PUSAT, ...body });
  // GET /locations/ refused: the location is found by name in the `locations` of GET /inventory/.
  await mock('/__shape', { locations: 'error' });
  // SKUs with no paid order still waiting for Jubelio, so nothing else is held on them.
  for (const [sku, n] of [['FCI-HITAM', 10], ['SJP-BLUE-02', 2], ['SJP-PURPLE-03', 1], ['T-SHARED', 3]]) await setStock(sku, n);
  check('the scheduled job runs', await tick() === 200);
  const where = rows("SELECT value FROM jubelio_state WHERE key = 'location'")[0];
  check('"Pusat" is found by name, with its id -1 (a negative id is a real id)', Boolean(where) && JSON.parse(where.value).id === -1 && JSON.parse(where.value).name === 'Pusat' && (await jb()).sync.ok === true, where && where.value);
  check('full sync: Jubelio 10 available, buffer 2 -> the site shows 8', await qty('iceglow', 'hitam') === 8, String(await qty('iceglow', 'hitam')));
  check('full sync: Jubelio 2 -> 0', await qty('vortex', 'biru') === 0, String(await qty('vortex', 'biru')));
  check('full sync: Jubelio 1 -> 0, never below', await qty('vortex', 'ungu') === 0, String(await qty('vortex', 'ungu')));
  check('full sync: two rows sharing a SKU both get Jubelio 3 - 2 = 1', await qty('hydrogel-matte', 'fullscreen') === 1 && await qty('hydrogel-matte', 'case-friendly') === 1);
  await setStock('FCI-HITAM', 7);
  let r = await hook({ action: 'update-qty', sku: 'FCI-HITAM' });
  check('webhook: Jubelio now 7 -> the site shows 5', r.status === 200 && await until(async () => await qty('iceglow', 'hitam') === 5) === true, String(await qty('iceglow', 'hitam')));
  await setStock('SJP-BLUE-02', 9);
  await hook({ action: 'update-qty', sku: 'SJP-BLUE-02' });
  check('webhook: Jubelio 9 -> 7', await until(async () => await qty('vortex', 'biru') === 7) === true, String(await qty('vortex', 'biru')));
  await setStock('SJP-BLUE-02', 1);
  await hook({ action: 'update-qty', sku: 'SJP-BLUE-02' });
  check('webhook: Jubelio 1 -> 0, never below', await until(async () => await qty('vortex', 'biru') === 0) === true, String(await qty('vortex', 'biru')));
  check('Jubelio\'s own figure is kept as read (the buffer is the site\'s only)', (await state()).items.find((i) => i.sku === 'FCI-HITAM').pusat === 7);
  await setStock('SJP-BLUE-02', 6);
  await mock('/__webhook', { action: 'update-qty', sku: 'SJP-BLUE-02', location: 7 });
  await wait(1200);
  check('a change at another location (Website, 7) is not ours', await qty('vortex', 'biru') === 0, String(await qty('vortex', 'biru')));
  await mock('/__shape', { locations: 'ok' });
  r = await admin('GET', '/api/admin/jubelio');
  check('the admin status carries the buffer in force', r.status === 200 && r.data.buffer === 2, JSON.stringify(r.data.buffer));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

/* ====================================================================================== */
// Orders other suites left waiting would count as units the site is holding.
sql("UPDATE orders SET status = 'expired' WHERE status = 'pending'");
sql("INSERT OR REPLACE INTO promos (code, label, off) VALUES ('UJIPROMO15', 'Uji promo', 5000)");
const setStock = (sku, available, location) => mock('/__stock', { sku, available, ...(location ? { location } : {}) });
const hook = (body) => mock('/__webhook', body);
for (const [sku, n] of [['SJP-RED-01', 12], ['SJP-BLUE-02', 0], ['SJP-PURPLE-03', -1], ['T-SHARED', 6], ['FCI-HITAM', 4]]) await setStock(sku, n);
await admin('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'pink', qty: 13 }, { product: 'reflex', variant: 'merah', qty: 10 }] });

console.log('Logging in');
let s0 = await state();
check('the scheduled job runs with Jubelio on', await tick() === 200);
let s = await state();
check('the first call logs in, once', s.logins - s0.logins === 1, String(s.logins - s0.logins));
check('...and every later call carries the token', s.calls.filter((c) => c.path !== '/login').length > 3);
await tick();
check('the token is kept between requests: no second login', (await state()).logins === s.logins);
const stored = rows("SELECT value FROM jubelio_state WHERE key = 'token'")[0];
check('...it is in the database, which no page can read', Boolean(stored) && JSON.parse(stored.value).token.startsWith('tes-token-'));
await mock('/__mode', { expireTokens: true });
await setStock('SJP-RED-01', 11);
await tick();
check('Jubelio answers 401: one new login, and the call goes through', (await state()).logins === s.logins + 1 && await qty('vortex', 'merah') === 11, `${(await state()).logins - s.logins} logins, qty ${await qty('vortex', 'merah')}`);
s = await state();
sql(`UPDATE jubelio_state SET value = json_set(value, '$.at', ${Date.now() - 11.5 * 3600 * 1000}) WHERE key = 'token'`);
await tick();
check('a token nearly 12 hours old is renewed before Jubelio refuses it', (await state()).logins === s.logins + 1);
s = await state();
await mock('/__mode', { expireTokens: true });
await setStock('SJP-RED-01', 12);
const burst = await Promise.all(Array.from({ length: 8 }, () => hook({ action: 'update-qty', sku: 'SJP-RED-01' })));
await until(async () => await qty('vortex', 'merah') === 12);
await wait(1500);
check('eight calls at once with a dead token: all answered, ONE login between them', burst.every((b) => b.status === 200) && (await state()).logins === s.logins + 1 && await qty('vortex', 'merah') === 12, `${(await state()).logins - s.logins} logins`);
s = await state();
await mock('/__mode', { expireTokens: true, wrongPassword: true });
await tick();
let st = await jb();
check('a refused password is reported in plain terms', st.sync.ok === false && st.sync.error.code === 'login_failed', JSON.stringify(st.sync));
await tick(); await tick();
check('...and is not tried again and again (logins are limited)', (await state()).logins === s.logins + 1, String((await state()).logins - s.logins));
await mock('/__mode', {});
sql("DELETE FROM jubelio_state WHERE key = 'login_block'");
await tick();
st = await jb();
check('with the password right again, the next run logs in and syncs', st.sync.ok === true && Date.now() - st.sync.at < 20000, JSON.stringify(st.sync));

console.log('A login Jubelio refuses for another reason');
let jr;
const itemRows = () => JSON.stringify(rows('SELECT sku, item_id, item_group_id, note FROM jubelio_items ORDER BY sku'));
const forceLogin = () => sql("DELETE FROM jubelio_state WHERE key IN ('token', 'login_block')");
const blocked = () => rows("SELECT key FROM jubelio_state WHERE key = 'login_block'").length > 0;
await clearLimits();
const syncedAt = st.sync.at;
const itemsBefore = itemRows();
sql('UPDATE jubelio_items SET checked_at = 0'); // every SKU due for a look-up
await mock('/__mode', { expireTokens: true, loginError: { status: 500, message: 'Database timeout on auth service' } });
forceLogin();
s = await state();
jr = await admin('POST', '/api/admin/jubelio/retry', {});
check('a 500 at login that is not "wrong password" is its own error, with the status and Jubelio\'s words', jr.status === 200 && jr.data.sync.ok === false && jr.data.sync.error.code === 'login_error' && jr.data.sync.error.status === 500 && jr.data.sync.error.detail === 'Database timeout on auth service', JSON.stringify(jr.data.sync));
check('...the last synced time stays as it was', jr.data.sync.at === syncedAt, `${jr.data.sync.at} vs ${syncedAt}`);
check('...no SKU is marked unknown, none changed', itemRows() === itemsBefore && jr.data.unknownSkus.length === 1 && jr.data.unknownSkus[0].sku === 'T-NOT-IN-JUBELIO' && !jr.data.unknownSkus[0].problem, itemRows());
check('...ONE login attempt for the whole round, and no login block (it is not a wrong password)', (await state()).logins - s.logins === 1 && !blocked(), `${(await state()).logins - s.logins} logins`);

// The real staging case: nothing known yet, and Jubelio answers 500 with code "Email not confirmed".
sql('DELETE FROM jubelio_items');
sql("DELETE FROM jubelio_state WHERE key IN ('sync', 'token', 'login_block')");
await clearLimits();
await mock('/__mode', { loginError: { status: 500, code: 'Email not confirmed' } });
jr = await admin('POST', '/api/admin/jubelio/retry', {});
check('first sync, login refused with code "Email not confirmed": that code is reported, not the generic message', jr.data.sync && jr.data.sync.ok === false && jr.data.sync.error.code === 'login_error' && jr.data.sync.error.status === 500 && jr.data.sync.error.detail === 'Email not confirmed', JSON.stringify(jr.data.sync));
check('...the stock is never reported as synced', jr.data.sync.at === null, JSON.stringify(jr.data.sync));
check('...and no SKU is marked "Jubelio does not have it"', rows('SELECT COUNT(*) AS n FROM jubelio_items')[0].n === 0 && jr.data.unknownSkus.length === 6 && jr.data.unknownSkus.every((u) => !u.checked && !u.problem), JSON.stringify(jr.data.unknownSkus.map((u) => [u.sku, u.checked])));
check('..."Email not confirmed" does not block the next login', !blocked());
s = await state();
await tick();
check('...so the next run tries again, once', (await state()).logins - s.logins === 1 && (await jb()).sync.error.detail === 'Email not confirmed', String((await state()).logins - s.logins));

// Logged in, but every SKU look-up fails: nothing known, and Jubelio is still asked before "synced".
await mock('/__mode', {});
const allSkus = ['SJP-RED-01', 'SJP-BLUE-02', 'SJP-PURPLE-03', 'T-SHARED', 'FCI-HITAM', 'T-NOT-IN-JUBELIO'];
for (const sku of allSkus) await mock('/__skufail', { sku, status: 502, message: 'Bad gateway' });
await clearLimits();
s = await state();
jr = await admin('POST', '/api/admin/jubelio/retry', {});
const asked = (await state()).calls.slice(s.calls.length).map((x) => x.path);
check('with no SKU known, a sync is only reported done after Jubelio really answered', jr.data.sync.ok === true && asked.includes('/login') && asked.includes('/locations/'), asked.join(' '));
check('...and SKUs whose look-up failed are Jubelio errors, not "Jubelio does not have it"', jr.data.unknownSkus.length === 6 && jr.data.unknownSkus.every((u) => u.checked && u.problem && u.problem.code === 'server_error' && u.problem.status === 502 && u.problem.detail === 'Bad gateway'), JSON.stringify(jr.data.unknownSkus[0]));
for (const sku of allSkus) await mock('/__skufail', { sku });
await clearLimits();
jr = await admin('POST', '/api/admin/jubelio/retry', {});
check('Jubelio answering again: every SKU is looked up again and synced', jr.data.sync.ok === true && Date.now() - jr.data.sync.at < 20000 && jr.data.unknownSkus.length === 1 && jr.data.unknownSkus[0].sku === 'T-NOT-IN-JUBELIO' && !jr.data.unknownSkus[0].problem && await qty('vortex', 'merah') === 12, JSON.stringify(jr.data.unknownSkus));

console.log('One SKU\'s error after a good login');
await mock('/__skufail', { sku: 'SJP-BLUE-02', status: 502, message: 'Bad gateway' });
await mock('/__skufail', { sku: 'T-NOT-IN-JUBELIO', status: 503, message: 'Upstream busy' });
const blueBefore = rows("SELECT item_id FROM jubelio_items WHERE sku = 'SJP-BLUE-02'")[0].item_id;
sql('UPDATE jubelio_items SET checked_at = 0');
await clearLimits();
jr = await admin('POST', '/api/admin/jubelio/retry', {});
check('a 5xx for a known SKU: it stays known, and the sync goes on for all', jr.data.sync.ok === true && rows("SELECT item_id FROM jubelio_items WHERE sku = 'SJP-BLUE-02'")[0].item_id === blueBefore && blueBefore != null && !jr.data.unknownSkus.some((u) => u.sku === 'SJP-BLUE-02'), JSON.stringify(jr.data.unknownSkus));
const busy = jr.data.unknownSkus.find((u) => u.sku === 'T-NOT-IN-JUBELIO');
check('a 5xx for a SKU not known: a Jubelio error with its status and words, not "Jubelio does not have it"', jr.data.unknownSkus.length === 1 && busy.problem && busy.problem.code === 'server_error' && busy.problem.status === 503 && busy.problem.detail === 'Upstream busy', JSON.stringify(busy));
await mock('/__skufail', { sku: 'SJP-BLUE-02' });
await mock('/__skufail', { sku: 'T-NOT-IN-JUBELIO' });
await clearLimits();
jr = await admin('POST', '/api/admin/jubelio/retry', {});
const gone = jr.data.unknownSkus.find((u) => u.sku === 'T-NOT-IN-JUBELIO');
check('a genuine 404 marks that SKU, and only it, as one Jubelio does not have', jr.data.unknownSkus.length === 1 && gone.checked === true && !gone.problem, JSON.stringify(jr.data.unknownSkus));

console.log('How Jubelio answers a SKU look-up');
const knownIds = () => JSON.stringify(rows('SELECT sku, item_id, item_group_id FROM jubelio_items WHERE item_id IS NOT NULL ORDER BY sku'));
s = await state();
const mockIds = JSON.stringify(s.items.filter((i) => ['FCI-HITAM', 'SJP-BLUE-02', 'SJP-PURPLE-03', 'SJP-RED-01', 'T-SHARED'].includes(i.sku)).sort((a, b) => (a.sku < b.sku ? -1 : 1)).map((i) => ({ sku: i.sku, item_id: i.item_id, item_group_id: i.group })));
const lookUp = async () => { sql('UPDATE jubelio_items SET checked_at = 0'); await clearLimits(); const before = (await state()).calls.length; const res = await admin('POST', '/api/admin/jubelio/retry', {}); return { res, asked: (await state()).calls.slice(before).map((x) => x.path) }; };
let look = await lookUp();
check('by-sku answering the group WITHOUT a variant list (the real shape): each item is found in the variants of /inventory/items/?q=', knownIds() === mockIds && look.asked.includes('/inventory/items/') && look.res.data.sync.ok === true, `${knownIds()} vs ${mockIds}`);
const units = rows('SELECT DISTINCT unit FROM jubelio_items WHERE item_id IS NOT NULL').map((x) => x.unit);
check('...with the selling unit from by-sku\'s answer for the same group (the list does not give it)', units.length === 1 && units[0] === 'Pcs', JSON.stringify(units));
check('...a search that finds only a near miss (T-NOT-IN-JUBELIO-2) is not the SKU: only an exact item code counts', look.res.data.unknownSkus.length === 1 && look.res.data.unknownSkus[0].sku === 'T-NOT-IN-JUBELIO' && !look.res.data.unknownSkus[0].problem, JSON.stringify(look.res.data.unknownSkus));
await mock('/__shape', { bySku: 'product_skus' });
look = await lookUp();
check('the documented shape (variants in product_skus) still resolves, with no list search for the known SKUs', knownIds() === mockIds && look.asked.filter((x) => x === '/inventory/items/').length === 1, look.asked.join(' '));
await mock('/__shape', { bySku: 'real' });
await clearLimits();
st = await jb();

console.log('Stock follows Jubelio');
check('a mapped row shows what Jubelio has available at the website location', await qty('vortex', 'merah') === 12 && await qty('iceglow', 'hitam') === 4);
check('...the Website location, not another one whose name contains it or the main warehouse', (await state()).items.find((i) => i.sku === 'FCI-HITAM').available === 4);
check('none available: 0; oversold in Jubelio (available -1): 0, never below', await qty('vortex', 'biru') === 0 && await qty('vortex', 'ungu') === 0);
check('two rows with one SKU show the same number', await qty('hydrogel-matte', 'fullscreen') === 6 && await qty('hydrogel-matte', 'case-friendly') === 6);
check('an unmapped row and a row whose SKU Jubelio does not have keep their own numbers', await qty('reflex', 'merah') === 10 && await qty('iceglow', 'pink') === 13);
let row = await stockRow('vortex', 'merah');
check('the admin table says where a mapped number comes from', row.jubelio === 'SJP-RED-01' && (await stockRow('reflex', 'merah')).jubelio === undefined && (await stockRow('iceglow', 'pink')).jubelio === undefined, JSON.stringify(row));
let r = await admin('PUT', '/api/admin/stock', { items: [{ product: 'reflex', variant: 'merah', qty: 9 }, { product: 'vortex', variant: 'merah', qty: 50 }] });
check('a mapped number cannot be typed over by hand (nothing in that save is written)', r.status === 409 && r.data.error === 'stock_from_jubelio' && await qty('vortex', 'merah') === 12 && await qty('reflex', 'merah') === 10, `${r.status} ${JSON.stringify(r.data)}`);
r = await admin('PUT', '/api/admin/stock', { items: [{ product: 'reflex', variant: 'merah', qty: 9 }, { product: 'iceglow', variant: 'pink', qty: 14 }] });
check('unmapped rows, and rows with a SKU Jubelio does not know, stay editable', r.status === 200 && await qty('reflex', 'merah') === 9 && await qty('iceglow', 'pink') === 14, String(r.status));

await setStock('FCI-HITAM', null);
await tick();
check('an item Jubelio has never had at the website location (a new, empty location) is out of stock', await qty('iceglow', 'hitam') === 0);
await setStock('FCI-HITAM', 4);
await setStock('SJP-RED-01', 9);
r = await hook({ action: 'update-qty', sku: 'SJP-RED-01' });
check('an update-qty webhook is answered 200', r.status === 200, JSON.stringify(r));
check('...and the item it names is read again from Jubelio', await until(async () => await qty('vortex', 'merah') === 9) === true, String(await qty('vortex', 'merah')));
await setStock('SJP-RED-01', 8);
await hook({ action: 'update-qty', sku: 'SJP-RED-01', location: 1 });
await wait(1200);
check('a change at another location is not ours', await qty('vortex', 'merah') === 9);
await hook({ action: 'update-qty', sku: 'SJP-RED-01', location: null });
check('a change with no location named is looked at', await until(async () => await qty('vortex', 'merah') === 8) === true);
await setStock('SJP-BLUE-02', 3); await setStock('SJP-PURPLE-03', 5);
await hook({ action: 'update-qty', sku: 'SJP-RED-01', wholeGroup: true });
check('an empty item list means the whole group', await until(async () => await qty('vortex', 'biru') === 3 && await qty('vortex', 'ungu') === 5) === true);
r = await hook({ action: 'update-qty', sku: 'SJP-RED-01' }); await hook({ action: 'update-qty', sku: 'SJP-RED-01' });
await wait(800);
check('the same webhook twice changes nothing', r.status === 200 && await qty('vortex', 'merah') === 8);

s = await state();
await mock('/__shape', { allStocks: 'odd' });
await setStock('SJP-RED-01', 5);
await tick();
check('all-stocks answering without location_stocks: the stock is read from GET /inventory/?q= instead', await qty('vortex', 'merah') === 5 && (await state()).calls.slice(s.calls.length).some((x) => x.path === '/inventory/'), String(await qty('vortex', 'merah')));
await mock('/__shape', { allStocks: 'error' });
await setStock('SJP-RED-01', 7);
await tick();
check('all-stocks failing with a 500: the same, and the sync counts as done', await qty('vortex', 'merah') === 7 && (await jb()).sync.ok === true, String(await qty('vortex', 'merah')));
await mock('/__shape', { allStocks: 'ok' });
await setStock('SJP-RED-01', 8);
s = await state();
await tick();
check('...and back on all-stocks, nothing read one by one', await qty('vortex', 'merah') === 8 && !(await state()).calls.slice(s.calls.length).some((x) => x.path === '/inventory/'));

console.log('Units the site is holding');
// Jubelio: 8 available. One buyer has 2 waiting for payment.
let held = await place(buyer, [line('vortex', 'merah', 2)]);
check('an order takes its units at once', await qty('vortex', 'merah') === 6);
await tick();
check('a sync does not hand an unpaid order\'s units out again (Jubelio 8, held 2: 6)', await qty('vortex', 'merah') === 6, String(await qty('vortex', 'merah')));
await mock('/__mode', { down: true });
r = await pay(buyer, held.id);
check('Jubelio down: the payment is confirmed all the same', r.status === 200 && r.data.order.status === 'paid', `${r.status}`);
await until(async () => (await jb()).waiting.some((w) => w.id === held.id && w.error));
await mock('/__mode', {});
st = await jb();
let w = st.waiting.find((x) => x.id === held.id);
check('...the order waits for Jubelio, with the reason', Boolean(w) && w.tries === 1 && w.error.code === 'server_error' && (await inJubelio(held.id)).length === 0, JSON.stringify(w));
await hook({ action: 'update-qty', sku: 'SJP-RED-01' });
await wait(1500);
check('a sync while a PAID order is not yet in Jubelio still holds its units (6, not 8)', await qty('vortex', 'merah') === 6, String(await qty('vortex', 'merah')));
await tick();
check('the scheduled job does not hammer: the next try waits its turn', (await inJubelio(held.id)).length === 0 && (await jb()).waiting.find((x) => x.id === held.id).tries === 1);
sql(`UPDATE orders SET jubelio_next_at = 0 WHERE id = '${held.id}'`);
await tick();
let there = await inJubelio(held.id);
check('once its turn comes the scheduled job delivers it', there.length === 1 && !(await jb()).waiting.some((x) => x.id === held.id), `${there.length} in Jubelio`);
check('...and now Jubelio subtracts those units, the site does not subtract them twice (6, not 4)', (await state()).items.find((i) => i.sku === 'SJP-RED-01').available === 6 && await qty('vortex', 'merah') === 6, String(await qty('vortex', 'merah')));
await tick();
check('...sync after sync', await qty('vortex', 'merah') === 6);
const lapsed = await place(buyer, [line('vortex', 'merah', 1)]);
sql(`UPDATE orders SET expires_at = 1 WHERE id = '${lapsed.id}'`);
await tick();
check('an unpaid order that runs out gives its unit back, once', await qty('vortex', 'merah') === 6, String(await qty('vortex', 'merah')));

console.log('Two site options, one Jubelio item');
await clearLimits();
let shared = await place(buyer, [line('hydrogel-matte', 'fullscreen', 1, 'Poco X6 Pro')]);
check('selling one option lowers the other at once, before any sync', await qty('hydrogel-matte', 'fullscreen') === 5 && await qty('hydrogel-matte', 'case-friendly') === 5, `${await qty('hydrogel-matte', 'fullscreen')}/${await qty('hydrogel-matte', 'case-friendly')}`);
r = await buyer('POST', '/api/orders/quote', cart([line('hydrogel-matte', 'fullscreen', 3, 'Poco X6 Pro'), line('hydrogel-matte', 'case-friendly', 3, 'Poco X6 Pro')]));
check('one cart cannot take more than the shared figure through the two options (3 + 3 of 5)', r.status === 409 && r.data.error === 'out_of_stock', `${r.status} ${JSON.stringify(r.data)}`);
r = await buyer('POST', '/api/orders/quote', cart([line('hydrogel-matte', 'fullscreen', 3, 'Poco X6 Pro'), line('hydrogel-matte', 'case-friendly', 2, 'Poco X6 Pro')]));
check('...but may take exactly what is there (3 + 2 of 5)', r.status === 200, String(r.status));
await tick();
check('a sync keeps both rows on the same number (Jubelio 6, held 1: 5)', await qty('hydrogel-matte', 'fullscreen') === 5 && await qty('hydrogel-matte', 'case-friendly') === 5);
sql(`UPDATE orders SET expires_at = 1 WHERE id = '${shared.id}'`);
await buyer('GET', '/api/catalog');
check('an unpaid order running out gives the unit back to both rows', await qty('hydrogel-matte', 'fullscreen') === 6 && await qty('hydrogel-matte', 'case-friendly') === 6);
await setStock('T-SHARED', 1);
await tick();
check('one unit left: both options show 1', await qty('hydrogel-matte', 'fullscreen') === 1 && await qty('hydrogel-matte', 'case-friendly') === 1);
const rivals = [browser(), browser(), browser(), browser()];
const tries = await Promise.all(rivals.map((who, i) => who('POST', '/api/orders', cart([line('hydrogel-matte', i % 2 ? 'case-friendly' : 'fullscreen', 1, 'Infinix GT 20')], { email: `rebut.${i}.${stamp}@example.com` }))));
const won = tries.filter((t) => t.status === 201); const lost = tries.filter((t) => t.status === 409 && t.data.error === 'out_of_stock');
check('four buyers at the same moment, two per option: exactly one gets the last unit', won.length === 1 && lost.length === 3, tries.map((t) => t.status).join(','));
check('...and both rows are at 0, not below', await qty('hydrogel-matte', 'fullscreen') === 0 && await qty('hydrogel-matte', 'case-friendly') === 0);
const winner = rivals[tries.findIndex((t) => t.status === 201)];
await pay(winner, won[0].data.order.id);
await until(async () => (await inJubelio(won[0].data.order.id)).length === 1);
await tick();
check('paid and delivered: Jubelio has 0 available, the site shows 0 on both', (await state()).items.find((i) => i.sku === 'T-SHARED').available === 0 && await qty('hydrogel-matte', 'fullscreen') === 0 && await qty('hydrogel-matte', 'case-friendly') === 0);

console.log('A paid order becomes a Jubelio sales order');
await clearLimits();
await setStock('T-SHARED', 10); await setStock('FCI-HITAM', 6);
await tick();
const contacts0 = (await state()).contacts.length;
let o = await place(buyer, [line('vortex', 'merah', 2), line('hydrogel-matte', 'case-friendly', 1, 'Samsung A55'), line('iceglow', 'hitam', 1)], { insured: true, promo: 'ujipromo15', note: 'Tolong bubble wrap' });
r = await pay(buyer, o.id);
there = await until(async () => { const list = await inJubelio(o.id); return list.length ? list : null; });
const so = there ? there[0] : {};
s = await state();
const idOf = (sku) => s.items.find((i) => i.sku === sku).item_id;
check('paying sends the order to Jubelio without waiting for the scheduled job', Boolean(there) && there.length === 1);
check('its reference is the site\'s order number, at the website location, marked paid', so.ref_no === o.id && so.location_id === 7 && so.is_paid === true && so.salesorder_id === 0 + so.salesorder_id && so.source === 1, JSON.stringify({ ref: so.ref_no, loc: so.location_id }));
check('goods, shipping, insurance, discount and total are exactly what the site charged',
  so.sub_total === o.totals.goods && so.shipping_cost === o.totals.shipping && so.insurance_cost === o.totals.insurance && so.add_disc === o.totals.discount && so.grand_total === o.totals.total
  && o.totals.discount === 5000 && o.totals.insurance > 0 && so.total_tax === 0 && so.total_disc === 0, JSON.stringify({ sub: so.sub_total, ship: so.shipping_cost, ins: so.insurance_cost, disc: so.add_disc, total: so.grand_total, site: o.totals }));
check('each line is the mapped Jubelio item, at the site\'s price and quantity',
  so.items?.length === 3 && so.items[0].item_id === idOf('SJP-RED-01') && so.items[0].qty_in_base === 2 && so.items[0].price === o.items[0].price && so.items[0].amount === 2 * o.items[0].price
  && so.items[1].item_id === idOf('T-SHARED') && so.items[2].item_id === idOf('FCI-HITAM') && so.items.every((l) => l.location_id === 7 && l.unit === 'Pcs'), JSON.stringify(so.items?.map((l) => [l.item_id, l.qty_in_base, l.price])));
check('the phone model a hydrogel is cut for travels with the line and the note', /Samsung A55/.test(so.items?.[1]?.description || '') && /Samsung A55/.test(so.note || '') && /Tolong bubble wrap/.test(so.note || '') && so.note.includes(o.id), so.note);
check('the buyer and the address go as the site has them', so.shipping_full_name === addr.name && so.shipping_phone === addr.phone && so.shipping_address === addr.street && so.shipping_city === addr.city && so.shipping_post_code === addr.postal && so.customer_name === addr.name);
const contact = s.contacts.find((c) => c.contact_id === so.contact_id);
check('the buyer is a Jubelio customer, found again for the next order', Boolean(contact) && contact.contact_name === addr.name && contact.phone === addr.phone && s.contacts.length === contacts0, `${s.contacts.length} vs ${contacts0}`);
let seen = await adminOrder(o.id);
check('the admin sees it as delivered', seen.jubelio?.state === 'sent' && !seen.jubelio.flag, JSON.stringify(seen.jubelio));
r = await buyer('GET', `/api/orders/${o.id}`);
check('the buyer\'s own view of the order says nothing about Jubelio', r.status === 200 && !JSON.stringify(r.data).toLowerCase().includes('jubelio'));

// The answer to "create" is lost on the way back.
await mock('/__mode', { dropAfterCreate: true });
const lostAnswer = await place(buyer, [line('vortex', 'merah', 1)]);
await pay(buyer, lostAnswer.id);
await until(async () => (await jb()).waiting.some((x) => x.id === lostAnswer.id && x.error));
w = (await jb()).waiting.find((x) => x.id === lostAnswer.id);
check('Jubelio made the order but its answer never arrived: the site does not know yet', (await inJubelio(lostAnswer.id)).length === 1 && Boolean(w) && w.error.code === 'unreachable', JSON.stringify(w));
sql(`UPDATE orders SET jubelio_next_at = 0 WHERE id = '${lostAnswer.id}'`);
await tick();
there = await inJubelio(lostAnswer.id);
seen = await adminOrder(lostAnswer.id);
check('the retry finds it there and does NOT make a second one', there.length === 1 && seen.jubelio.state === 'sent' && rows(`SELECT jubelio_so_id AS so FROM orders WHERE id = '${lostAnswer.id}'`)[0].so === there[0].salesorder_id, `${there.length} orders`);
await tick(); await admin('POST', '/api/admin/jubelio/retry', {});
check('...however often the job runs afterwards', (await inJubelio(lostAnswer.id)).length === 1 && (await inJubelio(o.id)).length === 1 && (await inJubelio(held.id)).length === 1);

// An outage, then the admin's button, pressed twice at once.
await mock('/__mode', { down: true });
const outage = await place(buyer, [line('vortex', 'merah', 1)]);
await pay(buyer, outage.id);
await until(async () => (await jb()).waiting.some((x) => x.id === outage.id && x.error));
await tick();
check('during an outage the order stays paid and waiting', (await adminOrder(outage.id)).status === 'paid' && (await jb()).waiting.some((x) => x.id === outage.id));
await mock('/__mode', {});
await clearLimits();
const pressed = await Promise.all([admin('POST', '/api/admin/jubelio/retry', {}), admin('POST', '/api/admin/jubelio/retry', {})]);
await wait(500);
st = await jb();
check('"Coba lagi sekarang" delivers it now, and two presses at once still make one order', pressed.every((p) => p.status === 200) && (await inJubelio(outage.id)).length === 1 && !st.waiting.some((x) => x.id === outage.id), `${(await inJubelio(outage.id)).length} orders, ${pressed.map((p) => p.status)}`);
const offId = existsSync(OFF_FILE) ? readFileSync(OFF_FILE, 'utf8').trim() : null;
check('an order paid while Jubelio was off is never sent there', Boolean(offId) && (await inJubelio(offId)).length === 0 && (await adminOrder(offId)).jubelio === undefined);

await admin('PUT', '/api/admin/stock', { items: [{ product: 'reflex', variant: 'biru', qty: 10 }] });
const byHand = await place(buyer, [line('reflex', 'biru', 1)]);
await pay(buyer, byHand.id);
seen = await until(async () => { const x = await adminOrder(byHand.id); return x.jubelio?.state === 'skipped' ? x : null; }) || await adminOrder(byHand.id);
await tick();
check('an order of unmapped products only is left to be handled by hand, as before', seen.status === 'paid' && seen.jubelio.state === 'skipped' && (await inJubelio(byHand.id)).length === 0 && !(await jb()).waiting.some((x) => x.id === byHand.id), JSON.stringify(seen.jubelio));
const mixed = await place(buyer, [line('vortex', 'merah', 1), line('reflex', 'biru', 1)]);
await pay(buyer, mixed.id);
w = await until(async () => (await jb()).waiting.find((x) => x.id === mixed.id && x.error));
check('an order mixing mapped and unmapped products is not sent half: it waits, naming the product', Boolean(w) && w.error.code === 'unmapped_item' && /Reflex/i.test(w.error.detail) && (await inJubelio(mixed.id)).length === 0, JSON.stringify(w));
const beforeMixed = await qty('vortex', 'merah');
await tick();
check('...and its mapped units stay held on the site', await qty('vortex', 'merah') === beforeMixed, `${await qty('vortex', 'merah')} vs ${beforeMixed}`);

console.log('Shipping news from Jubelio');
await clearLimits();
const soId = async (id) => (await inJubelio(id))[0].salesorder_id;
await mock('/__ship', { id: await soId(o.id), tracking_no: 'JX1234567890', shipper: 'J&T REG' });
// Forged and damaged messages first.
const body = JSON.stringify({ action: 'update-salesorder', salesorder_id: await soId(o.id), ref_no: o.id, wms_status: 'SHIPPED', is_canceled: false, tracking_no: 'RESI-PALSU-1' });
check('an unsigned webhook is refused', await post(body) === 401 && (await adminOrder(o.id)).status === 'paid');
check('one signed with a guessed key is refused', await post(body, { 'webhook-signature': sign(body, 'tebak-kunci') }) === 401 && (await adminOrder(o.id)).status === 'paid');
check('one signed with the documented default key "Jubelio" is refused', await post(body, { 'webhook-signature': sign(body, 'Jubelio') }) === 401);
check('the bare SHA256 of the body, without the key, is refused', await post(body, { 'webhook-signature': createHash('sha256').update(body).digest('hex') }) === 401);
r = await hook({ action: 'update-salesorder', id: await soId(o.id), sign: 'tampered' });
seen = await adminOrder(o.id);
check('a properly signed message changed on the way (another tracking number, "cancelled") is refused', r.status === 401 && seen.status === 'paid' && !seen.tracking && !seen.jubelio.flag, `${r.status} ${JSON.stringify(seen.jubelio)}`);
st = await jb();
check('the admin page notes the refusal and which headers came (names only)', st.webhook.refused && st.webhook.refused.reason === 'wrong_signature' && st.webhook.refused.headers.includes('webhook-signature') && !JSON.stringify(st.webhook.refused).includes(sign(body).slice(0, 12)), JSON.stringify(st.webhook.refused));
r = await hook({ action: 'update-salesorder', id: await soId(o.id), with: { tracking_no: '', tracking_number: null } });
check('shipped but without a tracking number: the site waits', r.status === 200 && (await adminOrder(o.id)).status === 'paid');
r = await hook({ action: 'update-salesorder', id: await soId(o.id), with: { salesorder_id: 999999 } });
check('news about a Jubelio order that is not the one we delivered is ignored', r.status === 200 && (await adminOrder(o.id)).status === 'paid');
r = await hook({ action: 'update-salesorder', id: await soId(o.id) });
seen = await adminOrder(o.id);
check('shipped with a tracking number: the site\'s order is shipped, with that number', r.status === 200 && seen.status === 'shipped' && seen.tracking === 'JX1234567890' && seen.shipped > 0, JSON.stringify({ s: seen.status, t: seen.tracking }));
r = await buyer('GET', `/api/orders/${o.id}`);
check('...and the buyer sees it', r.data.order.status === 'shipped' && r.data.order.tracking === 'JX1234567890');
const shippedAt = seen.shipped;
r = await hook({ action: 'update-salesorder', id: await soId(o.id) });
check('the same webhook again is accepted and changes nothing', r.status === 200 && (await adminOrder(o.id)).shipped === shippedAt);
r = await hook({ action: 'update-salesorder', id: await soId(o.id), with: { wms_status: 'PAID', internal_status: 'PAID', status: 'Paid', tracking_no: null, tracking_number: null } });
seen = await adminOrder(o.id);
check('an older message arriving late does not take it back', r.status === 200 && seen.status === 'shipped' && seen.tracking === 'JX1234567890');
r = await hook({ action: 'update-salesorder', id: await soId(o.id), with: { tracking_no: 'LAIN-0000001' } });
check('...nor does a later one rewrite the tracking number', (await adminOrder(o.id)).tracking === 'JX1234567890');
// The buyer's "shipped" email goes from the same function as the admin's (MAIL_OUTBOX is on here).
const shippedMail = (id) => rows(`SELECT body FROM mail_outbox WHERE event = 'order_shipped:${id}'`);
const mailed = await until(() => shippedMail(o.id).length > 0);
check('shipped through Jubelio: the buyer gets the "shipped" email, with the tracking number, once', mailed && shippedMail(o.id).length === 1 && shippedMail(o.id)[0].body.includes('JX1234567890'), JSON.stringify(shippedMail(o.id)));
r = await admin('POST', `/api/admin/orders/${lostAnswer.id}/ship`, { tracking: 'MANUAL-0001' });
check('the admin can still mark a delivered order shipped by hand', r.status === 200 && (await adminOrder(lostAnswer.id)).tracking === 'MANUAL-0001');

// A webhook that never arrives.
await mock('/__ship', { id: await soId(outage.id), tracking_no: 'SICEPAT00099', shipper: 'SiCepat' });
await tick();
seen = await adminOrder(outage.id);
check('a missed webhook: the scheduled job asks Jubelio and marks the order shipped', seen.status === 'shipped' && seen.tracking === 'SICEPAT00099', JSON.stringify({ s: seen.status, t: seen.tracking }));
check('...and the buyer gets the "shipped" email from the scheduled job too', shippedMail(outage.id).length === 1 && shippedMail(outage.id)[0].body.includes('SICEPAT00099'));

// Cancelled in Jubelio.
await mock('/__cancel', { id: await soId(held.id) });
r = await hook({ action: 'update-salesorder', id: await soId(held.id) });
seen = await adminOrder(held.id);
check('cancelled in Jubelio: the site\'s order is NOT changed, it is flagged for the admin', r.status === 200 && seen.status === 'paid' && seen.jubelio.flag === 'canceled' && (await jb()).flagged.some((f) => f.id === held.id && f.flag === 'canceled'), JSON.stringify(seen.jubelio));
r = await buyer('GET', `/api/orders/${held.id}`);
check('...the buyer still sees a paid order', r.data.order.status === 'paid');
await mock('/__delete', { id: await soId(won[0].data.order.id) });
await tick();
seen = await adminOrder(won[0].data.order.id);
check('deleted in Jubelio: found by the scheduled check, flagged, not changed', seen.status === 'paid' && seen.jubelio.flag === 'missing', JSON.stringify(seen.jubelio));

console.log('The webhook address under pressure');
await clearLimits();
const junk = [];
for (let i = 0; i < 31; i += 1) junk.push(await post('{"action":"update-qty"}', { 'webhook-signature': 'x'.repeat(64) }));
check('thirty refused messages from one address, and it is turned away', junk.slice(0, 30).every((c) => c === 401) && junk[30] === 429, junk.slice(-3).join(','));
await clearLimits();
const many = [];
for (let i = 0; i < 35; i += 1) many.push((await hook({ action: 'update-qty', sku: 'FCI-HITAM' })).status);
check('properly signed messages are not counted against the sender', many.every((c) => c === 200), many.filter((c) => c !== 200).join(','));
const big = JSON.stringify({ action: 'update-qty', pad: 'x'.repeat(600 * 1024) });
check('an oversized body is turned away', await post(big, { 'webhook-signature': sign(big) }) === 413);
const odd = '"just a string"';
check('signed but not an object, or an action we do not use: accepted, nothing done', await post(odd, { 'webhook-signature': sign(odd) }) === 200 && (await hook({ body: { action: 'update-price', item_group_id: 1 } })).status === 200);
const t0 = Date.now();
r = await hook({ action: 'update-qty', sku: 'SJP-RED-01' });
check('the answer does not wait for the work', r.status === 200 && Date.now() - t0 < 1500, `${Date.now() - t0} ms`);

console.log('What the admin page is told');
await clearLimits();
await wait(800);
await tick();
st = await jb();
check('on, the location, and when stock was last synced', st.on === true && st.location === 'Website' && st.sync.ok === true && Date.now() - st.sync.at < 15000, JSON.stringify(st.sync));
check('site products with no SKU are listed', st.unmapped.some((u) => u.product === 'reflex' && u.variant === 'merah') && st.unmapped.some((u) => u.product === 'yinyang') && !st.unmapped.some((u) => u.product === 'vortex'), String(st.unmapped.length));
const unknown = st.unknownSkus.find((u) => u.sku === 'T-NOT-IN-JUBELIO');
check('SKUs Jubelio does not know are listed, with the site rows that use them', st.unknownSkus.length === 1 && unknown.checked === true && unknown.rows[0].product === 'iceglow' && unknown.rows[0].variant === 'pink', JSON.stringify(st.unknownSkus));
check('orders waiting for Jubelio are listed with their last error', st.waiting.some((x) => x.id === mixed.id && x.error.code === 'unmapped_item' && x.tries >= 1));
const everything = JSON.stringify(st) + JSON.stringify((await admin('GET', '/api/admin/stock')).data) + JSON.stringify((await admin('GET', '/api/admin/orders')).data);
const token = JSON.parse(rows("SELECT value FROM jubelio_state WHERE key = 'token'")[0].value).token;
check('no password, login email, webhook key or token in anything the admin page receives', ![PASSWORD, EMAIL, KEY, token].some((secret) => everything.includes(secret)));
r = await buyer('GET', '/api/admin/jubelio');
const anon = await browser()('POST', '/api/admin/jubelio/retry', {});
check('only admins may look or press', r.status === 403 && (await buyer('POST', '/api/admin/jubelio/retry', {})).status === 403 && anon.status === 401, `${r.status} ${anon.status}`);
await mock('/__item', { sku: 'T-NOT-IN-JUBELIO' });
r = await admin('POST', '/api/admin/jubelio/retry', {});
check('a SKU created in Jubelio afterwards is picked up by "Coba lagi sekarang"', r.status === 200 && r.data.unknownSkus.length === 0 && await qty('iceglow', 'pink') === 20 && (await stockRow('iceglow', 'pink')).jubelio === 'T-NOT-IN-JUBELIO', JSON.stringify(r.data.unknownSkus));
const presses = [];
for (let i = 0; i < 7; i += 1) presses.push((await admin('POST', '/api/admin/jubelio/retry', {})).status);
check('the button itself is limited', presses.includes(429), presses.join(','));

// The catalogue the pages read is unchanged in shape.
r = await buyer('GET', '/api/catalog');
check('the pages still get only in / low / out for stock', r.status === 200 && r.data.products.find((p) => p.id === 'vortex').variants.every((v) => ['in', 'low', 'out'].includes(v.stock)) && !JSON.stringify(r.data).toLowerCase().includes('jubelio'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
