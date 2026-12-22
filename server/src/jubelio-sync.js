/*
 * The shop's side of the Jubelio connection: what is done with the client in jubelio.js.
 *
 *   syncStock        Jubelio -> site: the stock of mapped items follows Jubelio's "available"
 *                    at the configured location ("Pusat", shared with the marketplaces)
 *   deliverOrders    site -> Jubelio: a paid order becomes a paid sales order there
 *   applySalesOrder  Jubelio -> site: shipped with a tracking number, or cancelled
 *   checkShipments   the same, asked for by the scheduled job in case a webhook was missed
 *   status           what the admin page's Jubelio tab shows
 *
 * Every function here is called only when jubelio.configured(env) is true.
 *
 * STOCK ARITHMETIC. For each SKU, in one statement:
 *     site stock = max(0, Jubelio's available at the location - the stock buffer)
 *                  - units the site is holding that Jubelio does not know about, never below 0
 * The stock buffer (JUBELIO_STOCK_BUFFER, default 2; see jubelio.stockBuffer) is left to the
 * marketplaces, which sell from the same "Pusat" stock at the same moment.
 * BUNDLES: every SKU in the map is ONE Jubelio item, a bundle included (SJP-BUNDLE): Jubelio
 * works out the bundle's own "available" from its parts, and the buffer is taken off that
 * figure, as for any item. The site never adds up parts itself, so there is no per-part step.
 * The held units are those of this SKU in
 *     - orders waiting for payment (status 'pending': they took their units when placed and
 *       give them back themselves when they run out), and
 *     - paid orders not yet delivered to Jubelio (jubelio_state 'queued').
 * An order that has been delivered is not counted: from then on Jubelio subtracts its units
 * (they are "reserved" there, so "available" is already lower). The one exception is an order
 * delivered after this run started reading Jubelio's figures: the figure read may not include
 * it yet, so it still counts as held for this run and is settled by the next one.
 * Rows that share a SKU are written with the same number in the same statement.
 */
import * as jubelio from './jubelio.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/* TO CONFIRM WITH A REAL ORDER: how long after POST /sales/orders/ has answered Jubelio's
   "available" can still be missing that order. 0 assumes it is reserved at once. If a test
   on the real account shows a delay, put it here (milliseconds): orders delivered within that
   time before a stock read are then still counted as held by the site. */
export const STOCK_SETTLE_MS = 0;

/* TO CONFIRM WITH A REAL ORDER: which field of a sales order says "handed to the courier",
   and with which word. Looked for (capitals aside) in wms_status, internal_status and status. */
export const SHIPPED_WORDS = ['SHIPPED', 'COMPLETED'];

/* TO CONFIRM WITH THE ACCOUNTANT: the tax id put on every line. -1 is "No Tax" in Jubelio's
   own examples; the website's prices are sent as charged, with no tax line. */
export const LINE_TAX_ID = -1;

const SKU_RECHECK_UNKNOWN = 10 * MIN; // a SKU Jubelio did not know is asked about again after this
const SKU_RECHECK_KNOWN = 24 * HOUR;  // a known one is confirmed once a day
const DELIVERY_LEASE = 3 * MIN;       // one delivery attempt per order at a time
const NOTE_MAX = 500;

const short = (name) => String(name || '').split(' | ')[0];
const errorOf = (e) => (e instanceof jubelio.JubelioError
  ? { code: e.code, ...(e.status ? { status: e.status } : {}), ...(e.detail ? { detail: e.detail } : {}) }
  : { code: 'internal' });
// Unexpected failures go to the Worker's log, without anything from Jubelio's answers or our settings.
const logged = (where, e) => { if (!(e instanceof jubelio.JubelioError)) console.error(`jubelio ${where}: ${e && e.name ? e.name : 'error'}`); };

/* ------------------------------ SKU -> Jubelio item ------------------------------ */

/* Asks Jubelio for the item behind each SKU of the map that is new, unknown, or due for a
   re-check, and remembers the answers in jubelio_items. One SKU's trouble does not stop the
   others; Jubelio being unreachable, or the login failing, stops the run before anything is
   written (see jubelio.ROUND_STOPPERS).
     - Jubelio answers the SKU's item: it is known.
     - Jubelio answers 404 (or lists no item with that code): it does not have the SKU (note NULL).
     - any other error: the SKU keeps what it had (a known item stays known); a SKU not known
       yet carries the error in `note`, so the admin page says "Jubelio error", not "Jubelio
       does not have it", and it is asked again after SKU_RECHECK_UNKNOWN. */
