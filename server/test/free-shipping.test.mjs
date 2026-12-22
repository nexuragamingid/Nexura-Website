// Shipping the shop pays for (src/free-shipping.js).
//   node test/free-shipping.test.mjs rules        the rule on its own
//   node test/free-shipping.test.mjs <base url>   quotes and an order, on a server that has the rule on
import { rule, counted, shipOff } from '../src/free-shipping.js';

let failed = 0;
let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };
const [BASE] = process.argv.slice(2);

console.log('Shipping the shop pays for');
if (BASE === 'rules') {
  const ITEMS = 'iceglow, vortex/merah';
  const on = rule({ FREE_SHIPPING: '150000:30000, 99000:20000', FREE_SHIPPING_ITEMS: ITEMS });
  check('sorted by minimum', JSON.stringify(on.tiers) === '[{"min":99000,"max":20000},{"min":150000,"max":30000}]');
  for (const env of [{}, { FREE_SHIPPING: '99000:20000' }, { FREE_SHIPPING_ITEMS: ITEMS }, { FREE_SHIPPING: '99000:20000, x', FREE_SHIPPING_ITEMS: ITEMS }, { FREE_SHIPPING: '-1:5', FREE_SHIPPING_ITEMS: ITEMS }]) {
    check(`off: ${JSON.stringify(env)}`, rule(env).tiers.length === 0 && shipOff(rule(env), 1e9, 50000) === 0);
  }
  for (const [amount, fee, want] of [[98999, 50000, 0], [99000, 50000, 20000], [149999, 50000, 20000], [150000, 50000, 30000], [150000, 12000, 12000], [150000, 0, 0]]) {
    check(`Rp${amount} with a Rp${fee} courier: Rp${want}`, shipOff(on, amount, fee) === want, String(shipOff(on, amount, fee)));
  }
  const lines = [{ product_id: 'iceglow', variant_id: 'ungu', unit_price: 100, qty: 2 }, { product_id: 'vortex', variant_id: 'merah', unit_price: 10, qty: 1 }, { product_id: 'vortex', variant_id: 'bundle', unit_price: 1000, qty: 1 }, { product_id: 'reflex', variant_id: 'merah', unit_price: 1000, qty: 9 }];
  check('only the named products and variants count', counted(on, lines) === 210, String(counted(on, lines)));
  check('a promo code comes off first', counted(on, lines, 60) === 150 && counted(on, lines, 9999) === 0);
} else {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie }, body: body && JSON.stringify(body) });
    const set = res.headers.getSetCookie().map((c) => c.split(';')[0]); if (set.length) cookie = set.join('; ');
    return { status: res.status, data: await res.json() };
  };
  const address = { name: 'Tamu Uji', phone: '081234567890', street: 'Jl. Uji No. 12', city: 'Jakarta Selatan', postal: '12730' };
  const cart = (items, courier = 'express') => ({ items, courier, insured: false, pay: 'qris', email: 'ongkir@example.com', address });
  const item = (id, variant, qty) => ({ id, variant, qty });
  const c = await call('GET', '/api/catalog');
  check('the pages are told the rule', c.data.freeShipping.tiers.length === 2 && c.data.freeShipping.items.includes('iceglow'), JSON.stringify(c.data.freeShipping));
  for (const [name, items, courier, fee, off] of [
    ['five Vortex: under the minimum', [item('vortex', 'merah', 5)], 'express', 22000, 0],
    ['six Vortex: up to Rp20.000', [item('vortex', 'merah', 3), item('vortex', 'biru', 3)], 'express', 22000, 20000],
    ['one IceGlow: up to Rp30.000, never more than the courier', [item('iceglow', 'pink', 1)], 'express', 22000, 22000],
    ['ten Reflex: sold near cost, does not count', [item('reflex', 'merah', 10)], 'express', 22000, 0],
    ['five Vortex Bundle: does not count', [item('vortex', 'bundle', 5)], 'express', 22000, 0],
    ['five Vortex and ten Reflex: still under', [item('vortex', 'merah', 5), item('reflex', 'merah', 10)], 'express', 22000, 0],
  ]) {
    const q = await call('POST', '/api/orders/quote', cart(items, courier));
    const t = q.data.totals || {};
    check(name, q.status === 200 && t.shipping === fee && t.shipOff === off && t.total === t.goods + fee - off, JSON.stringify(q.data));
  }
  const o = await call('POST', '/api/orders', { ...cart([item('iceglow', 'pink', 1)]), shipOff: 999999, totals: { shipOff: 999999 } });
  check('an order keeps it, and ignores what the browser says', o.status === 201 && o.data.order.totals.shipOff === 22000 && o.data.order.totals.total === 159000, JSON.stringify(o.data));
  const again = await call('GET', `/api/orders/${o.data.order.id}`);
  check('...and shows it when opened again', again.data.order.totals.shipOff === 22000 && again.data.order.totals.shipping === 22000);
}
console.log(`\n${passed} ok, ${failed} failed`);
process.exit(failed ? 1 : 0);
