/*
 * TikTok Shop figures for the admin page (tab "TikTok").
 *
 * The website does not talk to TikTok. A script on the owner's server reads the shop's figures
 * from TikTok Shop's API a few times a day and commits them, as small JSON files of totals, to
 * a private GitHub repository (nexuragamingid/nexura-data, folder data/; its docs/CARA_KERJA.md
 * says what each key means). This module reads those files and keeps a tidied copy in the
 * database, so the admin page can show them without any browser holding a GitHub token.
 * Nothing here writes to GitHub or to TikTok, and nothing here is shown to a buyer.
 *
 * Settings (Cloudflare dashboard, per Worker):
 *   DATA_REPO_TOKEN    secret: a GitHub token that may READ the contents of that one repository
 *                      (a fine-grained token: Repository access = only nexura-data,
 *                      Permissions = Contents: Read-only). Nothing else is needed.
 *   DATA_REPO          plain, optional: "owner/name"; default nexuragamingid/nexura-data
 *   DATA_REPO_BRANCH   plain, optional: default main
 * Without the token `configured` is false: nothing is fetched and the tab says it is not
 * connected. DATA_REPO_BASE_URL is for the tests' stand-in and honoured for localhost alone.
 *
 * The files (written by nexura-data's laporan.py):
 *   data/terbaru.json            the latest day whose figures TikTok calls complete
 *   data/status.json             when the server last tried, and whether it worked
 *   data/harian/YYYY-MM-DD.json  one file per day, same shape as terbaru.json
 * Keys this module does not know are dropped; a key that is missing shows as "no figure",
 * never as zero.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const EVERY = 30 * MIN;         // the scheduled job looks at GitHub at most this often
const STALE = 8 * HOUR;         // the server exports every 6 hours: later than this is "late"
const MAX_FILE = 400 * 1024;
const HISTORY_DAYS = 35;        // days of totals kept for the table of recent days
const BACKFILL_PER_ROUND = 4;   // older day files fetched per look, so a first run stays small
const TIMEOUT = 10000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const REPO = /^[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9_.\/-]{1,80}$/;

export const configured = (env) => Boolean(env.DATA_REPO_TOKEN);
export const repoName = (env) => (REPO.test(String(env.DATA_REPO || '')) ? String(env.DATA_REPO) : 'nexuragamingid/nexura-data');
const branchName = (env) => (BRANCH.test(String(env.DATA_REPO_BRANCH || '')) ? String(env.DATA_REPO_BRANCH) : 'main');
const localBase = (env) => (env.DATA_REPO_BASE_URL && /^http:\/\/localhost:\d+$/.test(env.DATA_REPO_BASE_URL) ? env.DATA_REPO_BASE_URL : null);
const baseUrl = (env) => localBase(env) || 'https://api.github.com';

/* ------------------------------ reading a file from the repository ------------------------------ */

class ReadError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status || null; }
}

/* One file or folder listing of the repository, as parsed JSON. What can go wrong is named:
   unauthorized (the token is wrong, expired, or may not read this repository), not_found,
   rate_limited, server_error, unreachable, bad_answer (too large, or not JSON). */
