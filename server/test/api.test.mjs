// End-to-end checks against a local `wrangler dev`.   node test/api.test.mjs <base url> <sensi code> <second code>
// Each check is something an attacker or a bug would try; the run fails loudly if one gets through.
import { execSync } from 'node:child_process';

const [BASE = 'http://localhost:8787', CODE_A, CODE_B, SHARED] = process.argv.slice(2);
// Stands in for things only the owner or the payment gateway can do: a direct change in the database.
const sql = (command) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${command}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
let failed = 0;
let passed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); }
}

// A browser: keeps its own cookies.
function browser() {
  const jar = new Map();
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const [k, v] = [pair.slice(0, i), pair.slice(i + 1)];
      if (v === '') jar.delete(k); else jar.set(k, v);
      call.lastCookies = (call.lastCookies || []).concat(c);
    }
    let data = null;
    try { data = await res.json(); } catch { /* no body */ }
    return { status: res.status, data, raw: res };
  };
}

const stamp = Date.now();
const mailA = `ani.${stamp}@example.com`;
const mailB = `budi.${stamp}@example.com`;
const addr = { name: 'Ani Wijaya', phone: '081234567890', street: 'Jl. Kemang Raya No. 12', city: 'Jakarta Selatan', postal: '12730' };
const guestMail = `tamu.${stamp}@example.com`;
const cartOk = { items: [{ id: 'iceglow', variant: 'ungu', qty: 2 }, { id: 'vortex', variant: 'merah', qty: 1 }], courier: 'reguler', insured: true, pay: 'qris', address: addr };

const ani = browser();
const budi = browser();
const guest = browser();
const stranger = browser();
const guest2 = browser();

console.log('Accounts');
let r = await ani('POST', '/api/auth/signup', { name: 'Ani Wijaya', email: mailA, phone: '081234567890', password: 'rahasia-ani-1' });
check('sign up works', r.status === 201 && r.data.user.email === mailA, JSON.stringify(r.data));
check('the reply never carries a hash or salt', !/pw_|hash|salt/i.test(JSON.stringify(r.data)));
check('session cookie is HttpOnly and SameSite', (ani.lastCookies || []).some((c) => c.startsWith('nx_session=') && /HttpOnly/.test(c) && /SameSite=Lax/.test(c)));
r = await budi('POST', '/api/auth/signup', { name: 'Budi Santoso', email: mailB, phone: '081298765432', password: 'rahasia-budi-1' });
check('second account works', r.status === 201);
r = await stranger('POST', '/api/auth/signup', { name: 'Ani Palsu', email: mailA.toUpperCase(), phone: '081234567890', password: 'apa-saja-123' });
check('same email (any case) is refused', r.status === 409 && r.data.error === 'email_exists', JSON.stringify(r.data));
r = await stranger('POST', '/api/auth/signup', { name: 'X', email: 'bukan-email', phone: '1', password: 'pendek' });
check('bad sign-up data is refused', r.status === 400);
r = await ani('GET', '/api/me');
check('signed-in user sees own profile', r.data.user?.email === mailA);
r = await stranger('GET', '/api/me');
check('a visitor is nobody', r.data.user === null);
r = await stranger('GET', '/api/me/addresses');
check('addresses need a sign-in', r.status === 401);

console.log('Cross-site requests');
r = await ani('POST', '/api/auth/logout', {}, { Origin: 'https://evil.example' });
check('a POST from another site is refused', r.status === 403);
r = await ani('GET', '/api/me');
check('...and did nothing', r.data.user?.email === mailA);
r = await ani('POST', '/api/me/password', 'current=x&next=y', { 'Content-Type': 'application/x-www-form-urlencoded' });
check('form posts are refused (JSON only)', r.status === 415);

console.log('Prices come from the server');
r = await ani('POST', '/api/orders/quote', cartOk);
check('quote matches the catalogue', r.status === 200 && r.data.totals.goods === 159000 * 2 + 19500 && r.data.totals.shipping === 12000 && r.data.totals.insurance === 1500
  && r.data.totals.total === 159000 * 2 + 19500 + 12000 + 1500, JSON.stringify(r.data));
