// Going back from the payment page, and "Buat QR Baru", in Chrome with practice payments on:
// the same purchase is never ordered twice, and a line whose stock is held or gone is shown as
// such instead of vanishing.   node test/reorder-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const sql = (c) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${c}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const errors = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = await browser.createBrowserContext();
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
const go = async (path) => { await page.goto(BASE + path, { waitUntil: 'networkidle0' }); await wait(600); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
const text = (sel) => page.$eval(sel, (n) => n.textContent.trim());
const orders = async () => page.evaluate(async () => (await (await fetch('/api/orders')).json()).orders);
const setCart = (items) => page.evaluate((list) => localStorage.setItem('nexura-cart-v1', JSON.stringify(list)), items);
const pay = () => Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-co-submit]', (b) => b.click())]);
const line = (id, color, qty = 1) => ({ id, color, qty, checked: true, phone: '' });

await go('/');
await page.evaluate(() => {
  localStorage.setItem('nexura-address-v1', JSON.stringify({ name: 'Bayu Saputra', phone: '081234567890', street: 'Jl. Cendana No. 4', city: 'Bekasi', postal: '17111' }));
  localStorage.setItem('nexura-guest-email-v1', JSON.stringify('bayu.tamu@example.com'));
});

console.log('Back from the payment page, Bayar Sekarang again');
await setCart([line('iceglow', 'hitam')]);
await go('/checkout/');
await pay();
const first = await text('[data-pay-id]');
await go('/checkout/'); // the buyer steps back
await pay();
let list = await orders();
check('the same purchase again: back to the order already waiting, no second order', (await text('[data-pay-id]')) === first && list.length === 1, `${await text('[data-pay-id]')} vs ${first}, ${list.length} orders`);
// from another tab or after clearing the browser's copy, it is still the server that knows
await page.evaluate(() => localStorage.removeItem('nexura-order-v1'));
await go('/checkout/');
await pay();
list = await orders();
check('...also when this browser no longer remembers the order', (await text('[data-pay-id]')) === first && list.length === 1, `${list.length} orders`);
await setCart([line('iceglow', 'hitam', 2)]);
await go('/checkout/');
await pay();
const second = await text('[data-pay-id]');
list = await orders();
check('a different quantity is a different purchase: a new order', second !== first && list.length === 2, `${second}, ${list.length} orders`);
sql(`UPDATE orders SET expires_at = ${Date.now() - 6 * 60 * 1000} WHERE id IN ('${first}', '${second}')`); // out of the way

console.log('The last unit');
sql("UPDATE stock SET qty = 1 WHERE product_id = 'reflex' AND variant_id = 'kuning'");
await setCart([line('reflex', 'kuning'), line('iceglow', 'pink')]);
await go('/checkout/');
await pay();
const last = await text('[data-pay-id]');
await go('/checkout/');
let co = await page.evaluate(() => ({
  rows: document.querySelectorAll('[data-co-items] .co-item').length, gone: document.querySelectorAll('[data-co-items] .co-item.is-out').length,
  off: document.querySelector('[data-co-submit]').disabled, empty: !document.querySelector('[data-co-empty]').hidden,
}));
check('stepping back with the last unit held by the buyer\'s own unpaid order: checkout still offers it', co.rows === 2 && co.gone === 0 && !co.off && !co.empty, JSON.stringify(co));
await pay();
check('...and Bayar Sekarang returns to that order', (await text('[data-pay-id]')) === last && (await orders()).filter((o) => o.status === 'pending').length === 1, await text('[data-pay-id]'));

// The QR runs out. For five more minutes the order still holds its stock.
sql(`UPDATE orders SET expires_at = ${Date.now() - 20 * 1000} WHERE id = '${last}'`);
await page.evaluate(() => { const o = JSON.parse(localStorage.getItem('nexura-order-v1')); o.expires = Date.now() - 20 * 1000; localStorage.setItem('nexura-order-v1', JSON.stringify(o)); });
await go('/pembayaran/');
check('the payment page shows the QR as run out, with Buat QR Baru', !(await page.$eval('[data-pay-renew]', (n) => n.hidden)));
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-pay-renew]', (b) => b.click())]);
await wait(800);
co = await page.evaluate(() => ({
  url: location.pathname, rows: [...document.querySelectorAll('[data-co-items] .co-item')].map((n) => `${n.classList.contains('is-out') ? 'habis' : 'ada'}:${n.querySelector('.co-item__name').textContent.trim().slice(0, 14)}`),
  mark: document.querySelector('[data-co-items] .co-item.is-out [data-co-gone]')?.textContent.trim() || '',
  note: document.querySelector('[data-co-gone-note]').hidden ? '' : document.querySelector('[data-co-gone-note]').textContent,
  off: document.querySelector('[data-co-submit]').disabled, empty: !document.querySelector('[data-co-empty]').hidden, filled: !document.querySelector('[data-co-filled]').hidden,
  total: document.querySelector('[data-co-total]').textContent.replace(/\D/g, ''),
}));
check('Buat QR Baru on the last unit: checkout is not empty, the held line is shown as Stok habis', co.url.includes('/checkout/') && co.filled && !co.empty && co.rows.length === 2 && co.rows.filter((r) => r.startsWith('habis')).length === 1 && /Stok habis/.test(co.mark), JSON.stringify(co));
check('...with a short message, and only the available line in the bill', /habis/.test(co.note) && !co.off && Number(co.total) > 0 && Number(co.total) < 64000 + 159000, JSON.stringify(co));
await page.screenshot({ path: `${OUT}/ulang-1-checkout-stok-ditahan.png`, fullPage: true });