async function resolveItems(c, { force = false } = {}) {
  const skus = [...jubelio.skuPools(c.env).keys()];
  if (!skus.length) return;
  const { results } = await c.db.prepare('SELECT sku, item_id, checked_at FROM jubelio_items').all();
  const have = new Map(results.map((r) => [r.sku, r]));
  const now = Date.now();
  const due = skus.filter((sku) => {
    const row = have.get(sku);
    if (!row) return true;
    if (row.item_id == null) return force || now - row.checked_at > SKU_RECHECK_UNKNOWN;
    return now - row.checked_at > SKU_RECHECK_KNOWN;
  }).slice(0, 60);
  for (const sku of due) {
    let item = null; let problem = null;
    try {
      item = await jubelio.itemBySku(c, sku);
    } catch (e) {
      if (!(e instanceof jubelio.JubelioError) || jubelio.ROUND_STOPPERS.has(e.code)) throw e;
      if (have.get(sku)?.item_id != null) continue; // a known item stays known through one bad answer
      problem = JSON.stringify(errorOf(e));
    }
    if (problem) {
      await c.db.prepare(
        `INSERT INTO jubelio_items (sku, item_id, note, checked_at) VALUES (?1, NULL, ?2, ?3)
         ON CONFLICT(sku) DO UPDATE SET note = ?2, checked_at = ?3`,
      ).bind(sku, problem, now).run();
    } else if (item) {
      await c.db.prepare(
        `INSERT INTO jubelio_items (sku, item_id, item_group_id, unit, note, checked_at) VALUES (?1, ?2, ?3, ?4, NULL, ?5)
         ON CONFLICT(sku) DO UPDATE SET item_id = ?2, item_group_id = ?3, unit = ?4, note = NULL, checked_at = ?5`,
      ).bind(sku, item.itemId, item.groupId, item.unit, now).run();
    } else {
      await c.db.prepare(
        `INSERT INTO jubelio_items (sku, item_id, note, checked_at) VALUES (?1, NULL, ?2, ?3)
         ON CONFLICT(sku) DO UPDATE SET item_id = NULL, item_group_id = NULL, available = NULL, synced_at = NULL, note = ?2, checked_at = ?3`,
      ).bind(sku, null, now).run();
    }
  }
}

// The SKUs of the map that Jubelio knows, with their item.
async function knownItems(c) {
  const pools = jubelio.skuPools(c.env);
  const { results } = await c.db.prepare('SELECT * FROM jubelio_items WHERE item_id IS NOT NULL').all();
  return results.filter((r) => pools.has(r.sku));
}

/* ------------------------------ stock: Jubelio -> site ------------------------------ */

// The units the site holds for one SKU's rows that Jubelio does not know about (see the top).
function heldQuery(rows) {
  const where = rows.map(() => "(i.product_id = ? AND COALESCE(i.variant_id, '') = ?)").join(' OR ');
  return {
    sql: `SELECT COALESCE(SUM(i.qty), 0) FROM order_items i JOIN orders o ON o.id = i.order_id
           WHERE (${where})
             AND (o.status = 'pending' OR o.jubelio_state = 'queued' OR (o.jubelio_state = 'sent' AND o.jubelio_sent_at >= ?))`,
    params: rows.flat(),
  };
}

/* Sets the site's stock for mapped items from Jubelio. `only`: a Set of SKUs (a webhook names
   the items that changed); without it, every mapped SKU. Answers how many SKUs were written. */
