// The admin page's Stok tab in Chrome: an empty box is not saved as 0, and a number typed
// against an old table does not overwrite sales made meanwhile.
//   node test/admin-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const sql = (c) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${c}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const mail = `gudang.${Date.now()}@example.com`;
const signup = await fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Admin Gudang', email: mail, password: 'admin-gudang-123' }) });
const cookie = signup.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
sql(`UPDATE users SET is_admin = 1 WHERE email = '${mail}'`);
const call = async (method, path, body) => { const r = await fetch(BASE + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json() }; };
const qtyOf = async (product, variant) => (await call('GET', '/api/admin/stock')).data.stock.find((x) => x.product === product && x.variant === variant).qty;
await call('PUT', '/api/admin/stock', { items: [{ product: 'iceglow', variant: 'ungu', qty: 20 }, { product: 'iceglow', variant: 'hitam', qty: 7 }] });

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.setViewport({ width: 1100, height: 900, deviceScaleFactor: 1 });
await page.goto(`${BASE}/admin/`, { waitUntil: 'networkidle0' });
await page.type('#email', mail);
await page.type('#password', 'admin-gudang-123');
await page.$eval('#login [type="submit"]', (b) => b.click());
await page.waitForSelector('#app:not([hidden])');
await page.$eval('#tab-stock', (b) => b.click());
const ROW = (v) => `#stock-rows tr[data-product="iceglow"][data-variant="${v}"] input`;
await page.waitForSelector(ROW('ungu'));
// Types into a row's box as the keyboard would: select what is there, then the new text.
const type = async (variant, value) => {
  await page.focus(ROW(variant));
  await page.$eval(ROW(variant), (i) => i.select());
  await page.keyboard.press('Backspace');
  if (value) await page.keyboard.type(value);
};
const save = async () => { await page.$eval('#save-stock', (b) => b.click()); await wait(900); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
const seen = () => page.evaluate(() => ({
  msg: document.getElementById('stock-msg').textContent, bad: document.getElementById('stock-msg').classList.contains('bad'),
  ungu: document.querySelector('#stock-rows tr[data-product="iceglow"][data-variant="ungu"] input').value,
  hitam: document.querySelector('#stock-rows tr[data-product="iceglow"][data-variant="hitam"] input').value,
}));

console.log('An empty or non-numeric quantity');
await type('ungu', '');
let s = await seen();
check('the emptied box counts as a change (Simpan is on)', !(await page.$eval('#save-stock', (b) => b.disabled)) && s.ungu === '');
await save();
s = await seen();
check('Simpan refuses it with a message, not "Tersimpan."', s.bad && /angka/.test(s.msg) && /Belum ada yang disimpan/.test(s.msg) && !/Tersimpan/.test(s.msg), JSON.stringify(s));
check('...and the stock is not set to 0', await qtyOf('iceglow', 'ungu') === 20, String(await qtyOf('iceglow', 'ungu')));
await type('ungu', 'e'); // what a number box lets through that is not a number
await type('hitam', '9');
await save();
s = await seen();
check('one bad box holds back the whole save, the good rows too', s.bad && await qtyOf('iceglow', 'ungu') === 20 && await qtyOf('iceglow', 'hitam') === 7, JSON.stringify(s));
await page.screenshot({ path: `${OUT}/admin-1-stok-kosong.png` });
await type('ungu', '20');
await save();
s = await seen();
check('put right, it saves', /Tersimpan/.test(s.msg) && !s.bad && await qtyOf('iceglow', 'hitam') === 9 && await qtyOf('iceglow', 'ungu') === 20, JSON.stringify(s));

console.log('A table that is minutes old');
// The page shows 20. Three are sold while it sits open.
const buyer = await fetch(`${BASE}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
  items: [{ id: 'iceglow', variant: 'ungu', qty: 3 }], courier: 'hemat', insured: false, pay: 'qris', email: 'pembeli.stok@example.com',
  address: { name: 'Pembeli Stok', phone: '081234567890', street: 'Jl. Mawar No. 3', city: 'Bogor', postal: '16111' },
}) });
check('three units are sold while the table sits open', buyer.status === 201 && await qtyOf('iceglow', 'ungu') === 17, String(buyer.status));
await type('ungu', '21'); // "one more arrived"
await type('hitam', '4');
await save();
s = await seen();
check('typing 21 over the stale 20 is refused: "stok berubah", reload', s.bad && /Stok berubah/.test(s.msg) && /dimuat ulang/.test(s.msg), JSON.stringify(s));
check('...the sale is not overwritten, and nothing else in that save went through', await qtyOf('iceglow', 'ungu') === 17 && await qtyOf('iceglow', 'hitam') === 9, `${await qtyOf('iceglow', 'ungu')}, ${await qtyOf('iceglow', 'hitam')}`);
check('...and the table now shows the real numbers', s.ungu === '17' && s.hitam === '9' && await page.$eval('#save-stock', (b) => b.disabled), JSON.stringify(s));
await page.screenshot({ path: `${OUT}/admin-2-stok-berubah.png` });
await type('ungu', '18');
await save();
s = await seen();
check('one more on top of the fresh number: saved as 18', /Tersimpan/.test(s.msg) && await qtyOf('iceglow', 'ungu') === 18, JSON.stringify(s));

console.log('Tim: adding and removing an admin from the page');
const mate = `rekan.${Date.now()}@example.com`;
await fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Rekan Gudang', email: mate, password: 'rekan-gudang-123' }) });
await page.$eval('#tab-team', (b) => b.click());
await page.waitForFunction(() => document.querySelectorAll('#team-list li').length >= 1);
const team = () => page.evaluate(() => ({ rows: [...document.querySelectorAll('#team-list li')].map((li) => li.textContent), msg: document.querySelector('#team-msg').textContent, kind: document.querySelector('#team-msg').className }));
// Other suites leave admins of their own in this database, so rows are found by email.
let t = await team();
const before = t.rows.length;
const mine = t.rows.filter((r) => r.includes(mail));
check('the tab lists the admins: this one, marked as "kamu", with nothing to remove', mine.length === 1 && mine[0].includes('(kamu)') && !mine[0].includes('Cabut') && t.rows.filter((r) => r.includes('(kamu)')).length === 1, JSON.stringify(t));
const add = async (email, pw) => {
  await page.$eval('#team-email', (n) => { n.value = ''; });
  await page.type('#team-email', email);
  await page.type('#team-pw', pw);
  await page.$eval('#team-add [type="submit"]', (b) => b.click());
  await page.waitForFunction(() => document.querySelector('#team-msg').textContent.length > 0);
  return team();
};
t = await add(mate, 'bukan-password-saya');
check('a wrong password of one\'s own adds nobody', /Password kamu salah/.test(t.msg) && t.rows.length === before, JSON.stringify(t));
await page.$eval('#team-msg', (n) => { n.textContent = ''; });
t = await add('belum.daftar@example.com', 'admin-gudang-123');
check('an email with no account is refused, with what to do', /Belum ada akun dengan email itu/.test(t.msg) && t.rows.length === before, JSON.stringify(t));
await page.$eval('#team-msg', (n) => { n.textContent = ''; });
t = await add(mate, 'admin-gudang-123');
check('with the right password the account becomes an admin and joins the list', /sekarang admin/.test(t.msg) && t.rows.length === before + 1 && t.rows.some((r) => r.includes(mate) && r.includes('Cabut akses')), JSON.stringify(t));
check('...and the password box is emptied', await page.$eval('#team-pw', (n) => n.value) === '');
await page.screenshot({ path: `${OUT}/admin-4-tim.png` });
const row = (await page.evaluateHandle((m) => [...document.querySelectorAll('#team-list li')].find((li) => li.textContent.includes(m)), mate)).asElement();
await (await row.$('button')).click();
await (await row.$('input')).type('admin-gudang-123');
await (await row.$('.ask button')).click();
await page.waitForFunction((n) => document.querySelectorAll('#team-list li').length === n, {}, before);
t = await team();
check('removing asks for the password too, then takes the admin off the list', /dicabut/.test(t.msg) && !t.rows.some((r) => r.includes(mate)), JSON.stringify(t));

check('no script errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall admin page checks passed');
process.exit(failed ? 1 : 0);
