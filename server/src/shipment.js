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