export async function syncStock(c, { only = null, force = false } = {}) {
  const { db } = c;
  try {
    // The login first: if it fails, nothing below runs, no SKU is marked and "synced" stays as it was.
    await jubelio.signIn(c);
    await resolveItems(c, { force });
    const pools = jubelio.skuPools(c.env);
    const items = (await knownItems(c)).filter((r) => !only || only.has(r.sku));
    let written = 0;
    if (items.length) {
      const location = await jubelio.locationId(c);
      const readFrom = Date.now() - STOCK_SETTLE_MS;
      const available = await jubelio.availableAt(c, items.map((r) => ({ item_id: r.item_id, sku: r.sku })), location);
      const buffer = jubelio.stockBuffer(c.env);
      const now = Date.now();
      const statements = [];
      for (const item of items) {
        if (!available.has(item.item_id)) continue; // Jubelio said nothing about it: left as it is
        // Less the buffer left to the marketplaces; below zero (oversold there) counts as none.
        const sellable = jubelio.siteStock(available.get(item.item_id), buffer);
        const rows = pools.get(item.sku);
        const held = heldQuery(rows);
        const mine = rows.map(() => '(product_id = ? AND variant_id = ?)').join(' OR ');
        statements.push(
          db.prepare(`UPDATE stock SET qty = MAX(0, ? - (${held.sql})) WHERE ${mine}`).bind(sellable, ...held.params, readFrom, ...rows.flat()),
          db.prepare('UPDATE jubelio_items SET available = ?, synced_at = ? WHERE sku = ?').bind(available.get(item.item_id), now, item.sku),
        );
        written += 1;
      }
      for (let i = 0; i < statements.length; i += 40) await db.batch(statements.slice(i, i + 40));
    } else {
      // Nothing to read (no SKU known yet, or the first look-ups failed): a sync is only
      // reported done once Jubelio has really answered with this token.
      await jubelio.checkAccess(c);
    }
    if (!only) await jubelio.setState(db, 'sync', { at: Date.now(), ok: true, skus: written });
    return written;
  } catch (e) {
    logged('stock sync', e);
    await jubelio.setState(db, 'sync', { ...(await jubelio.getState(db, 'sync') || {}), failedAt: Date.now(), ok: false, error: errorOf(e) });
    return 0;
  }
}

/* An `update-qty` webhook: {item_group_id, item_ids[] (may be empty: the whole group),
   location_id (may be null)}. Syncs the mapped SKUs it names, if it is about our location. */
export async function stockChanged(c, body) {
  const items = await knownItems(c);
  if (body.location_id != null) {
    let location = null;
    try { location = await jubelio.locationId(c); } catch { /* unknown just now: sync anyway */ }
    if (location != null && String(body.location_id) !== String(location)) return 0;
  }
  const ids = new Set((Array.isArray(body.item_ids) ? body.item_ids : []).map(Number));
  const named = items.filter((r) => (ids.size ? ids.has(r.item_id) : r.item_group_id != null && String(r.item_group_id) === String(body.item_group_id)));
  if (!named.length) return 0;
  return syncStock(c, { only: new Set(named.map((r) => r.sku)) });
}

/* ------------------------------ orders: site -> Jubelio ------------------------------ */

/* The sales order as Jubelio's saveSalesOrderRequest wants it: the money exactly as the site
   charged it. grand_total = sub_total - total_disc + total_tax + shipping_cost
   + insurance_cost + add_fee - add_disc, which is the site's own total. */
function salesOrder(order, lines, items, location, contactId) {
  const models = lines.filter((l) => l.phone_model).map((l) => `${short(l.name)}${l.variant ? ` ${l.variant}` : ''}: ${l.phone_model}`);
  const note = [`Pesanan website ${order.id}`, `Kurir pilihan pembeli: ${order.courier_name || order.courier_id}`, order.note && `Catatan pembeli: ${order.note}`, models.length && `Tipe HP: ${models.join('; ')}`]
    .filter(Boolean).join(' | ').slice(0, NOTE_MAX);
  return {
    salesorder_id: 0,
    salesorder_no: '[auto]',
    contact_id: contactId,
    customer_name: order.addr_name,
    transaction_date: new Date(order.paid_at || order.created_at).toISOString(),
    is_tax_included: false,
    note,
    sub_total: order.goods,
    total_disc: 0,
    total_tax: 0,
    grand_total: order.total,
    ref_no: order.id,
    location_id: location,
    source: 1,
    is_canceled: false,
    is_paid: true,
    payment_method: String(order.pay_method || '').toUpperCase(),
    // what the buyer paid for shipping; the part the shop pays is not theirs
    shipping_cost: order.shipping - (order.ship_off || 0),
    insurance_cost: order.insurance,
    add_disc: order.discount,
    add_fee: 0,
    service_fee: 0,
    // The address as the site has it. Jubelio's province, district (kecamatan) and
    // subdistrict fields are optional and the site does not ask for them.
    shipping_full_name: order.addr_name,
    shipping_phone: order.addr_phone,
    shipping_address: order.addr_street,
    shipping_city: order.addr_city,
    shipping_post_code: order.addr_postal,
    shipping_country: 'Indonesia',
    items: lines.map((l) => {
      const item = items.get(l.sku);
      return {
        salesorder_detail_id: 0,
        item_id: item.item_id,
        description: [short(l.name), l.variant, l.phone_model && `Tipe HP: ${l.phone_model}`].filter(Boolean).join(' - ').slice(0, 250),
        tax_id: LINE_TAX_ID,
        price: l.unit_price,
        unit: item.unit || 'Buah',
        qty_in_base: l.qty,
        disc: 0,
        disc_amount: 0,
        tax_amount: 0,
        amount: l.unit_price * l.qty,
        location_id: location,
      };
    }),
  };
}

