/*
 * Job applications from /karier/.
 *
 * An application is saved here first (table `lamaran`, its picture in `lamaran_foto`) and then
 * handed to a Google Sheet, so nothing is lost while Google is slow, down, or not connected yet:
 * what has not arrived stays 'pending' and the scheduled job tries again.
 *
 * The Google side is a small Apps Script web app (server/google/lamaran.gs) that belongs to the
 * owner's own Google account. Its address and key come as ONE secret, set on the Worker in the
 * Cloudflare dashboard and never written in this repository:
 *     KARIER_SHEET = "https://script.google.com/macros/s/<id>/exec#<key>"
 * Without it applications are still accepted and wait in the database.
 *
 * The questions live in QUESTIONS below; karier/index.html shows the same words and
 * test/karier-pages.mjs checks that the two agree.
 */

import * as mailer from './mail.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CLOSES = '2027-01-08T23:59:59+07:00'; // KARIER_CLOSES overrides it (a time in the same form)
const KEEP_AFTER_CLOSING = 90 * DAY;        // the consent text on the page promises three months
const MAX_REQUEST = 1100 * 1024;            // the picture is shrunk in the browser first
const MAX_PICTURE = 1000 * 1000;           // as base64 text, which is how it is kept and passed on
const PER_IP_HOUR = 30;                     // phone networks put many people behind one address
const PER_DAY = 400;
const SEND_TIMEOUT_MS = 25000;
const MAX_WAIT = 6 * HOUR;

const line = (key, label, max, min = 1) => ({ key, label, type: 'line', min, max });
const area = (key, label, max = 1500, min = 2) => ({ key, label, type: 'area', min, max });
const pick = (key, label, options) => ({ key, label, type: 'pick', options });

export const QUESTIONS = [
  line('nama', 'Nama lengkap', 80, 2),
  { key: 'wa', label: 'Nomor WhatsApp', type: 'phone' },
  line('kota', 'Di mana Anda tinggal?', 80, 2),
  line('mulai', 'Kapan paling cepat bisa mulai?', 60, 2),
  line('gaji', 'Ekspektasi gaji per bulan', 40),
  { key: 'link', label: 'Link CV atau portofolio (opsional)', type: 'link' },
  pick('hybrid', 'Apakah Anda bisa bekerja hybrid di Serpong, Kab. Tangerang?', ['Ya', 'Tidak']),
  line('tonton', 'Streamer atau konten game apa yang sering Anda tonton?', 300, 2),
  line('game', 'Selain Mobile Legends, game apa lagi yang Anda mainkan?', 300),
  area('pengalaman', 'Apakah Anda pernah mengelola kreator, komunitas, atau affiliate? Ceritakan singkat. Belum pernah juga tidak apa-apa.'),
  pick('excel', 'Seberapa lancar Anda memakai Excel atau Google Sheets?', ['Belum bisa', 'Dasar', 'Lancar']),
  line('ai', 'Untuk apa Anda pernah memakai AI? Belum pernah juga tidak apa-apa.', 500),
  area('belajar', 'Ceritakan satu kemampuan yang Anda pelajari sendiri dari nol. Bagaimana proses dan hasilnya?'),
  area('ba', 'Seorang BA sudah dua minggu kurang live dan pesan Anda hanya dibaca. Apa langkah Anda?'),
  area('ab', 'Kreator A rajin live tetapi penjualannya kecil. Kreator B jarang live tetapi penjualannya besar. Siapa yang Anda prioritaskan, dan mengapa?'),
  area('konten', 'Menurut Anda, konten Mobile Legends seperti apa yang efektif untuk menjual sarung jempol?'),
  area('kenapa', 'Mengapa Anda ingin bekerja di Nexura?'),
  pick('g1', 'Mana yang lebih Anda hindari?', ['Ditolak orang lain', 'Dinilai tidak becus bekerja dan tidak punya pencapaian']),
  pick('g2', 'Dalam marketing, strategi mana yang Anda pilih?', ['Unik, jadi trendsetter, dan bikin gebrakan', 'ATM (amati, tiru, modifikasi) dari strategi yang sudah terbukti berhasil']),
  pick('g3', 'Tanpa memikirkan biaya, Anda lebih suka bekerja seperti apa?', ['Mengelola banyak orang yang berbeda sekaligus dalam tim besar', 'Memakai banyak automasi, tools, dan AI']),
  pick('g4', 'Anda membuat poster giveaway. Kapan poster itu Anda anggap siap naik?', ['Data dan pengamatan menunjukkan poster dengan pola seperti ini punya potensi', 'Anda suka editannya, percaya diri dengan copywriting-nya, dan konsepnya terasa kena']),
  pick('g5', 'Budget hanya cukup untuk satu pilihan. Mana yang Anda ambil?', ['Satu streamer besar yang langsung ramai', 'Sepuluh kreator kecil yang Anda bina dari awal']),
  area('g5x', 'Apa alasannya?', 1000),
  pick('g6', 'BA yang paling dekat dengan Anda dua bulan tidak capai target. Apa keputusan Anda?', ['Ikuti angka dan cari pengganti', 'Minta kompensasi konten dan bantu dia push, karena Anda tahu potensinya masih kurang ditonjolkan']),
  pick('g7', 'Campaign tayang besok, tetapi konsepnya masih terasa kurang. Apa yang Anda lakukan?', ['Tetap tayang tepat waktu, perbaiki sambil jalan', 'Mundurkan sehari supaya hasilnya maksimal']),
  pick('g8', 'Anda dan atasan punya ide berbeda untuk satu campaign. Apa yang Anda lakukan?', ['Jalankan ide atasan dulu, lalu evaluasi bersama dari hasilnya', 'Ajukan ide Anda beserta alasannya dulu, lalu putuskan bersama']),
  pick('g9', 'Saat menggarap sebuah konsep, cara kerja mana yang Anda pilih?', ['Buat konsep sendiri dengan kontrol penuh, baru dievaluasi di akhir', 'Kerjakan bersama tim dari awal sampai selesai']),
  area('g9x', 'Kenapa?', 1000),
];