r = await ani('POST', '/api/orders', { ...cartOk, items: [{ id: 'iceglow', variant: 'ungu', qty: 1, price: 1, unit_price: 1 }], totals: { total: 1 }, total: 1, status: 'paid' });
check('a price or status sent by the browser is ignored', r.status === 201 && r.data.order.totals.goods === 159000 && r.data.order.status === 'pending', JSON.stringify(r.data));
const orderA = r.data.order.id;
for (const [name, patch] of [
  ['negative quantity', { items: [{ id: 'iceglow', variant: 'ungu', qty: -5 }] }],
  ['fractional quantity', { items: [{ id: 'iceglow', variant: 'ungu', qty: 0.001 }] }],
  ['huge quantity', { items: [{ id: 'iceglow', variant: 'ungu', qty: 100000 }] }],
  ['unknown product', { items: [{ id: 'gratisan', qty: 1 }] }],
  ['unknown variant', { items: [{ id: 'iceglow', variant: 'emas', qty: 1 }] }],
  ['missing phone model', { items: [{ id: 'hydrogel-matte', variant: 'fullscreen', qty: 1 }] }],
  ['unknown courier', { courier: 'gratis' }],
  ['unknown payment', { pay: 'utang' }],
  ['made-up promo', { promo: 'GRATIS100' }],
  ['empty cart', { items: [] }],
  ['bad postal code', { address: { ...addr, postal: '12' } }],
]) {
  r = await ani('POST', '/api/orders', { ...cartOk, ...patch });
  check(`refused: ${name}`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
}
r = await ani('POST', '/api/orders', { ...cartOk, items: [{ id: 'frostbyte', variant: 'ungu', qty: 1 }] });
check('refused: out of stock', r.status === 409 && r.data.error === 'out_of_stock');

console.log('Nobody reads someone else\'s data');
r = await ani('GET', `/api/orders/${orderA}`);
check('owner opens own order', r.status === 200 && r.data.order.address.street === addr.street);
r = await budi('GET', `/api/orders/${orderA}`);
check('another account cannot', r.status === 404);
r = await stranger('GET', `/api/orders/${orderA}`);
check('a visitor cannot', r.status === 404);
r = await budi('GET', '/api/orders');
check('order list holds only your own', r.status === 200 && r.data.orders.length === 0);
await ani('PUT', '/api/me/addresses', { addresses: [addr] });
r = await budi('GET', '/api/me/addresses');
check('address book holds only your own', r.status === 200 && r.data.addresses.length === 0);

console.log('Address book');
const pin = { title: 'Jl. Kemang Raya No. 12', sub: 'Bangka, Mampang Prapatan', street: 'Jl. Kemang Raya No. 12', city: 'Jakarta Selatan', postal: '12730' };
const addr2 = { name: 'Ani (kantor)', phone: '+62 812-9876-5432', street: 'Jl. Sudirman Kav. 52', city: 'Jakarta Pusat', postal: '10210', courierNote: 'Titip resepsionis lantai 3', pin };
r = await ani('PUT', '/api/me/addresses', { addresses: [addr2, addr] });
check('saves the list in the order given, with the courier note and map pin', r.status === 200 && r.data.addresses.length === 2 && r.data.addresses[0].name === addr2.name
  && r.data.addresses[0].courierNote === addr2.courierNote && JSON.stringify(r.data.addresses[0].pin) === JSON.stringify(pin)
  && r.data.addresses[1].street === addr.street && r.data.addresses[1].courierNote === '' && !('pin' in r.data.addresses[1]), JSON.stringify(r.data));
r = await ani('GET', '/api/me/addresses');
check('...and reads it back the same', r.data.addresses.map((a) => a.name).join('|') === `${addr2.name}|${addr.name}` && r.data.addresses[0].phone === '+6281298765432' && r.data.addresses[0].pin.title === pin.title);
for (const [name, list] of [
  ['a courier note that is too long', [{ ...addr, courierNote: 'x'.repeat(101) }]],
  ['a pin that is not a place', [{ ...addr, pin: 'di sini' }]],
  ['a pin with an oversized field', [{ ...addr, pin: { ...pin, sub: 'x'.repeat(301) } }]],
  ['more than ten addresses', Array.from({ length: 11 }, () => addr)],
  ['one bad address among good ones', [addr, { ...addr, postal: 'abcde' }]],
]) {
  r = await ani('PUT', '/api/me/addresses', { addresses: list });
  check(`refused: ${name}`, r.status === 400 && r.data.error === 'invalid_field', `${r.status} ${JSON.stringify(r.data)}`);
}
r = await ani('GET', '/api/me/addresses');
check('...and a refused save leaves the book as it was', r.data.addresses.length === 2 && r.data.addresses[0].name === addr2.name);
r = await ani('PUT', '/api/me/addresses', { addresses: [{ ...addr, user_id: 'x', id: 'pilih-sendiri' }] });
check('an address cannot be filed under another account or given an id', r.status === 200 && r.data.addresses[0].id !== 'pilih-sendiri' && (await budi('GET', '/api/me/addresses')).data.addresses.length === 0);
r = await stranger('PUT', '/api/me/addresses', { addresses: [addr] });
check('saving needs a sign-in', r.status === 401);
r = await ani('GET', "/api/orders/' OR '1'='1");
check('SQL in the address bar opens nothing', r.status === 404);
r = await stranger('POST', '/api/payments/duitku/callback', { merchantOrderId: orderA, resultCode: '00' });
r = await ani('GET', `/api/orders/${orderA}`);
check('nobody can mark an order paid by calling the callback', r.data.order.status === 'pending');

r = await ani('POST', '/api/payments/demo/pay', { id: orderA });
const demoOn = (await ani('GET', '/api/catalog')).data.demoPayments === true;
if (demoOn) console.log('  (practice payments are ON for this run: skipping the check that they are off)');
else check('practice payments do not exist unless switched on locally', r.status === 404, String(r.status));

console.log('Guest checkout');
r = await guest('POST', '/api/orders', cartOk);
check('a guest must give an email', r.status === 400 && r.data.error === 'invalid_field' && r.data.field === 'email', JSON.stringify(r.data));
for (const wrong of ['bukan-email', 'a@b', '', 42, `${'x'.repeat(250)}@example.com`]) {
  r = await guest('POST', '/api/orders', { ...cartOk, email: wrong });
  check(`...a real one: refused ${JSON.stringify(String(wrong).slice(0, 14))}`, r.status === 400 && r.data.error === 'invalid_field' && r.data.field === 'email', JSON.stringify(r.data));
}
r = await guest('GET', '/api/orders');
check('...and a refused order is not made', r.data.orders.length === 0);
r = await guest('POST', '/api/orders', { ...cartOk, email: `  ${guestMail.toUpperCase()} ` });
check('a guest can order', r.status === 201);
const orderG = r.data.order.id;
r = await guest('GET', `/api/orders/${orderG}`);
check('...and see it from the same browser', r.status === 200);
r = await stranger('GET', `/api/orders/${orderG}`);
check('...but another browser cannot', r.status === 404);
r = await guest('POST', '/api/auth/signup', { name: 'Citra Lestari', email: `citra.${stamp}@example.com`, phone: '081211112222', password: 'rahasia-citra-1' });
r = await guest('GET', '/api/orders');
check('the guest order follows them into their new account', r.data.orders.length === 1 && r.data.orders[0].id === orderG);

console.log('Sensi codes');
if (CODE_A && CODE_B) {
  r = await stranger('POST', '/api/sensi/claim', { code: 'NX-0000-0000' });
  check('a made-up code is refused', r.status === 404);
  r = await ani('POST', '/api/sensi/claim', { code: CODE_A.toLowerCase().replace(/-/g, ' ') });
  check('a real code opens a player (case and spacing forgiven)', r.status === 200 && !!r.data.sensi[0].player.name, JSON.stringify(r.data));
  r = await ani('POST', '/api/sensi/claim', { code: CODE_A });
  check('the owner can open it again', r.status === 200);
  r = await budi('POST', '/api/sensi/claim', { code: CODE_A });
  check('a second person cannot claim the same code', r.status === 409 && !r.data.sensi, JSON.stringify(r.data));
  r = await budi('GET', '/api/sensi');
  check('...and sees nothing of it', r.data.sensi.length === 0);
  const both = await Promise.all([browser()('POST', '/api/sensi/claim', { code: CODE_B }), browser()('POST', '/api/sensi/claim', { code: CODE_B })]);
  check('two claims at the same instant: exactly one wins', both.filter((x) => x.status === 200).length === 1, both.map((x) => x.status).join(','));
  r = await guest2('POST', '/api/sensi/claim', { code: SHARED });
  check('the shared pack QR needs an account', r.status === 401 && r.data.error === 'sign_in_required', JSON.stringify(r.data));
  r = await budi('POST', '/api/sensi/claim', { code: SHARED.toLowerCase() });
  check('...and opens every player for a signed-in user', r.status === 200 && r.data.sensi.length === 1, JSON.stringify(r.data).slice(0, 200));
  await budi('POST', '/api/sensi/claim', { code: SHARED });
  r = await budi('GET', '/api/sensi');
  check('...once each, however often it is scanned', r.data.sensi.length === 1, String(r.data.sensi.length));
  let last;
  for (let i = 0; i < 12; i += 1) last = await stranger('POST', '/api/sensi/claim', { code: `NX-AAAA-AA${String(i).padStart(2, '0')}` });
  check('guessing codes gets cut off', last.status === 429, String(last.status));
} else {
  console.log('  (skipped: no codes given)');
}

console.log('Admin');
r = await budi('GET', '/api/admin/orders');
check('an ordinary account is kept out of admin', r.status === 403);
r = await stranger('GET', '/api/admin/stock');
check('a visitor is kept out of admin', r.status === 401);
r = await budi('PATCH', '/api/me', { name: 'Budi Santoso', is_admin: 1, admin: true });
r = await budi('GET', '/api/admin/stock');
check('nobody can make themselves admin from the site', r.status === 403);
sql(`UPDATE users SET is_admin = 1 WHERE email = '${mailA}'`);
r = await ani('GET', '/api/admin/orders');
check('an admin sees every order', r.status === 200 && r.data.orders.some((o) => o.id === orderG) && r.data.orders.some((o) => o.id === orderA));
check('...a guest\'s with the email they gave', r.data.orders.find((o) => o.id === orderG).email === guestMail, r.data.orders.find((o) => o.id === orderG).email);
check('...an account\'s with the account\'s email', r.data.orders.find((o) => o.id === orderA).email === mailA, r.data.orders.find((o) => o.id === orderA).email);
r = await budi('POST', '/api/orders', { ...cartOk, email: 'orang.lain@example.com' });
const orderB = r.data.order?.id;
r = await ani('GET', '/api/admin/orders');
check('...whatever email a signed-in buyer\'s browser sends', !!orderB && r.data.orders.find((o) => o.id === orderB).email === mailB, JSON.stringify(r.data.orders.find((o) => o.id === orderB)?.email));
r = await ani('POST', `/api/admin/orders/${orderA}/ship`, { tracking: 'JNE123456789' });
check('an unpaid order cannot be shipped', r.status === 409 && r.data.error === 'not_paid');
sql(`UPDATE orders SET status = 'paid', paid_at = 1 WHERE id = '${orderA}'`); // what the gateway callback will do
r = await ani('POST', `/api/admin/orders/${orderA}/ship`, { tracking: 'JNE123456789' });
r = await ani('GET', `/api/orders/${orderA}`);
check('a paid order can, and the buyer sees the tracking number', r.data.order.status === 'shipped' && r.data.order.tracking === 'JNE123456789', JSON.stringify(r.data.order.status));

r = await budi('GET', '/api/admin/summary');
check('the admin summary is for admins only', r.status === 403);
r = await ani('GET', '/api/admin/summary');
{
  const all = (await ani('GET', '/api/admin/orders')).data.orders;
  const n = (st) => all.filter((o) => o.status === st).length;
  check('the admin summary counts orders by state', r.status === 200 && r.data.orders.shipped === n('shipped') && r.data.orders.pending === n('pending') && r.data.orders.paid === n('paid') && r.data.orders.shipped >= 1, JSON.stringify(r.data));
  check('...and reports low and empty stock rows', Number.isInteger(r.data.stock.low) && Number.isInteger(r.data.stock.empty) && r.data.stock.lowAt === 3, JSON.stringify(r.data.stock));
}

console.log('Admin team');
r = await budi('GET', '/api/admin/team');
check('the admin list is for admins only', r.status === 403);
r = await budi('POST', '/api/admin/team', { email: mailB, admin: true, password: 'rahasia-budi-1' });
check('a buyer cannot make themselves an admin', r.status === 403);
r = await ani('GET', '/api/admin/team');
check('an admin sees who the admins are', r.status === 200 && r.data.admins.filter((a) => a.you).length === 1 && r.data.admins.find((a) => a.you).email === mailA, JSON.stringify(r.data));
r = await ani('POST', '/api/admin/team', { email: mailB, admin: true, password: 'salah-password' });
check('adding an admin needs the admin\'s own password', r.status === 401 && r.data.error === 'wrong_password');
r = await ani('POST', '/api/admin/team', { email: mailB, admin: true });
check('...and is refused without one', r.status === 401);
r = await ani('POST', '/api/admin/team', { email: `tidak.ada.${stamp}@example.com`, admin: true, password: 'rahasia-ani-1' });
check('an email with no account cannot be made an admin', r.status === 404 && r.data.error === 'no_such_account');
r = await ani('POST', '/api/admin/team', { email: mailA, admin: false, password: 'rahasia-ani-1' });
check('an admin cannot remove themselves', r.status === 409 && r.data.error === 'not_yourself');
r = await ani('POST', '/api/admin/team', { email: mailB.toUpperCase(), admin: true, password: 'rahasia-ani-1' });
check('with the password, an existing account becomes an admin', r.status === 200 && r.data.admins.some((a) => a.email === mailB && !a.you), JSON.stringify(r.data));
r = await budi('GET', '/api/admin/summary');
check('...and can use the admin page at once', r.status === 200);
r = await ani('POST', '/api/admin/team', { email: mailB, admin: false, password: 'rahasia-ani-1' });
check('an admin can be removed again', r.status === 200 && !r.data.admins.some((a) => a.email === mailB));
r = await budi('GET', '/api/admin/summary');
check('...and is shut out at once', r.status === 403);

console.log('Stock');
const qtyOf = async (product, variant) => (await ani('GET', '/api/admin/stock')).data.stock.find((x) => x.product === product && x.variant === variant).qty;
const stateOf = async (product, variant) => (await stranger('GET', '/api/catalog')).data.products.find((p) => p.id === product).variants.find((v) => v.id === variant).stock;
const reflex = (variant, qty) => ({ ...cartOk, email: guestMail, items: [{ id: 'reflex', variant, qty }] });
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'reflex', variant: 'kuning', qty: 2 }, { product: 'reflex', variant: 'hijau', qty: 1 }, { product: 'reflex', variant: 'biru', qty: 3 }] });
check('admin sets the allotment', r.status === 200 && await qtyOf('reflex', 'kuning') === 2);
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'reflex', variant: 'kuning', qty: -1 }] });
check('refused: negative stock', r.status === 400);
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'tidak-ada', variant: '', qty: 5 }] });
check('refused: stock for a product that does not exist', r.status === 400);
r = await budi('POST', '/api/orders', reflex('kuning', 2));
const orderStock = r.data.order?.id;
check('an order takes its units at once', r.status === 201 && await qtyOf('reflex', 'kuning') === 0);
check('...and the pages show the variant as sold out', await stateOf('reflex', 'kuning') === 'out');
r = await stranger('POST', '/api/orders', reflex('kuning', 1));
check('...so the next buyer is refused', r.status === 409 && r.data.error === 'out_of_stock');
sql(`UPDATE orders SET expires_at = 1 WHERE id = '${orderStock}'`); // its 15 minutes are up
check('unpaid past its window: the units come back', await stateOf('reflex', 'kuning') === 'low' && await qtyOf('reflex', 'kuning') === 2);
await stranger('GET', '/api/catalog');
check('...once, not every time someone looks', await qtyOf('reflex', 'kuning') === 2);
r = await budi('GET', `/api/orders/${orderStock}`);
check('...and the order shows as expired', r.data.order.status === 'expired');
const race = await Promise.all([browser()('POST', '/api/orders', reflex('hijau', 1)), browser()('POST', '/api/orders', reflex('hijau', 1))]);
check('two buyers, one unit left, same instant: one order', race.filter((x) => x.status === 201).length === 1 && race.filter((x) => x.status === 409).length === 1, race.map((x) => x.status).join(','));
check('...and stock never goes below zero', await qtyOf('reflex', 'hijau') === 0);
r = await budi('POST', '/api/orders', { ...cartOk, items: [{ id: 'reflex', variant: 'biru', qty: 2 }, { id: 'reflex', variant: 'biru', qty: 2 }] });
check('splitting one variant over two lines does not get past the count', r.status === 409 && await qtyOf('reflex', 'biru') === 3, String(r.status));