// When the next attempt may be made: 1, 2, 4, 8, 16, then every 30 minutes.
const retryAfter = (tries) => Math.min(30, 2 ** Math.max(0, tries - 1)) * MIN;

/* Delivers one paid order. Never throws; answers 'sent', 'skipped', 'busy', 'failed', or
   'stopped' (failed because Jubelio cannot be reached or logged into: no point trying the next).
   No second Jubelio order for the same site order:
     - one attempt at a time (a lease on the order's row, taken in one statement);
     - an attempt that is not the order's first asks Jubelio for a sales order with this
       reference number before creating anything, and adopts it if it is there (the earlier
       attempt may have succeeded without its answer reaching us);
     - if that question cannot be answered, nothing is created. */
async function deliverOne(c, id) {
  const { db, env } = c;
  const now = Date.now();
  const lease = await db.prepare(
    `UPDATE orders SET jubelio_lock = ?1, jubelio_tries = jubelio_tries + 1
      WHERE id = ?2 AND jubelio_state = 'queued' AND status IN ('paid', 'shipped') AND (jubelio_lock IS NULL OR jubelio_lock < ?3)`,
  ).bind(now + DELIVERY_LEASE, id, now).run();
  if (!lease.meta.changes) return 'busy';
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();
  const done = (so, flag) => db.prepare(
    `UPDATE orders SET jubelio_state = 'sent', jubelio_so_id = ?1, jubelio_sent_at = ?2, jubelio_error = NULL, jubelio_lock = NULL, jubelio_next_at = NULL,
                       jubelio_flag = COALESCE(?3, jubelio_flag) WHERE id = ?4 AND jubelio_state = 'queued'`,
  ).bind(so, Date.now(), flag, id).run();
  try {
    const { results } = await db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY line').bind(id).all();
    const lines = results.map((l) => ({ ...l, sku: jubelio.skuOf(env, l.product_id, l.variant_id) }));
    if (lines.every((l) => !l.sku)) {
      // Nothing in it is a Jubelio item: it is handled by hand, as before Jubelio.
      await db.prepare("UPDATE orders SET jubelio_state = 'skipped', jubelio_lock = NULL, jubelio_error = NULL WHERE id = ? AND jubelio_state = 'queued'").bind(id).run();
      return 'skipped';
    }
    if (order.jubelio_tries > 1) {
      const there = await jubelio.ordersByRef(c, id);
      if (there.length) {
        await done(Number(there[0].salesorder_id), there[0].is_canceled ? 'canceled' : null);
        return 'sent';
      }
    }
    await resolveItems(c);
    const items = new Map((await knownItems(c)).map((r) => [r.sku, r]));
    const without = lines.filter((l) => !l.sku || !items.has(l.sku));
    if (without.length) throw new jubelio.JubelioError('unmapped_item', 0, without.map((l) => [short(l.name), l.variant].filter(Boolean).join(' ')).join(', ').slice(0, 160));
    const location = await jubelio.locationId(c);
    let contact = order.jubelio_contact_id;
    if (contact == null) {
      contact = await jubelio.customerId(c, { name: order.addr_name, phone: order.addr_phone, email: order.buyer_email, street: order.addr_street, city: order.addr_city, postal: order.addr_postal });
      await db.prepare('UPDATE orders SET jubelio_contact_id = ? WHERE id = ?').bind(contact, id).run();
    }
    const so = await jubelio.createOrder(c, salesOrder(order, lines, items, location, contact));
    await done(so, null);
    return 'sent';
  } catch (e) {
    logged('order delivery', e);
    await db.prepare("UPDATE orders SET jubelio_error = ?, jubelio_lock = NULL, jubelio_next_at = ? WHERE id = ? AND jubelio_state = 'queued'")
      .bind(JSON.stringify({ ...errorOf(e), at: Date.now() }), Date.now() + retryAfter(order.jubelio_tries), id).run();
    return e instanceof jubelio.JubelioError && jubelio.ROUND_STOPPERS.has(e.code) ? 'stopped' : 'failed';
  }
}

