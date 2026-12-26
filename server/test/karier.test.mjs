// Job applications (src/karier.js): what is accepted, that nothing is lost or sent twice while
// Google is down, and that everything is deleted in time. The Worker's own code runs here
// against an in-memory SQLite, with a stand-in for the Apps Script that answers the way Google
// does (a redirect first).   node test/karier.test.mjs      Needs src/generated.js (any build).
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import worker from '../src/index.js';
import { QUESTIONS, closesAt, round, sheet } from '../src/karier.js';

let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };
console.error = () => {};

const sqlite = new DatabaseSync(':memory:');
function statement(q, params = []) {
  const exec = () => {
    const st = sqlite.prepare(q);
    if (/^\s*(SELECT|WITH)\b/i.test(q)) return { results: st.all(...params).map((r) => ({ ...r })), meta: { changes: 0 } };
    return { results: [], meta: { changes: Number(st.run(...params).changes) } };
  };
  return { exec, bind: (...p) => statement(q, p), first: async () => exec().results[0] ?? null, all: async () => exec(), run: async () => exec() };
}
const db = { prepare: (q) => statement(q), async batch(list) { sqlite.exec('BEGIN'); try { const out = list.map((s) => s.exec()); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; } } };

// The stand-in Google.
const KEY = 'kunci-tes-bukan-asli-0123456789';
const got = []; let mood = 'ok';
const google = createServer((req, res) => {
  if (req.url.startsWith('/hasil')) { res.setHeader('Content-Type', 'application/json'); res.end(decodeURIComponent(req.url.split('?')[1])); return; }
  let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
    if (mood === 'down') { res.statusCode = 500; res.end('<html>Error</html>'); return; }
    if (mood === 'signin') { res.setHeader('Content-Type', 'text/html'); res.end('<html>Sign in</html>'); return; }
    const data = JSON.parse(raw);
    const answer = data.key === KEY ? { ok: true } : { ok: false, error: 'key' };
    if (answer.ok) got.push(data);
    res.statusCode = 302; res.setHeader('Location', `/hasil?${encodeURIComponent(JSON.stringify(answer))}`); res.end();
  });
});
await new Promise((r) => google.listen(0, r));
const URL_ = `http://localhost:${google.address().port}/exec`;
const env = { DB: db, ENVIRONMENT: 'staging', KARIER_CLOSES: '2099-01-08T23:59:59+07:00', KARIER_SHEET: `${URL_}#${KEY}`, MAIL_OUTBOX: 'yes', ORDER_ALERT_TO: 'tim@example.com' };

