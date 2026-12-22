/* Shipping the shop pays for. FREE_SHIPPING = "99000:20000, 150000:30000": from Rp99.000 of goods the
   shop pays up to Rp20.000 of the courier's price, from Rp150.000 up to Rp30.000. The cap keeps a far
   address from costing more than the order earns. FREE_SHIPPING_ITEMS names the products ("iceglow") or
   variants ("vortex/merah") that count towards the minimum. Either one unset or malformed: nothing is paid. */
const split = (v) => String(v || '').split(',').map((p) => p.trim()).filter(Boolean);
export function rule(env = {}) {
  const parts = split(env.FREE_SHIPPING).map((p) => /^(\d{1,9}):(\d{1,9})$/.exec(p));
  const items = split(env.FREE_SHIPPING_ITEMS);
  if (!parts.length || parts.some((m) => !m) || !items.length) return { tiers: [], items: [] };
  return { tiers: parts.map((m) => ({ min: Number(m[1]), max: Number(m[2]) })).sort((a, b) => a.min - b.min), items };
}
// What of these order lines counts, after a promo code (taken off here in full, so it is never counted twice).
export function counted({ items }, lines, discount = 0) {
  const sum = lines.filter((l) => items.includes(l.product_id) || items.includes(`${l.product_id}/${l.variant_id}`)).reduce((n, l) => n + l.unit_price * l.qty, 0);
  return Math.max(0, sum - discount);
}
// Never more than the courier's price.
export function shipOff({ tiers }, amount, shipping) {
  return Math.min(tiers.filter((t) => amount >= t.min).reduce((m, t) => Math.max(m, t.max), 0), shipping);
}