console.log('Stock edited from a table that may be old');
await ani('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'pink', qty: 20 }, { product: 'iceglow', variant: 'hitam', qty: 20 }] });
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'pink', qty: 21, was: 20 }] });
check('a change that names the quantity the page showed is applied while that is still the stock', r.status === 200 && await qtyOf('iceglow', 'pink') === 21, String(r.status));
r = await budi('POST', '/api/orders', { ...cartOk, items: [{ id: 'iceglow', variant: 'pink', qty: 3 }] }); // three sell meanwhile
check('...three are sold meanwhile', r.status === 201 && await qtyOf('iceglow', 'pink') === 18);
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'hitam', qty: 5, was: 20 }, { product: 'iceglow', variant: 'pink', qty: 22, was: 21 }] });
check('a save typed against the old number is refused: "stock changed"', r.status === 409 && r.data.error === 'stock_changed', `${r.status} ${JSON.stringify(r.data)}`);
check('...and writes nothing: the sold units stay sold, the other row in the same save is untouched', await qtyOf('iceglow', 'pink') === 18 && await qtyOf('iceglow', 'hitam') === 20, `${await qtyOf('iceglow', 'pink')}, ${await qtyOf('iceglow', 'hitam')}`);
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'pink', qty: 19, was: 18 }] });
check('...the same change against the fresh number goes through', r.status === 200 && await qtyOf('iceglow', 'pink') === 19);
for (const [name, qty] of [['empty', ''], ['missing', undefined], ['null', null], ['text', 'dua puluh'], ['a number as text', '20'], ['a fraction', 1.5], ['more than 100000', 100001]]) {
  r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'pink', qty, was: 19 }] });
  check(`refused, nothing saved: quantity ${name}`, r.status === 400 && await qtyOf('iceglow', 'pink') === 19, String(r.status));
}
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'pink', qty: 5, was: 'sembilan belas' }] });
check('refused: a shown quantity that is not a number', r.status === 400 && await qtyOf('iceglow', 'pink') === 19, String(r.status));
r = await ani('PUT', '/api/admin/stock', { items: [{ product: 'tidak-ada', variant: '', qty: 5, was: 5 }] });
check('still refused: a row that does not exist', r.status === 400 && r.data.error === 'unknown_product', `${r.status} ${JSON.stringify(r.data)}`);