const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(600, 7)]).toString('base64');
let n = 0;
const good = () => {
  n += 1;
  const body = { id: n.toString(16).padStart(32, '0'), setuju: true, situs: '', foto: jpeg };
  for (const q of QUESTIONS) body[q.key] = q.type === 'pick' ? q.options[0] : q.type === 'phone' ? '0812-3456 7890' : q.type === 'link' ? '' : `Jawaban ${q.key}`;
  return body;
};
const send = async (body, e = env, headers = {}) => {
  const res = await worker.fetch(new Request('http://localhost/api/karier', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.0.${n >> 8}.${n & 255}`, ...headers }, body: JSON.stringify(body) }), e);
  return { status: res.status, data: await res.json() };
};
const count = (q) => sqlite.prepare(q).get().n;
const due = () => sqlite.exec('UPDATE lamaran SET next_at = 0');

console.log('Sending');
const first = good(); first.kenapa = 'Baris satu\r\n\r\n\r\n\r\nbaris dua'; first.link = 'drive.google.com/abc';
let r = await send(first);
check('a complete application is accepted and reaches the Sheet', r.status === 201 && got.length === 1 && count("SELECT COUNT(*) n FROM lamaran WHERE state = 'sent'") === 1, JSON.stringify([r, got.length]));
const rows = Object.fromEntries(got[0]?.rows || []);
check('every question is passed on under its own words, in order', got[0].rows.length === QUESTIONS.length && got[0].rows.every(([l], i) => l === QUESTIONS[i].label) && new Set(QUESTIONS.map((q) => q.label)).size === QUESTIONS.length);
check('the number is tidied, paragraphs and a link without https:// are kept', rows['Nomor WhatsApp'] === '081234567890' && rows['Mengapa Anda ingin bekerja di Nexura?'] === 'Baris satu\n\nbaris dua' && rows['Link CV atau portofolio (opsional)'] === 'https://drive.google.com/abc', JSON.stringify(rows));
check('the screenshot arrives unchanged and is not kept twice', got[0].foto.data === jpeg && got[0].foto.type === 'image/jpeg' && count('SELECT COUNT(*) n FROM lamaran_foto') === 0);
r = await send(first);
check('sending the same form again is still one application', r.status === 201 && got.length === 1 && count('SELECT COUNT(*) n FROM lamaran') === 1);

console.log('Refused');
for (const [name, change, field] of [
  ['an empty answer', { belajar: '  ' }, 'belajar'], ['a choice that is not on the form', { g3: 'Lainnya' }, 'g3'], ['a phone number with letters', { wa: '0812abc4567' }, 'wa'],
  ['a script address as the link', { link: 'javascript:alert(1)' }, 'link'], ['no screenshot', { foto: '' }, 'foto'], ['a file that only claims to be a picture', { foto: Buffer.from('<html>'.repeat(100)).toString('base64') }, 'foto'],
  ['no consent', { setuju: false }, 'setuju'], ['an answer that is far too long', { kenapa: 'a'.repeat(1501) }, 'kenapa'], ['an answer that is not text', { nama: { a: 1 } }, 'nama'],
]) { r = await send({ ...good(), ...change }); check(name, r.status === 400 && r.data.field === field, JSON.stringify(r)); }
r = await send({ ...good(), foto: 'A'.repeat(1200 * 1024) });
check('a request over the size limit', r.status === 413, JSON.stringify(r));
r = await send(good(), env, { 'Sec-Fetch-Site': 'cross-site' });
check('a form on another website', r.status === 403);
const before = count('SELECT COUNT(*) n FROM lamaran');
r = await send({ ...good(), situs: 'http://spam' });
check('a program filling in the hidden field gets a yes, and nothing is kept', r.status === 201 && count('SELECT COUNT(*) n FROM lamaran') === before);
let last; for (let i = 0; i < 31; i += 1) last = await send(good(), env, { 'CF-Connecting-IP': '10.9.9.9' });
check('one address can send 30 an hour, not more', last.status === 429 && last.data.error === 'too_many_attempts');

console.log('When Google does not answer');
for (const m of ['down', 'signin']) {
  mood = m; const had = got.length; const one = good();
  r = await send(one);
  const row = sqlite.prepare('SELECT * FROM lamaran WHERE id = ?').get(one.id);
  check(`${m}: the applicant is told it arrived, and it waits with its screenshot`, r.status === 201 && row.state === 'pending' && row.tries === 1 && row.next_at > Date.now() && count('SELECT COUNT(*) n FROM lamaran_foto') === 1, JSON.stringify(row));
  await round(env, 'http://localhost');
  check(`${m}: it is not tried again before its time`, sqlite.prepare('SELECT tries FROM lamaran WHERE id = ?').get(one.id).tries === 1);
  mood = 'ok'; due(); await round(env, 'http://localhost');
  check(`${m}: the scheduled job delivers it once Google is back`, got.length === had + 1 && got.at(-1).id === one.id && got.at(-1).foto.data === jpeg && count("SELECT COUNT(*) n FROM lamaran WHERE state = 'pending'") === 0);
}
const off = { ...env, KARIER_SHEET: undefined };
const early = good(); r = await send(early, off); await round(off, 'http://localhost');
check('with no Sheet connected yet it is accepted and waits, untried', r.status === 201 && sqlite.prepare('SELECT tries FROM lamaran WHERE id = ?').get(early.id).tries === 0);
due(); await Promise.all([round(env, 'http://localhost'), round(env, 'http://localhost')]);
check('it goes out once the Sheet is connected, once, even with two jobs running', got.filter((g) => g.id === early.id).length === 1);
mood = 'down'; await send(good()); for (let i = 0; i < 5; i += 1) { due(); await round(env, 'http://localhost'); }
const mails = sqlite.prepare("SELECT * FROM mail_outbox WHERE event LIKE 'karier_stuck%'").all();
check('the team gets one notice a day when it keeps failing, with no applicant data in it', mails.length === 1 && !/Jawaban|0812/.test(mails[0].body), JSON.stringify(mails));
check('only a real Apps Script address with a proper key is used', sheet({ ENVIRONMENT: 'production', KARIER_SHEET: `https://script.google.com/macros/s/AKfy-c_b1/exec#${KEY}` }) && !sheet({ ENVIRONMENT: 'production', KARIER_SHEET: `${URL_}#${KEY}` }) && !sheet({ KARIER_SHEET: `https://evil.example/macros/s/a/exec#${KEY}` }) && !sheet({ KARIER_SHEET: 'https://script.google.com/macros/s/a/exec' }));

console.log('Closing');
check('by default it closes at the end of 8 January 2027, Jakarta time', closesAt({}) === Date.UTC(2027, 0, 8, 16, 59, 59));
const past = { ...env, KARIER_CLOSES: new Date(Date.now() - 1000).toISOString() };
r = await send(good(), past);
const status = await (await worker.fetch(new Request('http://localhost/api/karier'), past)).json();
check('after closing nothing is accepted and the page is told', r.status === 410 && status.open === false);
await round(past, 'http://localhost');
check('the applications stay for the three months after closing', count('SELECT COUNT(*) n FROM lamaran') > 0);
await round({ ...env, KARIER_CLOSES: new Date(Date.now() - 91 * 864e5).toISOString() }, 'http://localhost');
check('then all of it is deleted here', count('SELECT COUNT(*) n FROM lamaran') + count('SELECT COUNT(*) n FROM lamaran_foto') === 0);

google.close();
console.log(failed ? `\n${failed} FAILED, ${passed} passed` : `\nall ${passed} application checks passed`);
process.exit(failed ? 1 : 0);
