// Lupa password, the reset link, Ganti Email and the admin's Email tab, in Chrome, against a
// Worker with email on into the outbox (MAIL_OUTBOX="yes"; nothing is sent anywhere). The
// same dialogs with email off are checked by honest-pages.mjs.
//   node test/mail-pages.mjs <base url> <screenshot folder>
import { execSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';

const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sqlRun = (command) => execSync(`npx wrangler d1 execute nexura-staging --local --json --command "${command}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();
const rows = (command) => JSON.parse(sqlRun(command))[0].results;
async function until(test, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await test(); if (v || Date.now() > end) return v; await wait(300); }
}
// The newest link of a kind ('reset' or 'email') in the outbox for an address.
const linkFor = (to, kind) => until(() => {
  const found = rows(`SELECT body FROM mail_outbox WHERE to_addr = '${to}' ORDER BY id DESC`).map((r) => (r.body.match(new RegExp(`/masuk/#${kind}=[0-9a-f]{64}`)) || [])[0]).find(Boolean);
  return found || null;
});
const outboxCount = (to) => rows(`SELECT COUNT(*) AS n FROM mail_outbox WHERE to_addr = '${to}'`)[0].n;

const stamp = Date.now();
const mail = `rina.${stamp}@example.com`;
const signup = (email, pw, name = 'Rina Kusuma') => fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, email, password: pw }) });
await signup(mail, 'rahasia-rina-1');

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const errors = [];
async function open(context, path) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  await page.goto(path.startsWith('http') ? path : BASE + path, { waitUntil: 'networkidle0' });
  return page;
}
const settle = (page) => page.waitForNetworkIdle({ idleTime: 400 }).catch(() => {});
// What an open dialog shows (only what is on show).
const shown = (page, sel) => page.$eval(sel, (d) => ({
  open: d.open,
  text: [...d.querySelectorAll('h2, p, a, button, strong')].filter((n) => n.getBoundingClientRect().height > 0).map((n) => n.textContent.replace(/\s+/g, ' ').trim()).join(' | '),
  inputs: [...d.querySelectorAll('input')].filter((n) => n.getBoundingClientRect().height > 0).map((n) => n.id),
}));
const setValue = async (page, sel, value) => { await page.$eval(sel, (n) => { n.value = ''; }); await page.type(sel, value); };

console.log('Masuk: Lupa password');
let page = await open(await browser.createBrowserContext(), '/masuk/');
await page.type('#in-email', mail);
await page.$eval('[data-forgot]', (b) => b.click());
await page.waitForSelector('[data-reset-dialog][open]');
let d = await shown(page, '[data-reset-dialog]');
check('the dialog asks for the email (filled in from the sign-in form), with no "not available"', d.inputs.join() === 'reset-email' && await page.$eval('#reset-email', (n) => n.value) === mail && !/belum tersedia|hubungi CS/i.test(d.text), JSON.stringify(d));
await page.screenshot({ path: `${OUT}/lupa-1-email.png` });
await page.$eval('[data-reset-form] [type="submit"]', (b) => b.click());
await page.waitForSelector('[data-reset-sent-to]:not(:empty)');
d = await shown(page, '[data-reset-dialog]');
check('sent: it says to check the mail, valid 30 minutes, without saying whether the account exists', d.text.includes(mail) && /Kalau .* terdaftar/.test(d.text) && /30 menit/.test(d.text) && !d.inputs.length, d.text);
const knownText = d.text.replaceAll(mail, 'X');
await page.screenshot({ path: `${OUT}/lupa-2-terkirim.png` });
const ghost = `tidak.ada.${stamp}@example.com`;
let other = await open(await browser.createBrowserContext(), '/masuk/');
await other.$eval('[data-forgot]', (b) => b.click());
await other.waitForSelector('[data-reset-dialog][open]');
await other.type('#reset-email', ghost);
await other.$eval('[data-reset-form] [type="submit"]', (b) => b.click());
await other.waitForSelector('[data-reset-sent-to]:not(:empty)');
d = await shown(other, '[data-reset-dialog]');
check('an email with no account: word for word the same answer', d.text.replaceAll(ghost, 'X') === knownText, `${d.text} vs ${knownText}`);
await other.$eval('[data-reset-dialog] [data-reset-close]', (b) => b.click());
check('...and it closes', !(await other.$eval('[data-reset-dialog]', (n) => n.open)));

console.log('The reset link');
const link = await linkFor(mail, 'reset');
check('the link arrived (in the outbox)', !!link);
// Signed in on another device first: the reset must sign it out.
const laptop = await browser.createBrowserContext();
const lp = await open(laptop, '/masuk/');
await lp.type('#in-email', mail);
await lp.type('#in-password', 'rahasia-rina-1');
await Promise.all([lp.waitForNavigation({ waitUntil: 'networkidle0' }), lp.$eval('[data-login-form] [type="submit"]', (b) => b.click())]);
check('(another device is signed in)', lp.url().includes('/akun/'), lp.url());

