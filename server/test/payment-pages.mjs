// The payment page's view of an order, in Chrome, with practice payments on: the right order is
// shown, its state is the server's (also after the page was closed), and the countdown runs on
// the server's clock.   node test/payment-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const sql = (c) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${c}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const errors = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function newPage(context) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  return page;
}
const go = async (page, path) => { await page.goto(BASE + path, { waitUntil: 'networkidle0' }); await wait(600); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
const text = (page, sel) => page.$eval(sel, (n) => n.textContent.trim());
const stored = (page, key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), key);
const ADDRESS = { name: 'Rani Wulandari', phone: '081234567890', street: 'Jl. Melati Raya No. 21', city: 'Tangerang', postal: '15334' };
// A guest buys what is in `items` through checkout; ends on the payment page. Answers the order number.
async function buy(page, items) {
  await page.evaluate((list, addr) => {
    localStorage.setItem('nexura-cart-v1', JSON.stringify(list));
    localStorage.setItem('nexura-address-v1', JSON.stringify(addr));
    localStorage.setItem('nexura-guest-email-v1', JSON.stringify('rani.tamu@example.com'));
  }, items, ADDRESS);
  await go(page, '/checkout/');
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-co-submit]', (b) => b.click())]);
  return text(page, '[data-pay-id]');
}
// The order is paid while no page of the shop is open in this browser (as when the gateway
// reports a payment after the buyer closed the tab): the request goes out from here, with the
// browser's cookies.
async function payElsewhere(context, id) {
  const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  const r = await fetch(`${BASE}/api/payments/demo/pay`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ id }) });
  if (!r.ok) throw new Error(`demo pay: ${r.status} ${await r.text()}`);
}
const line = (id, color) => ({ id, color, qty: 1, checked: true, phone: '' });

console.log('A phone whose clock is 20 minutes fast');
const fast = await browser.createBrowserContext();
let page = await newPage(fast);
await page.evaluateOnNewDocument(() => {
  const Real = Date;
  const SHIFT = 20 * 60 * 1000;
  class Fast extends Real {
    constructor(...args) { if (args.length) super(...args); else super(Real.now() + SHIFT); }
    static now() { return Real.now() + SHIFT; }
  }
  window.Date = Fast;
});
await go(page, '/');
await buy(page, [line('frostspire', 'hitam')]);
const clockNow = async () => page.evaluate(() => ({
  clock: document.querySelector('[data-pay-clock]').textContent, over: document.querySelector('[data-pay-timer]').classList.contains('is-over'),
  expired: document.querySelector('[data-pay-sheet]').classList.contains('is-expired'), renew: !document.querySelector('[data-pay-renew]').hidden,
  ahead: Date.now() - performance.timeOrigin - performance.now(),
}));
const minutesLeft = (c) => Number(c.clock.split(':')[0]) + Number(c.clock.split(':')[1]) / 60;
let c = await clockNow();
check('a fresh order is not shown as run out: the countdown is the server\'s 15 minutes', !c.over && !c.expired && !c.renew && minutesLeft(c) > 14 && minutesLeft(c) <= 15, JSON.stringify(c));
await page.reload({ waitUntil: 'networkidle0' });
await wait(700);
c = await clockNow();
check('...also after a reload', !c.over && !c.expired && minutesLeft(c) > 13.5 && minutesLeft(c) <= 15, JSON.stringify(c));
await page.screenshot({ path: `${OUT}/bayar-1-jam-cepat.png`, fullPage: true });
await fast.close();

console.log('Paid while the payment page was closed');
const ctx = await browser.createBrowserContext();
page = await newPage(ctx);
await go(page, '/');
let id = await buy(page, [line('frostspire', 'silver')]);
await page.goto('about:blank');
await payElsewhere(ctx, id);
await page.goto(`${BASE}/pembayaran/`, { waitUntil: 'networkidle0' });
await page.waitForFunction(() => location.pathname.includes('/berhasil/') && document.querySelector('[data-paid-id]')?.textContent.trim(), { timeout: 3000 }).catch(() => {});
check('opening the payment page again takes the order\'s state from the server: straight on to Pembayaran Berhasil', page.url().includes('/berhasil/') && (await text(page, '[data-paid-id]')) === id, page.url());

id = await buy(page, [line('yinyang', null)]);
await page.goto('about:blank');
await payElsewhere(ctx, id);
await go(page, '/pembayaran/berhasil/');
let seen = await page.evaluate(() => ({ filled: !document.querySelector('[data-paid-filled]').hidden, empty: !document.querySelector('[data-paid-empty]').hidden, id: document.querySelector('[data-paid-id]').textContent.trim() }));
check('Pembayaran Berhasil, opened directly, shows an order the server says is paid', seen.filled && !seen.empty && seen.id === id, JSON.stringify(seen));

