// A stand-in for Jubelio's API (https://docs-wms.jubelio.com/dist.yaml), for the tests: the
// endpoints the Worker calls, with the request and answer fields the specification gives.
//   node test/mock-jubelio.mjs <port> <email> <password> <webhook secret> <worker base url>
// The email, password and secret are made-up test values; nothing here ever talks to Jubelio.
//
// What the specification leaves open is decided here the same way as in src/jubelio.js, and
// is marked ASSUMED: the webhook signature's header name and digest form, the status codes of
// a refused sales order and of an unknown SKU, and that "available" drops as soon as a sales
// order is created.
//
// Control endpoints (tests only):
//   POST /__mode     {down?, dropAfterCreate?, expireTokens?, wrongPassword?}   down: every API call answers 503;
//                    dropAfterCreate: the next sales order IS created but its answer never arrives;
//                    expireTokens: every token issued so far stops working (once)
//                    loginError: {status, message?, code?}: /login answers that status with
//                    {statusCode, error, message, code} (the real staging answer was 500 with
//                    message "An internal server error occurred" and code "Email not confirmed")
//   POST /__skufail  {sku, status?, message?}        GET /inventory/items/by-sku/<sku> answers that status
//                                                    (no status: answers normally again)
//   POST /__shape    {bySku?, allStocks?, locations?}  how some answers are shaped (kept until changed):
//                    bySku: 'real' (default: the group as the real account answers it, with NO variant
//                    list, `variations` = labels only) | 'product_skus' (the documented shape);
//                    allStocks: 'ok' (default) | 'odd' (entries without location_stocks) | 'error' (500);
//                    locations: 'ok' (default) | 'error' (GET /locations/ answers 404)
//   POST /__stock    {sku, available, location?}     set what is available at a location (default: Website); null: no row there at all
//   POST /__item     {sku, group?}                   add an item Jubelio did not have
//   POST /__ship     {id, tracking_no?, shipper?}    the order is handed to a courier
//   POST /__cancel   {id}                            the order is cancelled in Jubelio
//   POST /__delete   {id}                            the order is deleted in Jubelio
//   POST /__webhook  {action: 'update-qty', sku} | {action: 'update-salesorder', id} | {body: {...}}
//                    plus sign?: 'ok' (default) | 'none' | 'wrong' | 'tampered', header?, form?: 'hex' | 'base64'
//                    sends the webhook to the Worker and answers {status, body}
//   GET  /__state    logins, calls, orders, contacts
import http from 'node:http';
import { createHash } from 'node:crypto';

const [port, EMAIL, PASSWORD, SECRET, WORKER] = process.argv.slice(2);
const SIGNATURE_HEADER = 'webhook-signature'; // ASSUMED
const WEBSITE = 7;
const PUSAT = -1; // as on the real account: "Pusat" has the id -1 (and "Transit" 0)
const locations = [{ location_id: PUSAT, location_name: 'Pusat' }, { location_id: 0, location_name: 'Transit' }, { location_id: 1, location_name: 'Gudang Utama' }, { location_id: WEBSITE, location_name: 'Website' }, { location_id: 9, location_name: 'Website Lama' }];
let shape = { bySku: 'real', allStocks: 'ok', locations: 'ok' };

// Items: one group per SKU unless told otherwise. stock[location] = { on_hand, reserved }.
const items = new Map(); // item_id -> { item_id, item_code, item_group_id, name, stock }
let nextItem = 2700;
function addItem(sku, group) {
  nextItem += 1;
  const item = { item_id: nextItem, item_code: sku, item_group_id: group ?? nextItem + 5000, name: `Barang ${sku}`, stock: { 1: { on_hand: 500, reserved: 0 }, [WEBSITE]: { on_hand: 20, reserved: 0 } } };
  items.set(item.item_id, item);
  return item;
}
['SJP-RED-01', 'SJP-BLUE-02', 'SJP-PURPLE-03'].forEach((sku) => addItem(sku, 9100)); // one group, three variants
['T-SHARED', 'FCI-HITAM', 'T-OTHER-GROUP'].forEach((sku) => addItem(sku));
addItem('T-NOT-IN-JUBELIO-2'); // a near miss: found by a search for T-NOT-IN-JUBELIO, but not that SKU
const bySku = (sku) => [...items.values()].find((i) => i.item_code.toLowerCase() === String(sku).toLowerCase());
const available = (item, loc) => (item.stock[loc] ? item.stock[loc].on_hand - item.stock[loc].reserved : null);

