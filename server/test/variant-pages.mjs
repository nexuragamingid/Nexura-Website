// A sold-out variant on the product page, in Chrome: marked Habis, not pickable, never the
// starting pick, and not addable.   node test/variant-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const sql = (c) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${c}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });

// The shop: Reflex Merah (the first variant) sold out, Hijau down to its last units.
const mail = `stok.${Date.now()}@example.com`;
const signup = await fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Admin Stok', email: mail, password: 'admin-stok-123' }) });
const cookie = signup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
sql(`UPDATE users SET is_admin = 1 WHERE email = '${mail}'`);
const setStock = async (items) => { const r = await fetch(`${BASE}/api/admin/stock`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ items }) }); if (!r.ok) throw new Error(`stock: ${r.status}`); };
await setStock([{ product: 'reflex', variant: 'merah', qty: 0 }, { product: 'reflex', variant: 'hijau', qty: 2 }]);

// The blink settings give this Chrome a mouse (hover, fine pointer), which headless Chrome on a
// server lacks; the add-to-cart pop-up is for computers only.
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server', '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'] });
const errors = [];
async function newPage(context, width = 390, height = 844) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  return page;
}
const go = async (page, path) => { await page.goto(BASE + path, { waitUntil: 'networkidle0' }); await new Promise((r) => setTimeout(r, 500)); };
// What the buy card shows: the pick, each variant's state, the buttons and the line by the quantity.
const look = (page) => page.evaluate(() => {
  const box = document.querySelector('[data-pdp-buy]');
  const opts = [...box.querySelectorAll('[data-variant-opts] .opt')].map((l) => ({ id: l.querySelector('input').value, disabled: l.querySelector('input').disabled, out: l.classList.contains('is-out'), text: l.textContent.replace(/\s+/g, ' ').trim() }));
  const note = box.querySelector('[data-pdp-stock-note]');
  return {
    picked: box.querySelector('[data-variant-opts] input:checked')?.value || null,
    opts, merah: opts.find((o) => o.id === 'merah'),
    add: box.querySelector('[data-add-cart]')?.disabled, buy: box.querySelector('[data-buy-now]')?.disabled,
    note: note.hidden ? '' : note.textContent,
    cart: JSON.parse(localStorage.getItem('nexura-cart-v1') || '[]').map((it) => `${it.id}:${it.color}`),
  };
});
const pick = (page, id) => page.$eval(`[data-variant-opts] input[value="${id}"]`, (n) => n.click());

console.log('First visit: this browser has no stock from the server yet');
const first = await browser.createBrowserContext();
let page = await newPage(first);
// The catalogue request is held back, as on a slow connection, while the buyer picks Merah.
let held = null;
await page.setRequestInterception(true);
page.on('request', (req) => { if (req.url().endsWith('/api/catalog') && !held) held = req; else req.continue(); });
await page.goto(`${BASE}/produk/detail/?id=reflex`, { waitUntil: 'load' });
await page.waitForFunction(() => document.querySelectorAll('[data-variant-opts] input').length > 0);
await pick(page, 'biru');
await pick(page, 'merah');
let s = await look(page);
check('before the server answers, nothing is known to be sold out', s.picked === 'merah' && s.opts.every((o) => !o.disabled) && s.add === false, JSON.stringify(s));
for (let i = 0; i < 50 && !held; i += 1) await new Promise((r) => setTimeout(r, 100));
held.continue();
await page.waitForFunction(() => document.querySelector('[data-variant-opts] input[value="merah"]').disabled, { timeout: 10000 }).catch(() => {});
s = await look(page);
check('the answer arrives: Merah is marked Habis and switched off', s.merah.disabled && s.merah.out && /Habis/.test(s.merah.text) && s.opts.filter((o) => o.disabled).length === 1, JSON.stringify(s.opts));
check('the variant the buyer had picked is out: both buttons are off and the page says why', s.picked === 'merah' && s.add === true && s.buy === true && /Merah lagi habis/.test(s.note), JSON.stringify(s));
await page.$eval('[data-sheet-open="cart"]', (b) => b.click());
await page.waitForSelector('[data-pdp-buy].is-open');
await page.$eval('[data-pdp-buy] [data-add-cart]', (b) => b.click());
await page.$eval('[data-pdp-buy] [data-buy-now]', (b) => b.click());
await new Promise((r) => setTimeout(r, 300));
s = await look(page);
check('...in the sheet from "+ Keranjang" too: nothing goes in the cart, the page stays', s.cart.length === 0 && page.url().includes('/produk/detail/'), JSON.stringify(s.cart));
await page.screenshot({ path: `${OUT}/varian-1-habis-sheet.png` });
await pick(page, 'hijau');
s = await look(page);
check('picking one that is left switches the buttons back on (Hijau: last units)', s.picked === 'hijau' && s.add === false && s.buy === false && s.note === 'Stok terakhir', JSON.stringify(s));
await page.$eval('[data-pdp-buy] [data-add-cart]', (b) => b.click());
s = await look(page);
check('...and that one can be added', s.cart.join() === 'reflex:hijau', s.cart.join());

