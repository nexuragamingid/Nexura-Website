/*
 * Nexura API (Cloudflare Worker + D1).
 *
 * Rules this file keeps:
 *   - The browser never decides a price, a total, or whether an order is paid.
 *   - Every read of an order, address or sensi is filtered by who is asking.
 *   - Passwords, session tokens and sensi codes are stored only as hashes.
 *   - Anything guessable (passwords, codes) sits behind an attempt limit.
 *
 * Jubelio (stock, sales orders, shipping status; src/jubelio.js and src/jubelio-sync.js) is
 * switched on by its settings alone. Without them `jubelio.configured` is false and every
 * line below that mentions it does what it did before.
 *
 * Email (order news, the team's alert, password reset, email change; src/mail.js) is the same:
 * `mailer.configured` is false without the EMAIL binding on the real shop (or MAIL_OUTBOX on
 * staging), and then nothing is sent and the pages say a reset is not available yet. Mail is
 * sent behind the answer and a failed send never fails the request or job that asked for it.
 *
 * TikTok Shop figures (the admin page's TikTok tab; src/tiktok.js) are the same again:
 * `tiktok.configured` is false without DATA_REPO_TOKEN, and then nothing is read from anywhere.
 * The website never calls TikTok: it reads totals the owner's server has already written.
 */

import { VERSION, SCHEMA, MIGRATIONS, SEED } from './generated.js';
import * as duitku from './duitku.js';
import * as jubelio from './jubelio.js';
import * as jubelioSync from './jubelio-sync.js';
import * as mailer from './mail.js';
import * as tiktok from './tiktok.js';
import * as shipment from './shipment.js';
import * as freeShipping from './free-shipping.js';
import * as karier from './karier.js';

const SESSION_COOKIE = 'nx_session';
const GUEST_COOKIE = 'nx_guest';
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000; // the most the Workers runtime allows
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MAX_BODY = 20 * 1024;
const MAX_QTY = 99;
const MAX_LINES = 30;
const MAX_ADDRESSES = 10;
const MAX_UNPAID = 3; // orders one buyer may have waiting for payment at the same time
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/* ------------------------------ database set-up ------------------------------ */

/* The Worker keeps its own database in step with the code it was built from: the tables
   (CREATE ... IF NOT EXISTS) and the catalogue (prices, couriers; stock counts are never
   overwritten). Checked once per start-up with one small read, applied only when the build's
   version differs from the one the database last recorded. */
let readyFor = null;
async function ready(db) {
  if (readyFor === VERSION) return;
  let have = null;
  try { have = (await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first())?.value; } catch { /* first run: no tables yet */ }
  if (have !== JSON.stringify(VERSION)) {
    const run = async (list) => { const steps = list.map((q) => db.prepare(q)); for (let i = 0; i < steps.length; i += 40) await db.batch(steps.slice(i, i + 40)); };
    await run(SCHEMA);
    for (const q of MIGRATIONS) {
      try { await db.prepare(q).run(); } catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
    }
    await run(SEED);
    await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('schema_version', ?)").bind(JSON.stringify(VERSION)).run();
  }
  readyFor = VERSION;
}

/* ------------------------------ small helpers ------------------------------ */

class HttpError extends Error {
  constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra; }
}
const bad = (code, extra) => new HttpError(400, code, extra);

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
const enc = new TextEncoder();
const sha256 = async (text) => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));

// Compares without stopping at the first difference, so timing says nothing about the hash.
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations }, key, 256);
  return hex(bits);
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

function cookies(request) {
  const out = {};
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function setCookie(ctx, name, value, maxAgeSeconds) {
  const secure = ctx.url.protocol === 'https:' ? '; Secure' : '';
  ctx.setCookies.push(`${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`);
}

function json(ctx, status, body) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  });
  for (const c of ctx.setCookies) headers.append('Set-Cookie', c);
  return new Response(JSON.stringify(body), { status, headers });
}

async function readBody(request) {
  if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'json_only');
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) throw new HttpError(413, 'too_large'); // turned away before it is read
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'too_large');
  let body;
  try { body = JSON.parse(text); } catch { throw bad('invalid_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid_json');
  return body;
}

/* ------------------------------ validation ------------------------------ */

const str = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
function text(v, field, min, max) {
  const s = str(v);
  if (s.length < min || s.length > max) throw bad('invalid_field', { field });
  return s;
}
function email(v) {
  const s = str(v).toLowerCase();
  if (s.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) throw bad('invalid_field', { field: 'email' });
  return s;
}
function phone(v, field = 'phone') {
  const s = str(v).replace(/[\s-]/g, '');
  if (!/^\+?\d{9,15}$/.test(s)) throw bad('invalid_field', { field });
  return s;
}
const optionalPhone = (v) => (str(v) ? phone(v) : '');
function birthDate(v) {
  const s = str(v);
  if (!s) return '';
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(t) || t > Date.now() || s < '1900-01-01') throw bad('invalid_field', { field: 'birth' });
  return s;
}
function password(v, field = 'password') {
  if (typeof v !== 'string' || v.length < 8 || v.length > 200) throw bad('invalid_field', { field });
  return v;
}
function address(v) {
  if (!v || typeof v !== 'object') throw bad('invalid_field', { field: 'address' });
  const postal = str(v.postal);
  if (!/^\d{5}$/.test(postal)) throw bad('invalid_field', { field: 'postal' });
  return {
    name: text(v.name, 'address.name', 2, 80),
    phone: phone(v.phone, 'address.phone'),
    street: text(v.street, 'address.street', 5, 200),
    city: text(v.city, 'address.city', 2, 80),
    postal,
  };
}
// An address in the address book: the same, plus what the pages keep with it. The note for the
// courier is optional; so is the map pin (the place the buyer marked, as the page showed it).
function savedAddress(v) {
  const a = address(v);
  const courierNote = text(v.courierNote ?? '', 'address.courierNote', 0, 100);
  let pin = null;
  if (v.pin != null) {
    if (typeof v.pin !== 'object' || Array.isArray(v.pin)) throw bad('invalid_field', { field: 'address.pin' });
    pin = Object.fromEntries(['title', 'sub', 'street', 'city', 'postal'].map((k) => [k, text(v.pin[k] ?? '', 'address.pin', 0, 300)]));
  }
  return { ...a, courierNote, pin };
}

/* ------------------------------ rate limits ------------------------------ */

// The count and the note of an attempt as statements, for callers that send them to the
// database together with their own (each trip to the database costs the visitor time).
const attemptsQuery = (db, bucket, windowMs) => db.prepare('SELECT COUNT(*) AS n FROM rate_events WHERE bucket = ? AND at > ?').bind(bucket, Date.now() - windowMs);
const recordQuery = (db, bucket) => db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').bind(bucket, Date.now());
async function attempts(db, bucket, windowMs) {
  const row = await attemptsQuery(db, bucket, windowMs).first();
  return row.n;
}
const record = (db, bucket) => recordQuery(db, bucket).run();
async function limit(db, bucket, max, windowMs) {
  if (await attempts(db, bucket, windowMs) >= max) throw new HttpError(429, 'too_many_attempts');
}

/* ------------------------------ who is asking ------------------------------ */