console.log('Passwords');
r = await ani('POST', '/api/me/password', { current: 'salah-banget', next: 'rahasia-ani-2' });
check('wrong current password is refused', r.status === 401);
const aniPhone = browser();
await aniPhone('POST', '/api/auth/login', { email: mailA, password: 'rahasia-ani-1' });
r = await ani('POST', '/api/me/password', { current: 'rahasia-ani-1', next: 'rahasia-ani-2' });
check('password change works', r.status === 200);
r = await aniPhone('GET', '/api/me');
check('...and signs out the other device', r.data.user === null);
r = await browser()('POST', '/api/auth/login', { email: mailA, password: 'rahasia-ani-1' });
check('the old password no longer works', r.status === 401);
r = await browser()('POST', '/api/auth/login', { email: mailA, password: 'rahasia-ani-2' });
check('the new one does', r.status === 200);
const a = await browser()('POST', '/api/auth/login', { email: mailB, password: 'tebakan' });
const b = await browser()('POST', '/api/auth/login', { email: `tidak.ada.${stamp}@example.com`, password: 'tebakan' });
check('wrong password and unknown email look the same', a.status === 401 && b.status === 401 && a.data.error === b.data.error);
let guess;
for (let i = 0; i < 6; i += 1) guess = await browser()('POST', '/api/auth/login', { email: mailB, password: `tebakan-${i}` });
check('guessing a password gets cut off', guess.status === 429, String(guess.status));
r = await browser()('POST', '/api/auth/login', { email: mailB, password: 'rahasia-budi-1' });
check('...even with the right one, from where the guessing came, until the wait is over', r.status === 429);
r = await browser()('POST', '/api/auth/login', { email: mailB, password: 'rahasia-budi-1' }, { 'CF-Connecting-IP': '203.0.113.77' });
check('...but the owner, signing in from elsewhere, is not locked out by someone else\'s guessing', r.status === 200, String(r.status));
r = await stranger('POST', '/api/auth/signup', '{"name":"' + 'x'.repeat(30000) + '"}');
check('an oversized request is turned away', r.status === 413, String(r.status));
await ani('POST', '/api/auth/logout', {});
r = await ani('GET', '/api/me');
check('sign out ends the session', r.data.user === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
