// TikTok Shop figures for the admin page, end to end, against the stand-in data repository in
// test/mock-datarepo.mjs.
//   node test/tiktok.test.mjs off <worker base> <mock base>
//       the Worker has NO data-repository token: the tab is off and nothing is read from anywhere
//   node test/tiktok.test.mjs on <worker base> <mock base>
//       the Worker has the stand-in's token, repository and address
import { execSync } from 'node:child_process';

const [PHASE, BASE, MOCK] = process.argv.slice(2);
const sql = (command) => execSync(`npx wrangler d1 execute nexura-staging --local --command "${command}"`, { cwd: new URL('..', import.meta.url), stdio: 'pipe', env: { ...process.env, CI: '1' } });
let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };
const mock = async (path, body) => (await fetch(MOCK + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const tick = async () => (await fetch(`${BASE}/cdn-cgi/handler/scheduled`)).status; // the every-5-minutes job

async function account(name, admin) {
  const email = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${PHASE}.${Date.now()}@example.com`;
  const res = await fetch(`${BASE}/api/auth/signup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, email, password: 'tiktok-tes-123' }) });
  if (res.status !== 201) throw new Error(`sign-up for the test failed: ${res.status}`);
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (admin) sql(`UPDATE users SET is_admin = 1 WHERE email = '${email}'`);
  return async (method, path, body, extra = {}) => {
    const r = await fetch(BASE + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie, ...extra }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch { /* not JSON */ }
    return { status: r.status, data };
  };
}
const admin = await account('Admin TikTok', true);
const buyer = await account('Pembeli Biasa', false);
const tt = async () => (await admin('GET', '/api/admin/tiktok')).data;
const again = async () => { sql('DELETE FROM rate_events'); return (await admin('POST', '/api/admin/tiktok/refresh', {})).data; };
const files = (calls) => calls.filter((c) => /contents\/data\/harian\/\d/.test(c)).length;

await mock('/__reset', {});