/* Delivers the paid orders that are waiting: the ones whose next attempt is due, oldest
   first (`force`: all of them, for the admin's "Coba lagi"; `id`: just that one). */
export async function deliverOrders(c, { id = null, force = false, limit = 10 } = {}) {
  const now = Date.now();
  const { results } = await (id
    ? c.db.prepare("SELECT id FROM orders WHERE id = ? AND jubelio_state = 'queued'").bind(id)
    : c.db.prepare("SELECT id FROM orders WHERE jubelio_state = 'queued' AND status IN ('paid', 'shipped') AND (?1 OR jubelio_next_at IS NULL OR jubelio_next_at <= ?2) ORDER BY paid_at LIMIT ?3").bind(force ? 1 : 0, now, limit)).all();
  const out = { sent: 0, failed: 0 };
  for (const row of results) {
    let result = 'failed';
    try { result = await deliverOne(c, row.id); } catch (e) { logged('order delivery', e); }
    if (result === 'sent') out.sent += 1; else if (result === 'failed' || result === 'stopped') out.failed += 1;
    if (result === 'stopped') break; // the other orders keep their turn for the next round
  }
  return out;
}

/* ------------------------------ shipping status: Jubelio -> site ------------------------------ */

const word = (v) => String(v ?? '').trim().toUpperCase();
const isShipped = (so) => [so.wms_status, so.internal_status, so.status].some((v) => SHIPPED_WORDS.includes(word(v)));
const trackingOf = (so) => [so.tracking_no, so.tracking_number].map((v) => String(v ?? '').trim()).find((v) => v && v.toLowerCase() !== 'null') || '';

/* What a sales order from Jubelio (a signed `update-salesorder` webhook, or GET
   /sales/orders/{id}) means for the site's order it belongs to. Matched on our order number
   (ref_no) AND the Jubelio id we recorded when delivering it. Only two things can happen,
   and neither can be undone by an older message arriving later:
     - cancelled there: the site's order is flagged for the admin, its status is not touched;
     - shipped with a tracking number: `markShipped` (the admin's own "Tandai dikirim" code)
       moves a paid order to shipped. An order that is not 'paid' is left alone.
   Answers 'shipped', 'canceled', or null when nothing changed. */
export async function applySalesOrder(db, so, markShipped) {
  const ref = String(so.ref_no ?? '').trim();
  const soId = Number(so.salesorder_id);
  if (!/^NXR-\d{6}-[0-9A-Z]{6}$/.test(ref) || !Number.isInteger(soId)) return null;
  const order = await db.prepare("SELECT id, status, jubelio_flag FROM orders WHERE id = ? AND jubelio_state = 'sent' AND jubelio_so_id = ?").bind(ref, soId).first();
  if (!order) return null;
  if (so.is_canceled === true || word(so.is_canceled) === 'TRUE') {
    const res = await db.prepare("UPDATE orders SET jubelio_flag = 'canceled' WHERE id = ? AND jubelio_flag IS NULL").bind(ref).run();
    return res.meta.changes ? 'canceled' : null;
  }
  const tracking = trackingOf(so).replace(/\s+/g, ' ');
  if (!isShipped(so) || tracking.length < 4 || tracking.length > 60) return null;
  return await markShipped(db, ref, tracking) ? 'shipped' : null;
}

/* The scheduled fallback for a missed webhook: asks Jubelio about delivered orders the site
   still shows as "perlu dikirim", least recently asked first. */