async function read(env, path) {
  const url = `${baseUrl(env)}/repos/${repoName(env)}/contents/${path}?ref=${encodeURIComponent(branchName(env))}`;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT);
  let res;
  try {
    res = await fetch(url, {
      signal: stop.signal,
      headers: {
        Authorization: `Bearer ${env.DATA_REPO_TOKEN}`,
        Accept: 'application/vnd.github.raw+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'nexura-website',
      },
    });
  } catch {
    clearTimeout(timer);
    throw new ReadError('unreachable');
  }
  try {
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) throw new ReadError('rate_limited', res.status);
    if (res.status === 401 || res.status === 403) throw new ReadError('unauthorized', res.status);
    if (res.status === 404) throw new ReadError('not_found', 404);
    if (res.status >= 500) throw new ReadError('server_error', res.status);
    if (!res.ok) throw new ReadError('bad_answer', res.status);
    if (Number(res.headers.get('Content-Length')) > MAX_FILE) throw new ReadError('bad_answer', res.status);
    const text = await res.text();
    if (text.length > MAX_FILE) throw new ReadError('bad_answer', res.status);
    try { return JSON.parse(text); } catch { throw new ReadError('bad_answer', res.status); }
  } catch (e) {
    if (e instanceof ReadError) throw e;
    throw new ReadError('unreachable');
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ tidying what was read ------------------------------ */

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const str = (x, max = 120) => (typeof x === 'string' ? x.slice(0, max) : '');
const list = (x, max) => (Array.isArray(x) ? x.slice(0, max).filter((v) => v && typeof v === 'object') : []);
const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
const day = (x) => (typeof x === 'string' && DAY.test(x) ? x : null);
// A TikTok user name as it may be put in a link: letters, digits, dot, underscore.
const handle = (x) => (typeof x === 'string' && /^[A-Za-z0-9._]{1,40}$/.test(x) ? x : '');
const digits = (x) => (typeof x === 'string' && /^\d{1,30}$/.test(x) ? x : '');

const videoRow = (v) => ({
  id: digits(String(v.video_id ?? '')),
  title: str(v.judul, 140),
  creator: handle(v.kreator),
  posted: str(v.diposting, 20),
  views: num(v.tayangan),
  units: num(v.unit),
  gmv: num(v.gmv),
  before: num(v.gmv_sebelumnya),
  rise: num(v.naik_gmv),
  fresh: v.baru === true,
});

/* A day's file -> what the admin page gets. null when it is not such a file. */
export function tidy(d) {
  d = obj(d);
  if (!day(d.tanggal_data)) return null;
  const total = obj(d.total);
  const avg = obj(d.rata_rata_harian);
  const cheap = obj(d.harga_sangat_rendah);
  const aff = d.affiliate && typeof d.affiliate === 'object' ? obj(d.affiliate) : null;
  const vid = d.video && typeof d.video === 'object' ? obj(d.video) : null;
  return {
    date: d.tanggal_data,
    made: str(d.dibuat_utc, 30),
    total: { gmv: num(total.gmv), units: num(total.unit), orders: num(total.pesanan), target: num(obj(total.patokan_harian).gmv), vsTarget: num(obj(total.vs_patokan_pct).rata_7_hari) },
    avg7: { gmv: num(obj(avg['7_hari']).gmv), units: num(obj(avg['7_hari']).unit) },
    avg28: { gmv: num(obj(avg['28_hari']).gmv), units: num(obj(avg['28_hari']).unit) },
    products: list(d.produk, 80).map((p) => ({
      name: str(p.nama, 80), status: str(p.status, 60), known: p.di_config !== false,
      units: num(p.unit), gmv: num(p.gmv), orders: num(p.pesanan),
      avg7: num(obj(p.rata_7_hari).unit),
      stock: num(p.stok_total), daysLeft: num(p.sisa_hari_stok),
    })),
    soldOut: list(d.habis_total, 80).map((x) => ({ name: str(x.nama, 80), reason: str(x.alasan, 60) })),
    partOut: list(d.varian_habis, 80).map((x) => ({ name: str(x.nama, 80), variants: (Array.isArray(x.varian) ? x.varian : []).slice(0, 20).map((v) => str(v, 60)).filter(Boolean), of: num(x.jumlah_varian) })),
    low: list(d.stok_tipis, 80).map((x) => ({ name: str(x.nama, 80), stock: num(x.stok_total), daysLeft: num(x.sisa_hari) })),
    safeDays: num(d.stok_aman_hari),
    cheap: day(cheap.tanggal) ? { date: cheap.tanggal, limit: num(cheap.batas_harga), units: num(cheap.total_unit), loss: num(cheap.perkiraan_rugi) } : null,
    warnings: (Array.isArray(d.peringatan) ? d.peringatan : []).slice(0, 30).map((w) => str(w, 300)).filter(Boolean),
    // Affiliate sales and videos are written by a newer version of the server's script; a file
    // from the older one has neither, and the page says so.
    affiliate: aff && day(aff.tanggal) ? {
      date: aff.tanggal,
      total: { gmv: num(obj(aff.total).gmv), units: num(obj(aff.total).unit), orders: num(obj(aff.total).pesanan), commission: num(obj(aff.total).komisi), creators: num(obj(aff.total).kreator) },
      creators: list(aff.per_kreator, 40).map((c) => ({ name: handle(c.kreator), gmv: num(c.gmv), units: num(c.unit), orders: num(c.pesanan), commission: num(c.komisi), videos: num(c.video) })),
      cut: aff.terpotong === true,
    } : null,
    videos: vid && day(vid.mulai) && day(vid.akhir) ? {
      from: vid.mulai, to: vid.akhir, beforeFrom: day(vid.pembanding_mulai), beforeTo: day(vid.pembanding_akhir),
      count: num(vid.jumlah), cut: vid.terpotong === true,
      top: list(vid.teratas, 30).map(videoRow).filter((v) => v.id),
      rising: list(vid.naik, 20).map(videoRow).filter((v) => v.id),
    } : null,
  };
}

const dayTotals = (t) => ({ gmv: t.total.gmv, units: t.total.units, orders: t.total.orders });

function tidyStatus(s) {
  s = obj(s);
  const at = Date.parse(str(s.waktu_utc, 30));
  return { at: Number.isFinite(at) ? at : null, ok: s.sukses === true, date: day(s.tanggal_data_terbaru), note: s.sukses === true ? '' : str(s.pesan, 200) };
}

/* ------------------------------ the copy in the database ------------------------------ */

const get = async (db, key) => {
  const row = await db.prepare('SELECT value FROM tiktok_data WHERE key = ?').bind(key).first();
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
};
const put = (db, key, value, now) => db.prepare('INSERT OR REPLACE INTO tiktok_data (key, value, at) VALUES (?, ?, ?)').bind(key, JSON.stringify(value), now);

/* Look at the repository and bring the copy up to date. Looks at most every EVERY unless
   `force`. A failed look changes nothing but the note of the failure: the last good figures
   stay. Answers true when it looked and it worked. */
export async function refresh(env, { force = false } = {}) {
  if (!configured(env)) return false;
  const db = env.DB;
  const now = Date.now();
  const state = (await get(db, 'state')) || {};
  if (!force && state.triedAt && now - state.triedAt < EVERY) return false;
  // The time of this look is written first, so two runs close together do not both go out.
  await put(db, 'state', { ...state, triedAt: now }, now).run();
  try {
    const [status, latest] = [tidyStatus(await read(env, 'data/status.json')), tidy(await read(env, 'data/terbaru.json'))];
    if (!latest) throw new ReadError('bad_answer');
    const writes = [put(db, 'status', status, now), put(db, 'latest', latest, now), put(db, `day:${latest.date}`, dayTotals(latest), now)];
    // Older days, a few per look: only the totals are kept.
    let filled = 0;
    try {
      const have = new Set((await db.prepare("SELECT key FROM tiktok_data WHERE key LIKE 'day:%'").all()).results.map((r) => r.key.slice(4)));
      const cutoff = new Date(Date.parse(latest.date) - HISTORY_DAYS * 24 * HOUR).toISOString().slice(0, 10);
      const names = (await read(env, 'data/harian')).map((f) => String(f && f.name || '').replace(/\.json$/, '')).filter((n) => DAY.test(n) && n >= cutoff && n < latest.date && !have.has(n));
      for (const name of names.sort().reverse().slice(0, BACKFILL_PER_ROUND)) {
        const t = tidy(await read(env, `data/harian/${name}.json`));
        if (t && t.date === name) { writes.push(put(db, `day:${name}`, dayTotals(t), now)); filled += 1; }
      }
    } catch { /* history is a nicety: the latest day is what matters */ }
    writes.push(db.prepare("DELETE FROM tiktok_data WHERE key LIKE 'day:%' AND key < ?").bind(`day:${new Date(Date.parse(latest.date) - HISTORY_DAYS * 24 * HOUR).toISOString().slice(0, 10)}`));
    writes.push(put(db, 'state', { triedAt: now, okAt: now, filled }, now));
    await db.batch(writes);
    return true;
  } catch (e) {
    const error = e instanceof ReadError ? { code: e.code, status: e.status } : { code: 'error' };
    await put(db, 'state', { ...state, triedAt: now, failedAt: now, error }, now).run();
    return false;
  }
}

/* What the admin page's tab shows. */
export async function view(env) {
  if (!configured(env)) return { on: false };
  const db = env.DB;
  const [state, status, latest, days] = [await get(db, 'state'), await get(db, 'status'), await get(db, 'latest'),
    (await db.prepare("SELECT key, value FROM tiktok_data WHERE key LIKE 'day:%' ORDER BY key DESC LIMIT 14").all()).results];
  const now = Date.now();
  const failed = state && state.failedAt && (!state.okAt || state.failedAt > state.okAt) ? { at: state.failedAt, ...(state.error || { code: 'error' }) } : null;
  return {
    on: true,
    repo: repoName(env),
    readAt: state && state.okAt ? state.okAt : null,
    failed,
    // The server's own word on its last run, and whether that run is overdue.
    server: status ? { ...status, late: status.at == null || now - status.at > STALE } : null,
    data: latest || null,
    days: days.map((r) => { try { return { date: r.key.slice(4), ...JSON.parse(r.value) }; } catch { return null; } }).filter(Boolean),
  };
}