console.log('First visit, nothing picked');
page = await newPage(await browser.createBrowserContext());
await go(page, '/produk/detail/?id=reflex');
s = await look(page);
check('the starting pick moves off the sold-out first variant to the first one left', s.picked === 'biru' && s.merah.disabled && s.add === false, JSON.stringify(s));

console.log('Later visits: the stock is known before the page is drawn');
page = await newPage(first);
await page.setRequestInterception(true);
page.on('request', (req) => { if (req.url().endsWith('/api/catalog')) req.abort(); else req.continue(); }); // only what the last visit kept
await page.goto(`${BASE}/produk/detail/?id=reflex&varian=merah`, { waitUntil: 'load' });
await new Promise((r) => setTimeout(r, 500));
s = await look(page);
check('a link to the sold-out variant opens on the first one left instead', s.picked === 'biru' && s.merah.disabled && s.merah.out && s.add === false && s.note === '', JSON.stringify(s));
// on a phone the variants are in the sheet the dock's buttons open
await page.$eval('[data-sheet-open="buy"]', (b) => b.click());
await page.waitForSelector('[data-pdp-buy].is-open');
await new Promise((r) => setTimeout(r, 600)); // the sheet slides up
await page.click('[data-variant-opts] .opt.is-out');
s = await look(page);
check('a tap on the sold-out variant picks nothing', s.picked === 'biru');
await page.focus('[data-variant-opts] input[value="biru"]');
await page.keyboard.press('ArrowLeft');
s = await look(page);
check('the arrow keys step over it', s.picked === 'cosmic', s.picked);
await page.keyboard.press('ArrowRight');
s = await look(page);
check('...in both directions', s.picked === 'biru', s.picked);
await page.screenshot({ path: `${OUT}/varian-2-sheet.png` });
await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.$eval('[data-pdp-buy] [data-buy-now]', (b) => b.click())]);
check('Beli Sekarang with a variant that is left goes on to checkout with it', page.url().includes('/checkout/') && (await page.evaluate(() => JSON.parse(localStorage.getItem('nexura-cart-v1')).map((it) => `${it.id}:${it.color}`).join())).includes('reflex:biru'), page.url());

console.log('On a computer');
const desk = await newPage(await browser.createBrowserContext(), 1280, 900);
await go(desk, '/produk/detail/?id=reflex');
s = await look(desk);
check('the same on the wide page: Merah off, Biru picked', s.picked === 'biru' && s.merah.disabled && /Habis/.test(s.merah.text), JSON.stringify(s));
await desk.screenshot({ path: `${OUT}/varian-3-desktop.png` });
await desk.$eval('[data-pdp-buy] [data-add-cart]', (b) => b.click());
const popup = await desk.evaluate(() => { const d = document.querySelector('dialog.cart-added'); return d && d.open ? d.textContent.replace(/\s+/g, ' ') : null; });
check('the add-to-cart pop-up confirms the variant that was added', popup !== null && /Biru/.test(popup) && !/Merah/.test(popup), String(popup));
check('...and the cart holds it', (await look(desk)).cart.join() === 'reflex:biru');

console.log('A product with every variant sold out');
await setStock(['ungu', 'pink', 'hitam'].map((v) => ({ product: 'iceglow', variant: v, qty: 0 })));
await go(desk, '/produk/detail/?id=iceglow');
const all = await desk.evaluate(() => ({ buy: [...document.querySelectorAll('[data-pdp-buy] .pdp-actions button')].map((b) => `${b.textContent.trim()}:${b.disabled}`), opts: [...document.querySelectorAll('[data-variant-opts] input')].every((i) => i.disabled) }));
check('still reads Restock segera, with every variant off', all.buy.join() === 'Restock segera:true' && all.opts, JSON.stringify(all));

await setStock([{ product: 'reflex', variant: 'merah', qty: 20 }, { product: 'reflex', variant: 'hijau', qty: 20 }, ...['ungu', 'pink', 'hitam'].map((v) => ({ product: 'iceglow', variant: v, qty: 20 }))]);
check('no script errors on any page', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall variant page checks passed');
process.exit(failed ? 1 : 0);
