// The real sending path (mail.mode 'send'), with a stand-in for Cloudflare's EMAIL binding: the
// Worker's own code run directly against an in-memory SQLite database (as round-trips.test.mjs).
// Nothing here can reach a real mailbox: the binding is a plain object that records calls.
//   node --no-warnings test/mail-send.test.mjs        (needs src/generated.js: any build)
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import * as mail from '../src/mail.js';

let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };

// The part of D1's interface the Worker uses (with RETURNING, which the links use).
const sqlite = new DatabaseSync(':memory:');
const reads = (q) => /^\s*(SELECT|WITH)\b/i.test(q) || /\bRETURNING\b/i.test(q);
function statement(q, params = []) {
  const exec = () => {
    const st = sqlite.prepare(q);
    if (reads(q)) return { results: st.all(...params).map((r) => ({ ...r })), meta: { changes: 0 } };
    return { results: [], meta: { changes: Number(st.run(...params).changes) } };
  };
  return { exec, bind: (...p) => statement(q, p), first: async () => exec().results[0] ?? null, all: async () => exec(), run: async () => exec() };
}
const db = {
  prepare: (q) => statement(q),
  async batch(list) {
    sqlite.exec('BEGIN');
    try { const out = list.map((s) => s.exec()); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  },
};

// The stand-in binding: records what it was given; `failWith` makes the next sends throw the
// way Email Service does (an Error with a code).
const binding = {
  sent: [], failWith: null,
  async send(message) {
    if (this.failWith) throw Object.assign(new Error('Rate limit exceeded'), { code: this.failWith });
    this.sent.push(message);
    return { messageId: `test-${this.sent.length}` };
  },
};
const production = { DB: db, ENVIRONMENT: 'production', EMAIL: binding, SITE_URL: 'https://nexuragear.com', ORDER_ALERT_TO: 'tim@example.com, gudang@example.com' };

function browser(env) {
  const jar = new Map();
  return async (method, path, body) => {
    const res = await worker.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body ? JSON.stringify(body) : undefined,
    }), env);
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const i = pair.indexOf('='); if (pair.slice(i + 1) === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    return { status: res.status, data: await res.json() };
  };
}
const one = (q, ...p) => sqlite.prepare(q).get(...p);

console.log('Which way mail goes');
check('production with the binding: sent', mail.mode(production) === 'send');
check('production without it: off', mail.mode({ ENVIRONMENT: 'production' }) === 'off');
check('staging with a binding but no outbox setting: off, the binding is never used', mail.mode({ ENVIRONMENT: 'staging', EMAIL: binding }) === 'off');
check('staging with the outbox: the outbox, even with a binding', mail.mode({ ENVIRONMENT: 'staging', EMAIL: binding, MAIL_OUTBOX: 'yes' }) === 'outbox');
check('the team list: trimmed, lower-cased, junk dropped', JSON.stringify(mail.alertList({ ORDER_ALERT_TO: ' Tim@Example.com,, bukan-email ,gudang@example.com ' })) === '["tim@example.com","gudang@example.com"]');
check('addresses are masked for the admin page', mail.mask('budi.santoso@gmail.com') === 'b***@gmail.com');

const shop = browser(production);
await shop('POST', '/api/auth/signup', { name: 'Ani Wijaya', email: 'ani@example.com', password: 'rahasia-ani-1' });