async function currentUser(ctx) {
  const token = cookies(ctx.request)[SESSION_COOKIE];
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await ctx.db.prepare(
    `SELECT u.id, u.email, u.name, u.phone, u.birth, u.created_at, u.pw_changed, u.is_admin, s.token_hash
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(await sha256(token), Date.now()).first();
  return row || null;
}
async function requireUser(ctx) {
  const user = await currentUser(ctx);
  if (!user) throw new HttpError(401, 'sign_in_required');
  return user;
}
async function requireAdmin(ctx) {
  const user = await requireUser(ctx);
  if (!user.is_admin) throw new HttpError(403, 'admins_only');
  return user;
}
const publicUser = (u) => ({ email: u.email, name: u.name, phone: u.phone, birth: u.birth || '', created: u.created_at, pwChanged: u.pw_changed || null, ...(u.is_admin ? { admin: true } : {}) });

/* Who an email is sent for, and how. From a request, mail goes out after the answer (ctx.later);
   from the scheduled job, in line. Links in it point at SITE_URL when set (the real shop's
   domain), else at the address the request came to. */
const siteOrigin = (env, fallback) => String(env.SITE_URL || fallback || 'https://nexuragear.com').replace(/\/+$/, '');
const requestMailer = (ctx) => ({ env: ctx.env, origin: siteOrigin(ctx.env, ctx.url.origin), run(work) { ctx.later.push(work); } });
const jobMailer = (env) => ({ env, origin: siteOrigin(env), async run(work) { try { await work(); } catch (e) { console.error(`mail: ${e && e.name}`); } } });

const guestId = (ctx) => {
  const id = cookies(ctx.request)[GUEST_COOKIE];
  return id && /^[0-9a-f]{32}$/.test(id) ? id : null;
};
// 'u:<id>' when signed in, else this browser's guest id (made on first need).
async function holderOf(ctx, { create = false } = {}) {
  const user = await currentUser(ctx);
  if (user) return `u:${user.id}`;
  let id = guestId(ctx);
  if (!id && create) { id = randomHex(16); setCookie(ctx, GUEST_COOKIE, id, 365 * 24 * 3600); }
  return id ? `g:${id}` : null;
}

/* Signing a browser in, in two parts so the caller can send the statements in one trip to the
   database with its own: `statements` (the session, and what this browser did as a guest moving
   into the account), then `begin()` once they have run, which hands the browser its cookies.
   Nothing is set on the browser if the statements fail. */
async function newSession(ctx, userId) {
  const token = randomHex(32);
  const now = Date.now();
  const guest = guestId(ctx);
  return {
    statements: [
      ctx.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind(await sha256(token), userId, now, now + SESSION_DAYS * DAY),
      // What this browser did as a guest (orders, opened sensi) moves into the account.
      ...(guest ? [
        ctx.db.prepare('UPDATE orders SET holder = ? WHERE holder = ?').bind(`u:${userId}`, `g:${guest}`),
        ctx.db.prepare('UPDATE sensi_codes SET holder = ? WHERE holder = ?').bind(`u:${userId}`, `g:${guest}`),
      ] : []),
    ],
    begin() {
      setCookie(ctx, SESSION_COOKIE, token, SESSION_DAYS * 24 * 3600);
      if (guest) setCookie(ctx, GUEST_COOKIE, '', 0);
    },
  };
}
async function startSession(ctx, userId) {
  const session = await newSession(ctx, userId);
  await ctx.db.batch(session.statements);
  session.begin();
}

/* ------------------------------ accounts ------------------------------ */

async function signUp(ctx) {
  const body = await readBody(ctx.request);
  const data = { name: text(body.name, 'name', 2, 80), email: email(body.email), phone: optionalPhone(body.phone), password: password(body.password) };
  await limit(ctx.db, `signup:${ctx.ip}`, 10, HOUR);
  const salt = randomHex(16);
  const id = randomHex(16);
  const session = await newSession(ctx, id);
  // One trip, one transaction: the attempt is noted, the account made and the browser signed in.
  try {
    await ctx.db.batch([
      recordQuery(ctx.db, `signup:${ctx.ip}`),
      ctx.db.prepare('INSERT INTO users (id, email, name, phone, pw_hash, pw_salt, pw_iter, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, data.email, data.name, data.phone, await hashPassword(data.password, salt, PBKDF2_ITERATIONS), salt, PBKDF2_ITERATIONS, Date.now()),
      ...session.statements,
    ]);
  } catch (e) {
    if (!String(e.message).includes('UNIQUE')) throw e;
    // The email is taken, so nothing above was saved; the attempt still counts towards the limit.
    await record(ctx.db, `signup:${ctx.ip}`);
    throw new HttpError(409, 'email_exists');
  }
  session.begin();
  return json(ctx, 201, { user: publicUser({ ...data, created_at: Date.now() }) });
}

// The same work is done for an unknown email as for a wrong password, so the two can't be told apart.
const DUMMY_SALT = '00000000000000000000000000000000';
async function signIn(ctx) {
  const body = await readBody(ctx.request);
  const mail = email(body.email);
  const pw = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
  // One trip: both attempt counts and the account. Past a limit the answer is the same whether
  // or not there is such an account. Wrong guesses are counted per email AND address together,
  // so someone hammering an account from elsewhere cannot lock its owner out of it.
  const guesses = `login:${mail}|${ctx.ip}`;
  const [byMail, byIp, found] = await ctx.db.batch([
    attemptsQuery(ctx.db, guesses, 15 * MIN),
    attemptsQuery(ctx.db, `login:ip:${ctx.ip}`, 15 * MIN),
    ctx.db.prepare('SELECT * FROM users WHERE email = ?').bind(mail),
  ]);
  if (byMail.results[0].n >= 5 || byIp.results[0].n >= 30) throw new HttpError(429, 'too_many_attempts');
  const user = found.results[0] || null;
  const hash = await hashPassword(pw, user ? user.pw_salt : DUMMY_SALT, user ? user.pw_iter : PBKDF2_ITERATIONS);
  if (!user || !safeEqual(hash, user.pw_hash)) {
    await ctx.db.batch([
      ctx.db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').bind(guesses, Date.now()),
      ctx.db.prepare('INSERT INTO rate_events (bucket, at) VALUES (?, ?)').bind(`login:ip:${ctx.ip}`, Date.now()),
    ]);
    throw new HttpError(401, 'wrong_email_or_password');
  }
  await startSession(ctx, user.id);
  return json(ctx, 200, { user: publicUser(user) });
}

async function signOut(ctx) {
  const token = cookies(ctx.request)[SESSION_COOKIE];
  if (token) await ctx.db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  setCookie(ctx, SESSION_COOKIE, '', 0);
  return json(ctx, 200, { ok: true });
}

async function updateMe(ctx) {
  const user = await requireUser(ctx);
  const body = await readBody(ctx.request);
  const name = body.name === undefined ? user.name : text(body.name, 'name', 2, 80);
  const tel = body.phone === undefined ? user.phone : optionalPhone(body.phone);
  const born = body.birth === undefined ? user.birth : birthDate(body.birth);
  await ctx.db.prepare('UPDATE users SET name = ?, phone = ?, birth = ? WHERE id = ?').bind(name, tel, born, user.id).run();
  return json(ctx, 200, { user: publicUser({ ...user, name, phone: tel, birth: born }) });
}

async function changePassword(ctx) {
  const user = await requireUser(ctx);
  const body = await readBody(ctx.request);
  const next = password(body.next, 'next');
  await limit(ctx.db, `pw:${user.id}`, 5, 15 * MIN);
  const row = await ctx.db.prepare('SELECT pw_hash, pw_salt, pw_iter FROM users WHERE id = ?').bind(user.id).first();
  const current = typeof body.current === 'string' ? body.current.slice(0, 200) : '';
  if (!safeEqual(await hashPassword(current, row.pw_salt, row.pw_iter), row.pw_hash)) {
    await record(ctx.db, `pw:${user.id}`);
    throw new HttpError(401, 'wrong_password');
  }
  const salt = randomHex(16);
  const now = Date.now();
  await ctx.db.batch([
    ctx.db.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iter = ?, pw_changed = ? WHERE id = ?')
      .bind(await hashPassword(next, salt, PBKDF2_ITERATIONS), salt, PBKDF2_ITERATIONS, now, user.id),
    // every other device is signed out
    ctx.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').bind(user.id, user.token_hash),
  ]);
  return json(ctx, 200, { ok: true, pwChanged: now });
}

/* ------------------------------ links by email: reset, change of email ------------------------------ */

const LINK_MINUTES = 30;

/* Lupa password. The answer is the same whether or not the address has an account: the
   look-up, the link and the email all happen after the answer has gone (ctx.later), and the
   limits count every address alike. Off (503) while email cannot be sent: the pages then say
   a reset is not available yet. */
async function forgotPassword(ctx) {
  const body = await readBody(ctx.request);
  const addr = email(body.email);
  if (!mailer.configured(ctx.env)) throw new HttpError(503, 'mail_unavailable');
  const [byMail, byIp] = await ctx.db.batch([attemptsQuery(ctx.db, `forgot:${addr}`, HOUR), attemptsQuery(ctx.db, `forgot:ip:${ctx.ip}`, HOUR)]);
  if (byMail.results[0].n >= 3 || byIp.results[0].n >= 10) throw new HttpError(429, 'too_many_attempts');
  await ctx.db.batch([recordQuery(ctx.db, `forgot:${addr}`), recordQuery(ctx.db, `forgot:ip:${ctx.ip}`)]);
  const m = requestMailer(ctx);
  m.run(() => sendResetLink(m, addr));
  return json(ctx, 200, { ok: true });
}
async function newLink(db, kind, userId, newEmail = null) {
  const token = randomHex(32);
  const hash = await sha256(token);
  const now = Date.now();
  await db.prepare('INSERT INTO auth_tokens (token_hash, kind, user_id, new_email, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(hash, kind, userId, newEmail, now, now + LINK_MINUTES * MIN).run();
  return { token, event: `${kind}:${hash.slice(0, 24)}` };
}
async function sendResetLink(m, addr) {
  const user = await m.env.DB.prepare('SELECT id, email FROM users WHERE email = ?').bind(addr).first();
  if (!user) return;
  const link = await newLink(m.env.DB, 'reset', user.id);
  await mailer.passwordReset(m.env, { event: link.event, to: user.email, link: `${m.origin}/masuk/#reset=${link.token}` });
}

/* Takes a link's token: unused, not expired, of this kind, and only once (one statement marks
   it used, so two clicks at the same moment cannot both pass). Wrong tokens count towards a
   limit per address. */
async function takeLink(ctx, kind, token) {
  await limit(ctx.db, `link:ip:${ctx.ip}`, 20, 15 * MIN);
  const hash = typeof token === 'string' && /^[0-9a-f]{64}$/.test(token) ? await sha256(token) : null;
  const now = Date.now();
  const row = hash && await ctx.db.prepare('UPDATE auth_tokens SET used_at = ?1 WHERE token_hash = ?2 AND kind = ?3 AND used_at IS NULL AND expires_at > ?1 RETURNING user_id, new_email')
    .bind(now, hash, kind).first();
  if (!row) {
    await record(ctx.db, `link:ip:${ctx.ip}`);
    throw new HttpError(400, 'invalid_link');
  }
  return { ...row, hash };
}

/* The page behind the reset link: a new password (the same rules as sign-up). Every session of
   the account ends, every other reset link dies, and this browser is signed in. */
async function resetPassword(ctx) {
  const body = await readBody(ctx.request);
  const next = password(body.password); // checked first, so a too-short password does not use up the link
  const link = await takeLink(ctx, 'reset', body.token);
  const salt = randomHex(16);
  const now = Date.now();
  const session = await newSession(ctx, link.user_id);
  await ctx.db.batch([
    ctx.db.prepare('UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iter = ?, pw_changed = ? WHERE id = ?')
      .bind(await hashPassword(next, salt, PBKDF2_ITERATIONS), salt, PBKDF2_ITERATIONS, now, link.user_id),
    ctx.db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(link.user_id),
    ctx.db.prepare("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = 'reset' AND used_at IS NULL").bind(now, link.user_id),
    ...session.statements,
  ]);
  session.begin();
  const user = await ctx.db.prepare('SELECT * FROM users WHERE id = ?').bind(link.user_id).first();
  return json(ctx, 200, { user: publicUser(user) });
}

/* Ganti Email: the new address and the current password. Nothing changes yet: a link goes to
   the new address, and the change happens when it is opened. An address that already has an
   account is refused (sign-up says as much already), and only after the password is right. */
async function requestEmailChange(ctx) {
  const user = await requireUser(ctx);
  const body = await readBody(ctx.request);
  const next = email(body.email);
  if (!mailer.configured(ctx.env)) throw new HttpError(503, 'mail_unavailable');
  await limit(ctx.db, `pw:${user.id}`, 5, 15 * MIN);
  await limit(ctx.db, `mailchange:${user.id}`, 5, HOUR);
  const row = await ctx.db.prepare('SELECT pw_hash, pw_salt, pw_iter FROM users WHERE id = ?').bind(user.id).first();
  const current = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
  if (!safeEqual(await hashPassword(current, row.pw_salt, row.pw_iter), row.pw_hash)) {
    await record(ctx.db, `pw:${user.id}`);
    throw new HttpError(401, 'wrong_password');
  }
  if (next === user.email) throw bad('same_email');
  await record(ctx.db, `mailchange:${user.id}`);
  if (await ctx.db.prepare('SELECT 1 AS x FROM users WHERE email = ?').bind(next).first()) throw new HttpError(409, 'email_exists');
  const link = await newLink(ctx.db, 'email', user.id, next);
  const m = requestMailer(ctx);
  m.run(() => mailer.emailConfirm(m.env, { event: link.event, to: next, link: `${m.origin}/masuk/#email=${link.token}` }));
  return json(ctx, 200, { ok: true });
}

/* The link in that email: the account's sign-in address becomes the new one, and the old
   address is told. Works from any browser, signed in or not. */
async function confirmEmailChange(ctx) {
  const body = await readBody(ctx.request);
  const link = await takeLink(ctx, 'email', body.token);
  const before = await ctx.db.prepare('SELECT email FROM users WHERE id = ?').bind(link.user_id).first();
  if (!before) throw new HttpError(400, 'invalid_link');
  try {
    await ctx.db.batch([
      ctx.db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(link.new_email, link.user_id),
      ctx.db.prepare("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = 'email' AND used_at IS NULL").bind(Date.now(), link.user_id),
    ]);
  } catch (e) {
    if (!String(e.message).includes('UNIQUE')) throw e;
    throw new HttpError(409, 'email_exists'); // someone signed up with it in the meantime
  }
  const m = requestMailer(ctx);
  m.run(() => mailer.emailChanged(m.env, { event: `email_changed:${link.hash.slice(0, 24)}`, to: before.email, newEmail: link.new_email }));
  return json(ctx, 200, { ok: true, email: link.new_email });
}

async function getAddresses(ctx) {
  const user = await requireUser(ctx);
  const { results } = await ctx.db.prepare('SELECT id, name, phone, street, city, postal, courier_note, pin FROM addresses WHERE user_id = ? ORDER BY position').bind(user.id).all();
  return json(ctx, 200, {
    addresses: results.map((r) => ({
      id: r.id, name: r.name, phone: r.phone, street: r.street, city: r.city, postal: r.postal,
      courierNote: r.courier_note, ...(r.pin ? { pin: JSON.parse(r.pin) } : {}),
    })),
  });
}
async function putAddresses(ctx) {
  const user = await requireUser(ctx);
  const body = await readBody(ctx.request);
  if (!Array.isArray(body.addresses) || body.addresses.length > MAX_ADDRESSES) throw bad('invalid_field', { field: 'addresses' });
  const list = body.addresses.map(savedAddress);
  // One transaction: the book is replaced whole, or (on any failure) left as it was.
  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM addresses WHERE user_id = ?').bind(user.id),
    ...list.map((a, i) => ctx.db.prepare('INSERT INTO addresses (id, user_id, position, name, phone, street, city, postal, courier_note, pin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(randomHex(8), user.id, i, a.name, a.phone, a.street, a.city, a.postal, a.courierNote, a.pin ? JSON.stringify(a.pin) : null)),
  ]);
  return getAddresses(ctx);
}

/* ------------------------------ catalogue and orders ------------------------------ */

async function loadShop(db) {
  const [products, variants, stock, couriers, promos, settings] = await db.batch([
    db.prepare('SELECT * FROM products'),
    db.prepare('SELECT * FROM variants'),
    db.prepare('SELECT * FROM stock'),
    db.prepare('SELECT * FROM couriers ORDER BY position'),
    db.prepare('SELECT * FROM promos'),
    db.prepare('SELECT * FROM settings'),
  ]);
  const cfg = Object.fromEntries(settings.results.map((r) => [r.key, JSON.parse(r.value)]));
  const left = new Map(stock.results.map((r) => [`${r.product_id}/${r.variant_id}`, r.qty]));
  return { products: products.results, variants: variants.results, left, couriers: couriers.results, promos: promos.results, cfg };
}
/* With Jubelio on, website rows that are the same Jubelio item (one SKU) share one stock
   figure: whatever takes or returns units of one does the same to the others, in the same
   transaction, so they always show the same number and the stock CHECK guards them together.
   Without Jubelio, or for a row with no SKU, a row's "pool" is the row itself. */
const poolRows = (env, line) => jubelio.stockRows(env, line.product_id, line.variant_id);
// Units per stock row for a list of order lines: Map('product/variant' -> [product, variant, qty]).
function unitsPerRow(env, lines) {
  const out = new Map();
  for (const l of lines) {
    for (const [p, v] of poolRows(env, l)) {
      const key = `${p}/${v}`;
      out.set(key, [p, v, (out.get(key)?.[2] || 0) + l.qty]);
    }
  }
  return out;
}
const LOW_STOCK = 3;
const RELEASE_GRACE = 5 * MIN;
// What the pages are told: enough to show a badge, not the exact count.
const stockState = (qty = 0) => (qty <= 0 ? 'out' : qty <= LOW_STOCK ? 'low' : 'in');

/* An unpaid order past its window gives its units back and is marked expired. The stock
   update and the status change are one transaction, and both look at the order still being
   'pending', so running this twice (or at the same moment) returns the units once. */
async function releaseExpired(db, env) {
  // The QR stops working at expires_at, but a payment made in its last seconds can be reported
  // a little later, so the stock is held for a few minutes more before it goes back.
  const now = Date.now() - RELEASE_GRACE;
  const { results } = await db.prepare("SELECT id FROM orders WHERE status = 'pending' AND expires_at < ? LIMIT 50").bind(now).all();
  for (const { id } of results) {
    if (env && jubelio.configured(env)) {
      // The same, row by row, so that rows sharing a SKU get the units back together.
      const { results: lines } = await db.prepare('SELECT product_id, variant_id, qty FROM order_items WHERE order_id = ?').bind(id).all();
      await db.batch([
        ...[...unitsPerRow(env, lines).values()].map(([p, v, n]) => db.prepare(
          "UPDATE stock SET qty = qty + ?3 WHERE product_id = ?4 AND variant_id = ?5 AND EXISTS (SELECT 1 FROM orders o WHERE o.id = ?1 AND o.status = 'pending' AND o.expires_at < ?2)",
        ).bind(id, now, n, p, v)),
        db.prepare("UPDATE orders SET status = 'expired' WHERE id = ?1 AND status = 'pending' AND expires_at < ?2").bind(id, now),
      ]);
      continue;
    }
    await db.batch([
      db.prepare(
        `UPDATE stock SET qty = qty + (SELECT COALESCE(SUM(i.qty), 0) FROM order_items i
                                        WHERE i.order_id = ?1 AND i.product_id = stock.product_id AND COALESCE(i.variant_id, '') = stock.variant_id)
          WHERE EXISTS (SELECT 1 FROM orders o WHERE o.id = ?1 AND o.status = 'pending' AND o.expires_at < ?2)`,
      ).bind(id, now),
      db.prepare("UPDATE orders SET status = 'expired' WHERE id = ?1 AND status = 'pending' AND expires_at < ?2").bind(id, now),
    ]);
  }
}

async function catalog(ctx) {
  await releaseExpired(ctx.db, ctx.env);
  const shop = await loadShop(ctx.db);
  return json(ctx, 200, {
    products: shop.products.map((p) => ({
      id: p.id, price: p.price,
      variants: shop.variants.filter((v) => v.product_id === p.id).map((v) => ({ id: v.id, price: v.price ?? p.price, stock: stockState(shop.left.get(`${p.id}/${v.id}`)) })),
      ...(shop.variants.some((v) => v.product_id === p.id) ? {} : { stock: stockState(shop.left.get(`${p.id}/`)) }),
    })),
    couriers: shop.couriers.map((c) => ({ id: c.id, label: c.label, price: c.price, days: [c.days_min, c.days_max] })),
    insurance: shop.cfg.insurance,
    payments: shop.cfg.payments,
    qrisMinutes: shop.cfg.qrisMinutes,
    gateway: duitku.configured(ctx.env),
    ...(shipment.configured(ctx.env) ? { liveShipping: true } : {}),
    freeShipping: freeShipping.rule(ctx.env),
    ...(demoPayments(ctx) ? { demoPayments: true } : {}),
  });
}

// Prices an order from the database. The request says what and how many; nothing else.
function priceOrder(shop, body, env = {}) {
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_LINES) throw bad('invalid_field', { field: 'items' });
  const wanted = new Map(); // the same variant on two lines counts together
  const lines = body.items.map((it, i) => {
    if (!it || typeof it !== 'object') throw bad('invalid_field', { field: `items.${i}` });
    const product = shop.products.find((p) => p.id === it.id);
    if (!product) throw bad('unknown_product', { item: i });
    if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > MAX_QTY) throw bad('invalid_field', { field: `items.${i}.qty` });
    const own = shop.variants.filter((v) => v.product_id === product.id);
    let variant = null;
    if (own.length) {
      variant = own.find((v) => v.id === it.variant);
      if (!variant) throw bad('unknown_variant', { item: i });
    }
    const model = product.phone_model ? text(it.phoneModel, `items.${i}.phoneModel`, 2, 60) : null;
    const key = `${product.id}/${variant ? variant.id : ''}`;
    // Lines that share a Jubelio SKU count together against the one figure they share.
    const pool = jubelio.skuOf(env, product.id, variant ? variant.id : '') || key;
    wanted.set(pool, (wanted.get(pool) || 0) + it.qty);
    if (wanted.get(pool) > (shop.left.get(key) || 0)) throw new HttpError(409, 'out_of_stock', { item: i, id: product.id, variant: variant ? variant.id : null });
    return {
      product_id: product.id, variant_id: variant ? variant.id : null, name: product.name,
      variant: variant ? variant.label : null, phone_model: model, qty: it.qty,
      unit_price: variant && variant.price != null ? variant.price : product.price,
    };
  });
  const courier = shop.couriers.find((c) => c.id === body.courier);
  if (!courier) throw bad('unknown_courier');
  if (!shop.cfg.payments.includes(body.pay)) throw bad('unknown_payment');
  let promo = null;
  if (body.promo) {
    promo = shop.promos.find((p) => p.code === String(body.promo).trim().toUpperCase());
    if (!promo) throw bad('unknown_promo');
  }
  const goods = lines.reduce((sum, l) => sum + l.unit_price * l.qty, 0);
  const { rate, min } = shop.cfg.insurance;
  const insurance = body.insured === true ? Math.max(min, Math.ceil((goods * rate) / 100) * 100) : 0;
  const discount = promo ? Math.min(promo.off, goods) : 0;
  const shipRule = freeShipping.rule(env);
  const shipOff = freeShipping.shipOff(shipRule, freeShipping.counted(shipRule, lines, discount), courier.price);
  return {
    lines, courier, promo,
    totals: { goods, shipping: courier.price, shipOff, insurance, discount, total: goods + courier.price - shipOff + insurance - discount },
  };
}

