// A stand-in for GitHub's "repository contents" API, for the tests of src/tiktok.js: the three
// kinds of file the Worker reads from the data repository (data/status.json, data/terbaru.json,
// data/harian/<day>.json) and the listing of data/harian.
//   node test/mock-datarepo.mjs <port> <token> <owner/name>
// The token is a made-up test value; nothing here ever talks to GitHub or TikTok.
//
// Control endpoints (tests only):
//   POST /__mode   {status?, rateLimited?, notJson?, old?, serverFailed?, late?, hang?}   kept until changed:
//                  status: every API call answers that HTTP status; rateLimited: 403 with
//                  x-ratelimit-remaining 0; notJson: files are not JSON; old: the latest file is the
//                  older script's (no affiliate, no video); serverFailed / late: what status.json says;
//                  hang: answers never arrive
//   POST /__day    {date}   the newest complete day moves to this date (its file appears too)
//   GET  /__state  {calls: [path...], refused: n}
import http from 'node:http';

const [port, TOKEN, REPO] = process.argv.slice(2);
let mode = {};
let calls = [];
let refused = 0;
let latest = '2026-12-17';

const dayBefore = (d, n) => new Date(Date.parse(d) - n * 864e5).toISOString().slice(0, 10);
const days = () => Array.from({ length: 9 }, (_, i) => dayBefore(latest, i)); // nine day files, newest first

// What the server's script writes (nexura-data, docs/CARA_KERJA.md), with made-up figures.
// Extra keys that must never reach a page are marked "RAHASIA".
function file(date, { old = false } = {}) {
  const n = Number(date.slice(8));
  const base = {
    skema_versi: 1, tanggal_data: date, dibuat_utc: `${date}T12:10:38Z`, cakupan: 'TikTok Shop, hanya agregat', mata_uang: 'IDR',
    rahasia: 'RAHASIA-tidak-boleh-tampil',
    total: { gmv: 1000000 * n, unit: 10 * n, pesanan: 9 * n, patokan_harian: null, vs_patokan_pct: null },
    rata_rata_harian: { '7_hari': { gmv: 20000000, unit: 200.0, mulai: dayBefore(date, 7), akhir: dayBefore(date, 1) }, '28_hari': { gmv: 18000000, unit: 180.5, mulai: dayBefore(date, 28), akhir: dayBefore(date, 1) }, catatan: 'x' },
    produk: [
      { product_id: '9000000000000000001', nama: 'Produk Alfa', di_config: true, status: 'aktif', unit: 120, gmv: 12000000, pesanan: 110, rata_7_hari: { gmv: 10000000, unit: 100.0 }, rata_28_hari: { gmv: 9000000, unit: 90.0 }, stok_total: 650, laju_unit_per_hari: 100.0, sisa_hari_stok: 6.5, varian: [{ sku: 'ALFA-Hitam', varian: 'Hitam', stok: 400 }], pembeli: ['RAHASIA Budi 0812'] },
      { product_id: '9000000000000000002', nama: 'Produk Beta <img src=x onerror=alert(1)>', di_config: true, status: 'aktif', unit: 50, gmv: 5000000, pesanan: 48, rata_7_hari: { gmv: 4000000, unit: 40.0 }, stok_total: 800, sisa_hari_stok: 20.0 },
      { product_id: '9000000000000000003', nama: 'Produk Gama', di_config: true, status: 'tidak_aktif_atau_tidak_ditemukan', unit: 0, gmv: 0, pesanan: 0, rata_7_hari: { gmv: 0, unit: 0.0 }, stok_total: 0, sisa_hari_stok: null },
      // The script could not read this one's sales: no figure at all, which is not the same as zero.
      { product_id: '9000000000000000004', nama: 'Produk Delta', di_config: false, status: 'aktif', stok_total: 40 },
    ],
    stok_aman_hari: 7,
    habis_total: [{ product_id: '9000000000000000003', nama: 'Produk Gama', alasan: 'semua_varian_stok_0' }],
    varian_habis: [{ product_id: '9000000000000000002', nama: 'Produk Beta', varian: ['Merah'], jumlah_varian: 2 }],
    stok_tipis: [{ product_id: '9000000000000000001', nama: 'Produk Alfa', stok_total: 650, laju_unit_per_hari: 100.0, dasar_laju: '7_hari', sisa_hari: 6.5 }],
    harga_sangat_rendah: { tanggal: dayBefore(date, -1), batas_harga: 1000, cakupan: 'pesanan affiliate saja', total_unit: 3, perkiraan_rugi: 55750, per_produk: [] },
    peringatan: ['HABIS TOTAL: Produk Gama', 'stok tipis: Produk Alfa (±6.5 hari)', 'patokan belum diisi (tambahkan kunci "patokan" di config.json)'],
  };
  if (old) return base;
  return {
    ...base,
    affiliate: {
      tanggal: dayBefore(date, -1), cakupan: 'pesanan affiliate', terpotong: false,
      total: { gmv: 8400000, unit: 95, pesanan: 88, komisi: 840000, kreator: 3 },
      per_kreator: [
        { kreator: 'kreator.satu', gmv: 5000000, unit: 50, pesanan: 45, komisi: 500000, video: 4 },
        { kreator: 'kreator_dua', gmv: 3000000, unit: 40, pesanan: 38, komisi: 300000, video: 2 },
        // Not a TikTok user name: the row stays, the name is not put in a link.
        { kreator: '"><script>alert(1)</script>', gmv: 400000, unit: 5, pesanan: 5, komisi: 40000, video: 1 },
      ],
    },
    video: {
      mulai: dayBefore(date, 6), akhir: date, pembanding_mulai: dayBefore(date, 13), pembanding_akhir: dayBefore(date, 7), jumlah: 3, terpotong: false,
      teratas: [
        { video_id: '7500000000000000001', judul: 'Cooler paling dingin #nexura', kreator: 'kreator.satu', diposting: '2026-12-01', tayangan: 250000, unit: 60, gmv: 6000000, gmv_sebelumnya: 2000000, naik_gmv: 4000000, baru: false },
        { video_id: '7500000000000000002', judul: 'Sarung jempol <b>anti licin</b>', kreator: 'kreator_dua', diposting: date, tayangan: 90000, unit: 30, gmv: 3000000, gmv_sebelumnya: 0, naik_gmv: 3000000, baru: true },
        { video_id: 'bukan-angka', judul: 'id video aneh', kreator: 'kreator_dua', tayangan: 1, unit: 1, gmv: 1, gmv_sebelumnya: 0, naik_gmv: 1, baru: false },
      ],
      naik: [
        { video_id: '7500000000000000001', judul: 'Cooler paling dingin #nexura', kreator: 'kreator.satu', diposting: '2026-12-01', tayangan: 250000, unit: 60, gmv: 6000000, gmv_sebelumnya: 2000000, naik_gmv: 4000000, baru: false },
        { video_id: '7500000000000000002', judul: 'Sarung jempol <b>anti licin</b>', kreator: 'kreator_dua', diposting: date, tayangan: 90000, unit: 30, gmv: 3000000, gmv_sebelumnya: 0, naik_gmv: 3000000, baru: true },
      ],
    },
  };
}