console.log('Lupa password through the binding');
let r = await shop('POST', '/api/auth/forgot', { email: 'ani@example.com' });
const m = binding.sent[0];
check('one message handed to the binding', r.status === 200 && binding.sent.length === 1, JSON.stringify(binding.sent));
check('...from Nexura Gear <noreply@nexuragear.com>, replies to support@', m && m.from.email === 'noreply@nexuragear.com' && m.from.name === 'Nexura Gear' && m.replyTo === 'support@nexuragear.com', JSON.stringify(m && { from: m.from, replyTo: m.replyTo }));
check('...to the account, plain text, with a link on the shop\'s domain', m && m.to === 'ani@example.com' && typeof m.text === 'string' && /https:\/\/nexuragear\.com\/masuk\/#reset=[0-9a-f]{64}/.test(m.text) && m.subject.length > 0 && m.html === undefined, m && m.text);
check('...logged as sent', one("SELECT status FROM mail_log WHERE kind = 'password_reset'").status === 'sent');
r = await shop('POST', '/api/auth/forgot', { email: 'tidak.ada@example.com' });
check('an unknown email: the same answer, nothing handed over', r.status === 200 && binding.sent.length === 1);

console.log('When the binding fails');
binding.failWith = 'E_RATE_LIMIT_EXCEEDED';
r = await shop('POST', '/api/auth/forgot', { email: 'ani@example.com' });
const log = sqlite.prepare("SELECT status, error FROM mail_log WHERE kind = 'password_reset' ORDER BY id DESC").get();
check('the request is answered the same', r.status === 200 && r.data.ok === true, JSON.stringify(r));
check('...and the failure is logged with its code', log.status === 'failed' && log.error.startsWith('E_RATE_LIMIT_EXCEEDED'), JSON.stringify(log));

// An order paid elsewhere (the gateway needs the Workers runtime), shipped from the admin page.
sqlite.exec("UPDATE users SET is_admin = 1 WHERE email = 'ani@example.com'");
const uid = one("SELECT id FROM users WHERE email = 'ani@example.com'").id;
const addOrder = (id) => {
  sqlite.prepare(`INSERT INTO orders (id, holder, status, goods, shipping, insurance, discount, total, courier_id, pay_method, buyer_email, addr_name, addr_phone, addr_street, addr_city, addr_postal, created_at, expires_at, paid_at)
    VALUES (?, ?, 'paid', 150000, 8000, 0, 0, 158000, 'hemat', 'qris', 'lama@example.com', 'Ani', '081234567890', 'Jl. Kemang Raya No. 12', 'Jakarta', '12730', ?, ?, ?)`).run(id, `u:${uid}`, Date.now(), Date.now() + 1, Date.now());
  sqlite.prepare("INSERT INTO order_items (order_id, line, product_id, variant_id, name, variant, qty, unit_price) VALUES (?, 0, 'iceglow', 'ungu', 'Iceglow | Fan Cooler', 'Ungu', 1, 150000)").run(id);
};
addOrder('NXR-261215-AAAAAA');
r = await shop('POST', '/api/admin/orders/NXR-261215-AAAAAA/ship', { tracking: 'JNE000111222' });
check('a failing send does not stop an order being marked shipped', r.status === 200 && one("SELECT status FROM orders WHERE id = 'NXR-261215-AAAAAA'").status === 'shipped');
check('...and is logged as failed', one("SELECT status FROM mail_log WHERE event = 'order_shipped:NXR-261215-AAAAAA'").status === 'failed');
binding.failWith = null;

addOrder('NXR-261215-BBBBBB');
const before = binding.sent.length;
r = await shop('POST', '/api/admin/orders/NXR-261215-BBBBBB/ship', { tracking: 'JNE000333444' });
const shipped = binding.sent[before];
check('shipped: sent to the account\'s CURRENT email (not the one stored with the order), with the tracking number', r.status === 200 && shipped && shipped.to === 'ani@example.com' && shipped.text.includes('JNE000333444') && shipped.text.includes('Hemat'), JSON.stringify(shipped));
check('...without the delivery address', shipped && !shipped.text.includes('Kemang'));

console.log('The team alert');
const n0 = binding.sent.length;
await mail.teamAlert(production, 'https://nexuragear.com', 'NXR-261215-BBBBBB');
await mail.teamAlert(production, 'https://nexuragear.com', 'NXR-261215-BBBBBB');
const alert = binding.sent[n0];
check('one message to both addresses, once however often it is asked for', binding.sent.length === n0 + 1 && JSON.stringify(alert.to) === '["tim@example.com","gudang@example.com"]', JSON.stringify(binding.sent.slice(n0).map((x) => x.to)));
check('...with the admin link on the shop\'s domain', alert.text.includes('https://nexuragear.com/admin/'));
check('no team list: no alert', await mail.teamAlert({ ...production, ORDER_ALERT_TO: '' }, 'x', 'NXR-261215-AAAAAA') === 'off');

console.log('Staging never uses the binding');
const staging = browser({ DB: db, ENVIRONMENT: 'staging', EMAIL: binding });
const n1 = binding.sent.length;
r = await staging('POST', '/api/auth/forgot', { email: 'ani@example.com' });
check('without the outbox setting: Lupa password is "not available", nothing handed over', r.status === 503 && binding.sent.length === n1);
const outboxed = browser({ DB: db, ENVIRONMENT: 'staging', EMAIL: binding, MAIL_OUTBOX: 'yes' });
sqlite.exec('DELETE FROM rate_events');
r = await outboxed('POST', '/api/auth/forgot', { email: 'ani@example.com' });
check('with it: into the outbox, still nothing handed to the binding', r.status === 200 && binding.sent.length === n1 && one('SELECT COUNT(*) AS n FROM mail_outbox').n === 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