/* ------------------------------ live shipping (Jubelio Shipment) ------------------------------ */

/* With Jubelio Shipment connected, the buyer pays what the courier charges for their address:
   the page asks /api/shipping/rates, and an order or a quote with such a service ('js-<id>') is
   priced again here from Jubelio, never from the browser. The fixed couriers of the catalogue
   are then refused, so nothing ships below cost. Without it, the fixed couriers stay. */
function gramsFor(shop, items) {
  if (!Array.isArray(items)) return 0;
  return items.slice(0, MAX_LINES).reduce((g, it) => {
    const p = it && shop.products.find((x) => x.id === it.id);
    const n = it && Number.isInteger(it.qty) && it.qty > 0 && it.qty <= MAX_QTY ? it.qty : 0;
    return g + (p ? shipment.gramsOf(p.category) * n : 0);
  }, 0);
}
async function liveRates(env, shop, addr, items) {
  const grams = gramsFor(shop, items);
  if (grams <= 0) throw bad('invalid_field', { field: 'items' });
  try {
    return await shipment.rates(env, { postal: addr.postal, city: addr.city, grams });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const code = e && e.code ? String(e.code) : 'error';
    if (code === 'area_not_found') throw new HttpError(422, 'postal_unknown');
    console.error(`shipping rates: ${code}`);
    throw new HttpError(503, 'shipping_unavailable');
  }
}
// Puts the live service the buyer picked among the shop's couriers, at Jubelio's price now.
async function withLiveCourier(ctx, shop, body) {
  if (!shipment.configured(ctx.env)) return shop;
  if (!/^js-\d{1,9}$/.test(String(body.courier || ''))) throw bad('unknown_courier');
  const addr = address(body.address);
  const live = await liveRates(ctx.env, shop, addr, body.items);
  const c = live.couriers.find((x) => x.id === body.courier);
  if (!c) throw new HttpError(409, 'shipping_changed');
  shop.couriers = [...shop.couriers, { id: c.id, label: c.label, price: c.price, days_min: c.days[0], days_max: c.days[1] }];
  return shop;
}
async function shippingRates(ctx) {
  if (!shipment.configured(ctx.env)) throw new HttpError(409, 'shipping_fixed');
  await limit(ctx.db, `ship:${ctx.ip}`, 40, 10 * MIN);
  await record(ctx.db, `ship:${ctx.ip}`);
  const body = await readBody(ctx.request);
  const a = body && body.address;
  const postal = str(a && a.postal);
  if (!/^\d{5}$/.test(postal)) throw bad('invalid_field', { field: 'postal' });
  const city = text((a && a.city) || '', 'address.city', 0, 80);
  const shop = await loadShop(ctx.db);
  const live = await liveRates(ctx.env, shop, { postal, city }, body.items);
  return json(ctx, 200, live);
}