if (PHASE === 'off') {
  console.log('TikTok data: no token, so nothing happens');
  const view = await admin('GET', '/api/admin/tiktok');
  check('the tab is off, and says nothing else', view.status === 200 && JSON.stringify(view.data) === '{"on":false}', JSON.stringify(view.data));
  const push = await admin('POST', '/api/admin/tiktok/refresh', {});
  check('"read again" is refused while it is off', push.status === 409 && push.data.error === 'tiktok_off', JSON.stringify(push));
  check('the scheduled job runs', await tick() === 200);
  check('nothing was asked of the data repository', (await mock('/__state')).calls.length === 0);
  check('signed out: not shown', (await fetch(`${BASE}/api/admin/tiktok`)).status === 401);
  check('a buyer who is not an admin: not shown', (await buyer('GET', '/api/admin/tiktok')).status === 403);
} else {
  console.log('TikTok data: read from the data repository');
  sql('DELETE FROM tiktok_data');
  await mock('/__mode', {});
  await mock('/__day', { date: '2026-12-17' });
  const empty = await tt();
  check('before the first look: on, with no figures yet', empty.on === true && empty.data === null && empty.days.length === 0 && empty.repo === 'tes/data-tes', JSON.stringify(empty).slice(0, 200));
  check('...and looking at the tab does not itself fetch anything', (await mock('/__state')).calls.length === 0);

  check('the scheduled job runs', await tick() === 200);
  let state = await mock('/__state');
  check('it read the status, the latest day and the list of days', ['data/status.json', 'data/terbaru.json', 'data/harian?'].every((p) => state.calls.some((c) => c.includes(p))), state.calls.join(' '));
  check('...with the token, on the configured branch', state.refused === 0 && state.calls.every((c) => c.endsWith('?ref=main')), JSON.stringify(state));
  check('...and only four older days in one look', files(state.calls) === 4, String(files(state.calls)));
  let v = await tt();
  check('the latest day is shown: date and totals', v.data && v.data.date === '2026-12-17' && v.data.total.gmv === 17000000 && v.data.total.units === 170 && v.data.total.orders === 153, JSON.stringify(v.data && v.data.total));
  check('...with the usual day beside it (7 and 28 days)', v.data.avg7.gmv === 20000000 && v.data.avg7.units === 200 && v.data.avg28.units === 180.5);
  check('the recent days so far: the latest and four before it, newest first', v.days.length === 5 && v.days[0].date === '2026-12-17' && v.days[4].date === '2026-12-13' && v.days[1].gmv === 16000000, JSON.stringify(v.days));
  check('when it was read is kept', typeof v.readAt === 'number' && v.failed === null && v.server.ok === true && v.server.late === false && v.server.date === '2026-12-17', JSON.stringify(v.server));

  const before = (await mock('/__state')).calls.length;
  await tick(); await tick();
  check('the scheduled job does not look again within half an hour', (await mock('/__state')).calls.length === before);

  v = await again();
  check('"read again" looks at once, and brings the remaining days', v.days.length === 9 && v.days[8].date === '2026-12-09', String(v.days.length));
  const third = (await mock('/__state')).calls.length;
  v = await again();
  check('...after which no day file is asked for twice', files((await mock('/__state')).calls.slice(third)) === 0);

  console.log('What reaches the page');
  const whole = JSON.stringify(v);
  check('keys the page does not use are dropped (nothing marked RAHASIA comes through)', !whole.includes('RAHASIA') && !whole.includes('pembeli') && !whole.includes('product_id'), whole.match(/.{30}RAHASIA.{30}/)?.[0]);
  const delta = v.data.products.find((p) => p.name === 'Produk Delta');
  check('a figure the file does not have is "no figure", not zero', delta && delta.gmv === null && delta.units === null && delta.avg7 === null && delta.stock === 40 && delta.known === false, JSON.stringify(delta));
  const gama = v.data.products.find((p) => p.name === 'Produk Gama');
  check('...while a real zero stays zero', gama && gama.gmv === 0 && gama.units === 0 && gama.stock === 0 && gama.daysLeft === null, JSON.stringify(gama));
  check('sold out, part sold out, running low and the cheap units', v.data.soldOut.length === 1 && v.data.soldOut[0].reason === 'semua_varian_stok_0' && v.data.partOut[0].variants[0] === 'Merah' && v.data.low[0].daysLeft === 6.5 && v.data.safeDays === 7 && v.data.cheap.units === 3 && v.data.cheap.loss === 55750, JSON.stringify([v.data.soldOut, v.data.partOut, v.data.low, v.data.cheap]));
  const a = v.data.affiliate;
  check('affiliate sales: the day, the totals, the creators', a && a.date === '2026-12-18' && a.total.gmv === 8400000 && a.total.orders === 88 && a.total.creators === 3 && a.total.commission === 840000 && a.creators.length === 3 && a.creators[0].name === 'kreator.satu' && a.creators[0].videos === 4, JSON.stringify(a));
  check('...a name that is not a TikTok user name is kept out (the row stays, nameless)', a.creators[2].name === '' && a.creators[2].gmv === 400000 && !whole.includes('<script>'));
  const vid = v.data.videos;
  check('videos: the week, the one before it, the top and the rising', vid && vid.from === '2026-12-11' && vid.to === '2026-12-17' && vid.beforeFrom === '2026-12-04' && vid.rising.length === 2 && vid.rising[0].rise === 4000000 && vid.rising[1].fresh === true, JSON.stringify(vid && vid.rising));
  check('...a video without a proper id is left out', vid.top.length === 2 && vid.top.every((x) => /^\d+$/.test(x.id)), JSON.stringify(vid.top.map((x) => x.id)));

  console.log('The older script, a new day, and trouble');
  await mock('/__mode', { old: true });
  v = await again();
  check('a file from the older script: no affiliate and no videos, the rest as before', v.data.affiliate === null && v.data.videos === null && v.data.total.gmv === 17000000 && v.failed === null);
  await mock('/__mode', {});
  await mock('/__day', { date: '2026-12-18' });
  v = await again();
  check('a new day arrives: it is the latest, and the day before stays in the list', v.data.date === '2026-12-18' && v.days[0].date === '2026-12-18' && v.days[1].date === '2026-12-17' && v.data.affiliate !== null, JSON.stringify(v.days.slice(0, 2)));

  for (const [how, set, code] of [['the token is refused', { status: 401 }, 'unauthorized'], ['the token may not read this repository', { status: 403 }, 'unauthorized'], ['the file is not there', { status: 404 }, 'not_found'],
    ['GitHub limits the requests', { rateLimited: true }, 'rate_limited'], ['GitHub is down', { status: 502 }, 'server_error'], ['the file is not JSON', { notJson: true }, 'bad_answer']]) {
    await mock('/__mode', set);
    v = await again();
    check(`${how}: said as "${code}", and the last good figures stay`, v.failed && v.failed.code === code && typeof v.failed.at === 'number' && v.data.date === '2026-12-18' && v.days.length >= 9, JSON.stringify(v.failed));
  }
  check('...and no token or address is in what the page gets', !JSON.stringify(v).includes('token-tes') && !JSON.stringify(v).includes('localhost'));
  await mock('/__mode', {});
  v = await again();
  check('once it works again the failure is gone', v.failed === null && typeof v.readAt === 'number');

  await mock('/__mode', { serverFailed: true });
  v = await again();
  check('the server\'s own failed run is passed on, with its short note', v.server.ok === false && /Too many requests/.test(v.server.note) && v.failed === null, JSON.stringify(v.server));
  await mock('/__mode', { late: true });
  v = await again();
  check('a server that has not written for more than eight hours is "late"', v.server.ok === true && v.server.late === true && v.server.note === '');
  await mock('/__mode', {});
  await again();

  console.log('Who may');
  check('signed out: nothing', (await fetch(`${BASE}/api/admin/tiktok`)).status === 401 && (await fetch(`${BASE}/api/admin/tiktok/refresh`, { method: 'POST' })).status === 401);
  check('a buyer who is not an admin: nothing', (await buyer('GET', '/api/admin/tiktok')).status === 403 && (await buyer('POST', '/api/admin/tiktok/refresh', {})).status === 403);
  check('"read again" from another site is refused', (await admin('POST', '/api/admin/tiktok/refresh', {}, { Origin: 'https://lain.example' })).status === 403);
  sql('DELETE FROM rate_events');
  const tries = [];
  for (let i = 0; i < 7; i += 1) tries.push((await admin('POST', '/api/admin/tiktok/refresh', {})).status);
  check('"read again" is limited to six in a minute', tries.slice(0, 6).every((s) => s === 200) && tries[6] === 429, tries.join(','));
  sql('DELETE FROM rate_events');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