export async function checkShipments(c, markShipped, { limit = 15 } = {}) {
  const { results } = await c.db.prepare(
    "SELECT id, jubelio_so_id FROM orders WHERE jubelio_state = 'sent' AND status = 'paid' AND jubelio_flag IS NULL ORDER BY COALESCE(jubelio_checked_at, 0) LIMIT ?",
  ).bind(limit).all();
  for (const row of results) {
    try {
      const so = await jubelio.getOrder(c, row.jubelio_so_id);
      await c.db.prepare('UPDATE orders SET jubelio_checked_at = ? WHERE id = ?').bind(Date.now(), row.id).run();
      // No longer in Jubelio at all (deleted there): the admin is told, nothing else changes.
      if (!so) await c.db.prepare("UPDATE orders SET jubelio_flag = 'missing' WHERE id = ? AND jubelio_flag IS NULL").bind(row.id).run();
      else await applySalesOrder(c.db, { ...so, salesorder_id: so.salesorder_id ?? row.jubelio_so_id }, markShipped);
    } catch (e) {
      logged('shipment check', e);
      if (e instanceof jubelio.JubelioError && jubelio.ROUND_STOPPERS.has(e.code)) return;
    }
  }
}

/* ------------------------------ for the admin page ------------------------------ */

// Is this stock row's number Jubelio's (mapped, and Jubelio knows the SKU)? For a list of rows at once.
export async function jubelioRows(env, db) {
  const { results } = await db.prepare('SELECT sku FROM jubelio_items WHERE item_id IS NOT NULL').all();
  const known = new Set(results.map((r) => r.sku));
  return (productId, variantId) => {
    const sku = jubelio.skuOf(env, productId, variantId);
    return sku && known.has(sku) ? sku : null;
  };
}

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
// A SKU look-up's error as stored in jubelio_items.note: {code, status?, detail?} (older rows: the bare code).
const problemOf = (note) => { const p = parse(note); return p && typeof p === 'object' && typeof p.code === 'string' ? p : { code: String(note) }; };

export async function status(env) {
  const db = env.DB;
  const [rows, items, waiting, flagged, state] = await db.batch([
    db.prepare(`SELECT s.product_id AS product, s.variant_id AS variant, p.name, v.label FROM stock s JOIN products p ON p.id = s.product_id
                  LEFT JOIN variants v ON v.product_id = s.product_id AND v.id = s.variant_id ORDER BY p.category, p.name, s.variant_id`),
    db.prepare('SELECT sku, item_id, note FROM jubelio_items'),
    db.prepare("SELECT id, paid_at, jubelio_tries, jubelio_error, jubelio_next_at FROM orders WHERE jubelio_state = 'queued' AND status IN ('paid', 'shipped') ORDER BY paid_at LIMIT 50"),
    db.prepare('SELECT id, status, jubelio_flag FROM orders WHERE jubelio_flag IS NOT NULL ORDER BY paid_at DESC LIMIT 50'),
    db.prepare("SELECT key, value FROM jubelio_state WHERE key IN ('sync', 'webhook_ok', 'webhook_refused')"),
  ]);
  const item = new Map(items.results.map((r) => [r.sku, r]));
  const label = (r) => ({ product: r.product, variant: r.variant, name: short(r.name), label: r.label || '' });
  const unmapped = []; const unknown = new Map();
  for (const r of rows.results) {
    const sku = jubelio.skuOf(env, r.product, r.variant);
    if (!sku) { unmapped.push(label(r)); continue; }
    const row = item.get(sku);
    if (row && row.item_id != null) continue;
    if (!unknown.has(sku)) unknown.set(sku, { sku, checked: Boolean(row), ...(row?.note ? { problem: problemOf(row.note) } : {}), rows: [] });
    unknown.get(sku).rows.push(label(r));
  }
  const st = Object.fromEntries(state.results.map((r) => [r.key, parse(r.value)]));
  return {
    on: true,
    location: String(env.JUBELIO_LOCATION),
    buffer: jubelio.stockBuffer(env),
    sync: st.sync ? { at: st.sync.at || null, ok: st.sync.ok === true, ...(st.sync.ok ? {} : { failedAt: st.sync.failedAt || null, error: st.sync.error || { code: 'internal' } }) } : null,
    webhook: { last: st.webhook_ok?.at || null, refused: st.webhook_refused || null },
    unmapped,
    unknownSkus: [...unknown.values()],
    waiting: waiting.results.map((o) => ({ id: o.id, paid: o.paid_at, tries: o.jubelio_tries, next: o.jubelio_next_at, error: o.jubelio_error ? parse(o.jubelio_error) : null })),
    flagged: flagged.results.map((o) => ({ id: o.id, status: o.status, flag: o.jubelio_flag })),
  };
}
