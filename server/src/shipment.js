/*
 * Jubelio Shipment (https://api-shipment.jubelio.com): real courier rates, air waybills and tracking.
 * Separate from Jubelio WMS (src/jubelio.js): its own account, its own keys.
 *
 * The calls used here are the ones Jubelio's own WooCommerce plugin makes (wordpress.org plugin
 * "jubelio-shipment", includes/classes/class-jubelioshipment-api.php):
 *   POST /auth/webstore        { client_id, client_secret, store_name, store_domain } -> { token, expires_in? }
 *   GET  /regions?name=...       area search (area_id, zipcode, province, city, district, area)
 *   GET  /courier-services/list, /services/categories
 *   POST /webstore/rates/all   { origin: {address, area_id, zipcode}, destination: {...}, weight,
 *                                package_detail: { weight (grams) }, service_category_id }
 * Shapes of the answers are NOT yet confirmed against the live account; the staging probe
 * (GET /api/admin/shipment/probe) is there to see them before anything else is built on them.
 *
 * Settings: JUBELIO_SHIPMENT_CLIENT_ID (plain, in wrangler.toml) and
 * JUBELIO_SHIPMENT_CLIENT_SECRET (secret, Cloudflare dashboard). The secret is never logged,
 * stored, or sent to a browser.
 */

const BASE = 'https://api-shipment.jubelio.com';
const TIMEOUT = 15000;

export const configured = (env) => Boolean(env.JUBELIO_SHIPMENT_CLIENT_ID && env.JUBELIO_SHIPMENT_CLIENT_SECRET);

async function call(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text.slice(0, 300); }
  return { status: res.status, data };
}

export async function login(env) {
  const host = env.SITE_URL ? new URL(env.SITE_URL).host : 'nexuragear.com';
  const r = await call('POST', '/auth/webstore', {
    body: { client_id: env.JUBELIO_SHIPMENT_CLIENT_ID, client_secret: env.JUBELIO_SHIPMENT_CLIENT_SECRET, store_name: 'NEXURA', store_domain: host },
  });
  if (r.status !== 200 || !r.data || !r.data.token) {
    const e = new Error('login failed');
    e.code = `login_${r.status}`;
    e.detail = r.data && typeof r.data === 'object' ? { code: r.data.code, message: r.data.message } : r.data;
    throw e;
  }
  return { token: r.data.token, expiresIn: r.data.expires_in ?? null, keys: Object.keys(r.data) };
}