export const closesAt = (env) => Date.parse(env.KARIER_CLOSES || CLOSES) || Date.parse(CLOSES);
export const isOpen = (env, now = Date.now()) => now <= closesAt(env);

/* ------------------------------ checking what came in ------------------------------ */

// Keeps line breaks (people write paragraphs), drops control characters and stray blanks.
const clean = (v) => (typeof v === 'string' ? v : '')
  .replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
  .replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// The answers as they will be stored, or { field } naming the first one that is not right.
export function checkAnswers(body) {
  const out = {};
  for (const q of QUESTIONS) {
    let v = clean(body[q.key]);
    if (q.type !== 'area') v = v.replace(/\n+/g, ' ');
    if (q.type === 'phone') {
      v = v.replace(/[\s().-]/g, '');
      if (!/^\+?\d{9,15}$/.test(v)) return { field: q.key };
    } else if (q.type === 'link') {
      if (v && !/^https?:\/\//i.test(v)) v = `https://${v}`;
      if (v && (v.length > 300 || !/^https?:\/\/[^\s/]+\.[^\s]{2,}$/i.test(v))) return { field: q.key };
    } else if (q.type === 'pick') {
      if (!q.options.includes(v)) return { field: q.key };
    } else if (v.length < q.min || v.length > q.max) return { field: q.key };
    out[q.key] = v;
  }
  return { answers: out };
}

// The picture, still as the base64 text it came in (nothing here needs its pixels). What it is
// gets judged by its first bytes, not by what the sender calls it.
export function readPicture(value) {
  if (typeof value !== 'string' || value.length < 200 || value.length > MAX_PICTURE || value.length % 4) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const head = atob(value.slice(0, 24));
  if (head.startsWith('\xFF\xD8\xFF')) return { data: value, type: 'image/jpeg' };
  if (head.startsWith('\x89PNG\r\n')) return { data: value, type: 'image/png' };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return { data: value, type: 'image/webp' };
  return null;
}

/* ------------------------------ the page's calls ------------------------------ */

// `tools`: json, HttpError, limit and record from index.js.
export function handlers({ json, HttpError, limit, record }) {
  return {
    async status(ctx) { return json(ctx, 200, { open: isOpen(ctx.env), closes: closesAt(ctx.env) }); },

    async apply(ctx) {
      if (!isOpen(ctx.env)) throw new HttpError(410, 'closed');
      const { request, db, env } = ctx;
      if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'json_only');
      if (Number(request.headers.get('Content-Length')) > MAX_REQUEST) throw new HttpError(413, 'too_large');
      await limit(db, `karier:${ctx.ip}`, PER_IP_HOUR, HOUR);
      const raw = await request.text();
      if (raw.length > MAX_REQUEST) throw new HttpError(413, 'too_large');
      let body;
      try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid_json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_json');

      // A field people never see: only a program fills it in. It gets the usual answer.
      if (typeof body.situs === 'string' && body.situs.trim()) return json(ctx, 201, { ok: true });

      if (typeof body.id !== 'string' || !/^[0-9a-f]{32}$/.test(body.id)) throw new HttpError(400, 'invalid_field', { field: 'id' });
      if (body.setuju !== true) throw new HttpError(400, 'invalid_field', { field: 'setuju' });
      const { answers, field } = checkAnswers(body);
      if (field) throw new HttpError(400, 'invalid_field', { field });
      const picture = readPicture(body.foto);
      if (!picture) throw new HttpError(400, 'invalid_field', { field: 'foto' });

      const now = Date.now();
      const today = await db.prepare('SELECT COUNT(*) AS n FROM lamaran WHERE at > ?').bind(now - DAY).first();
      if (today.n >= PER_DAY) throw new HttpError(429, 'too_many_attempts');
      // The page makes the id once per filled-in form, so pressing Kirim twice, or again after
      // a lost connection, is still one application. The first one stands.
      const [saved] = await db.batch([
        db.prepare("INSERT OR IGNORE INTO lamaran (id, at, answers, state, tries, next_at) VALUES (?, ?, ?, 'pending', 0, ?)").bind(body.id, now, JSON.stringify(answers), now),
        // Not for one that was already handed over: its picture would stay behind here.
        db.prepare("INSERT OR IGNORE INTO lamaran_foto (id, type, data) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM lamaran WHERE id = ? AND state = 'pending')").bind(body.id, picture.type, picture.data, body.id),
      ]);
      await record(db, `karier:${ctx.ip}`);
      if (saved.meta.changes) ctx.later.push(() => deliver(env, body.id));
      return json(ctx, 201, { ok: true });
    },
  };
}