async function quote(ctx) {
  const body = await readBody(ctx.request);
  const priced = priceOrder(await withLiveCourier(ctx, await loadShop(ctx.db), body), body, ctx.env);
  return json(ctx, 200, { totals: priced.totals, items: priced.lines.map((l) => ({ id: l.product_id, variant: l.variant_id, qty: l.qty, price: l.unit_price })) });
}

function orderId() {
  const d = new Date(Date.now() + 7 * HOUR); // WIB
  const pad = (n) => String(n).padStart(2, '0');
  const tail = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => CROCKFORD[b % 32]).join('');
  return `NXR-${String(d.getUTCFullYear()).slice(2)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${tail}`;
}

/* The buyer's own unpaid order for exactly this request, if one can still be paid: the same
   lines (product, variant, phone model, quantity, in the same order), courier, insurance choice,
   payment method, promo, note and address, with at least a minute of its window left (a QR about
   to run out is no use to go back to). Answers its id, or null. */
const REUSE_MIN_LEFT = MIN;
async function sameUnpaidOrder(db, holder, body, addr, note, now) {
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_LINES) return null;
  const { results } = await db.prepare("SELECT * FROM orders WHERE holder = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC").bind(holder, now + REUSE_MIN_LEFT).all();
  const promo = body.promo ? String(body.promo).trim().toUpperCase() : null;
  const lineKey = (id, variant, model, qty) => JSON.stringify([id, variant || null, model ? str(model) : null, qty]);
  const wanted = body.items.map((it) => (it && typeof it === 'object' ? lineKey(it.id, it.variant, it.phoneModel, it.qty) : '')).join('|');
  for (const o of results) {
    if (o.courier_id !== body.courier || o.pay_method !== body.pay || (o.promo_code || null) !== promo || (o.insurance > 0) !== (body.insured === true) || o.note !== note) continue;
    if (o.addr_name !== addr.name || o.addr_phone !== addr.phone || o.addr_street !== addr.street || o.addr_city !== addr.city || o.addr_postal !== addr.postal) continue;
    const { results: lines } = await db.prepare('SELECT product_id, variant_id, phone_model, qty FROM order_items WHERE order_id = ? ORDER BY line').bind(o.id).all();
    if (lines.map((l) => lineKey(l.product_id, l.variant_id, l.phone_model, l.qty)).join('|') === wanted) return o.id;
  }
  return null;
}