/* Strip anything that looks like a credential before an answer is shown to an admin. */
function clean(v, depth = 0) {
  if (depth > 6) return '…';
  if (Array.isArray(v)) return v.slice(0, 12).map((x) => clean(x, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = /token|secret|password|key/i.test(k) ? '[hidden]' : clean(x, depth + 1);
    return o;
  }
  return v;
}
const listOf = (d) => (Array.isArray(d) ? d : Array.isArray(d && d.data) ? d.data : null);

/* Staging only: log in, then make one read of each kind and show what came back. Reads only. */
export async function probe(env, { from = 'Medang', to = 'Gambir', grams = 300 } = {}) {
  const out = {};
  const { token, expiresIn, keys } = await login(env);
  out.login = { ok: true, expires_in: expiresIn, answer_keys: keys };

  // The plugin's own checkout searches areas at GET /regions?name=<text> (3+ characters); each
  // hit carries name, area_id, province, city, district, area, zipcode.
  const search = async (name) => {
    const a = await call('GET', `/regions?name=${encodeURIComponent(name)}`, { token });
    return { status: a.status, list: listOf(a.data), raw: listOf(a.data) ? undefined : clean(a.data) };
  };
  const origin = await search(from);
  const dest = await search(to);
  out.region_from = { status: origin.status, count: origin.list ? origin.list.length : null, first: clean(origin.list ? origin.list.slice(0, 3) : origin.raw) };
  out.region_to = { status: dest.status, count: dest.list ? dest.list.length : null, first: clean(dest.list ? dest.list.slice(0, 3) : dest.raw) };

  const couriers = await call('GET', '/courier-services/list', { token });
  const cl = listOf(couriers.data);
  out.couriers = { status: couriers.status, count: cl ? cl.length : null, sample: clean(cl ? cl.slice(0, 40) : couriers.data) };
  const cats = await call('GET', '/services/categories', { token });
  out.categories = { status: cats.status, data: clean(cats.data) };

  // The warehouse is in Medang, Pagedangan (Kab. Tangerang): prefer that hit when the name is shared.
  const o = origin.list && (origin.list.find((x) => /pagedangan/i.test(JSON.stringify(x))) || origin.list[0]);
  const d = dest.list && dest.list[0];
  if (o && d) {
    const pick = (x) => ({ address: '', area_id: String(x.area_id ?? x.id ?? ''), zipcode: String(x.zipcode ?? x.zip_code ?? x.postal_code ?? '') });
    const body = { origin: pick(o), destination: pick(d), weight: Math.max(1, Math.ceil(grams / 1000)), package_detail: { weight: grams }, service_category_id: 0 };
    const rates = await call('POST', '/webstore/rates/all', { token, body });
    out.rates = { status: rates.status, asked: body, answer: clean(rates.data) };
  } else {
    out.rates = { skipped: 'no area found for origin or destination' };
  }
  return out;
}

/* ------------------------------ live rates for the checkout ------------------------------ */

/* The token lasts a day (expires_in 86400); kept in this Worker instance and renewed an hour
   early. Losing it only costs one more login. */
let held = null;
async function token(env) {
  if (held && held.until > Date.now() && held.id === env.JUBELIO_SHIPMENT_CLIENT_ID) return held.token;
  const t = await login(env);
  const life = Math.max(10 * 60, (Number(t.expiresIn) || 3600) - 3600) * 1000;
  held = { token: t.token, until: Date.now() + life, id: env.JUBELIO_SHIPMENT_CLIENT_ID };
  return t.token;
}
async function authed(env, method, path, body) {
  let r = await call(method, path, { token: await token(env), body });
  if (r.status === 401) { held = null; r = await call(method, path, { token: await token(env), body }); }
  return r;
}
const fail = (code) => Object.assign(new Error(code), { code });

/* Grams per unit, packed, by category. ESTIMATES until the warehouse weighs them: couriers bill
   per kilogram (rounded up), so a whole order of small gear is almost always one kilogram. */
export const GRAMS = { 'fan-cooler': 400, 'sarung-jempol': 50, hydrogel: 100, 'sweat-guard': 100 };
export const gramsOf = (category) => GRAMS[category] || 200;

const norm = (s) => String(s || '').toUpperCase().replace(/\b(KAB|KABUPATEN|KOTA|ADM|KOTA ADM)\b\.?/g, ' ').replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/* The area (kelurahan) for a postal code, as Jubelio Shipment names it. Several kelurahan share
   one postal code; they are priced alike, so the one whose city matches the address is taken,
   and failing that the first. `prefer` (optional) picks a kelurahan by name. */
const areaCache = new Map();
export async function findArea(env, postal, city = '', prefer = '') {
  const key = `${postal}|${norm(city)}|${norm(prefer)}`;
  if (areaCache.has(key)) return areaCache.get(key);
  let list = [];
  for (const q of [postal, prefer, city].filter((x) => x && String(x).trim().length >= 3)) {
    const r = await authed(env, 'GET', `/regions?name=${encodeURIComponent(String(q).trim())}`);
    list = (listOf(r.data) || []).filter((a) => String(a.zipcode) === postal);
    if (list.length) break;
  }
  if (!list.length) throw fail('area_not_found');
  const c = norm(city); const p = norm(prefer);
  const pick = (p && list.find((a) => norm(a.area) === p)) || (c && list.find((a) => norm(a.city).includes(c) || c.includes(norm(a.city)))) || list[0];
  const area = { area_id: String(pick.area_id), zipcode: String(pick.zipcode), label: [pick.area, pick.district, pick.city].filter(Boolean).join(', ') };
  if (areaCache.size > 500) areaCache.clear();
  areaCache.set(key, area);
  return area;
}

/* Which services the shop offers: SHIPMENT_COURIERS, a comma list of courier names as Jubelio
   Shipment writes them (default the owner's pick, 20 Dec 2026: "J&T,JNE"); cargo, trucking and
   instant services are never offered for small parcels. */
const OFFERED_CATEGORIES = new Set(['REGULER', 'EKONOMI', 'NEXTDAY', 'SAMEDAY']);
const couriersWanted = (env) => String(env.SHIPMENT_COURIERS || 'J&T,JNE').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const dayDiff = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.max(1, Math.ceil((t - Date.now()) / 86400000)) : null; };

/* Live services from the warehouse to a postal code, cheapest first:
   [{ id: 'js-<courier_service_id>', label, price, days: [min, max] }]. */
export async function rates(env, { postal, city, grams }) {
  const origin = await findArea(env, String(env.SHIPMENT_ORIGIN_POSTAL || '15334'), env.SHIPMENT_ORIGIN_CITY || 'Tangerang', env.SHIPMENT_ORIGIN_AREA || 'Medang');
  const dest = await findArea(env, postal, city);
  const g = Math.max(1, Math.round(grams));
  const body = {
    origin: { address: '', area_id: origin.area_id, zipcode: origin.zipcode },
    destination: { address: '', area_id: dest.area_id, zipcode: dest.zipcode },
    weight: Math.max(1, Math.ceil(g / 1000)), package_detail: { weight: g }, service_category_id: 0,
  };
  const r = await authed(env, 'POST', '/webstore/rates/all', body);
  const list = listOf(r.data);
  if (r.status !== 200 || !list) throw fail(`rates_${r.status}`);
  const wanted = couriersWanted(env);
  const out = list
    .filter((s) => OFFERED_CATEGORIES.has(String(s.courier_service_category || '').toUpperCase()))
    .filter((s) => wanted.includes(String(s.courier_name || '').toUpperCase()))
    .filter((s) => Number.isInteger(s.final_rates) && s.final_rates > 0)
    .map((s) => {
      const a = dayDiff(s.eta_from) || 1; const b = Math.max(a, dayDiff(s.eta_to) || a);
      return { id: `js-${s.courier_service_id}`, label: String(s.courier_service_name || s.courier_name), price: s.final_rates, days: [a, b] };
    })
    .sort((x, y) => x.price - y.price);
  if (!out.length) throw fail('no_service');
  return { area: dest.label, couriers: out };
}
