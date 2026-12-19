/*
 * Jubelio WMS (https://docs-wms.jubelio.com, OpenAPI file /dist.yaml): the client.
 * The field names relied on here are listed in server/docs/jubelio-notes.md.
 *
 * Settings (Cloudflare dashboard; nothing here is in the repository, logged, or sent to a browser):
 *   JUBELIO_EMAIL, JUBELIO_PASSWORD   secrets: the Jubelio user the website logs in as
 *   JUBELIO_WEBHOOK_SECRET            secret: the "Webhook Secret Key" typed into Jubelio
 *   JUBELIO_LOCATION                  plain: the Jubelio location the website sells from, by name or id.
 *                                     In production "Pusat": the same stock the marketplaces sell
 *                                     (Shopee, Tokopedia, TikTok Shop); there is no web-only warehouse.
 * Without all four, `configured` is false and nothing in the shop touches Jubelio.
 * Optional plain settings: JUBELIO_STOCK_BUFFER (see stockBuffer), JUBELIO_SIGNATURE_HEADER
 * (see verifyWebhook), JUBELIO_TIMEOUT_MS.
 * JUBELIO_BASE_URL is for the test suite's stand-in server and is honoured for localhost alone.
 *
 * Logging in gives a token valid 12 hours. It is kept in the database (table jubelio_state)
 * and reused by every request; a new login happens only when it is about 11 hours old or
 * Jubelio answers 401, and a lease in the database makes a burst of calls log in once.
 */
import { SKU_MAP } from './jubelio-skus.js';

const enc = new TextEncoder();
const MIN = 60 * 1000;
const TOKEN_LIFE = 11 * 60 * MIN;   // Jubelio: 12 hours; renewed an hour early
const LOGIN_LEASE = 20 * 1000;      // one login at a time; others wait for its token
const LOGIN_BLOCK = 5 * MIN;        // after "wrong email or password": no new try for this long (logins are limited to 60/minute)
const DEFAULT_TIMEOUT = 10000;

/* TO CONFIRM WITH A REAL DELIVERY. The documentation says the signature is SHA256 over
   (payload as a string + secret key) but shows the header's name and the digest's form only as
   pictures. Until a real webhook has been seen:
     - the header is looked for under each of these names (JUBELIO_SIGNATURE_HEADER, when set,
       replaces the list with that one name);
     - the digest is accepted written as hex or as base64;
     - "the payload as a string" is taken to be the request body exactly as received, or, if
       that does not match, the body re-serialised with JSON.stringify.
   Every accepted form still needs the secret key, so none of this lets an unsigned message in. */
export const SIGNATURE_HEADERS = ['webhook-signature', 'sign'];

export const configured = (env) => Boolean(env.JUBELIO_EMAIL && env.JUBELIO_PASSWORD && env.JUBELIO_WEBHOOK_SECRET && env.JUBELIO_LOCATION);

