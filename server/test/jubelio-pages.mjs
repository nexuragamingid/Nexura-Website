// The admin page with Jubelio, in Chrome.
//   node test/jubelio-pages.mjs off <base url> <mock base> <screenshot folder>   no Jubelio settings
//   node test/jubelio-pages.mjs on  <base url> <mock base> <screenshot folder>   after test/jubelio.test.mjs on (same server, same stand-in)
//   node test/jubelio-pages.mjs buffer <base url> <mock base> <screenshot folder>   JUBELIO_STOCK_BUFFER unset: the default 2
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';
const [PHASE, BASE, MOCK, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const sql = (c) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${c}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = async (path, body) => (await fetch(MOCK + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();

const mail = `panel.${PHASE}.${Date.now()}@example.com`;
const signup = await fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Admin Panel', email: mail, password: 'admin-panel-123' }) });
const cookie = signup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
sql(`UPDATE users SET is_admin = 1 WHERE email = '${mail}'`);
const call = async (method, path, body) => { const r = await fetch(BASE + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json() }; };

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = []; const refused = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (/Content Security Policy|Refused to /i.test(m.text())) refused.push(m.text().slice(0, 160)); });
await page.setViewport({ width: 1100, height: 900, deviceScaleFactor: 1 });
await page.goto(`${BASE}/admin/`, { waitUntil: 'networkidle0' });
await page.type('#email', mail);
await page.type('#password', 'admin-panel-123');
await page.$eval('#login [type="submit"]', (b) => b.click());
await page.waitForSelector('#app:not([hidden])');
const open = async (tab) => { await page.$eval(`#tab-${tab}`, (b) => b.click()); await wait(500); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
const text = (sel) => page.$eval(sel, (n) => n.innerText);
const noSideScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

if (PHASE === 'buffer') {
  console.log('The Jubelio tab with the default stock buffer');
  await open('jubelio');
  check('the tab shows the buffer: 2 units per product', /^Stok cadangan untuk marketplace: 2 unit per produk/.test(await text('#jb-buffer')), await text('#jb-buffer'));
  await page.screenshot({ path: `${OUT}/jubelio-5-cadangan.png` });
} else if (PHASE === 'off') {
  console.log('The admin page without Jubelio');
  await open('jubelio');
  check('the Jubelio tab says it is not active, in plain words', /Jubelio belum aktif/.test(await text('#jb-state')) && /manual/.test(await text('#jb-state')), await text('#jb-state'));
  check('...and shows nothing else: no button, no lists', await page.$eval('#jb-body', (n) => n.hidden));
  await open('stock');
  await page.waitForSelector('#stock-rows tr');
  const rows = await page.$$eval('#stock-rows tr', (list) => ({ n: list.length, locked: list.filter((r) => r.querySelector('input').disabled || r.dataset.jubelio).length, buttons: list.every((r) => r.querySelectorAll('.step button').length === 2) }));
  check('every stock row is typed in by hand, as before', rows.n > 20 && rows.locked === 0 && rows.buttons, JSON.stringify(rows));
  check('the stock note does not mention Jubelio', !/Jubelio/.test(await text('#stock-note')));
  await page.screenshot({ path: `${OUT}/jubelio-0-belum-aktif.png` });
} else {
  console.log('The Stok tab with Jubelio on');
  await call('PUT', '/api/admin/stock', { items: [{ product: 'reflex', variant: 'kuning', qty: 15 }] });
  await open('stock');
  await page.waitForSelector('#stock-rows tr[data-product="vortex"][data-variant="merah"]');
  const ROW = (p, v) => `#stock-rows tr[data-product="${p}"][data-variant="${v}"]`;
  const merah = await page.$eval(ROW('vortex', 'merah'), (r) => ({ disabled: r.querySelector('input').disabled, buttons: r.querySelectorAll('button').length, says: r.querySelector('td.qty').innerText, value: r.querySelector('input').value }));
  const server = (await call('GET', '/api/admin/stock')).data.stock.find((x) => x.product === 'vortex' && x.variant === 'merah');
  check('a mapped row shows Jubelio\'s number and cannot be typed in or stepped', merah.disabled && merah.buttons === 0 && merah.value === String(server.qty), JSON.stringify(merah));
  check('...and says where the number comes from, with the SKU', /Dari Jubelio/.test(merah.says) && /SJP-RED-01/.test(merah.says), merah.says);
  check('the note above the table explains it', /Dari Jubelio/.test(await text('#stock-note')) && /nggak bisa diubah di sini/.test(await text('#stock-note')));
  const kuning = await page.$eval(ROW('reflex', 'kuning'), (r) => ({ disabled: r.querySelector('input').disabled, buttons: r.querySelectorAll('button').length, says: r.querySelector('td.qty').innerText }));
  check('an unmapped row is as before: a box and its two buttons', !kuning.disabled && kuning.buttons === 2 && !/Jubelio/.test(kuning.says), JSON.stringify(kuning));
  await page.$eval(`${ROW('reflex', 'kuning')} button:last-of-type`, (b) => b.click());
  await page.$eval('#save-stock', (b) => b.click());
  await wait(900);
  const saved = (await call('GET', '/api/admin/stock')).data.stock.find((x) => x.product === 'reflex' && x.variant === 'kuning').qty;
  check('...and still saves', saved === 16 && /Tersimpan/.test(await text('#stock-msg')), `${saved} ${await text('#stock-msg')}`);
  await page.screenshot({ path: `${OUT}/jubelio-1-stok.png` });

  console.log('The Jubelio tab');
  await mock('/__mode', { down: true });
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  await open('jubelio');
  let state = await text('#jb-state');
  check('on, the location, and when stock was last synced', /Jubelio aktif/.test(state) && /lokasi stok: Website/.test(state) && /Stok terakhir disamakan dengan Jubelio: \d/.test(state), state);
  check('the buffer left to the marketplaces is shown, as set (0 in this run)', /Stok cadangan untuk marketplace: 0 unit per produk/.test(await text('#jb-buffer')), await text('#jb-buffer'));
  check('a failed sync is said in plain Indonesian', /gagal/.test(await text('#jb-sync-error')) && /Jubelio lagi bermasalah/.test(await text('#jb-sync-error')), await text('#jb-sync-error'));
  const waiting = await text('#jb-waiting');
  check('orders not yet in Jubelio are listed with the reason and the number of tries', /NXR-\d{6}-[0-9A-Z]{6}/.test(waiting) && /belum punya SKU Jubelio: .*Reflex/i.test(waiting) && /Sudah dicoba \d+×/.test(waiting), waiting);
  check('orders cancelled or deleted in Jubelio are listed', /dibatalkan di Jubelio/.test(await text('#jb-flagged')) && /sudah nggak ada di Jubelio/.test(await text('#jb-flagged')), await text('#jb-flagged'));
  check('site products with no SKU are listed', /Reflex.*Kuning/s.test(await text('#jb-unmapped')) && !/Vortex.*Merah/s.test(await text('#jb-unmapped')));
  check('with every SKU known, that list says so instead of standing empty', /Semua SKU di daftar website dikenal Jubelio/.test(await text('#jb-unknown-note')) && await page.$eval('#jb-unknown', (n) => n.hidden));
  check('the last webhook, and the last refused one with the header names that came', /Kabar terakhir dari Jubelio/.test(await text('#jb-webhook')) && /ditolak/.test(await text('#jb-webhook')) && /webhook-signature/.test(await text('#jb-webhook')), await text('#jb-webhook'));
  const all = await text('#jubelio');
  check('nothing technical or secret on the panel', !/sandi-tes|kunci-webhook|tes-token|web@tes|stack|Error:|undefined|null|\{|\}/.test(all), all.match(/sandi-tes|kunci-webhook|tes-token|web@tes|stack|Error:|undefined|null|\{|\}/)?.[0]);
  await page.screenshot({ path: `${OUT}/jubelio-2-panel-gangguan.png`, fullPage: true });
  sql("DELETE FROM rate_events WHERE bucket LIKE 'jbretry:%'");
  await page.$eval('#jb-retry', (b) => b.click());
  await wait(600); await page.waitForNetworkIdle({ idleTime: 400 }).catch(() => {});
  check('"Coba lagi sekarang" during an outage says what is still wrong', /masih ada yang belum beres/.test(await text('#jb-msg')) && await page.$eval('#jb-msg', (n) => n.classList.contains('bad')), await text('#jb-msg'));
  await mock('/__mode', {});
  await mock('/__item', { sku: 'T-LATER' });
  await page.$eval('#jb-retry', (b) => b.click());
  await wait(600); await page.waitForNetworkIdle({ idleTime: 400 }).catch(() => {});
  state = await text('#jb-state');
  check('...and once Jubelio is back, pressing it syncs: the error is gone', await text('#jb-sync-error') === '' && /Stok terakhir disamakan/.test(state), await text('#jb-sync-error'));
  await page.setViewport({ width: 390, height: 800, deviceScaleFactor: 1 });
  await wait(300);
  check('on a phone the panel does not scroll sideways', await noSideScroll());
  await page.screenshot({ path: `${OUT}/jubelio-3-panel-hp.png`, fullPage: true });
  await page.setViewport({ width: 1100, height: 900, deviceScaleFactor: 1 });

  console.log('The Jubelio tab when the login is refused');
  const press = async () => {
    sql("DELETE FROM rate_events WHERE bucket LIKE 'jbretry:%'");
    await page.$eval('#jb-retry', (b) => b.click());
    await wait(600); await page.waitForNetworkIdle({ idleTime: 400 }).catch(() => {});
  };
  const notBeres = async () => !/Beres/.test(await text('#jb-msg')) && /belum beres/.test(await text('#jb-msg')) && await page.$eval('#jb-msg', (n) => n.classList.contains('bad'));
  const syncedLine = await text('#jb-state');
  await mock('/__mode', { expireTokens: true, loginError: { status: 500, message: 'Auth service unavailable' } });
  sql("DELETE FROM jubelio_state WHERE key IN ('token', 'login_block')");
  await press();
  check('a login refused for another reason is said plainly, with the status and Jubelio\'s words', (await text('#jb-sync-error')).includes('Jubelio menolak login (status 500): Auth service unavailable. Cek email dan password user website di Cloudflare.'), await text('#jb-sync-error'));
  check('...the last sync time on the panel does not move', await text('#jb-state') === syncedLine, await text('#jb-state'));
  check('..."Coba lagi sekarang" does not say "Beres"', await notBeres(), await text('#jb-msg'));
  // The real staging case: nothing synced yet, Jubelio answers 500 with code "Email not confirmed".
  sql('DELETE FROM jubelio_items');
  sql("DELETE FROM jubelio_state WHERE key IN ('sync', 'token', 'login_block')");
  await mock('/__mode', { loginError: { status: 500, code: 'Email not confirmed' } });
  await press();
  check('"Email not confirmed" is shown in Jubelio\'s words, with what to do', (await text('#jb-sync-error')).includes('Jubelio menolak login (status 500): Email not confirmed. Buka email verifikasi dari Jubelio untuk user website dan konfirmasi dulu.'), await text('#jb-sync-error'));
  check('...the stock is not said to be synced', /Stok belum pernah disamakan/.test(await text('#jb-state')), await text('#jb-state'));
  check('...no SKU is said to be missing in Jubelio: they are not checked yet', !/nggak punya SKU ini/.test(await text('#jb-unknown')) && /Belum dicek ke Jubelio/.test(await text('#jb-unknown')), await text('#jb-unknown'));
  check('..."Coba lagi sekarang" does not say "Beres"', await notBeres(), await text('#jb-msg'));
  await page.screenshot({ path: `${OUT}/jubelio-6-login-ditolak.png`, fullPage: true });
  // Logged in, but Jubelio answers one SKU's look-up with an error.
  await mock('/__mode', {});
  await mock('/__skufail', { sku: 'FCI-HITAM', status: 502, message: 'Bad gateway' });
  await press();
  const unknownText = await text('#jb-unknown');
  check('a SKU whose look-up failed is shown as a Jubelio error, not as missing', /FCI-HITAM/.test(unknownText) && /Jubelio error waktu mengecek SKU ini \(status 502\): Bad gateway/.test(unknownText) && !/nggak punya SKU ini/.test(unknownText) && await text('#jb-sync-error') === '', unknownText);
  check('..."Coba lagi sekarang" does not say "Beres" while that is so', await notBeres(), await text('#jb-msg'));
  await page.screenshot({ path: `${OUT}/jubelio-7-sku-error.png`, fullPage: true });
  await mock('/__skufail', { sku: 'FCI-HITAM' });
  await press();
  check('once Jubelio answers, the errors are gone and the stock is synced', await text('#jb-sync-error') === '' && /Stok terakhir disamakan/.test(await text('#jb-state')) && await page.$eval('#jb-unknown', (n) => n.hidden), await text('#jb-unknown'));

  console.log('Orders');
  await open('orders');
  await page.waitForSelector('#order-list .order');
  const cards = await page.$$eval('#order-list .order', (list) => list.map((c) => c.innerText));
  check('an order cancelled in Jubelio carries a warning; it is still "perlu dikirim"', cards.some((c) => /dibatalkan di Jubelio/.test(c) && /Perlu dikirim/.test(c)), String(cards.length));
  check('each order says where it stands with Jubelio', cards.some((c) => /Jubelio: sudah masuk/.test(c)) && cards.some((c) => /Jubelio: belum masuk/.test(c)));
  await page.screenshot({ path: `${OUT}/jubelio-4-pesanan.png` });
}
check('no script errors', errors.length === 0, errors.join(' | '));
check('nothing refused by the content policy', refused.length === 0, refused.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : `\nall Jubelio page checks passed (${PHASE})`);
process.exit(failed ? 1 : 0);