await setCart([line('reflex', 'kuning')]);
await go('/checkout/');
co = await page.evaluate(() => ({
  off: document.querySelector('[data-co-submit]').disabled, empty: !document.querySelector('[data-co-empty]').hidden,
  note: document.querySelector('[data-co-gone-note]').hidden ? '' : document.querySelector('[data-co-gone-note]').textContent,
}));
check('with nothing else to buy: still not the empty page, the reason is given and Bayar Sekarang is off', !co.empty && co.off && /habis/.test(co.note) && /beberapa menit/.test(co.note), JSON.stringify(co));
const before = (await orders()).length;
await page.$eval('[data-co-submit]', (b) => { b.disabled = false; b.click(); }); // forced past the disabled button
await wait(1200);
check('...and it cannot be checked out even so', page.url().includes('/checkout/') && (await orders()).length === before);

await setCart([line('reflex', 'kuning', 2), line('iceglow', 'pink')]);
await go('/keranjang/');
let cp = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.cp-item')];
  const gone = rows.find((r) => r.classList.contains('is-out'));
  return {
    rows: rows.length, gone: rows.filter((r) => r.classList.contains('is-out')).length,
    box: gone ? { disabled: gone.querySelector('[data-act="check"]').disabled, checked: gone.querySelector('[data-act="check"]').checked, steps: [...gone.querySelectorAll('.stepper button')].every((b) => b.disabled) } : null,
    mark: gone?.querySelector('[data-cp-gone]')?.textContent.replace(/\s+/g, ' ').trim() || '', badge: !!gone?.querySelector('.badge--out'),
    button: document.querySelector('[data-cartpage-checkout]').textContent.trim(), all: document.querySelector('[data-select-all]').checked,
    total: document.querySelector('[data-sum-total]').textContent.replace(/\D/g, ''),
  };
});
check('the cart keeps the line, marked Stok habis and not tickable', cp.rows === 2 && cp.gone === 1 && cp.box?.disabled && !cp.box.checked && cp.box.steps && cp.badge && /Stok habis/.test(cp.mark), JSON.stringify(cp));
check('...and counts only what can be bought', cp.button === 'Buat Pesanan (1)' && cp.all && Number(cp.total) === 159000, JSON.stringify(cp));
await page.screenshot({ path: `${OUT}/ulang-2-keranjang-stok-habis.png`, fullPage: true });
await page.$eval('.cp-item.is-out [data-act="remove"]', (b) => b.click());
cp = await page.evaluate(() => ({ rows: document.querySelectorAll('.cp-item').length, stored: JSON.parse(localStorage.getItem('nexura-cart-v1')).map((it) => it.id).join(), undo: !document.querySelector('[data-undo]').hidden }));
check('...its own Hapus takes it out (with the usual undo)', cp.rows === 1 && cp.stored === 'iceglow' && cp.undo, JSON.stringify(cp));

// Five minutes after the window the unit is back on the shelf.
sql(`UPDATE orders SET expires_at = ${Date.now() - 6 * 60 * 1000} WHERE id = '${last}'`);
await setCart([line('reflex', 'kuning')]);
await go('/checkout/');
await go('/checkout/'); // the first view hears the fresh stock, the second is drawn with it from the start
co = await page.evaluate(() => ({ gone: document.querySelectorAll('[data-co-items] .co-item.is-out').length, off: document.querySelector('[data-co-submit]').disabled, note: !document.querySelector('[data-co-gone-note]').hidden }));
check('once the stock is released the line can be bought again', co.gone === 0 && !co.off && !co.note, JSON.stringify(co));
await pay();
const again = await text('[data-pay-id]');
check('...as a new order', again !== last && /^NXR-/.test(again), again);
sql(`UPDATE orders SET expires_at = ${Date.now() - 6 * 60 * 1000} WHERE id = '${again}'`);
sql("UPDATE stock SET qty = 20 WHERE product_id = 'reflex' AND variant_id = 'kuning'");

check('no script errors on any page', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall re-order page checks passed');
process.exit(failed ? 1 : 0);