const phone = await browser.createBrowserContext();
page = await open(phone, link);
await page.waitForSelector('[data-link-dialog][open]');
d = await shown(page, '[data-link-dialog]');
check('the link opens "Password Baru" with two password fields', d.inputs.join() === 'link-pw,link-pw2' && /Password Baru/.test(d.text), JSON.stringify(d));
check('...and the token is taken out of the address bar', !(await page.evaluate(() => location.href)).includes('#reset='), await page.evaluate(() => location.href));
await page.type('#link-pw', 'pendek');
await page.type('#link-pw2', 'pendek');
await page.$eval('[data-link-form] [type="submit"]', (b) => b.click());
await wait(300);
check('the sign-up rule: at least 8 characters', /minimal 8/.test(await page.$eval('#link-pw-hint', (n) => n.textContent)));
await setValue(page, '#link-pw', 'sandi-baru-rina-2');
await setValue(page, '#link-pw2', 'sandi-baru-rina-3');
await page.$eval('[data-link-form] [type="submit"]', (b) => b.click());
await wait(300);
check('...and both must match', /belum sama/.test(await page.$eval('#link-pw2-hint', (n) => n.textContent)));
await page.screenshot({ path: `${OUT}/lupa-3-password-baru.png` });
await setValue(page, '#link-pw2', 'sandi-baru-rina-2');
await page.$eval('[data-link-form] [type="submit"]', (b) => b.click());
await page.waitForSelector('[data-link-view="pw-done"]:not([hidden])');
d = await shown(page, '[data-link-dialog]');
check('saved: signed in, and told the other devices are out', /udah disimpan/.test(d.text) && /Ke Akun/.test(d.text), d.text);
await page.screenshot({ path: `${OUT}/lupa-4-tersimpan.png` });
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-link-view="pw-done"] a, a[data-link-view="pw-done"]', (a) => a.click())]);
check('"Ke Akun" opens the account, signed in', page.url().includes('/akun/') && (await page.$eval('[data-acc-email]', (n) => n.textContent)) === mail, page.url());
await lp.goto(`${BASE}/akun/`, { waitUntil: 'networkidle0' });
await lp.waitForFunction(() => location.pathname.includes('/masuk/'), { timeout: 8000 }).catch(() => {});
check('the other device is signed out', lp.url().includes('/masuk/'), lp.url());
const again = await open(await browser.createBrowserContext(), link);
await again.waitForSelector('[data-link-dialog][open]');
await again.waitForSelector('[data-link-view="pw"]:not([hidden])');
await again.type('#link-pw', 'sandi-lagi-rina-4');
await again.type('#link-pw2', 'sandi-lagi-rina-4');
await again.$eval('[data-link-form] [type="submit"]', (b) => b.click());
await again.waitForSelector('[data-link-view="bad"]:not([hidden])');
d = await shown(again, '[data-link-dialog]');
check('the same link again: no longer valid, with a way to ask for a new one', /nggak berlaku/.test(d.text) && /Minta Link Baru/.test(d.text), d.text);
await again.screenshot({ path: `${OUT}/lupa-5-link-terpakai.png` });
await again.$eval('[data-link-again]', (b) => b.click());
await again.waitForSelector('[data-reset-dialog][open]');
check('..."Minta Link Baru" opens Lupa password', (await shown(again, '[data-reset-dialog]')).inputs.join() === 'reset-email');