const status = () => ({
  skema_versi: 1,
  waktu_utc: new Date(Date.now() - (mode.late ? 30 : 1) * 3600 * 1000).toISOString().slice(0, 19) + 'Z',
  sukses: !mode.serverFailed,
  tanggal_data_terbaru: latest, data_berubah: true,
  pesan: mode.serverFailed ? 'RuntimeError: API performance gagal: code=36009002 Too many requests' : 'ok',
});

const body = (req) => new Promise((resolve) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } }); });
const send = (res, code, obj, headers = {}) => { const text = typeof obj === 'string' ? obj : JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(text); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__mode') { mode = await body(req); return send(res, 200, { ok: true }); }
  if (url.pathname === '/__day') { latest = (await body(req)).date; return send(res, 200, { ok: true }); }
  if (url.pathname === '/__state') return send(res, 200, { calls, refused });
  if (url.pathname === '/__reset') { calls = []; refused = 0; return send(res, 200, { ok: true }); }

  const prefix = `/repos/${REPO}/contents/`;
  calls.push(url.pathname + url.search);
  if (mode.hang) return; // never answers
  if (mode.rateLimited) return send(res, 403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
  if (mode.status) return send(res, mode.status, { message: 'made-up failure' });
  if (req.headers.authorization !== `Bearer ${TOKEN}` || !req.headers['user-agent']) { refused += 1; return send(res, 401, { message: 'Bad credentials' }); }
  if (!url.pathname.startsWith(prefix) || url.searchParams.get('ref') !== 'main') return send(res, 404, { message: 'Not Found' });
  const path = url.pathname.slice(prefix.length);
  if (mode.notJson && path !== 'data/harian') return send(res, 200, '<html>bukan JSON</html>');
  if (path === 'data/status.json') return send(res, 200, status());
  if (path === 'data/terbaru.json') return send(res, 200, file(latest, { old: mode.old }));
  if (path === 'data/harian') return send(res, 200, [...days().map((d) => ({ name: `${d}.json`, type: 'file', size: 12000 })), { name: 'catatan.txt', type: 'file' }, { name: '../../etc', type: 'file' }]);
  const m = path.match(/^data\/harian\/(\d{4}-\d{2}-\d{2})\.json$/);
  if (m && days().includes(m[1])) return send(res, 200, file(m[1], { old: true }));
  return send(res, 404, { message: 'Not Found' });
}).listen(Number(port), () => console.log(`mock data repository on ${port}`));