const tokens = new Set();
const orders = new Map();   // salesorder_id -> order
const contacts = [];
const calls = [];
let logins = 0; let nextOrder = 400; let nextContact = 50; let nextToken = 0;
let mode = { down: false, dropAfterCreate: false, wrongPassword: false, loginError: null };
const skuFail = new Map(); // sku (lower case) -> { status, message }

const read = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => res(b)); });
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const unauthorized = (res) => send(res, 401, { statusCode: 401, error: 'Unauthorized', message: 'Expired token' });
const refuse = (res, message) => send(res, 400, { statusCode: 400, error: 'Bad Request', message }); // ASSUMED status
const notFound = (res) => send(res, 404, { statusCode: 404, error: 'Not Found', message: 'Data not found' });

// saveSalesOrderRequest: the fields the specification marks required.
const ORDER_REQUIRED = ['salesorder_id', 'salesorder_no', 'contact_id', 'customer_name', 'transaction_date', 'sub_total', 'total_disc', 'total_tax', 'grand_total', 'location_id', 'source', 'add_fee', 'add_disc', 'service_fee', 'items'];
const LINE_REQUIRED = ['amount', 'tax_amount', 'disc_amount', 'disc', 'qty_in_base', 'unit', 'price', 'tax_id', 'item_id', 'location_id', 'salesorder_detail_id'];
function orderProblem(b) {
  for (const k of ORDER_REQUIRED) if (b[k] === undefined || b[k] === null) return `"${k}" is required`;
  if (!Array.isArray(b.items) || !b.items.length) return '"items" must contain at least 1 items';
  if (!locations.some((l) => l.location_id === b.location_id)) return 'location_id not found';
  if (!contacts.some((c) => c.contact_id === b.contact_id)) return 'contact_id not found';
  if (Number.isNaN(Date.parse(b.transaction_date))) return '"transaction_date" must be a valid date';
  for (const [i, l] of b.items.entries()) {
    for (const k of LINE_REQUIRED) if (l[k] === undefined || l[k] === null) return `"items[${i}].${k}" is required`;
    if (!items.has(l.item_id)) return `items[${i}].item_id not found`;
    if (typeof l.unit !== 'string' || !l.unit) return `"items[${i}].unit" must be a string`;
    if (l.amount !== l.price * l.qty_in_base - l.disc_amount + l.tax_amount) return `items[${i}].amount does not add up`;
  }
  const sub = b.items.reduce((s, l) => s + l.amount, 0);
  if (sub !== b.sub_total) return 'sub_total does not add up';
  // ASSUMED: how Jubelio adds an order up.
  if (b.grand_total !== b.sub_total - b.total_disc + b.total_tax + (b.shipping_cost || 0) + (b.insurance_cost || 0) + b.add_fee - b.add_disc) return 'grand_total does not add up';
  return null;
}
const orderRow = (o) => ({
  salesorder_id: o.salesorder_id, salesorder_no: o.salesorder_no, ref_no: o.ref_no, is_paid: o.is_paid, is_canceled: o.is_canceled, customer_name: o.customer_name,
  shipping_full_name: o.shipping_full_name, grand_total: `${o.grand_total}.0000`, wms_status: o.wms_status, internal_status: o.internal_status, tracking_no: o.tracking_no, source: 1,
});
const orderHook = (o) => ({
  action: 'update-salesorder', salesorder_id: o.salesorder_id, salesorder_no: o.salesorder_no, source: 'INTERNAL', status: o.status, ref_no: o.ref_no, is_paid: o.is_paid,
  is_canceled: o.is_canceled, wms_status: o.wms_status, internal_status: o.internal_status, tracking_no: o.tracking_no, tracking_number: o.tracking_no, shipper: o.shipper, courier: o.shipper,
  grand_total: o.grand_total, location_id: o.location_id, items: o.items,
});