id = await buy(page, [line('iceglow', 'pink')]);
// a second thing in the cart, which was not part of the order
await page.evaluate(() => localStorage.setItem('nexura-cart-v1', JSON.stringify([{ id: 'iceglow', color: 'pink', qty: 1, checked: true, phone: '' }, { id: 'iceglow', color: 'hitam', qty: 2, checked: true, phone: '' }])));
await page.goto('about:blank');
await payElsewhere(ctx, id);
await go(page, '/');
const cartNow = (await stored(page, 'nexura-cart-v1')).map((it) => `${it.id}:${it.color}:${it.qty}`);
const heldNow = await stored(page, 'nexura-order-v1');
check('any page load asks about the unpaid order held: once paid, its lines leave the cart and the rest stay', cartNow.join() === 'iceglow:hitam:2', cartNow.join());
check('...and the order is kept as paid, in Pesanan Saya\'s copy too', heldNow.id === id && heldNow.paid > 0 && (await stored(page, 'nexura-orders-v1')).some((o) => o.id === id && o.status === 'paid'), JSON.stringify({ id: heldNow.id, paid: heldNow.paid }));
await go(page, '/checkout/');
const offered = await page.$$eval('[data-co-items] .co-item__variant', (n) => n.map((x) => x.textContent.trim()));
check('...so checkout no longer offers what was bought', offered.length === 1 && /Hitam/.test(offered[0]), offered.join(' | '));
const paidCopy = await stored(page, 'nexura-order-v1');

console.log('Bayar Sekarang from Pesanan Saya, with an older paid order still in this browser');
const unpaid = await buy(page, [line('vortex-bundle', null)]);
await page.evaluate((o) => localStorage.setItem('nexura-order-v1', JSON.stringify(o)), paidCopy);
const visited = [];
page.on('framenavigated', (f) => { if (f === page.mainFrame()) visited.push(f.url()); });
// The answer for the order asked about is slow, as on a phone connection.
await page.setRequestInterception(true);
const slow = (req) => { if (req.url().includes(`/api/orders/${unpaid}`)) setTimeout(() => req.continue(), 1500); else req.continue(); };
page.on('request', slow);
await page.goto(`${BASE}/pembayaran/?id=${unpaid}`, { waitUntil: 'load' });
await wait(700);
seen = await page.evaluate(() => ({ filled: !document.querySelector('[data-pay-filled]').hidden, empty: !document.querySelector('[data-pay-empty]').hidden, missing: !document.querySelector('[data-pay-missing]').hidden, url: location.href }));
check('while the server has not answered, nothing is shown and nothing redirects', !seen.filled && !seen.empty && !seen.missing && seen.url.includes(`?id=${unpaid}`), JSON.stringify(seen));
await page.waitForFunction((want) => document.querySelector('[data-pay-id]')?.textContent.trim() === want && !document.querySelector('[data-pay-filled]').hidden, { timeout: 8000 }, unpaid).catch(() => {});
check('...then the order asked for opens, not the old paid one', (await text(page, '[data-pay-id]')) === unpaid && !visited.some((u) => u.includes('/berhasil/')), visited.join(' -> '));
page.off('request', slow);
await page.setRequestInterception(false);

await page.evaluate((o) => localStorage.setItem('nexura-order-v1', JSON.stringify(o)), paidCopy);
visited.length = 0;
await go(page, '/pembayaran/?id=NXR-000000-ZZZZZZ');
seen = await page.evaluate(() => ({
  filled: !document.querySelector('[data-pay-filled]').hidden, empty: !document.querySelector('[data-pay-empty]').hidden,
  missing: !document.querySelector('[data-pay-missing]').hidden, text: document.querySelector('[data-pay-missing]').textContent.replace(/\s+/g, ' ').trim(),
}));
check('an order number that is not this buyer\'s: "pesanan nggak ketemu", and no other order', seen.missing && !seen.filled && !seen.empty && /Pesanan nggak ketemu/.test(seen.text) && page.url().includes('/pembayaran/?id=') && !visited.some((u) => u.includes('/berhasil/')), JSON.stringify(seen));
await page.screenshot({ path: `${OUT}/bayar-2-nggak-ketemu.png`, fullPage: true });
sql(`UPDATE orders SET expires_at = ${Date.now() - 60 * 1000} WHERE id = '${unpaid}'`); // let it run out, so later suites start with no unpaid order here

check('no script errors on any page', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall payment page checks passed');
process.exit(failed ? 1 : 0);