const localBase = (env) => (env.JUBELIO_BASE_URL && /^http:\/\/localhost:\d+$/.test(env.JUBELIO_BASE_URL) ? env.JUBELIO_BASE_URL : null);
const baseUrl = (env) => localBase(env) || 'https://api2.jubelio.com';
function timeoutMs(env) {
  const n = Number(env.JUBELIO_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 500 && n <= 30000 ? n : DEFAULT_TIMEOUT;
}

/* ------------------------------ the stock buffer ------------------------------ */

/* The website shares Jubelio's "Pusat" stock with the marketplaces, which sell from it at the
   same moment. So the website leaves the last units of every item to them: it shows and sells
       max(0, Jubelio's available - JUBELIO_STOCK_BUFFER)
   JUBELIO_STOCK_BUFFER is a whole number of units, 0 or more. Unset, empty, negative, a
   fraction or not a number: DEFAULT_STOCK_BUFFER. */
export const DEFAULT_STOCK_BUFFER = 2;
export function stockBuffer(env) {
  const raw = env && env.JUBELIO_STOCK_BUFFER != null ? String(env.JUBELIO_STOCK_BUFFER).trim() : '';
  if (!/^\d{1,6}$/.test(raw)) return DEFAULT_STOCK_BUFFER;
  return Number(raw);
}
// What the website may sell of one Jubelio item, given its "available" at the location.
export const siteStock = (available, buffer) => {
  const n = Number(available);
  return Math.max(0, (Number.isFinite(n) ? Math.floor(n) : 0) - buffer);
};

/* ------------------------------ the SKU map ------------------------------ */

/* The map in force: src/jubelio-skus.js. The test suite may put its own in JUBELIO_SKU_MAP_TEST
   (JSON), read only while JUBELIO_BASE_URL points at the stand-in on localhost. */
let testMap = { text: null, map: null };
export function skuMap(env) {
  if (localBase(env) && env.JUBELIO_SKU_MAP_TEST) {
    if (testMap.text !== env.JUBELIO_SKU_MAP_TEST) {
      let map = {};
      try { map = JSON.parse(env.JUBELIO_SKU_MAP_TEST); } catch { /* an unreadable test map maps nothing */ }
      testMap = { text: env.JUBELIO_SKU_MAP_TEST, map };
    }
    return testMap.map;
  }
  return SKU_MAP;
}
const rowKey = (productId, variantId) => `${productId}/${variantId || ''}`;
// SKU -> the website stock rows ([product id, variant id]) that carry it.
const pools = new WeakMap();
export function skuPools(env) {
  const map = skuMap(env);
  if (!pools.has(map)) {
    const bySku = new Map();
    for (const [key, sku] of Object.entries(map)) {
      const i = key.indexOf('/');
      if (i < 1 || typeof sku !== 'string' || !sku.trim()) continue;
      const code = sku.trim();
      if (!bySku.has(code)) bySku.set(code, []);
      bySku.get(code).push([key.slice(0, i), key.slice(i + 1)]);
    }
    pools.set(map, bySku);
  }
  return pools.get(map);
}
// The SKU of a website row, or null: when Jubelio is off nothing is mapped.
export function skuOf(env, productId, variantId) {
  if (!configured(env)) return null;
  const sku = skuMap(env)[rowKey(productId, variantId)];
  return typeof sku === 'string' && sku.trim() ? sku.trim() : null;
}
/* Every stock row that must move together with this one: the rows sharing its SKU while
   Jubelio is on, otherwise just the row itself. */
export function stockRows(env, productId, variantId) {
  const sku = skuOf(env, productId, variantId);
  return sku ? skuPools(env).get(sku) : [[productId, variantId || '']];
}

/* ------------------------------ errors ------------------------------ */

/* What can go wrong, as a short code the admin page turns into a sentence:
     unreachable    no answer in time, or no connection
     login_failed   Jubelio refused the email or password
     login_error    the login failed some other way (`status` and `detail`: Jubelio's answer, e.g.
                    500 "Email not confirmed"); nothing can be read from Jubelio until it works
     login_busy     another request is logging in and its token did not arrive in time
     unauthorized   401 even with a brand-new token
     rate_limited   429
     not_found      404
     rejected       another 4xx: Jubelio understood and said no (`detail` is its message)
     server_error   5xx
     bad_answer     an answer without the field the documentation promises */
export class JubelioError extends Error {
  constructor(code, status = 0, detail = '') { super(code); this.code = code; this.status = status; this.detail = detail; }
}
/* The failures that stop a whole round (stock sync, deliveries, shipment checks): Jubelio cannot
   be reached or the website cannot log in, so every further call would fail the same way and no
   answer says anything about a single SKU or order. */
export const ROUND_STOPPERS = new Set(['unreachable', 'login_failed', 'login_error', 'login_busy', 'unauthorized', 'rate_limited']);
// Jubelio's own message, cut short and stripped to plain text, for the admin page.
const plain = (m) => (typeof m === 'string' ? m.replace(/[^\p{L}\p{N} .,:;_'"()\-/]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) : '');
const messageOf = (data) => plain(data && typeof data === 'object' ? (data.message || data.error || data.code) : '');
/* For a refused login Jubelio puts the useful words in `code` ("Invalid email or password",
   "Email not confirmed") and a generic sentence in `message`: `code` first. */
const loginMessageOf = (data) => (data && typeof data === 'object' ? plain(data.code) || plain(data.message) || plain(data.error) : '');
function failure(res) {
  if (res.status === 0) return new JubelioError('unreachable');
  if (res.status === 401) return new JubelioError('unauthorized', 401);
  if (res.status === 404) return new JubelioError('not_found', 404, messageOf(res.data));
  if (res.status === 429) return new JubelioError('rate_limited', 429);
  if (res.status >= 500) return new JubelioError('server_error', res.status, messageOf(res.data));
  return new JubelioError('rejected', res.status, messageOf(res.data));
}

/* ------------------------------ the wire ------------------------------ */

async function send(env, method, path, body, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs(env)); // covers the answer's body too
  try {
    const res = await fetch(baseUrl(env) + path, {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { authorization: token } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, data };
  } catch {
    return { status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ small state in the database ------------------------------ */

export async function getState(db, key) {
  const row = await db.prepare('SELECT value FROM jubelio_state WHERE key = ?').bind(key).first();
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}
export const setStateQuery = (db, key, value) => db.prepare('INSERT OR REPLACE INTO jubelio_state (key, value) VALUES (?, ?)').bind(key, JSON.stringify(value));
export const setState = (db, key, value) => setStateQuery(db, key, value).run();

/* ------------------------------ login and token ------------------------------ */

// One per request or scheduled run: it keeps the token it read from the database for the calls
// of that one piece of work (the database row stays the only lasting copy).
export const client = (env) => ({ env, db: env.DB, login: null, token: null, failed: null });

const usable = (t, rejected) => Boolean(t && typeof t.token === 'string' && t.token && t.token !== rejected && Date.now() - t.at < TOKEN_LIFE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function storedToken(c, rejected) {
  const t = await getState(c.db, 'token');
  if (!usable(t, rejected)) return null;
  c.token = t;
  return t.token;
}

async function logIn(c, rejected) {
  const { db, env } = c;
  const block = await getState(db, 'login_block');
  if (block && block.until > Date.now()) throw new JubelioError('login_failed');
  // The lease: taken only if nobody holds one that is still running.
  const now = Date.now();
  const lease = await db.prepare(
    "INSERT INTO jubelio_state (key, value) VALUES ('login_lease', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1 WHERE CAST(jubelio_state.value AS INTEGER) < ?2",
  ).bind(String(now + LOGIN_LEASE), now).run();
  if (!lease.meta.changes) {
    // Someone else is logging in right now: their token is ours too.
    for (let i = 0; i < 30; i += 1) {
      await sleep(400);
      const token = await storedToken(c, rejected);
      if (token) return token;
    }
    throw new JubelioError('login_busy');
  }
  try {
    // It may have arrived between our look and our lease.
    const ready = await storedToken(c, rejected);
    if (ready) return ready;
    const res = await send(env, 'POST', '/login', { email: env.JUBELIO_EMAIL, password: env.JUBELIO_PASSWORD });
    if (res.status === 200 && res.data && typeof res.data.token === 'string' && res.data.token) {
      c.token = { token: res.data.token, at: Date.now() };
      await setState(db, 'token', c.token);
      return c.token.token;
    }
    if (res.status === 0) throw new JubelioError('unreachable');
    if (res.status === 429) throw new JubelioError('rate_limited', 429);
    // Jubelio answers a wrong email or password with 500 and code "Invalid email or password".
    // Anything else (500 "Email not confirmed", an outage, an answer without a token) is a
    // login_error: no block, since retrying cannot lock the account out, but the round stops.
    const said = `${res.data?.code || ''} ${res.data?.message || ''}`;
    const detail = loginMessageOf(res.data);
    if (/invalid|password|credential/i.test(said) || res.status === 401 || res.status === 400) {
      await setState(db, 'login_block', { until: Date.now() + LOGIN_BLOCK });
      throw new JubelioError('login_failed', res.status, detail);
    }
    throw new JubelioError('login_error', res.status, detail);
  } finally {
    await db.prepare("DELETE FROM jubelio_state WHERE key = 'login_lease'").run();
  }
}

/* A login that failed is not tried again by the same piece of work (one round, one request):
   every later call answers the same error at once. Only "someone else is logging in" may be
   waited out again. */
async function tokenFor(c, rejected) {
  if (c.failed) throw c.failed;
  if (usable(c.token, rejected)) return c.token.token;
  const stored = await storedToken(c, rejected);
  if (stored) return stored;
  if (!c.login) {
    c.login = logIn(c, rejected)
      .catch((e) => { if (!(e instanceof JubelioError) || e.code !== 'login_busy') c.failed = e; throw e; })
      .finally(() => { c.login = null; });
  }
  return c.login;
}
// A token for this piece of work: the one in use, or a new login (which throws if it fails).
export const signIn = (c) => tokenFor(c, null);
/* One cheap authorised read, so that a sync with nothing to read still proves Jubelio answers
   and accepts the token before it is reported as done. */
export async function checkAccess(c) {
  await ok(c, 'GET', `/locations/?${query({ page: 1, pageSize: 1 })}`);
}

/* One authorised call. A 401 means the token is no longer good: it is dropped (unless a newer
   one has replaced it meanwhile), one new login is made, and the call is sent once more. */
async function call(c, method, path, body) {
  let rejected = null;
  for (let attempt = 0; ; attempt += 1) {
    const token = await tokenFor(c, rejected);
    const res = await send(c.env, method, path, body, token);
    if (res.status !== 401 || attempt === 1) return res;
    rejected = token;
    if (c.token && c.token.token === token) c.token = null;
    const stored = await getState(c.db, 'token');
    if (stored && stored.token === token) await c.db.prepare("DELETE FROM jubelio_state WHERE key = 'token' AND value = ?").bind(JSON.stringify(stored)).run();
  }
}
async function ok(c, method, path, body) {
  const res = await call(c, method, path, body);
  if (res.status !== 200) throw failure(res);
  return res.data;
}
const query = (params) => new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();

/* ------------------------------ the calls the shop uses ------------------------------ */

// An id as Jubelio writes it (a number, or digits in a string), or null. Ids may be 0 or negative:
// the "Pusat" location is -1.
const intId = (v) => ((typeof v === 'number' && Number.isInteger(v)) || (typeof v === 'string' && /^-?\d+$/.test(v.trim())) ? Number(v) : null);
const sameText = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
// A JubelioError that says something about this one question, not about Jubelio as a whole.
const answerError = (e) => e instanceof JubelioError && !ROUND_STOPPERS.has(e.code);

/* The id of the location the website sells from ("Pusat" in production, id -1). JUBELIO_LOCATION
   is its id, or its name as shown in Jubelio, matched exactly (capitals aside) in GET /locations/,
   or, if that does not list it, in the `locations` of GET /inventory/ (seen on the real account:
   [{location_id: -1, location_name: "Pusat"}, {location_id: 0, location_name: "Transit"}]).
   The answer is remembered. */
export async function locationId(c) {
  const wanted = String(c.env.JUBELIO_LOCATION).trim();
  if (/^-?\d+$/.test(wanted)) return Number(wanted);
  const known = await getState(c.db, 'location');
  if (known && known.name === wanted && Number.isInteger(known.id)) return known.id;
  const named = (list) => (Array.isArray(list) ? list : []).find((l) => l && sameText(l.location_name, wanted) && intId(l.location_id) !== null);
  let found = null;
  try {
    found = named((await ok(c, 'GET', `/locations/?${query({ page: 1, pageSize: 200, q: wanted })}`))?.data);
  } catch (e) { if (!answerError(e)) throw e; }
  if (!found) found = named((await ok(c, 'GET', `/inventory/?${query({ page: 1, pageSize: 1 })}`))?.locations);
  if (!found) throw new JubelioError('location_unknown');
  const id = intId(found.location_id);
  await setState(c.db, 'location', { name: wanted, id });
  return id;
}

/* The entry for exactly this SKU in one item group as Jubelio answers it: in `product_skus`,
   `variants`, or any other list of the group, the entry whose `item_code` is the SKU (capitals
   aside) and that has an item id. Only an exact item code counts. */
function itemIn(group, sku) {
  if (!group || typeof group !== 'object') return null;
  const lists = [group.product_skus, group.variants, ...Object.values(group)].filter(Array.isArray);
  let hit = null;
  for (const list of lists) {
    hit = list.find((e) => e && typeof e === 'object' && sameText(e.item_code, sku) && intId(e.item_id) !== null);
    if (hit) break;
  }
  if (!hit && sameText(group.item_code, sku) && intId(group.item_id) !== null) hit = group;
  if (!hit) return null;
  return {
    itemId: intId(hit.item_id),
    groupId: intId(hit.item_group_id) ?? intId(group.item_group_id),
    unit: typeof group.sell_unit === 'string' && group.sell_unit.trim() ? group.sell_unit.trim() : 'Buah',
  };
}

/* The item behind a SKU, or null when Jubelio has none.
   1. GET /inventory/items/by-sku/{sku}: the item's whole group. The documentation shows its
      variants in `product_skus`; the real account answers the group WITHOUT any variant list
      (`variations` there is only the labels: [{label: "Warna", values: [...]}]).
   2. So, when that does not name the item: GET /inventory/items/?q={sku}, whose groups carry
      their variants in `variants` [{item_id, item_code, item_group_id, ...}] (the real answer).
   404, or no entry with exactly this item code: Jubelio does not have the SKU. */
export async function itemBySku(c, sku) {
  const res = await call(c, 'GET', `/inventory/items/by-sku/${encodeURIComponent(sku)}`);
  let bySku = null;
  if (res.status === 200) {
    const found = itemIn(res.data, sku);
    if (found) return found;
    bySku = res.data && typeof res.data === 'object' ? res.data : null;
  } else if (res.status !== 404) throw failure(res);
  const data = await ok(c, 'GET', `/inventory/items/?${query({ page: 1, pageSize: 10, q: sku })}`);
  for (const group of Array.isArray(data?.data) ? data.data : []) {
    const found = itemIn(group, sku);
    if (!found) continue;
    // The list may not give the selling unit; by-sku's answer for the same group does.
    const unit = bySku && typeof bySku.sell_unit === 'string' && bySku.sell_unit.trim() && intId(bySku.item_group_id) === found.groupId ? bySku.sell_unit.trim() : null;
    return unit && !(typeof group.sell_unit === 'string' && group.sell_unit.trim()) ? { ...found, unit } : found;
  }
  return null;
}

/* Staging diagnosis only (admin, read-only): what Jubelio answers for one SKU on a few item
   endpoints, so a mismatch between Jubelio's real answers and what the code expects can be
   seen. Answers status, top-level keys and the start of each body; when the SKU resolves, also
   the all-stocks answer for its item. */
export async function probeSku(c, sku) {
  const s = encodeURIComponent(sku);
  const paths = [
    `/inventory/items/by-sku/${s}`,
    `/inventory/items/?${query({ page: 1, pageSize: 5, q: sku })}`,
    `/inventory/?${query({ page: 1, pageSize: 5, q: sku })}`,
  ];
  const out = [];
  const failed = (path, e) => ({ path, failed: e && (e.code || e.name || String(e)), status: e && e.status ? e.status : null, detail: e && (e.detail || e.message) ? String(e.detail || e.message).slice(0, 300) : null });
  // The login itself, answer shown without any token.
  const login = await send(c.env, 'POST', '/login', { email: c.env.JUBELIO_EMAIL, password: c.env.JUBELIO_PASSWORD });
  const shown = login.data && typeof login.data === 'object' ? Object.fromEntries(Object.entries(login.data).map(([k, v]) => [k, /token/i.test(k) ? '(hidden)' : v])) : login.data;
  out.push({ path: 'POST /login', status: login.status, answer: shown ? JSON.stringify(shown).slice(0, 800) : null });
  for (const path of paths) {
    let res;
    try { res = await call(c, 'GET', path); } catch (e) { out.push(failed(path, e)); continue; }
    const body = res.data == null ? null : JSON.stringify(res.data);
    out.push({ path, status: res.status, keys: res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? Object.keys(res.data).slice(0, 30) : null, body: body ? body.slice(0, 2500) : null });
  }
  let item = null;
  try { item = await itemBySku(c, sku); } catch (e) { out.push(failed('itemBySku', e)); }
  out.push({ path: 'itemBySku (what the sync uses)', resolved: item });
  if (item) {
    const path = 'POST /inventory/items/all-stocks/';
    try {
      const res = await call(c, 'POST', '/inventory/items/all-stocks/', { ids: [item.itemId] });
      const body = res.data == null ? null : JSON.stringify(res.data);
      out.push({ path, ids: [item.itemId], status: res.status, body: body ? body.slice(0, 1500) : null });
    } catch (e) { out.push(failed(path, e)); }
  }
  return out;
}

// The `available` figure of one item's entry at a location: 0 with no row there; null when the
// entry has no `location_stocks` list at all (an answer of another shape: not to be trusted).
function availableIn(entry, location) {
  if (!entry || !Array.isArray(entry.location_stocks)) return null;
  const at = entry.location_stocks.find((l) => l && String(l.location_id) === String(location));
  const n = at ? Number(at.available) : 0;
  return Number.isFinite(n) ? Math.floor(n) : null;
}

/* For each item, the `available` figure at one location. Jubelio shows three figures per
   location: on hand, reserved by its orders, and available; only `available` is what may still
   be sold, and it can be below zero when Jubelio itself is oversold. `items`: [{item_id, sku}].
   Answers Map(item id -> number); an item Jubelio lists with no row for the location has 0
   there; an item it does not list is absent.
     1. POST /inventory/items/all-stocks/ {ids} (200 at most per call): `data[]` with
        `location_stocks` (the documented shape; to confirm on the real account with the probe).
     2. Any item that answer does not give in that shape (or if it fails for a reason that is not
        Jubelio as a whole), one by one: GET /inventory/?q={sku}, whose `data[]` entries carry
        `item_id`, `item_code` and `location_stocks` (the shape seen on the real account); only
        the entry with exactly this item code and item id counts. */
export async function availableAt(c, items, location) {
  const out = new Map();
  for (let i = 0; i < items.length; i += 200) {
    const ids = items.slice(i, i + 200).map((r) => r.item_id);
    let data = null;
    try { data = await ok(c, 'POST', '/inventory/items/all-stocks/', { ids }); } catch (e) { if (!answerError(e)) throw e; }
    for (const entry of Array.isArray(data?.data) ? data.data : []) {
      const id = intId(entry && entry.item_id);
      const n = availableIn(entry, location);
      if (id !== null && n !== null && ids.includes(id)) out.set(id, n);
    }
  }
  for (const r of items) {
    if (out.has(r.item_id)) continue;
    const data = await ok(c, 'GET', `/inventory/?${query({ page: 1, pageSize: 10, q: r.sku })}`);
    const entry = (Array.isArray(data?.data) ? data.data : []).find((e) => e && intId(e.item_id) === r.item_id && sameText(e.item_code, r.sku));
    const n = availableIn(entry, location);
    if (n !== null) out.set(r.item_id, n);
  }
  return out;
}

/* The buyer as a Jubelio customer (a sales order must name one): the contact with this phone
   number and name if there is one, otherwise a new one. Answers the contact id. */
const digits = (phone) => String(phone || '').replace(/\D/g, '').replace(/^(62|0)/, '');
export async function customerId(c, buyer) {
  const data = await ok(c, 'GET', `/contacts/customers/?${query({ page: 1, pageSize: 50, q: buyer.phone })}`);
  const same = (Array.isArray(data?.data) ? data.data : []).find((p) => [p.phone, p.mobile].some((n) => digits(n) && digits(n) === digits(buyer.phone))
    && String(p.contact_name || '').trim().toLowerCase() === buyer.name.toLowerCase());
  if (same && Number.isInteger(Number(same.contact_id))) return Number(same.contact_id);
  const made = await ok(c, 'POST', '/contacts/', {
    contact_id: 0, contact_name: buyer.name.slice(0, 100), contact_type: 0, primary_contact: buyer.name.slice(0, 100),
    phone: buyer.phone, mobile: buyer.phone, ...(buyer.email ? { email: buyer.email } : {}),
    s_address: buyer.street, s_city: buyer.city, s_post_code: buyer.postal,
  });
  if (!made || !Number.isInteger(Number(made.contact_id))) throw new JubelioError('bad_answer', 200);
  return Number(made.contact_id);
}

/* GET /sales/v2/orders/?q=: the sales orders whose reference number is exactly `ref` (the
   search also matches other fields, so each hit is compared). Not cancelled ones first. */
export async function ordersByRef(c, ref) {
  const data = await ok(c, 'GET', `/sales/v2/orders/?${query({ page: 1, page_size: 50, q: ref })}`);
  if (!data || !Array.isArray(data.data)) throw new JubelioError('bad_answer', 200);
  return data.data.filter((o) => String(o.ref_no || '').trim() === ref && Number.isInteger(Number(o.salesorder_id)))
    .sort((a, b) => Number(Boolean(a.is_canceled)) - Number(Boolean(b.is_canceled)));
}

// POST /sales/orders/ with salesorder_id 0: makes the order, answers its id.
export async function createOrder(c, payload) {
  const data = await ok(c, 'POST', '/sales/orders/', payload);
  if (!data || !Number.isInteger(Number(data.id)) || Number(data.id) <= 0) throw new JubelioError('bad_answer', 200);
  return Number(data.id);
}

// GET /sales/orders/{id}: the order as Jubelio has it now, or null if it no longer exists.
export async function getOrder(c, id) {
  const res = await call(c, 'GET', `/sales/orders/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (res.status !== 200 || !res.data) throw failure(res);
  return res.data;
}

/* ------------------------------ webhooks ------------------------------ */

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
// Compares without stopping at the first difference, so timing says nothing about the digest.
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* Is this webhook Jubelio's? SHA256 over (the payload as a string + the secret key), compared
   in constant time with the signature header. See SIGNATURE_HEADERS for what is still to be
   confirmed. Answers { ok: true } or { ok: false, reason: 'no_signature' | 'wrong_signature' }. */
export async function verifyWebhook(env, headers, raw) {
  const secret = env.JUBELIO_WEBHOOK_SECRET;
  if (!secret) return { ok: false, reason: 'no_signature' };
  const names = env.JUBELIO_SIGNATURE_HEADER ? [String(env.JUBELIO_SIGNATURE_HEADER).trim().toLowerCase()] : SIGNATURE_HEADERS;
  const given = names.map((n) => (headers.get(n) || '').trim().replace(/^sha256=/i, '')).find(Boolean);
  if (!given) return { ok: false, reason: 'no_signature' };
  const forms = [raw];
  try { const again = JSON.stringify(JSON.parse(raw)); if (again !== raw) forms.push(again); } catch { /* not JSON: only the body as received */ }
  let match = false;
  for (const text of forms) {
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(text + secret));
    // Both comparisons always run, whichever form the header is in.
    const asHex = safeEqual(hex(digest), given.toLowerCase());
    const asB64 = safeEqual(b64(digest), given);
    match = match || asHex || asB64;
  }
  return match ? { ok: true } : { ok: false, reason: 'wrong_signature' };
}