console.log('Akun: Ganti Email');
await page.goto(`${BASE}/akun/#pengaturan`, { waitUntil: 'networkidle0' });
await page.$eval('[data-acc-mail-open]', (b) => b.click());
await page.waitForSelector('[data-acc-mail-dialog][open]');
d = await shown(page, '[data-acc-mail-dialog]');
check('Ganti Email asks for the new email and the current password', d.inputs.join() === 'acc-mail-new,acc-mail-pw' && !/belum bisa|hubungi CS/i.test(d.text), JSON.stringify(d));
const newMail = `rina.baru.${stamp}@example.com`;
const taken = `sudah.ada.${stamp}@example.com`;
await signup(taken, 'rahasia-orang-1', 'Orang Lain');
await page.type('#acc-mail-new', newMail);
await page.type('#acc-mail-pw', 'bukan-passwordnya');
await page.$eval('[data-acc-mail-form] [type="submit"]', (b) => b.click());
await page.waitForFunction(() => /salah/.test(document.querySelector('#acc-mail-pw-hint').textContent));
check('a wrong password: said under the password, nothing sent', outboxCount(newMail) === 0);
await setValue(page, '#acc-mail-new', taken);
await setValue(page, '#acc-mail-pw', 'sandi-baru-rina-2');
await page.$eval('[data-acc-mail-form] [type="submit"]', (b) => b.click());
await page.waitForFunction(() => /dipakai akun lain/.test(document.querySelector('#acc-mail-new-hint').textContent));
check('an email another account has: refused, under the email', outboxCount(taken) === 0);
await setValue(page, '#acc-mail-new', newMail);
await page.$eval('[data-acc-mail-form] [type="submit"]', (b) => b.click());
await page.waitForSelector('[data-acc-mail-view="sent"]:not([hidden])');
d = await shown(page, '[data-acc-mail-dialog]');
check('sent: the link went to the new address; the email changes only when it is opened', d.text.includes(newMail) && /30 menit/.test(d.text) && /tetap pakai email yang lama/.test(d.text), d.text);
await page.screenshot({ path: `${OUT}/ganti-email-1-terkirim.png` });
await page.$eval('[data-acc-mail-dialog] button[data-acc-mail-close]', (b) => b.click());
await page.reload({ waitUntil: 'networkidle0' });
check('...and until then the account still shows the old one', (await page.$eval('[data-acc-email]', (n) => n.textContent)) === mail);
const confirm = await linkFor(newMail, 'email');
await page.goto(BASE + confirm, { waitUntil: 'networkidle0' });
await page.waitForSelector('[data-link-view="mail-done"]:not([hidden])');
d = await shown(page, '[data-link-dialog]');
check('opening the link (signed in or not) changes it and says so', d.text.includes(newMail) && /udah diganti/.test(d.text) && !(await page.evaluate(() => location.href)).includes('#email='), d.text);
await page.screenshot({ path: `${OUT}/ganti-email-2-berhasil.png` });
await page.goto(`${BASE}/akun/#pengaturan`, { waitUntil: 'networkidle0' });
await settle(page);
check('the account now shows the new email', (await page.$eval('[data-acc-email]', (n) => n.textContent)) === newMail);
check('the old address was told', !!(await until(() => rows(`SELECT COUNT(*) AS n FROM mail_outbox WHERE to_addr = '${mail}' AND event LIKE 'email_changed:%'`)[0].n)));

console.log('Akun: Lupa password inside Ganti Password');
await page.$eval('[data-acc-pw-open]', (b) => b.click());
await page.waitForSelector('[data-acc-pw-dialog][open]');
await page.$eval('[data-acc-pw-forgot]', (b) => b.click());
await page.waitForSelector('[data-acc-pw-send]:not([hidden])');
d = await shown(page, '[data-acc-pw-dialog]');
check('offers to send a reset link to the account\'s email, no "not available"', d.text.includes(newMail) && /Kirim Link Reset/.test(d.text) && !/belum tersedia|Hubungi CS/i.test(d.text) && !d.inputs.length, d.text);
const before = outboxCount(newMail);
await page.$eval('[data-acc-pw-send]', (b) => b.click());
await page.waitForSelector('[data-acc-pw-view="reset-sent"]:not([hidden])');
check('...sends it', !!(await until(() => outboxCount(newMail) > before)));
await page.screenshot({ path: `${OUT}/ganti-password-lupa-terkirim.png` });

console.log('Admin: the Email tab');
const adminMail = `admin.email.${stamp}@example.com`;
await signup(adminMail, 'admin-email-123', 'Admin Email');
execSync(`npx wrangler d1 execute nexura-staging --local --command "UPDATE users SET is_admin = 1 WHERE email = '${adminMail}'"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
const ap = await (await browser.createBrowserContext()).newPage();
ap.on('pageerror', (e) => errors.push(String(e)));
await ap.setViewport({ width: 1100, height: 900, deviceScaleFactor: 1 });
await ap.goto(`${BASE}/admin/`, { waitUntil: 'networkidle0' });
await ap.type('#email', adminMail);
await ap.type('#password', 'admin-email-123');
await ap.$eval('#login [type="submit"]', (b) => b.click());
await ap.waitForSelector('#app:not([hidden])');
await ap.$eval('#tab-mail', (b) => b.click());
await ap.waitForFunction(() => document.querySelectorAll('#mail-log li').length > 0);
const panel = await ap.evaluate(() => ({ state: document.querySelector('#mail-state').textContent, log: [...document.querySelectorAll('#mail-log li')].map((li) => li.textContent), outbox: !document.querySelector('#mail-outbox-box').hidden }));
check('the tab says mail is only filed here, not sent', /TIDAK dikirim/.test(panel.state), panel.state);
check('it lists the last emails (at most 20), with kind, status and the recipient masked', panel.log.length > 0 && panel.log.length <= 20 && panel.log.some((t) => /Link reset password/.test(t) && t.includes('r***@example.com')) && !panel.log.some((t) => t.includes(mail) || t.includes(newMail)), JSON.stringify(panel.log.slice(0, 5)));
check('...and, on the practice site, the outbox', panel.outbox);
await ap.screenshot({ path: `${OUT}/admin-email.png` });

check('no script errors', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall email page checks passed');
process.exit(failed ? 1 : 0);