async function webhook(body, { sign = 'ok', header = SIGNATURE_HEADER, form = 'hex' } = {}) {
  const text = JSON.stringify(body);
  const digest = (t, key) => createHash('sha256').update(t + key).digest(form === 'base64' ? 'base64' : 'hex'); // ASSUMED form
  const headers = { 'Content-Type': 'application/json' };
  if (sign === 'ok') headers[header] = digest(text, SECRET);
  if (sign === 'wrong') headers[header] = digest(text, 'kunci-tebakan');
  // Signed properly, then changed on the way.
  const sent = sign === 'tampered' ? text.replace(/"tracking_no":"[^"]*"/, '"tracking_no":"RESI-PALSU-999"').replace(/"is_canceled":false/, '"is_canceled":true') : text;
  if (sign === 'tampered') headers[header] = digest(text, SECRET);
  const r = await fetch(`${WORKER}/api/jubelio/webhook`, { method: 'POST', headers, body: sent });
  return { status: r.status, body: await r.text() };
}

const server = http.createServer(async (req, res) => {
  const raw = await read(req);
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { /* left empty */ }
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  /* ---------- control ---------- */
  if (path === '/__mode') {
    if (body.expireTokens) tokens.clear();
    mode = { down: false, dropAfterCreate: false, wrongPassword: false, loginError: null, ...body, expireTokens: undefined };
    return send(res, 200, mode);
  }
  if (path === '/__state') {
    return send(res, 200, { logins, calls, orders: [...orders.values()], contacts, items: [...items.values()].map((i) => ({ sku: i.item_code, item_id: i.item_id, group: i.item_group_id, available: available(i, WEBSITE), pusat: available(i, PUSAT), reserved: i.stock[WEBSITE]?.reserved })) });
  }
  if (path === '/__shape') {
    shape = { ...shape, ...body };
    return send(res, 200, shape);
  }
  if (path === '/__stock') {
    const item = bySku(body.sku);
    if (!item) return send(res, 404, {});
    const loc = body.location ?? WEBSITE;
    const reserved = item.stock[loc]?.reserved || 0;
    if (body.available === null) delete item.stock[loc]; // the item has never been at this location
    else item.stock[loc] = { on_hand: body.available + reserved, reserved };
    return send(res, 200, { ok: true });
  }
  if (path === '/__skufail') {
    if (body.status) skuFail.set(String(body.sku).toLowerCase(), { status: body.status, message: body.message || 'Internal error' });
    else skuFail.delete(String(body.sku).toLowerCase());
    return send(res, 200, { ok: true });
  }
  if (path === '/__item') return send(res, 200, addItem(body.sku, body.group));
  if (path === '/__ship' || path === '/__cancel' || path === '/__delete') {
    const o = orders.get(Number(body.id));
    if (!o) return send(res, 404, {});
    const release = () => { for (const l of o.items) { const s = items.get(l.item_id).stock[o.location_id]; s.reserved -= l.qty_in_base; if (path === '/__ship') s.on_hand -= l.qty_in_base; } };
    if (path === '/__ship' && !o.shipped) { release(); o.shipped = true; o.wms_status = 'SHIPPED'; o.internal_status = 'SHIPPED'; o.status = 'Shipped'; o.tracking_no = body.tracking_no ?? null; o.shipper = body.shipper ?? 'J&T REG'; }
    if (path === '/__cancel' && !o.is_canceled) { if (!o.shipped) release(); o.is_canceled = true; o.wms_status = 'CANCELED'; o.internal_status = 'CANCELED'; o.status = 'Canceled'; }
    if (path === '/__delete') { if (!o.shipped && !o.is_canceled) release(); orders.delete(o.salesorder_id); }
    return send(res, 200, { ok: true });
  }
  if (path === '/__webhook') {
    let payload = body.body;
    if (!payload && body.action === 'update-qty') {
      const item = bySku(body.sku);
      payload = { action: 'update-qty', item_group_id: item.item_group_id, item_group_name: item.name, item_ids: body.wholeGroup ? [] : [item.item_id], location_id: body.location === undefined ? WEBSITE : body.location };
    }
    if (!payload && body.action === 'update-salesorder') payload = { ...orderHook(orders.get(Number(body.id))), ...(body.with || {}) };
    return send(res, 200, await webhook(payload, body));
  }

  /* ---------- the API ---------- */
  calls.push({ method: req.method, path, at: Date.now() });
  if (mode.down) return send(res, 503, { statusCode: 503, error: 'Service Unavailable', message: 'down' });

  if (req.method === 'POST' && path === '/login') {
    logins += 1;
    if (mode.loginError) {
      const e = mode.loginError;
      return send(res, e.status, { statusCode: e.status, error: 'Internal Server Error', message: e.message ?? 'An internal server error occurred', ...(e.code ? { code: e.code } : {}) });
    }
    if (mode.wrongPassword || body.email !== EMAIL || body.password !== PASSWORD) return send(res, 500, { statusCode: 500, error: 'Internal Server Error', message: 'An internal server error occurred', code: 'Invalid email or password' });
    nextToken += 1;
    const token = `tes-token-${nextToken}-${Math.random().toString(36).slice(2)}`;
    tokens.add(token);
    return send(res, 200, { token, passwordExpired: 'false', userName: EMAIL, currentCompany: 10 });
  }
  if (!tokens.has(req.headers.authorization)) return unauthorized(res);

  if (req.method === 'GET' && path === '/locations/') {
    if (shape.locations === 'error') return notFound(res);
    if (!url.searchParams.get('pageSize')) return refuse(res, '"pageSize" is required');
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const data = locations.filter((l) => l.location_name.toLowerCase().includes(q));
    return send(res, 200, { data, totalCount: data.length });
  }
  let m = path.match(/^\/inventory\/items\/by-sku\/(.+)$/);
  if (req.method === 'GET' && m) {
    const fail = skuFail.get(decodeURIComponent(m[1]).toLowerCase());
    if (fail) return send(res, fail.status, { statusCode: fail.status, error: 'Server Error', message: fail.message });
    const item = bySku(decodeURIComponent(m[1]));
    if (!item) return notFound(res); // ASSUMED status for a SKU Jubelio does not have
    const group = [...items.values()].filter((i) => i.item_group_id === item.item_group_id);
    if (shape.bySku === 'product_skus') {
      return send(res, 200, { item_group_id: item.item_group_id, item_group_name: item.name, sell_unit: 'Pcs', sell_tax_id: -1, product_skus: group.map((i) => ({ item_id: i.item_id, item_code: i.item_code, sell_price: 1, end_qty: 0 })) });
    }
    // The real account's answer: the group's own fields only; `variations` is the label list.
    return send(res, 200, {
      item_group_id: item.item_group_id, item_group_name: item.name, description: '', notes: null, sell_tax_id: -1, buy_tax_id: -1, sales_acct_id: 28, cogs_acct_id: 30,
      invt_acct_id: 4, sell_this: true, buy_this: true, stock_this: true, dropship_this: false, uom_id: -1, sell_unit: 'Pcs', buy_unit: 'Pcs', is_active: true,
      purch_acct_id: 4, status: null, item_category_id: 1, package_content: null, package_weight: 100, package_height: 1, package_width: 1, package_length: 1,
      variations: [{ label: 'Warna', values: group.map((i) => i.item_code.split('-')[1] || 'Satu') }], sell_price: 1, buy_price: 0, last_modified: new Date().toISOString(), brand_id: null,
    });
  }
  // The item list (real shape): one entry per group, its variants in `variants`. q matches loosely.
  if (req.method === 'GET' && path === '/inventory/items/') {
    if (!url.searchParams.get('pageSize')) return refuse(res, '"pageSize" is required');
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const groups = [...new Set([...items.values()].filter((i) => i.item_code.toLowerCase().includes(q) || i.name.toLowerCase().includes(q)).map((i) => i.item_group_id))];
    const data = groups.map((g) => {
      const group = [...items.values()].filter((i) => i.item_group_id === g);
      return {
        item_group_id: g, item_name: group[0].name, variations: [{ label: 'Warna', values: group.map((i) => i.item_code) }], last_modified: new Date().toISOString(),
        variants: group.map((i) => ({ item_group_id: g, item_id: i.item_id, item_code: i.item_code, item_name: i.name, is_bundle: false, variation_values: [{ label: 'Warna', value: i.item_code }], end_qty: 0, order_qty: 0, available_qty: 0, sell_price: 1 })),
      };
    });
    return send(res, 200, { data, totalCount: data.length });
  }
  // The stock list (real shape): `locations`, and per item its `location_stocks`.
  if (req.method === 'GET' && path === '/inventory/') {
    if (!url.searchParams.get('pageSize')) return refuse(res, '"pageSize" is required');
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const data = [...items.values()].filter((i) => i.item_code.toLowerCase().includes(q)).map((i) => ({
      item_id: i.item_id, item_code: i.item_code, item_name: i.name, is_bundle: false,
      location_stocks: Object.entries(i.stock).map(([loc, st]) => ({ item_id: i.item_id, location_id: Number(loc), on_hand: st.on_hand, on_order: 0, reserved: st.reserved, available: st.on_hand - st.reserved })),
    }));
    return send(res, 200, { channels: [], locations: locations.filter((l) => l.location_id <= 0).map((l) => ({ location_id: l.location_id, location_name: l.location_name })), data, totalCount: data.length, channel_status: [] });
  }
  if (req.method === 'POST' && path === '/inventory/items/all-stocks/') {
    if (shape.allStocks === 'error') return send(res, 500, { statusCode: 500, error: 'Internal Server Error', message: 'An internal server error occurred' });
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 200) return refuse(res, '"ids" must contain 1 to 200 items');
    if (shape.allStocks === 'odd') return send(res, 200, { data: body.ids.map((id) => items.get(Number(id))).filter(Boolean).map((i) => ({ item_id: String(i.item_id), item_code: i.item_code, total: 0 })) });
    // As in the specification's examples, the ids in the answer are strings.
    const data = body.ids.map((id) => items.get(Number(id))).filter(Boolean).map((i) => ({
      item_id: String(i.item_id), item_code: i.item_code, item_name: i.name, item_group_id: String(i.item_group_id), is_bundle: false,
      location_stocks: Object.entries(i.stock).map(([loc, s]) => ({ item_id: String(i.item_id), location_id: String(loc), location_code: String(loc), on_hand: s.on_hand, on_order: 0, reserved: s.reserved, available: s.on_hand - s.reserved })),
    }));
    return send(res, 200, { locations: locations.map((l) => ({ location_id: String(l.location_id), location_name: l.location_name })), data });
  }
  if (req.method === 'GET' && path === '/contacts/customers/') {
    if (!url.searchParams.get('pageSize')) return refuse(res, '"pageSize" is required');
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const data = contacts.filter((c) => [c.contact_name, c.primary_contact, c.phone].some((v) => String(v || '').toLowerCase().includes(q)));
    return send(res, 200, { data, totalCount: data.length });
  }
  if (req.method === 'POST' && path === '/contacts/') {
    if (!body.contact_name || body.contact_type === undefined) return refuse(res, '"contact_name" and "contact_type" are required');
    nextContact += 1;
    contacts.push({ ...body, contact_id: nextContact });
    return send(res, 200, { status: 'ok', contact_id: nextContact });
  }
  if (req.method === 'POST' && path === '/sales/orders/') {
    const problem = orderProblem(body);
    if (problem) return refuse(res, problem);
    nextOrder += 1;
    const o = { ...body, salesorder_id: nextOrder, salesorder_no: `SO-${String(nextOrder).padStart(9, '0')}`, status: 'Paid', wms_status: body.is_paid ? 'PAID' : 'PENDING', internal_status: 'PAID', tracking_no: null, shipper: null, shipped: false, is_canceled: false };
    orders.set(o.salesorder_id, o);
    for (const l of o.items) { const s = items.get(l.item_id).stock; s[o.location_id] = s[o.location_id] || { on_hand: 0, reserved: 0 }; s[o.location_id].reserved += l.qty_in_base; } // ASSUMED: reserved at once
    if (mode.dropAfterCreate) { mode.dropAfterCreate = false; return req.socket.destroy(); } // made, but the answer is lost
    return send(res, 200, { id: o.salesorder_id });
  }
  if (req.method === 'GET' && path === '/sales/v2/orders/') {
    if (!url.searchParams.get('page') || !url.searchParams.get('page_size')) return refuse(res, '"page" and "page_size" are required');
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const data = [...orders.values()].filter((o) => [o.salesorder_no, o.customer_name, o.shipping_full_name, o.tracking_no, o.ref_no].some((v) => String(v || '').toLowerCase().includes(q))).map(orderRow);
    return send(res, 200, { data, totalCount: data.length });
  }
  m = path.match(/^\/sales\/orders\/(\d+)$/);
  if (req.method === 'GET' && m) {
    const o = orders.get(Number(m[1]));
    return o ? send(res, 200, { ...o, tracking_number: o.tracking_no }) : notFound(res);
  }
  notFound(res);
});
// Longer than the slowest gap between two calls of a test (a few database commands), so a test
// never sends on a kept-alive connection the stand-in is just closing ("other side closed").
server.keepAliveTimeout = 120000;
server.listen(Number(port), () => console.log('mock jubelio on', port));