/* ------------------------------ handing it to Google ------------------------------ */

export function sheet(env) {
  const [url, key] = String(env.KARIER_SHEET || '').trim().split('#');
  if (!url || !key || key.length < 20) return null;
  const google = /^https:\/\/script\.google\.com\/(a\/macros\/[^/]+|macros)\/s\/[\w-]+\/exec$/.test(url);
  const local = env.ENVIRONMENT !== 'production' && /^http:\/\/localhost:\d+\//.test(url); // the tests' stand-in
  return google || local ? { url, key } : null;
}

/* Sends one application. The row is claimed first (next_at moves on), so the request that saved
   it and the scheduled job never both send it; the script also ignores an id it already has. */
export async function deliver(env, id) {
  const to = sheet(env);
  if (!to) return 'off';
  const db = env.DB;
  const now = Date.now();
  const claim = await db.prepare("UPDATE lamaran SET tries = tries + 1, next_at = ? WHERE id = ? AND state = 'pending' AND next_at <= ?")
    .bind(now + 2 * MIN, id, now).run();
  if (!claim.meta.changes) return 'busy';
  const row = await db.prepare('SELECT l.*, f.type, f.data FROM lamaran l LEFT JOIN lamaran_foto f ON f.id = l.id WHERE l.id = ?').bind(id).first();
  const answers = JSON.parse(row.answers);
  let error = '';
  try {
    const response = await fetch(to.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: to.key,
        id,
        at: row.at,
        rows: QUESTIONS.map((q) => [q.label, answers[q.key] ?? '']),
        nama: answers.nama,
        foto: row.data ? { type: row.type, data: row.data } : null,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const text = await response.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* a Google error or sign-in page */ }
    if (!answer || answer.ok !== true) error = answer && answer.error ? `script: ${answer.error}` : `http ${response.status}`;
  } catch (e) { error = (e && e.name) || 'Error'; }

  if (!error) {
    // It is in the Sheet and the Drive folder now; the picture need not be kept twice.
    await db.batch([
      db.prepare("UPDATE lamaran SET state = 'sent', sent_at = ?, error = NULL WHERE id = ?").bind(Date.now(), id),
      db.prepare('DELETE FROM lamaran_foto WHERE id = ?').bind(id),
    ]);
    return 'sent';
  }
  const wait = Math.min(5 * MIN * 2 ** Math.min(row.tries - 1, 10), MAX_WAIT);
  await db.prepare('UPDATE lamaran SET next_at = ?, error = ? WHERE id = ?').bind(Date.now() + wait, String(error).slice(0, 200), id).run();
  console.error(`karier: not delivered (${String(error).slice(0, 80)})`); // no names in the log
  return 'failed';
}

/* The scheduled job's part: send what is waiting, tell the team when it keeps failing, and
   delete everything three months after closing. */
export async function round(env, origin) {
  const db = env.DB;
  const now = Date.now();
  if (now > closesAt(env) + KEEP_AFTER_CLOSING) {
    await db.batch([db.prepare('DELETE FROM lamaran_foto'), db.prepare('DELETE FROM lamaran')]);
    return;
  }
  if (!sheet(env)) return;
  const { results } = await db.prepare("SELECT id FROM lamaran WHERE state = 'pending' AND next_at <= ? ORDER BY at LIMIT 10").bind(now).all();
  for (const { id } of results) await deliver(env, id);
  const stuck = await db.prepare("SELECT COUNT(*) AS n FROM lamaran WHERE state = 'pending' AND tries >= 4").first();
  if (stuck.n) await mailer.karierStuck(env, origin, stuck.n);
}
