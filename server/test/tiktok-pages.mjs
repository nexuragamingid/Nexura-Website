// The admin page's TikTok tab, in Chrome.
//   node test/tiktok-pages.mjs off <base url> <mock base> <screenshot folder>   no data-repository token
//   node test/tiktok-pages.mjs on  <base url> <mock base> <screenshot folder>   with the stand-in (test/mock-datarepo.mjs)
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';
const [PHASE, BASE, MOCK, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const sql = (c) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${c}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = async (path, body) => (await fetch(MOCK + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();

const mail = `tiktok.${PHASE}.${Date.now()}@example.com`;
await fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Admin TikTok', email: mail, password: 'admin-tiktok-123' }) });
sql(`UPDATE users SET is_admin = 1 WHERE email = '${mail}'`);
sql('DELETE FROM rate_events');
if (PHASE === 'on') { sql('DELETE FROM tiktok_data'); await mock('/__mode', {}); await mock('/__day', { date: '2026-12-17' }); }

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = []; const refused = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (/Content Security Policy|Refused to /i.test(m.text())) refused.push(m.text().slice(0, 160)); });
await page.setViewport({ width: 1100, height: 900, deviceScaleFactor: 1 });
await page.goto(`${BASE}/admin/`, { waitUntil: 'networkidle0' });
await page.type('#email', mail);
await page.type('#password', 'admin-tiktok-123');
await page.$eval('#login [type="submit"]', (b) => b.click());
await page.waitForSelector('#app:not([hidden])');
const settle = async () => { await wait(400); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
const open = async (tab) => { await page.$eval(`#tab-${tab}`, (b) => b.click()); await settle(); };
const text = (sel) => page.$eval(sel, (n) => n.innerText);
const hidden = (sel) => page.$eval(sel, (n) => n.hidden);
const readAgain = async () => { sql('DELETE FROM rate_events'); await page.$eval('#tt-refresh', (b) => b.click()); await page.waitForFunction(() => !document.getElementById('tt-refresh').disabled); await settle(); };
const noSideScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

if (PHASE === 'off') {
  console.log('The TikTok tab without a data-repository token');
  await open('tiktok');
  check('it says the data is not connected, in plain words', /belum tersambung/.test(await text('#tt-state')) && /Seller Center/.test(await text('#tt-state')), await text('#tt-state'));
  check('...and shows nothing else: no button, no numbers, no lists', await hidden('#tt-body') && (await text('#tt-error')) === '');
  await page.screenshot({ path: `${OUT}/tiktok-0-belum-tersambung.png` });
} else {
  console.log('The TikTok tab with the data read');
  await open('tiktok');
  check('before the first look: connected, nothing read yet', /Tersambung ke tes\/data-tes, tapi belum ada data/.test(await text('#tt-state')) && await hidden('#tt-body'), await text('#tt-state'));
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  await open('orders'); await open('tiktok');
  const state = await text('#tt-state');
  check('the day the figures are for is named, as the last complete day', /Penjualan TikTok Shop Kamis, 17 Des/.test(state) && /sudah lengkap di TikTok/.test(state), state);
  check('...with when the server pulled and when the website read', /Server terakhir menarik data: /.test(state) && /Website terakhir membaca: /.test(state));
  check('the numbers at the top', (await text('#tt-gmv')) === 'Rp17 jt' && (await text('#tt-units')) === '170' && (await text('#tt-orders')) === '153' && (await text('#tt-out')) === '1', [await text('#tt-gmv'), await text('#tt-units'), await text('#tt-orders'), await text('#tt-out')].join(' | '));
  check('...each against the usual day', /Rp17\.000\.000 · 15% di bawah biasanya/.test(await text('#tt-gmv-sub')) && /15% di bawah biasanya/.test(await text('#tt-units-sub')), `${await text('#tt-gmv-sub')} / ${await text('#tt-units-sub')}`);
  const warn = await text('#tt-warn');
  check('what needs attention: sold out, low, a variant out, cheap units, and the script\'s other notes', /Habis total: Produk Gama/.test(warn) && /semua varian stoknya 0/.test(warn) && /Stok tipis: Produk Alfa \(±6,5 hari\)/.test(warn) && /Varian habis: Produk Beta \(Merah\)/.test(warn) && /3 unit terjual seharga Rp1\.000 ke bawah/.test(warn) && /Patokan belum diisi/.test(warn), warn);
  check('...without saying the same thing twice', (warn.match(/Produk Gama/g) || []).length === 2 && !/HABIS TOTAL/.test(warn));

  const aff = await page.$$eval('#tt-aff-rows tr', (rows) => rows.map((r) => ({ cells: [...r.cells].map((c) => c.innerText.trim()), link: r.querySelector('a') ? { href: r.querySelector('a').href, target: r.querySelector('a').target, rel: r.querySelector('a').rel } : null })));
  check('affiliate sales per creator, biggest first', aff.length === 3 && aff[0].cells.join('|') === '@kreator.satu|Rp5.000.000|50|45|Rp500.000|4', JSON.stringify(aff[0]));
  check('...a creator links to the TikTok profile, in a new tab', aff[0].link && aff[0].link.href === 'https://www.tiktok.com/@kreator.satu' && aff[0].link.target === '_blank' && /noopener/.test(aff[0].link.rel), JSON.stringify(aff[0].link));
  check('...a row without a usable name has no link', aff[2].link === null && /kreator tidak diketahui/.test(aff[2].cells[0]) && aff[2].cells[1] === 'Rp400.000', JSON.stringify(aff[2]));
  check('the affiliate note gives the day and the totals', /Pesanan affiliate Jum, 18 Des: Rp8\.400\.000 dari 88 pesanan lewat 3 kreator\. Komisi Rp840\.000\./.test(await text('#tt-aff-note')), await text('#tt-aff-note'));

  const rise = await page.$$eval('#tt-rise li', (list) => list.map((li) => ({ says: li.innerText, href: li.querySelector('a') && li.querySelector('a').href })));
  check('rising videos: how much each rose, and from what', rise.length === 2 && /naik Rp4\.000\.000 \(dari Rp2\.000\.000 ke Rp6\.000\.000\)/.test(rise[0].says) && /250\.000 tayangan/.test(rise[0].says) && /video baru · omzet Rp3\.000\.000/.test(rise[1].says), JSON.stringify(rise));
  check('...each links to the video', rise[0].href === 'https://www.tiktok.com/@kreator.satu/video/7500000000000000001', rise[0].href);
  check('the week compared is named', /Omzet Jum, 11 Des sampai Kam, 17 Des dibanding 7 hari sebelumnya/.test(await text('#tt-rise-note')), await text('#tt-rise-note'));
  check('top videos', (await page.$$('#tt-top li')).length === 2 && /omzet Rp6\.000\.000 · 60 unit/.test(await text('#tt-top')));

  const prod = await page.$$eval('#tt-prod-rows tr', (rows) => rows.map((r) => [...r.cells].map((c) => c.innerText.replace(/\s+/g, ' ').trim())));
  check('products, biggest sales first', prod.length === 4 && prod[0][0].startsWith('Produk Alfa') && prod[1][0].startsWith('Produk Beta'), JSON.stringify(prod.map((p) => p[0])));
  check('...running low and sold out are marked', /Tipis/.test(prod[0][0]) && prod[0][5] === '±6,5 hari' && prod.some((p) => /^Produk Gama Habis/.test(p[0]) && p[4] === '0'), JSON.stringify(prod));
  const delta = prod.find((p) => p[0].startsWith('Produk Delta'));
  check('...a figure the data does not have is a dash, not a zero', delta && delta[1] === '–' && delta[2] === '–' && delta[3] === '–' && delta[4] === '40', JSON.stringify(delta));
  check('text from the data is shown as text, never run as markup', (await page.$$('#tiktok img, #tiktok script, #tt-rise b b, #tt-top b b')).length === 0 && /<img src=x onerror=alert\(1\)>/.test(await text('#tt-prod-rows')) && /<b>anti licin<\/b>/.test(await text('#tt-rise')));
  const days = await page.$$eval('#tt-days tr', (rows) => rows.map((r) => [...r.cells].map((c) => c.innerText.trim())));
  check('recent days, newest first', days.length === 5 && days[0].join('|') === 'Kam, 17 Des|Rp17.000.000|170|153' && days[1][0] === 'Rab, 16 Des', JSON.stringify(days.slice(0, 2)));
  check('nothing needs scrolling sideways on a desktop', await noSideScroll());
  await page.screenshot({ path: `${OUT}/tiktok-1-desktop.png`, fullPage: true });

  await readAgain();
  check('"Baca ulang sekarang" reads again and says so', /Sudah dibaca ulang/.test(await text('#tt-msg')) && (await page.$$('#tt-days tr')).length === 9, await text('#tt-msg'));

  // Switching to a phone reloads the page, which opens on Pesanan again: go back to the tab.
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('#app:not([hidden])');
  await open('tiktok');
  check('on a phone the tab opens with the same figures', !(await hidden('#tiktok')) && (await text('#tt-gmv')) === 'Rp17 jt' && (await page.$$('#tt-prod-rows tr')).length === 4);
  check('on a phone the page itself does not scroll sideways (wide tables scroll inside their box)', await noSideScroll());
  const tabs = await page.$$eval('.tabs button', (list) => list.map((b) => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; }));
  check('...and all six tabs are within the screen', tabs.length === 6 && tabs.every(Boolean), JSON.stringify(tabs));
  check('...and the big numbers fit their cards', await page.$$eval('#tiktok .stat b', (list) => list.every((b) => b.scrollWidth <= b.parentElement.clientWidth)));
  check('...the links can be read on the dark cards (not the browser\'s default blue)', await page.$$eval('#tiktok a', (list) => list.length >= 4 && list.every((a) => getComputedStyle(a).color === 'rgb(228, 182, 240)')));
  check('...and a product that TikTok no longer lists says so in full', /Produk Gama Habis\s+nggak aktif atau nggak ketemu di TikTok/.test((await text('#tt-prod-rows')).replace(/\s+/g, ' ')), await text('#tt-prod-rows'));
  await page.screenshot({ path: `${OUT}/tiktok-2-hp.png`, fullPage: true });
  await page.setViewport({ width: 1100, height: 900, deviceScaleFactor: 1 });
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('#app:not([hidden])');
  await open('tiktok');

  console.log('Trouble, said plainly');
  await mock('/__mode', { status: 401 });
  await readAgain();
  const err = await text('#tt-error');
  check('a refused token: what happened and where to fix it', /Website gagal membaca data terakhir kali/.test(err) && /token GitHub/.test(err) && /DATA_REPO_TOKEN di Cloudflare/.test(err), err);
  check('...the button says it did not work', /gagal/.test(await text('#tt-msg')) && await page.$eval('#tt-msg', (n) => n.classList.contains('bad')));
  check('...and the last good figures are still shown', (await text('#tt-gmv')) === 'Rp17 jt' && !(await hidden('#tt-body')));
  await page.screenshot({ path: `${OUT}/tiktok-3-token-ditolak.png` });
  await mock('/__mode', { serverFailed: true });
  await readAgain();
  check('a failed run on the server is told apart from a failed read', /Server gagal menarik data dari TikTok/.test(await text('#tt-error')) && /Too many requests/.test(await text('#tt-error')) && /data baik terakhir/.test(await text('#tt-error')) && !/token/.test(await text('#tt-error')), await text('#tt-error'));
  await mock('/__mode', { late: true });
  await readAgain();
  check('a server that has gone quiet is flagged', /Server belum menulis data baru sejak/.test(await text('#tt-error')) && /cek server/.test(await text('#tt-error')), await text('#tt-error'));
  await mock('/__mode', { old: true });
  await readAgain();
  check('data from the older script: affiliate and videos say they are not in the data yet', (await text('#tt-error')) === '' && /Belum ada di data/.test(await text('#tt-aff-note')) && /skrip di server diperbarui/.test(await text('#tt-rise-note')) && await hidden('#tt-aff-wrap') && await hidden('#tt-rise') && await hidden('#tt-top'), [await text('#tt-aff-note'), await text('#tt-rise-note')].join(' | '));
  check('...while sales and stock are shown as usual', (await text('#tt-gmv')) === 'Rp17 jt' && (await page.$$('#tt-prod-rows tr')).length === 4);
  await page.screenshot({ path: `${OUT}/tiktok-4-skrip-lama.png`, fullPage: true });
  await mock('/__mode', {});
}
check('no script errors and nothing refused by the content policy', errors.length === 0 && refused.length === 0, [...errors, ...refused].join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
