// Email, end to end, against a Worker whose mail goes to the outbox (MAIL_OUTBOX="yes"), and
// the gateway stand-in (test/mock-duitku.mjs) for payments.
//   node test/mail.test.mjs on  <worker base> <mock base>    email on, ORDER_ALERT_TO set (run-tests.sh)
//   node test/mail.test.mjs off <worker base> <mock base>    email off: nothing sent, today's answers
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const [PHASE, BASE, MOCK] = process.argv.slice(2);
const TEAM = ['tim.toko@example.com', 'gudang@example.com'];
const sqlRun = (command, asJson = false) => execSync(`npx wrangler d1 execute nexura-staging --local ${asJson ? '--json ' : ''}--command "${command}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } }).toString();
const sql = (command) => sqlRun(command);
const rows = (command) => JSON.parse(sqlRun(command, true))[0].results;
const sha256 = (t) => createHash('sha256').update(t).digest('hex');
let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Mail goes out after the answer: waited for, not guessed at.
async function until(test, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await test(); if (v || Date.now() > end) return v; await wait(250); }
}

function browser() {
  const jar = new Map();
  const call = async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const cookies = res.headers.getSetCookie();
    for (const c of cookies) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (pair.slice(i + 1) === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    const raw = await res.text();
    let data = null; try { data = JSON.parse(raw); } catch { /* none */ }
    return { status: res.status, data, raw, cookies };
  };
  call.jar = jar;
  return call;
}
const mock = async (path, body) => (await fetch(MOCK + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const tick = async () => (await fetch(`${BASE}/cdn-cgi/handler/scheduled`)).status; // the every-5-minutes job
const esc = (s) => s.replace(/'/g, "''");
const outbox = (event) => rows(`SELECT event, to_addr, subject, body FROM mail_outbox WHERE event = '${esc(event)}'`);
const outboxTo = (to) => rows(`SELECT event, to_addr, subject, body FROM mail_outbox WHERE to_addr = '${esc(to)}' ORDER BY id`);
const logOf = (event) => rows(`SELECT event, kind, to_addr, order_id, status, error FROM mail_log WHERE event = '${esc(event)}'`);
const logFor = (orderId) => rows(`SELECT event, kind, status FROM mail_log WHERE order_id = '${esc(orderId)}' ORDER BY id`);
const linkIn = (body, kind) => (body.match(new RegExp(`/masuk/#${kind}=([0-9a-f]{64})`)) || [])[1] || null;

const stamp = Date.now();
const addr = { name: 'Gita Permata', phone: '081298765432', street: 'Jl. Melati Rahasia No. 5', city: 'Tangerang', postal: '15334' };
const cart = (variant, extra = {}) => ({ items: [{ id: 'reflex', variant, qty: 1 }], courier: 'hemat', insured: false, pay: 'qris', address: addr, ...extra });
const admin = browser();
const adminMail = `admin.surat.${stamp}@example.com`;
await admin('POST', '/api/auth/signup', { name: 'Admin Surat', email: adminMail, password: 'admin-surat-123' });
sql(`UPDATE users SET is_admin = 1 WHERE email = '${adminMail}'`);
await admin('PUT', '/api/admin/stock', { items: ['kuning', 'hijau', 'biru'].map((variant) => ({ product: 'reflex', variant, qty: 30 })) });
const order = async (who, variant, extra) => { const r = await who('POST', '/api/orders', cart(variant, extra)); if (r.status !== 201 && r.status !== 200) throw new Error(`order failed: ${r.status} ${r.raw}`); return r.data.order; };

if (PHASE === 'off') {
  console.log('Email off');
  const buyer = browser();
  const mail = `mati.${stamp}@example.com`;
  await buyer('POST', '/api/auth/signup', { name: 'Pembeli Mati', email: mail, password: 'rahasia-mati-1' });
  let r = await buyer('GET', '/api/me');
  check('the pages are not told email is on', r.status === 200 && r.data.mail === undefined, r.raw);
  const before = rows('SELECT COUNT(*) AS n FROM mail_log')[0].n;
  const o = await order(buyer, 'kuning');
  await mock('/__pay', { merchantOrderId: o.id, callback: true });
  r = await admin('POST', `/api/admin/orders/${o.id}/ship`, { tracking: 'MATI-12345' });
  check('an order is made, paid and shipped as before', r.status === 200);
  await wait(1500);
  check('...and nothing is logged or filed for it', rows('SELECT COUNT(*) AS n FROM mail_log')[0].n === before && rows('SELECT COUNT(*) AS n FROM mail_outbox')[0].n === 0);
  r = await buyer('POST', '/api/auth/forgot', { email: mail });
  check('Lupa password is refused as not available (the pages keep their customer-service answer)', r.status === 503 && r.data.error === 'mail_unavailable', r.raw);
  r = await buyer('POST', '/api/me/email', { email: `baru.${stamp}@example.com`, password: 'rahasia-mati-1' });
  check('Ganti Email is refused as not available', r.status === 503 && r.data.error === 'mail_unavailable', r.raw);
  check('...and no link was made', rows('SELECT COUNT(*) AS n FROM auth_tokens')[0].n === 0);
  r = await admin('GET', '/api/admin/mail');
  check('the admin page is told email is off', r.status === 200 && r.data.mode === 'off' && !r.data.outbox, r.raw);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

console.log('Order placed');
const buyer = browser();
const buyerMail = `gita.surat.${stamp}@example.com`;
await buyer('POST', '/api/auth/signup', { name: 'Gita Permata', email: buyerMail, password: 'rahasia-gita-1' });
let r = await buyer('GET', '/api/me');
check('the pages are told email is on', r.data.mail === true, r.raw);
let o = await order(buyer, 'kuning', { resume: true });
let placed = await until(() => outbox(`order_placed:${o.id}`).length ? outbox(`order_placed:${o.id}`) : null);
check('the buyer gets "waiting for payment" at the account email', placed && placed.length === 1 && placed[0].to_addr === buyerMail, JSON.stringify(placed));
const pb = placed ? placed[0].body : '';
check('...with the payment link, the deadline, the total and the items', pb.includes(`/pembayaran/?id=${o.id}`) && /Bayar sebelum: \d+ \w+ \d{4}, \d\d\.\d\d WIB/.test(pb) && pb.includes(`Rp${o.totals.total.toLocaleString('de-DE')}`) && /1x .*Kuning/i.test(pb), pb);
check('...and the shop\'s name, in plain text', pb.includes('Nexura Gear') && !/<[a-z]/i.test(pb));
check('...and not the delivery address or phone', !pb.includes(addr.street) && !pb.includes(addr.phone));
const again = await order(buyer, 'kuning', { resume: true });
await wait(1500);
check('the same purchase asked for again: the same order, and no second email', again.id === o.id && outbox(`order_placed:${o.id}`).length === 1);

const guest = browser();
const guestMail = `tamu.surat.${stamp}@example.com`;
const og = await order(guest, 'hijau', { email: guestMail });
placed = await until(() => outbox(`order_placed:${og.id}`)[0]);
check('a guest gets it at the email given at checkout', placed && placed.to_addr === guestMail, JSON.stringify(placed));

console.log('Payment received, and the team');
await mock('/__pay', { merchantOrderId: o.id, callback: true });
const paid = await until(() => outbox(`order_paid:${o.id}`)[0]);
check('paid (the gateway\'s report): "payment received" to the buyer', paid && paid.to_addr === buyerMail && paid.body.includes(o.id), JSON.stringify(paid));
const alert = await until(() => outbox(`team_paid:${o.id}`)[0]);
check('...and one alert to the team list', alert && alert.to_addr === TEAM.join(','), JSON.stringify(alert));
check('...with the order number, total, items and the admin link', alert && alert.subject.includes(o.id) && alert.body.includes(`Rp${o.totals.total.toLocaleString('de-DE')}`) && /1x .*Kuning/i.test(alert.body) && alert.body.includes('/admin/'), alert && alert.body);
check('...and not the buyer\'s address, phone or email', alert && !alert.body.includes(addr.street) && !alert.body.includes(addr.phone) && !alert.body.includes(buyerMail));
r = await mock('/__pay', { merchantOrderId: o.id, callback: true });
await buyer('POST', `/api/orders/${o.id}/check`, {});
await tick();
await wait(1500);
check('the same report again, Cek Status and the scheduled job: still one of each', r.callback.status === 200 && outbox(`order_paid:${o.id}`).length === 1 && outbox(`team_paid:${o.id}`).length === 1 && logFor(o.id).length === 3, JSON.stringify(logFor(o.id)));

// A payment whose report never came: settled by the scheduled job, which sends the same.
const o2 = await order(buyer, 'biru');
await mock('/__pay', { merchantOrderId: o2.id });
await tick();
check('paid, found by the scheduled job: "payment received" and the alert go out', !!(await until(() => outbox(`order_paid:${o2.id}`)[0])) && !!(await until(() => outbox(`team_paid:${o2.id}`)[0])));
await tick();
await wait(1000);
check('...once', outbox(`order_paid:${o2.id}`).length === 1 && outbox(`team_paid:${o2.id}`).length === 1);
check('unpaid orders got no "payment received"', outbox(`order_paid:${og.id}`).length === 0);

console.log('Shipped');
const courierLabel = (await buyer('GET', '/api/catalog')).data.couriers.find((c) => c.id === 'hemat').label;
r = await admin('POST', `/api/admin/orders/${o.id}/ship`, { tracking: 'JNE-RESI-0001' });
const shipped = await until(() => outbox(`order_shipped:${o.id}`)[0]);
check('Tandai dikirim: "shipped" to the buyer, with courier and tracking number', r.status === 200 && shipped && shipped.to_addr === buyerMail && shipped.body.includes('JNE-RESI-0001') && shipped.body.includes(`Kurir: ${courierLabel}`), shipped && shipped.body);
r = await admin('POST', `/api/admin/orders/${o.id}/ship`, { tracking: 'JNE-RESI-0002' });
await wait(1500);
check('marking it again is refused, and sends nothing', r.status === 409 && outbox(`order_shipped:${o.id}`).length === 1);
r = await admin('GET', '/api/admin/mail');
const entry = r.data.log.find((e) => e.order === o.id && e.kind === 'order_shipped');
check('the admin page lists it, recipient masked', r.data.mode === 'outbox' && r.data.alerts === 2 && entry && entry.to === `g***@example.com` && entry.status === 'outbox' && !JSON.stringify(r.data.log).includes(buyerMail), JSON.stringify(entry));
check('...the last 20 only, newest first', r.data.log.length <= 20 && r.data.log[0].at >= r.data.log.at(-1).at);
r = await buyer('GET', '/api/admin/mail');
check('...and nobody else can read it', r.status === 403);

console.log('A send that fails');
// The outbox refuses every message (as a real send can fail); the payment must still settle.
sql("CREATE TRIGGER outbox_down BEFORE INSERT ON mail_outbox BEGIN SELECT RAISE(ABORT, 'outbox down for the test'); END");
const o3 = await order(buyer, 'kuning');
r = await mock('/__pay', { merchantOrderId: o3.id, callback: true });
const failedLog = await until(() => { const l = logOf(`order_paid:${o3.id}`)[0]; return l && l.status !== 'sending' ? l : null; });
const view = await buyer('GET', `/api/orders/${o3.id}`);
check('the gateway\'s report is answered as usual and the order is paid', r.callback.status === 200 && view.data.order.status === 'paid', JSON.stringify(r.callback));
check('...the email is logged as failed, with the reason', failedLog && failedLog.status === 'failed' && /outbox down/.test(failedLog.error || ''), JSON.stringify(failedLog));
sql('DROP TRIGGER outbox_down');
await mock('/__pay', { merchantOrderId: o3.id, callback: true });
await tick();
await wait(1500);
check('...and is not sent again later for the same event', outbox(`order_paid:${o3.id}`).length === 0 && logOf(`order_paid:${o3.id}`).length === 1);

console.log('Lupa password');
const known = browser(); const unknown = browser();
const ghost = `belum.punya.akun.${stamp}@example.com`;
const ra = await known('POST', '/api/auth/forgot', { email: buyerMail });
const rb = await unknown('POST', '/api/auth/forgot', { email: ghost });
const shape = (x) => JSON.stringify({ s: x.status, b: x.raw, c: x.cookies.map((c) => c.replace(/=[^;]*/, '=')) });
check('a known and an unknown email get exactly the same answer', ra.status === 200 && shape(ra) === shape(rb), `${shape(ra)} vs ${shape(rb)}`);
const resetMail = await until(() => outboxTo(buyerMail).find((m) => m.event.startsWith('reset:')));
check('the known one gets a link', !!resetMail && !!linkIn(resetMail.body, 'reset') && /30 menit/.test(resetMail.body), resetMail && resetMail.body);
check('the unknown one gets nothing', outboxTo(ghost).length === 0);
const token = linkIn(resetMail.body, 'reset');
const stored = rows("SELECT token_hash FROM auth_tokens WHERE kind = 'reset'");
check('the database holds only a hash of the link', stored.some((x) => x.token_hash === sha256(token)) && !stored.some((x) => x.token_hash === token) && !sqlRun('SELECT * FROM auth_tokens', true).includes(token));
check('mail_log keeps no body or link', !sqlRun('SELECT * FROM mail_log', true).includes(token));

const elsewhere = browser(); // signed in on another device before the reset
await elsewhere('POST', '/api/auth/login', { email: buyerMail, password: 'rahasia-gita-1' });
check('(another device is signed in)', (await elsewhere('GET', '/api/me')).data.user?.email === buyerMail);
const resetter = browser();
r = await resetter('POST', '/api/auth/reset', { token, password: 'pendek' });
check('a too-short new password is refused, and the link still works after', r.status === 400 && r.data.field === 'password');
r = await resetter('POST', '/api/auth/reset', { token, password: 'sandi-baru-gita-2' });
check('the link sets a new password and signs this browser in', r.status === 200 && r.data.user.email === buyerMail && (await resetter('GET', '/api/me')).data.user?.email === buyerMail, r.raw);
check('every other session is signed out', (await elsewhere('GET', '/api/me')).data.user === null && (await buyer('GET', '/api/me')).data.user === null);
check('the old password no longer works, the new one does', (await browser()('POST', '/api/auth/login', { email: buyerMail, password: 'rahasia-gita-1' })).status === 401
  && (await buyer('POST', '/api/auth/login', { email: buyerMail, password: 'sandi-baru-gita-2' })).status === 200);
r = await browser()('POST', '/api/auth/reset', { token, password: 'sandi-lagi-gita-3' });
check('the link is useless once used', r.status === 400 && r.data.error === 'invalid_link', r.raw);

await browser()('POST', '/api/auth/forgot', { email: buyerMail });
const second = await until(() => outboxTo(buyerMail).filter((m) => m.event.startsWith('reset:')).at(-1));
const token2 = linkIn(second.body, 'reset');
sql(`UPDATE auth_tokens SET expires_at = ${Date.now() - 1000} WHERE token_hash = '${sha256(token2)}'`);
r = await browser()('POST', '/api/auth/reset', { token: token2, password: 'sandi-lagi-gita-3' });
check('a link past its 30 minutes is useless', token2 !== token && r.status === 400 && r.data.error === 'invalid_link', r.raw);
const row = rows(`SELECT created_at, expires_at FROM auth_tokens WHERE token_hash = '${sha256(token)}'`)[0];
check('...and a link is made to last 30 minutes', row.expires_at - row.created_at === 30 * 60 * 1000);
r = await browser()('POST', '/api/auth/reset', { token: 'a'.repeat(64), password: 'sandi-lagi-gita-3' });
check('a made-up link is useless', r.status === 400);

sql('DELETE FROM rate_events');
const counts = async (mailAddr) => { const out = []; for (let i = 0; i < 4; i += 1) out.push((await browser()('POST', '/api/auth/forgot', { email: mailAddr })).status); return out.join(','); };
const knownLimits = await counts(buyerMail);
const unknownLimits = await counts(`orang.lain.${stamp}@example.com`);
check('three requests an hour per email, then refused: the same for an account and for none', knownLimits === '200,200,200,429' && unknownLimits === knownLimits, `${knownLimits} / ${unknownLimits}`);
sql('DELETE FROM rate_events');
const perIp = [];
for (let i = 0; i < 11; i += 1) perIp.push((await browser()('POST', '/api/auth/forgot', { email: `acak.${i}.${stamp}@example.com` })).status);
check('ten requests an hour from one address, whatever the emails', perIp.slice(0, 10).every((s) => s === 200) && perIp[10] === 429, perIp.join(','));
sql('DELETE FROM rate_events');

console.log('Ganti Email');
const owner = browser();
const ownerMail = `nina.${stamp}@example.com`;
const takenMail = `sudah.dipakai.${stamp}@example.com`;
await owner('POST', '/api/auth/signup', { name: 'Nina Lestari', email: ownerMail, password: 'rahasia-nina-1' });
await browser()('POST', '/api/auth/signup', { name: 'Orang Lain', email: takenMail, password: 'rahasia-lain-1' });
const newMail = `nina.baru.${stamp}@example.com`;
r = await owner('POST', '/api/me/email', { email: newMail, password: 'salah-password' });
check('the wrong current password: refused, nothing sent', r.status === 401 && r.data.error === 'wrong_password' && outboxTo(newMail).length === 0, r.raw);
r = await owner('POST', '/api/me/email', { email: takenMail, password: 'rahasia-nina-1' });
await wait(1000);
check('an address another account has: refused, nothing sent to it', r.status === 409 && r.data.error === 'email_exists' && outboxTo(takenMail).length === 0, r.raw);
r = await owner('POST', '/api/me/email', { email: newMail.toUpperCase(), password: 'rahasia-nina-1' });
check('the right password: accepted', r.status === 200, r.raw);
const confirmMail = await until(() => outboxTo(newMail).find((m) => m.event.startsWith('email:')));
check('a confirmation link goes to the NEW address', !!confirmMail && !!linkIn(confirmMail.body, 'email'), JSON.stringify(confirmMail));
check('...and the account still has the old email until it is opened', (await owner('GET', '/api/me')).data.user.email === ownerMail);
const ctoken = linkIn(confirmMail.body, 'email');
r = await browser()('POST', '/api/auth/confirm-email', { token: ctoken });
check('opening the link (any browser) changes it', r.status === 200 && r.data.email === newMail && (await owner('GET', '/api/me')).data.user.email === newMail, r.raw);
const notice = await until(() => outboxTo(ownerMail).find((m) => m.event.startsWith('email_changed:')));
check('the OLD address is told, without the full new one', !!notice && !notice.body.includes(newMail) && notice.body.includes('n***@example.com'), notice && notice.body);
check('sign-in works with the new email and not the old', (await browser()('POST', '/api/auth/login', { email: newMail, password: 'rahasia-nina-1' })).status === 200
  && (await browser()('POST', '/api/auth/login', { email: ownerMail, password: 'rahasia-nina-1' })).status === 401);
r = await browser()('POST', '/api/auth/confirm-email', { token: ctoken });
check('the link works once', r.status === 400);
// Taken between asking and confirming: refused at the link.
const late = `nina.lagi.${stamp}@example.com`;
await owner('POST', '/api/me/email', { email: late, password: 'rahasia-nina-1' });
const lateMail = await until(() => outboxTo(late)[0]);
await browser()('POST', '/api/auth/signup', { name: 'Penyerobot', email: late, password: 'rahasia-serobot-1' });
r = await browser()('POST', '/api/auth/confirm-email', { token: linkIn(lateMail.body, 'email') });
check('an address someone signed up with meanwhile: refused at the link, the account keeps its email', r.status === 409 && (await owner('GET', '/api/me')).data.user.email === newMail, r.raw);
const exp = `nina.kedaluwarsa.${stamp}@example.com`;
await owner('POST', '/api/me/email', { email: exp, password: 'rahasia-nina-1' });
const expMail = await until(() => outboxTo(exp)[0]);
sql(`UPDATE auth_tokens SET expires_at = ${Date.now() - 1000} WHERE token_hash = '${sha256(linkIn(expMail.body, 'email'))}'`);
r = await browser()('POST', '/api/auth/confirm-email', { token: linkIn(expMail.body, 'email') });
check('a confirmation link past its 30 minutes is useless', r.status === 400 && (await owner('GET', '/api/me')).data.user.email === newMail);
r = await browser()('POST', '/api/auth/reset', { token: linkIn(expMail.body, 'email'), password: 'apa-saja-123' });
check('a change-of-email link cannot be used as a reset link', r.status === 400);
r = await browser()('POST', '/api/me/email', { email: `x.${stamp}@example.com`, password: 'apa-saja' });
check('signed out: no change of email', r.status === 401);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