async function createOrder(ctx) {
  // The real shop never makes an order it cannot take payment for (elsewhere, without a
  // gateway, the payment page shows a placeholder QR for practice).
  if (ctx.env.ENVIRONMENT === 'production' && !duitku.configured(ctx.env)) throw new HttpError(503, 'payment_unavailable');
  const body = await readBody(ctx.request);
  await limit(ctx.db, `order:${ctx.ip}`, 20, HOUR);
  await releaseExpired(ctx.db, ctx.env);
  const note = str(body.note).slice(0, 200);
  const now = Date.now();
  // The same purchase asked for twice (Bayar Sekarang pressed again after stepping back from
  // the payment page, or a double tap): the buyer gets the order they already have, not a
  // second one holding the same stock again. Looked for before pricing, since that order may
  // itself be holding the last unit.
  // Asked for by the checkout page (`resume: true`); a caller that does not ask always gets a new order.
  const known = body.resume === true ? await holderOf(ctx) : null;
  let sentTo = null;
  try { sentTo = address(body.address); } catch { /* refused further down, after the items, as before */ }
  const same = known && sentTo ? await sameUnpaidOrder(ctx.db, known, body, sentTo, note, now) : null;
  if (same) return json(ctx, 200, { order: await readOrder(ctx.db, same, known), existing: true, now: Date.now() });
  const shop = await withLiveCourier(ctx, await loadShop(ctx.db), body);
  const priced = priceOrder(shop, body, ctx.env);
  const addr = address(body.address);
  const user = await currentUser(ctx);
  // The gateway wants the buyer's email on every payment: the account's, or the one a guest gives.
  const mail = user ? user.email : email(body.email);
  const holder = await holderOf(ctx, { create: true });
  const id = orderId();
  const t = priced.totals;
  // An order holds its stock until it is paid or runs out, so one buyer may have only a few
  // unpaid at once: otherwise stock could be kept off the shelf for free, over and over.
  const waiting = await ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE holder = ? AND status = 'pending' AND expires_at > ?").bind(holder, now).first();
  if (waiting.n >= MAX_UNPAID) throw new HttpError(429, 'too_many_unpaid');
  await record(ctx.db, `order:${ctx.ip}`);
  // With the gateway connected, the payment is made there first: no QR, no order. (Should the
  // order then fail to save, the QR is never shown to anyone and simply runs out.)
  let pay = null;
  if (duitku.configured(ctx.env)) {
    pay = await duitku.createQris(ctx.env, {
      orderId: id, amount: t.total, minutes: shop.cfg.qrisMinutes, name: addr.name, phone: addr.phone,
      email: mail,
      callbackUrl: `${ctx.url.origin}/api/payments/duitku/callback`,
      returnUrl: `${ctx.url.origin}/pembayaran/?id=${id}`,
      preferred: shop.cfg.duitkuQris,
    });
    if (!pay) throw new HttpError(502, 'payment_unavailable');
    if (pay.method !== shop.cfg.duitkuQris) {
      await ctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('duitkuQris', ?)").bind(JSON.stringify(pay.method)).run();
    }
  }
  // One transaction: the units are taken and the order written together, or neither happens.
  // If someone else took the last unit a moment ago, the stock CHECK fails and nothing is saved.
  try {
    await ctx.db.batch([
    // (each line takes its units from every row of its pool: see poolRows)
    ...priced.lines.flatMap((l) => poolRows(ctx.env, l).map(([p, v]) => ctx.db.prepare('UPDATE stock SET qty = qty - ? WHERE product_id = ? AND variant_id = ?').bind(l.qty, p, v))),
    ctx.db.prepare(
      `INSERT INTO orders (id, holder, status, goods, shipping, ship_off, insurance, discount, total, courier_id, courier_name, pay_method, promo_code, note,
                           buyer_email, addr_name, addr_phone, addr_street, addr_city, addr_postal, created_at, expires_at, gateway_ref, qr_string)
       VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, holder, t.goods, t.shipping, t.shipOff, t.insurance, t.discount, t.total, priced.courier.id, priced.courier.label, body.pay, priced.promo ? priced.promo.code : null, note,
      mail, addr.name, addr.phone, addr.street, addr.city, addr.postal, now, now + shop.cfg.qrisMinutes * MIN, pay ? pay.reference : null, pay ? pay.qr : null),
    ...priced.lines.map((l, i) => ctx.db.prepare(
      'INSERT INTO order_items (order_id, line, product_id, variant_id, name, variant, phone_model, qty, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, i, l.product_id, l.variant_id, l.name, l.variant, l.phone_model, l.qty, l.unit_price)),
    ]);
  } catch (e) {
    if (String(e.message).includes('CHECK')) throw new HttpError(409, 'out_of_stock');
    throw e;
  }
  // "Waiting for payment", with the link and the deadline (once per order: see mail.deliver).
  const m = requestMailer(ctx);
  m.run(() => mailer.orderPlaced(m.env, m.origin, id));
  return json(ctx, 201, { order: await readOrder(ctx.db, id, holder), now: Date.now() });
}

// Always asked with the holder, so an order id alone opens nothing.
async function readOrder(db, id, holder) {
  const order = await db.prepare('SELECT * FROM orders WHERE id = ? AND holder = ?').bind(id, holder).first();
  return order ? orderView(db, order) : null;
}
async function orderView(db, order) {
  const { results } = await db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY line').bind(order.id).all();
  const status = order.status === 'pending' && order.expires_at < Date.now() ? 'expired' : order.status;
  return {
    id: order.id, status, created: order.created_at, expires: order.expires_at, paid: order.paid_at,
    shipped: order.shipped_at, tracking: order.tracking_no,
    ...(status === 'pending' && order.qr_string ? { qr: order.qr_string } : {}),
    pay: order.pay_method, courier: order.courier_id, ...(order.courier_name ? { courierName: order.courier_name } : {}), note: order.note, promo: order.promo_code,
    totals: { goods: order.goods, shipping: order.shipping, shipOff: order.ship_off || 0, insurance: order.insurance, discount: order.discount, total: order.total },
    address: { name: order.addr_name, phone: order.addr_phone, street: order.addr_street, city: order.addr_city, postal: order.addr_postal },
    items: results.map((l) => ({ id: l.product_id, variant: l.variant_id, name: l.name, variantLabel: l.variant, phoneModel: l.phone_model, qty: l.qty, price: l.unit_price })),
  };
}

async function getOrder(ctx, id) {
  const holder = await holderOf(ctx);
  const order = holder && /^NXR-\d{6}-[0-9A-Z]{6}$/.test(id) ? await readOrder(ctx.db, id, holder) : null;
  if (!order) throw new HttpError(404, 'not_found'); // the same answer for "not yours" and "no such order"
  // `now`: the server's clock, which the payment page counts the deadline against.
  return json(ctx, 200, { order, now: Date.now() });
}

async function listOrders(ctx) {
  const holder = await holderOf(ctx);
  if (!holder) return json(ctx, 200, { orders: [] });
  const { results } = await ctx.db.prepare('SELECT id FROM orders WHERE holder = ? ORDER BY created_at DESC LIMIT 50').bind(holder).all();
  const orders = [];
  for (const row of results) orders.push(await readOrder(ctx.db, row.id, holder));
  return json(ctx, 200, { orders });
}

/* ------------------------------ payment ------------------------------ */

/* The one place an order becomes paid. Answers what happened:
     'paid'      it was waiting, and now it is paid (its stock was already held)
     'late'      it had run out and given its stock back; the money came anyway, so the stock is
                 taken again, or, if someone else has it by now, the order is flagged for the shop
     'already'   it was paid before (the gateway may tell us twice)
     'none'      no such order, or one that was cancelled
   With Jubelio on, the same statement that makes the order paid also puts it in the queue for
   Jubelio (jubelio_state 'queued'): being paid never waits for Jubelio, and an order paid while
   Jubelio was off is never sent there later. */
async function settlePayment(db, id, ref, env, sender) {
  const result = await settleOnly(db, id, ref, env);
  // Paid just now (on time or late): the buyer's "payment received" and the team's alert.
  // 'already' sends nothing, and each email is also kept to once per order by its event key.
  if (sender && (result === 'paid' || result === 'late')) {
    await sender.run(() => mailer.orderPaid(sender.env, sender.origin, id));
    await sender.run(() => mailer.teamAlert(sender.env, sender.origin, id));
  }
  return result;
}
async function settleOnly(db, id, ref, env) {
  const now = Date.now();
  const queue = env && jubelio.configured(env) ? 'queued' : null;
  const res = await db.prepare("UPDATE orders SET status = 'paid', paid_at = ?, gateway_ref = COALESCE(?, gateway_ref), jubelio_state = COALESCE(?, jubelio_state) WHERE id = ? AND status = 'pending'").bind(now, ref, queue, id).run();
  if (res.meta.changes === 1) return 'paid';
  const order = await db.prepare('SELECT status FROM orders WHERE id = ?').bind(id).first();
  if (!order) return 'none';
  if (order.status === 'paid' || order.status === 'shipped') return 'already';
  if (order.status !== 'expired') return 'none';
  const { results: lines } = await db.prepare('SELECT product_id, variant_id, qty FROM order_items WHERE order_id = ?').bind(id).all();
  const stillExpired = "EXISTS (SELECT 1 FROM orders o WHERE o.id = ?1 AND o.status = 'expired')";
  try {
    // One transaction, and every step looks at the order still being 'expired', so two reports
    // of the same payment take the stock once.
    await db.batch([
      ...[...unitsPerRow(env || {}, lines).values()].map(([p, v, n]) => db.prepare(`UPDATE stock SET qty = qty - ?2 WHERE product_id = ?3 AND variant_id = ?4 AND ${stillExpired}`).bind(id, n, p, v)),
      db.prepare("UPDATE orders SET status = 'paid', paid_at = ?2, gateway_ref = COALESCE(?3, gateway_ref), jubelio_state = COALESCE(?4, jubelio_state) WHERE id = ?1 AND status = 'expired'").bind(id, now, ref, queue),
    ]);
  } catch (e) {
    if (!String(e.message).includes('CHECK')) throw e;
    await db.prepare("UPDATE orders SET status = 'paid', paid_at = ?2, gateway_ref = COALESCE(?3, gateway_ref), flag = 'stock_short', jubelio_state = COALESCE(?4, jubelio_state) WHERE id = ?1 AND status = 'expired'").bind(id, now, ref, queue).run();
  }
  return 'late';
}

/* settlePayment for a request, then, with Jubelio on, the order's delivery to Jubelio is
   started behind the answer (never before it, never part of it): if that attempt fails or
   cannot run, the scheduled job delivers the order. */
async function settle(ctx, id, ref) {
  const result = await settlePayment(ctx.db, id, ref, ctx.env, requestMailer(ctx));
  if ((result === 'paid' || result === 'late') && jubelio.configured(ctx.env)) ctx.later.push(() => jubelioSync.deliverOrders(jubelio.client(ctx.env), { id }));
  return result;
}

/* Duitku's report of a payment. Believed only when all of these hold: it is signed with our
   key, it names an order of ours, the amount is that order's total, and Duitku, asked directly,
   says the same. Nothing the buyer's browser sends is involved. */
async function duitkuCallback(ctx) {
  if (!duitku.configured(ctx.env)) throw new HttpError(503, 'not_configured');
  await limit(ctx.db, `cb:${ctx.ip}`, 30, 15 * MIN);
  const data = await duitku.verifyCallback(ctx.env, ctx.request);
  if (!data) {
    await record(ctx.db, `cb:${ctx.ip}`);
    throw new HttpError(400, 'bad_signature');
  }
  const order = await ctx.db.prepare('SELECT id, total FROM orders WHERE id = ?').bind(data.orderId).first();
  if (!order) throw new HttpError(404, 'not_found');
  if (Number(data.amount) !== order.total) throw new HttpError(400, 'amount_mismatch');
  if (data.resultCode !== '00') return json(ctx, 200, { ok: true }); // a failed payment: the order runs out by itself
  const asked = await duitku.status(ctx.env, order.id);
  if (asked.state === 'pending' || asked.state === 'cancelled') throw new HttpError(409, 'not_paid');
  // Duitku not answering just now: nothing is settled on the report alone (its result code is
  // not part of what they sign). The payment is not lost: `reconcile` asks again every few
  // minutes, and so does the buyer's Cek Status.
  if (asked.state !== 'paid') throw new HttpError(503, 'gateway_unconfirmed');
  if (asked.amount !== order.total) throw new HttpError(400, 'amount_mismatch');
  await settle(ctx, order.id, data.reference || null);
  return json(ctx, 200, { ok: true });
}

/* Every few minutes: ask Duitku about each order that is still waiting, or ran out within the
   last hour, and settle the ones it says are paid in full. This is what catches a payment
   whose report never reached us or arrived while Duitku could not be asked back. */
const RECONCILE_WINDOW = HOUR;
async function reconcile(env) {
  if (!duitku.configured(env)) return;
  const { results } = await env.DB.prepare(
    `SELECT id, total FROM orders
      WHERE gateway_ref IS NOT NULL AND (status = 'pending' OR (status = 'expired' AND expires_at > ?))
      ORDER BY created_at LIMIT 25`,
  ).bind(Date.now() - RECONCILE_WINDOW).all();
  for (const order of results) {
    const asked = await duitku.status(env, order.id);
    if (asked.state === 'paid' && asked.amount === order.total) await settlePayment(env.DB, order.id, asked.reference, env, jobMailer(env));
  }
}

/* "Cek Status": asks Duitku about the buyer's own order, for the case where their report to
   us went missing. A few times a minute per order at most; beyond that it answers from what
   we already know. */
async function checkOrder(ctx, id) {
  const holder = await holderOf(ctx);
  const row = holder && await ctx.db.prepare('SELECT id, total, status, gateway_ref FROM orders WHERE id = ? AND holder = ?').bind(id, holder).first();
  if (!row) throw new HttpError(404, 'not_found');
  if (duitku.configured(ctx.env) && row.gateway_ref && (row.status === 'pending' || row.status === 'expired')
      && await attempts(ctx.db, `chk:${id}`, MIN) < 6) {
    await record(ctx.db, `chk:${id}`);
    const asked = await duitku.status(ctx.env, id);
    if (asked.state === 'paid' && asked.amount === row.total) await settle(ctx, id, asked.reference);
  }
  return json(ctx, 200, { order: await readOrder(ctx.db, id, holder), now: Date.now() });
}

/* Practice payments, for clicking the flow through before the gateway is connected. They need
   the DEMO_PAYMENTS setting AND an address that is not the shop's: a developer's own computer,
   or the staging copy on its workers.dev address (which must also call itself staging). The
   real shop has neither setting and lives on its own domain, so there this answers 404; and a
   Worker that calls itself production never simulates, whatever else is set. */
const demoPayments = (ctx) => ctx.env.ENVIRONMENT !== 'production' && ctx.env.DEMO_PAYMENTS === 'yes' && (
  ['localhost', '127.0.0.1'].includes(ctx.url.hostname)
  || (ctx.env.ENVIRONMENT === 'staging' && ctx.url.hostname.endsWith('.workers.dev')));
async function demoPay(ctx) {
  if (!demoPayments(ctx)) throw new HttpError(404, 'not_found');
  const body = await readBody(ctx.request);
  const holder = await holderOf(ctx);
  const order = holder && await readOrder(ctx.db, str(body.id), holder);
  if (!order) throw new HttpError(404, 'not_found');
  if (order.status !== 'pending' || await settle(ctx, order.id, 'demo') !== 'paid') throw new HttpError(409, 'not_pending');
  return json(ctx, 200, { order: await readOrder(ctx.db, order.id, holder), now: Date.now() });
}

/* ------------------------------ sensi ------------------------------ */

// NX-XXXX-XXXX, forgiving of case, dashes and the look-alike letters.
function normalizeCode(v) {
  const s = str(v).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^NX/, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  return s.length === 8 && [...s].every((ch) => CROCKFORD.includes(ch)) ? s : null;
}

const sensiOf = (row) => ({ player: { id: row.player_id, name: row.name, role: row.role, image: row.image }, settings: JSON.parse(row.settings), claimed: row.claimed_at });

const sharedNorm = (v) => str(v).toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 64);

async function claimSensi(ctx) {
  const body = await readBody(ctx.request);
  if (!ctx.env.SENSI_PEPPER) throw new HttpError(503, 'not_configured');
  await limit(ctx.db, `sensi:${ctx.ip}`, 10, 15 * MIN);

  // The QR every pack shares: opens for anyone, but only into an account.
  const sharedKey = sharedNorm(body.code);
  const shared = sharedKey.length >= 4 && await ctx.db.prepare('SELECT * FROM sensi_shared WHERE code_hash = ?').bind(await hmac(ctx.env.SENSI_PEPPER, `shared:${sharedKey}`)).first();
  if (shared) {
    const user = await currentUser(ctx);
    if (!user) throw new HttpError(401, 'sign_in_required');
    await ctx.db.prepare(
      'INSERT OR IGNORE INTO sensi_claims (user_id, player_id, claimed_at) SELECT ?1, id, ?2 FROM sensi_players WHERE ?3 IS NULL OR id = ?3',
    ).bind(user.id, Date.now(), shared.player_id).run();
    const { results } = await ctx.db.prepare(
      'SELECT c.claimed_at, c.player_id, p.name, p.role, p.image, p.settings FROM sensi_claims c JOIN sensi_players p ON p.id = c.player_id WHERE c.user_id = ?1 AND (?2 IS NULL OR p.id = ?2)',
    ).bind(user.id, shared.player_id).all();
    return json(ctx, 200, { sensi: results.map(sensiOf) });
  }

  // A code printed once, for one pack: the first to claim it keeps it.
  const code = normalizeCode(body.code);
  const hash = code ? await hmac(ctx.env.SENSI_PEPPER, code) : null;
  const holder = await holderOf(ctx, { create: true });
  if (hash) {
    // One statement: the claim only lands if nobody holds the code yet.
    await ctx.db.prepare('UPDATE sensi_codes SET holder = ?, claimed_at = ? WHERE code_hash = ? AND holder IS NULL').bind(holder, Date.now(), hash).run();
  }
  const row = hash && await ctx.db.prepare(
    'SELECT c.holder, c.claimed_at, c.player_id, p.name, p.role, p.image, p.settings FROM sensi_codes c JOIN sensi_players p ON p.id = c.player_id WHERE c.code_hash = ?',
  ).bind(hash).first();
  if (!row) {
    await record(ctx.db, `sensi:${ctx.ip}`);
    throw new HttpError(404, 'unknown_code');
  }
  if (row.holder !== holder) {
    await record(ctx.db, `sensi:${ctx.ip}`);
    throw new HttpError(409, 'code_already_used');
  }
  return json(ctx, 200, { sensi: [sensiOf(row)] });
}

async function listSensi(ctx) {
  const holder = await holderOf(ctx);
  if (!holder) return json(ctx, 200, { sensi: [] });
  const { results } = await ctx.db.prepare(
    `SELECT c.claimed_at, c.player_id, p.name, p.role, p.image, p.settings FROM sensi_codes c JOIN sensi_players p ON p.id = c.player_id WHERE c.holder = ?1
     UNION ALL
     SELECT c.claimed_at, c.player_id, p.name, p.role, p.image, p.settings FROM sensi_claims c JOIN sensi_players p ON p.id = c.player_id WHERE 'u:' || c.user_id = ?1
     ORDER BY 1 DESC`,
  ).bind(holder).all();
  return json(ctx, 200, { sensi: results.map(sensiOf) });
}

/* ------------------------------ admin ------------------------------ */
// Every handler here starts with requireAdmin. An account becomes an admin only by a change
// made directly in the database; nothing on the site can grant it.

const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'expired', 'cancelled'];

async function adminOrders(ctx) {
  await requireAdmin(ctx);
  await releaseExpired(ctx.db, ctx.env);
  const status = ctx.url.searchParams.get('status');
  if (status && !ORDER_STATUSES.includes(status)) throw bad('invalid_field', { field: 'status' });
  const { results } = await (status
    ? ctx.db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT 200').bind(status)
    : ctx.db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 200')).all();
  const orders = [];
  for (const row of results) orders.push({ ...(await orderView(ctx.db, row)), email: row.buyer_email, guest: row.holder.startsWith('g:'), ...(row.flag ? { flag: row.flag } : {}),
    ...(row.jubelio_state ? { jubelio: { state: row.jubelio_state, ...(row.jubelio_flag ? { flag: row.jubelio_flag } : {}) } } : {}) });
  return json(ctx, 200, { orders });
}

/* The numbers at the top of the admin page: how many orders are in each state (an unpaid order
   past its time counts as expired, as everywhere else), how many paid ones carry a warning,
   and how many stock rows are low (LOW_STOCK or fewer, the shop's own "stok tipis" line) or empty. */
async function adminSummary(ctx) {
  await requireAdmin(ctx);
  await releaseExpired(ctx.db, ctx.env);
  const now = Date.now();
  const [byStatus, flagged, stock] = await ctx.db.batch([
    ctx.db.prepare("SELECT CASE WHEN status = 'pending' AND expires_at < ? THEN 'expired' ELSE status END AS s, COUNT(*) AS n FROM orders GROUP BY s").bind(now),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'paid' AND flag IS NOT NULL"),
    ctx.db.prepare('SELECT SUM(qty = 0) AS empty, SUM(qty > 0 AND qty <= ?) AS low FROM stock').bind(LOW_STOCK),
  ]);
  const orders = Object.fromEntries(ORDER_STATUSES.map((st) => [st, 0]));
  for (const row of byStatus.results) if (row.s in orders) orders[row.s] = row.n;
  return json(ctx, 200, { orders, flagged: flagged.results[0].n, stock: { empty: stock.results[0].empty || 0, low: stock.results[0].low || 0, lowAt: LOW_STOCK } });
}

// Paid -> shipped, with the courier's tracking number. Nothing else can be changed from here:
// in particular an order cannot be marked paid by hand.
// The one statement that does it, used by the admin's "Tandai dikirim" and by Jubelio's news
// that an order has shipped. Answers whether the order was paid and is now shipped. The
// buyer's "shipped" email (courier, tracking number) goes from here, so both send it.
async function markShipped(db, id, tracking, sender) {
  const res = await db.prepare("UPDATE orders SET status = 'shipped', shipped_at = ?, tracking_no = ? WHERE id = ? AND status = 'paid'").bind(Date.now(), tracking, id).run();
  if (res.meta.changes !== 1) return false;
  if (sender) await sender.run(() => mailer.orderShipped(sender.env, sender.origin, id));
  return true;
}
// markShipped in the shape Jubelio's code calls it, (db, id, tracking), with the mail sender bound.
const shipperFor = (sender) => (db, id, tracking) => markShipped(db, id, tracking, sender);
async function adminShip(ctx, id) {
  await requireAdmin(ctx);
  const body = await readBody(ctx.request);
  const tracking = text(body.tracking, 'tracking', 4, 60);
  if (!await markShipped(ctx.db, id, tracking, requestMailer(ctx))) throw new HttpError(409, 'not_paid');
  return json(ctx, 200, { ok: true });
}

/* Who the admins are, and adding or removing one from the admin page.
   The FIRST admin of a shop is still made by hand in the database: sign-up does not verify
   that an email belongs to whoever typed it, so nothing here may turn an email into an admin
   on its own. From then on an admin can name others, and each change asks for that admin's
   own password again, so a browser left signed in is not enough to hand the shop to someone.
   Only an account that already exists can be added, and nobody can remove themselves (there
   is always at least one admin left). */
async function adminTeam(ctx) {
  const me = await requireAdmin(ctx);
  const { results } = await ctx.db.prepare('SELECT email, name FROM users WHERE is_admin = 1 ORDER BY created_at').all();
  return json(ctx, 200, { admins: results.map((u) => ({ email: u.email, name: u.name, ...(u.email === me.email ? { you: true } : {}) })) });
}
async function adminTeamChange(ctx) {
  const me = await requireAdmin(ctx);
  const body = await readBody(ctx.request);
  const mail = email(body.email);
  const make = body.admin === true;
  if (body.admin !== true && body.admin !== false) throw new HttpError(400, 'invalid_field', { field: 'admin' });
  const pw = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
  await limit(ctx.db, `team:${me.id}`, 5, 15 * MIN);
  const row = await ctx.db.prepare('SELECT pw_hash, pw_salt, pw_iter FROM users WHERE id = ?').bind(me.id).first();
  if (!safeEqual(await hashPassword(pw, row.pw_salt, row.pw_iter), row.pw_hash)) {
    await record(ctx.db, `team:${me.id}`);
    throw new HttpError(401, 'wrong_password');
  }
  if (mail === me.email) throw new HttpError(409, 'not_yourself');
  const res = await ctx.db.prepare('UPDATE users SET is_admin = ? WHERE email = ?').bind(make ? 1 : 0, mail).run();
  if (!res.meta.changes) throw new HttpError(404, 'no_such_account');
  return adminTeam(ctx);
}

async function adminStock(ctx) {
  await requireAdmin(ctx);
  await releaseExpired(ctx.db, ctx.env);
  const { results } = await ctx.db.prepare(
    `SELECT s.product_id AS product, s.variant_id AS variant, s.qty, p.name, v.label
       FROM stock s JOIN products p ON p.id = s.product_id LEFT JOIN variants v ON v.product_id = s.product_id AND v.id = s.variant_id
      ORDER BY p.category, p.name, s.variant_id`,
  ).all();
  if (!jubelio.configured(ctx.env)) return json(ctx, 200, { stock: results });
  // With Jubelio on, each row says whether its number is Jubelio's (and under which SKU):
  // those are not typed in here.
  const skuOfRow = await jubelioSync.jubelioRows(ctx.env, ctx.db);
  return json(ctx, 200, { stock: results.map((r) => { const sku = skuOfRow(r.product, r.variant); return sku ? { ...r, jubelio: sku } : r; }) });
}

/* Stock typed in by the shop. Each row may say what the admin page was showing when the number
   was typed (`was`); the change is then applied only if the stored quantity is still that. The
   page's table can be minutes old, and orders take stock all the time: without the check,
   "20 shown, 3 sold meanwhile, 21 typed" would put the 3 sold units back on the shelf. One
   stale row refuses the whole save (409 stock_changed) and nothing is written. */
async function adminSetStock(ctx) {
  await requireAdmin(ctx);
  const body = await readBody(ctx.request);
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 200) throw bad('invalid_field', { field: 'items' });
  const whole = (n) => Number.isInteger(n) && n >= 0 && n <= 100000;
  const rows = body.items.map((it, i) => {
    if (!it || typeof it.product !== 'string' || typeof it.variant !== 'string' || !whole(it.qty) || (it.was !== undefined && !whole(it.was))) throw bad('invalid_field', { field: `items.${i}` });
    return it;
  });
  let writes = rows.map((it) => [it.qty, it.product, it.variant]);
  if (jubelio.configured(ctx.env)) {
    // A number that comes from Jubelio is not overwritten by hand: the next sync would undo
    // it, and until then the site would sell stock Jubelio does not have.
    const skuOfRow = await jubelioSync.jubelioRows(ctx.env, ctx.db);
    const locked = rows.findIndex((it) => skuOfRow(it.product, it.variant));
    if (locked !== -1) throw new HttpError(409, 'stock_from_jubelio', { item: locked });
    // A row that shares a SKU Jubelio does not know yet still shares its figure with the others.
    writes = rows.flatMap((it) => jubelio.stockRows(ctx.env, it.product, it.variant).map(([p, v]) => [it.qty, p, v]));
  }
  // One transaction. First the guards: a row whose stored quantity is no longer what the page
  // showed is pushed below zero, which the table's CHECK refuses, and that undoes everything.
  // Then the changes. Only rows that already exist change, so a typo can't invent a product.
  const guards = rows.filter((it) => it.was !== undefined).map((it) => ctx.db.prepare('UPDATE stock SET qty = -1 WHERE product_id = ? AND variant_id = ? AND qty <> ?').bind(it.product, it.variant, it.was));
  let res;
  try {
    res = await ctx.db.batch([
      ...guards,
      ...writes.map((w) => ctx.db.prepare('UPDATE stock SET qty = ? WHERE product_id = ? AND variant_id = ?').bind(...w)),
    ]);
  } catch (e) {
    if (String(e.message).includes('CHECK')) throw new HttpError(409, 'stock_changed');
    throw e;
  }
  const missing = res.slice(guards.length).findIndex((r) => !r.meta.changes);
  if (missing !== -1) throw bad('unknown_product', { item: missing });
  return adminStock(ctx);
}

/* The admin page's Email tab: whether mail is on, and the last messages (to whom, masked). On
   staging, where nothing is really sent, also the outbox itself, so a tester can open a link. */
async function adminMail(ctx) {
  await requireAdmin(ctx);
  const how = mailer.mode(ctx.env);
  const { results } = await ctx.db.prepare('SELECT at, kind, to_addr, order_id, status, error FROM mail_log ORDER BY id DESC LIMIT 20').all();
  const out = {
    mode: how,
    alerts: mailer.alertList(ctx.env).length,
    log: results.map((r) => ({ at: r.at, kind: r.kind, to: mailer.mask(r.to_addr), order: r.order_id, status: r.status, ...(r.error ? { error: String(r.error).split(':')[0] } : {}) })),
  };
  if (how === 'outbox') {
    const { results: box } = await ctx.db.prepare('SELECT at, to_addr, subject, body FROM mail_outbox ORDER BY id DESC LIMIT 20').all();
    out.outbox = box.map((r) => ({ at: r.at, to: mailer.mask(r.to_addr), subject: r.subject, body: r.body }));
  }
  return json(ctx, 200, out);
}

/* ------------------------------ Jubelio ------------------------------ */

// Everything the scheduled job does for Jubelio. Each part stands alone: one failing (or
// Jubelio being down) neither stops the others nor the rest of the job.
async function jubelioRound(env, { force = false } = {}) {
  const c = jubelio.client(env);
  const part = async (work) => { try { await work(); } catch (e) { console.error(`jubelio round: ${e && e.name ? e.name : 'error'}`); } };
  await part(() => jubelioSync.deliverOrders(c, { force }));
  await part(() => jubelioSync.syncStock(c, { force }));
  await part(() => jubelioSync.checkShipments(c, shipperFor(jobMailer(env))));
}

// The admin page's Jubelio tab: on or off, and when on, how things stand.
async function adminJubelio(ctx) {
  await requireAdmin(ctx);
  if (!jubelio.configured(ctx.env)) return json(ctx, 200, { on: false });
  return json(ctx, 200, await jubelioSync.status(ctx.env));
}
// "Coba lagi sekarang": deliver waiting orders, sync stock and check shipments now.
async function adminJubelioRetry(ctx) {
  const me = await requireAdmin(ctx);
  if (!jubelio.configured(ctx.env)) throw new HttpError(409, 'jubelio_off');
  await limit(ctx.db, `jbretry:${me.id}`, 6, MIN);
  await record(ctx.db, `jbretry:${me.id}`);
  await jubelioRound(ctx.env, { force: true });
  return json(ctx, 200, await jubelioSync.status(ctx.env));
}

// Staging only: Jubelio's raw answers for one SKU (?sku=), to diagnose SKU matching.
/* Staging only: what Jubelio Shipment answers (login, area search, couriers, one rate quote),
   with anything credential-like hidden. Reads only; nothing is booked. */
async function adminShipmentProbe(ctx) {
  // Admins only, on staging and on the real shop: it reads, books nothing, and hides credentials.
  const me = await requireAdmin(ctx);
  await limit(ctx.db, `shipprobe:${me.id}`, 6, 10 * MIN);
  await record(ctx.db, `shipprobe:${me.id}`);
  if (!shipment.configured(ctx.env)) throw new HttpError(409, 'shipment_off');
  const q = (k, d) => String(ctx.url.searchParams.get(k) || d).trim().slice(0, 60);
  try {
    return json(ctx, 200, await shipment.probe(ctx.env, { from: q('from', 'Medang'), to: q('to', 'Gambir') }));
  } catch (e) {
    return json(ctx, 200, { failed: e && (e.code || e.name || 'error'), detail: e && e.detail ? e.detail : null });
  }
}

async function adminJubelioProbe(ctx) {
  await requireAdmin(ctx);
  if (ctx.env.ENVIRONMENT === 'production') throw new HttpError(404, 'not_found');
  if (!jubelio.configured(ctx.env)) throw new HttpError(409, 'jubelio_off');
  const sku = String(ctx.url.searchParams.get('sku') || '').trim().slice(0, 64);
  if (!sku) throw new HttpError(400, 'sku_required');
  try {
    return json(ctx, 200, { sku, answers: await jubelio.probeSku(jubelio.client(ctx.env), sku) });
  } catch (e) {
    return json(ctx, 200, { sku, failed: e && (e.code || e.name || String(e)), detail: e && e.message ? String(e.message).slice(0, 300) : null, stack: e && e.stack ? String(e.stack).split('\n').slice(0, 4).join(' | ') : null });
  }
}

/* The admin page's TikTok tab: the shop's TikTok Shop figures, as last read from the data
   repository. Looking again now is asked for with the button; otherwise the scheduled job does it. */
async function adminTiktok(ctx) {
  await requireAdmin(ctx);
  return json(ctx, 200, await tiktok.view(ctx.env));
}
async function adminTiktokRefresh(ctx) {
  const me = await requireAdmin(ctx);
  if (!tiktok.configured(ctx.env)) throw new HttpError(409, 'tiktok_off');
  await limit(ctx.db, `ttrefresh:${me.id}`, 6, MIN);
  await record(ctx.db, `ttrefresh:${me.id}`);
  await tiktok.refresh(ctx.env, { force: true });
  return json(ctx, 200, await tiktok.view(ctx.env));
}

/* Jubelio's webhooks (`update-qty`, `update-salesorder`), both sent to this one address.
   Believed only when signed with our webhook secret (jubelio.verifyWebhook); anything else is
   refused and counted against the sender, like a forged payment report. A signed message is
   answered 200 at once: a stock change is worked through behind the answer (and the scheduled
   sync covers it if that fails); a sales order's news is a few statements. The same message
   twice, or an older one after a newer, changes nothing: stock is always read fresh from
   Jubelio, and an order only ever moves forward (see jubelioSync.applySalesOrder). */
const MAX_WEBHOOK = 512 * 1024;
async function jubelioWebhook(ctx) {
  if (!jubelio.configured(ctx.env)) throw new HttpError(503, 'not_configured');
  await limit(ctx.db, `jbhook:${ctx.ip}`, 30, 15 * MIN);
  if (Number(ctx.request.headers.get('Content-Length')) > MAX_WEBHOOK) throw new HttpError(413, 'too_large');
  const raw = await ctx.request.text();
  if (raw.length > MAX_WEBHOOK) throw new HttpError(413, 'too_large');
  const checked = await jubelio.verifyWebhook(ctx.env, ctx.request.headers, raw);
  if (!checked.ok) {
    // Which headers came (names only, never values) is kept for the admin page: it is how the
    // signature header's real name is confirmed with the first real delivery.
    const names = [...ctx.request.headers.keys()].filter((n) => /^[a-z0-9-]{1,40}$/.test(n) && !/^(cf-|x-forwarded|x-real|cookie|authorization)/.test(n)).slice(0, 30);
    await ctx.db.batch([
      recordQuery(ctx.db, `jbhook:${ctx.ip}`),
      jubelio.setStateQuery(ctx.db, 'webhook_refused', { at: Date.now(), reason: checked.reason, headers: names }),
    ]);
    throw new HttpError(401, 'bad_signature');
  }
  let body = null;
  try { body = JSON.parse(raw); } catch { /* signed but not JSON: nothing to do with it */ }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const action = String(body.action || '');
    if (action === 'update-qty') {
      ctx.later.push(() => jubelioSync.stockChanged(jubelio.client(ctx.env), body));
    } else if (action === 'update-salesorder') {
      await jubelioSync.applySalesOrder(ctx.db, body, shipperFor(requestMailer(ctx)));
    }
    await jubelio.setState(ctx.db, 'webhook_ok', { at: Date.now(), action: action.slice(0, 40) });
  }
  return json(ctx, 200, { ok: true });
}

/* ------------------------------ routing ------------------------------ */

const jobs = karier.handlers({ json, HttpError, limit, record });

const routes = [
  ['POST', /^\/api\/auth\/signup$/, signUp],
  ['POST', /^\/api\/auth\/login$/, signIn],
  ['POST', /^\/api\/auth\/logout$/, signOut],
  // `mail`: whether email can be sent, so the pages know whether to offer a reset by email.
  ['GET', /^\/api\/me$/, async (ctx) => { const u = await currentUser(ctx); return json(ctx, 200, { user: u ? publicUser(u) : null, ...(mailer.configured(ctx.env) ? { mail: true } : {}) }); }],
  ['POST', /^\/api\/auth\/forgot$/, forgotPassword],
  ['POST', /^\/api\/auth\/reset$/, resetPassword],
  ['POST', /^\/api\/auth\/confirm-email$/, confirmEmailChange],
  ['POST', /^\/api\/me\/email$/, requestEmailChange],
  ['GET', /^\/api\/admin\/mail$/, adminMail],
  ['PATCH', /^\/api\/me$/, updateMe],
  ['POST', /^\/api\/me\/password$/, changePassword],
  ['GET', /^\/api\/me\/addresses$/, getAddresses],
  ['PUT', /^\/api\/me\/addresses$/, putAddresses],
  ['GET', /^\/api\/catalog$/, catalog],
  ['POST', /^\/api\/orders\/quote$/, quote],
  ['POST', /^\/api\/shipping\/rates$/, shippingRates],
  ['POST', /^\/api\/orders$/, createOrder],
  ['GET', /^\/api\/orders$/, listOrders],
  ['GET', /^\/api\/orders\/([^/]+)$/, getOrder],
  ['POST', /^\/api\/sensi\/claim$/, claimSensi],
  ['GET', /^\/api\/sensi$/, listSensi],
  ['GET', /^\/api\/admin\/orders$/, adminOrders],
  ['GET', /^\/api\/admin\/summary$/, adminSummary],
  ['GET', /^\/api\/admin\/team$/, adminTeam],
  ['POST', /^\/api\/admin\/team$/, adminTeamChange],
  ['POST', /^\/api\/admin\/orders\/(NXR-\d{6}-[0-9A-Z]{6})\/ship$/, adminShip],
  ['GET', /^\/api\/admin\/stock$/, adminStock],
  ['PUT', /^\/api\/admin\/stock$/, adminSetStock],
  ['POST', /^\/api\/payments\/demo\/pay$/, demoPay],
  ['POST', /^\/api\/orders\/(NXR-\d{6}-[0-9A-Z]{6})\/check$/, checkOrder],
  ['POST', /^\/api\/payments\/duitku\/callback$/, duitkuCallback],
  ['GET', /^\/api\/admin\/jubelio$/, adminJubelio],
  ['POST', /^\/api\/admin\/jubelio\/retry$/, adminJubelioRetry],
  ['GET', /^\/api\/admin\/jubelio\/probe$/, adminJubelioProbe],
  ['GET', /^\/api\/admin\/shipment\/probe$/, adminShipmentProbe],
  ['GET', /^\/api\/admin\/tiktok$/, adminTiktok],
  ['POST', /^\/api\/admin\/tiktok\/refresh$/, adminTiktokRefresh],
  ['POST', /^\/api\/jubelio\/webhook$/, jubelioWebhook],
  ['GET', /^\/api\/karier$/, jobs.status],
  ['POST', /^\/api\/karier$/, jobs.apply],
];

export default {
  async fetch(request, env, execution) {
    const url = new URL(request.url);
    // `later`: work to finish after the answer has gone out (Jubelio, email; empty otherwise).
    const ctx = { request, env, url, db: env.DB, setCookies: [], ip: request.headers.get('CF-Connecting-IP') || 'local', later: [] };
    try {
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not_found');
      await ready(env.DB);
      // A request that changes something must come from our own pages, not from another site.
      if (request.method !== 'GET' && !url.pathname.startsWith('/api/payments/duitku/') && url.pathname !== '/api/jubelio/webhook') {
        const origin = request.headers.get('Origin');
        if (origin && origin !== url.origin) throw new HttpError(403, 'wrong_origin');
        if (request.headers.get('Sec-Fetch-Site') === 'cross-site') throw new HttpError(403, 'wrong_origin');
      }
      for (const [method, pattern, handler] of routes) {
        const m = url.pathname.match(pattern);
        if (m && request.method === method) return await handler(ctx, ...m.slice(1).map(decodeURIComponent));
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return json(ctx, e.status, { error: e.code, ...e.extra });
      console.error(e); // details stay in the log; the visitor gets nothing to learn from
      return json(ctx, 500, { error: 'server_error' });
    } finally {
      if (ctx.later.length) {
        const after = (async () => { for (const work of ctx.later) { try { await work(); } catch (e) { console.error(`after the answer: ${e && e.name ? e.name : 'error'}`); } } })();
        // With no execution context to hold it open (the Worker's code run directly, in a
        // test), the work is finished before the answer is handed back.
        if (execution && typeof execution.waitUntil === 'function') execution.waitUntil(after); else await after;
      }
    }
  },

  // Every few minutes: settle payments Duitku knows about and we do not (before anything is
  // released), return the stock of unpaid orders, forget finished sessions and old attempt records.
  async scheduled(event, env) {
    await ready(env.DB);
    await reconcile(env);
    await releaseExpired(env.DB, env);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()),
      env.DB.prepare('DELETE FROM rate_events WHERE at < ?').bind(Date.now() - DAY),
      env.DB.prepare('DELETE FROM auth_tokens WHERE expires_at < ?').bind(Date.now() - DAY),
      env.DB.prepare('DELETE FROM mail_outbox WHERE at < ?').bind(Date.now() - 7 * DAY),
    ]);
    try { await karier.round(env, siteOrigin(env)); } catch (e) { console.error(`karier: ${e && e.name}`); }
    // Last, so that nothing above waits for Jubelio: paid orders are delivered to it, the
    // stock of mapped items follows it, and delivered orders are asked about.
    if (jubelio.configured(env)) await jubelioRound(env);
    // TikTok Shop figures for the admin page: a look at the data repository, at most every half hour.
    if (tiktok.configured(env)) { try { await tiktok.refresh(env); } catch (e) { console.error(`tiktok data: ${e && e.name ? e.name : 'error'}`); } }
  },
};
