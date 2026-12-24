// The policy pages (drafts) in Chrome: each loads without script errors, is marked as a draft
// with its open questions visible, and every page's footer links reach them.
//   node test/policy-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const POLICIES = [
  ['kebijakan-privasi/', 'Kebijakan Privasi'],
  ['syarat-ketentuan/', 'Syarat & Ketentuan'],
  ['pengembalian/', 'Pengembalian & Refund'],
];
const squash = (t) => t.replace(/\s+/g, '');
const read0 = async (path) => (await fetch(`${BASE}/${path}`)).text();
// Every page with the site footer (the scan page and the admin page have none).
const PAGES = ['', 'produk/', 'produk/detail/?id=reflex', 'keranjang/', 'checkout/', 'pembayaran/', 'pembayaran/berhasil/', 'masuk/', 'daftar/', 'akun/', 'faq/', 'hubungi-kami/', 'karier/', ...POLICIES.map(([path]) => path)];

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = [];
const broken = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('response', (r) => { if (r.url().startsWith(BASE) && r.status() >= 400) broken.push(`${r.status()} ${r.url()}`); });
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });

console.log('The pages');
for (const [path, title] of POLICIES) {
  errors.length = 0; broken.length = 0;
  const res = await page.goto(BASE + '/' + path, { waitUntil: 'networkidle0' });
  const seen = await page.evaluate(() => ({
    h1: document.querySelector('main h1')?.textContent.replace(/\s+/g, ''), // the headline breaks its line with a <br>
    title: document.title,
    draft: (() => { const n = document.querySelector('.legal__draft'); return !!n && n.getBoundingClientRect().height > 0 && /Draf/.test(n.textContent); })(),
    blanks: [...document.querySelectorAll('.legal__fill')].filter((n) => /^\[ISI: .+\]$/.test(n.textContent.trim()) && n.getBoundingClientRect().height > 0).length,
    marks: document.querySelectorAll('.legal__fill').length,
    strayBlanks: (document.querySelector('main').textContent.match(/\[ISI:/g) || []).length,
    text: document.querySelector('main').textContent.replace(/\s+/g, ' '),
    scripted: !!document.querySelector('main h1.is-worded') && !!document.querySelector('[data-account-link]')?.getAttribute('aria-label'),
    header: !!document.querySelector('header.site-header'), footer: !!document.querySelector('footer.site-footer'),
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    robots: document.querySelector('meta[name="robots"]')?.content || '',
    html: document.documentElement.outerHTML,
  }));
  check(`${title}: loads, with the site's header and footer`, res.status() === 200 && seen.h1 === squash(title) && seen.title.startsWith(title) && seen.header && seen.footer, JSON.stringify({ s: res.status(), h1: seen.h1 }));
  check('...the page\'s scripts ran, with no script errors and nothing missing', seen.scripted && errors.length === 0 && broken.length === 0, [...errors, ...broken].join(' | '));
  check('...it is final: no draft note, nothing left to fill in, and not hidden from search engines by its own markup', !seen.draft && seen.marks === 0 && seen.strayBlanks === 0 && !/draf/i.test(seen.text) && !/noindex/.test(seen.robots), JSON.stringify({ draft: seen.draft, marks: seen.marks, inText: seen.strayBlanks, robots: seen.robots }));
  check('...it is dated, and gives the customer-service email', /Terakhir diperbarui: \d{1,2} \w+ 20\d\d/.test(seen.text) && seen.text.includes('support@nexuragear.com'), seen.text.slice(0, 200));
  check('...and does not send anyone to WhatsApp (there is no customer-service number yet)', !/wa\.me|\+62 12 4567/.test(seen.html));
  check('...it names the legal entity and its address', seen.text.includes('CV Nexura Gaming Indonesia') && seen.text.includes('Ruko Melody 2 Summarecon Serpong MLDD No. 27, Medang, Pagedangan, Kab. Tangerang, Banten 15334'));
  check('...and fits a phone screen', !seen.overflow);
  await page.screenshot({ path: `${OUT}/kebijakan-${path.replace('/', '')}.png`, fullPage: true });
}
await page.goto(`${BASE}/kebijakan-privasi/`, { waitUntil: 'networkidle0' });
const privacy = await page.$eval('main', (n) => n.textContent.replace(/\s+/g, ' '));
check('Kebijakan Privasi states what the site does: hashed passwords, QRIS through Duitku, Cloudflare, both cookies', ['hash', 'Duitku', 'QRIS', 'Cloudflare', 'nx_session', 'nx_guest'].every((w) => privacy.includes(w)));

console.log('The app privacy page and the short contact address');
{
  errors.length = 0; broken.length = 0;
  const res = await page.goto(`${BASE}/appsprivacy/`, { waitUntil: 'networkidle0' });
  const app = await page.evaluate(() => ({ h1: document.querySelector('main h1')?.textContent.replace(/\s+/g, ''), text: document.querySelector('main').textContent.replace(/\s+/g, ' '), scripted: !!document.querySelector('main h1.is-worded'), header: !!document.querySelector('header.site-header'), footer: !!document.querySelector('footer.site-footer'), overflow: document.documentElement.scrollWidth > window.innerWidth }));
  check('Privasi Aplikasi Nexura Gear loads with the header and footer, scripts ran, nothing broken, fits a phone', res.status() === 200 && app.h1 === 'PrivasiAplikasiNexuraGear' && app.header && app.footer && app.scripted && errors.length === 0 && broken.length === 0 && !app.overflow, JSON.stringify({ s: res.status(), h1: app.h1, errors, broken }));
  check('...dated, names the entity and address, the support email, FrostNova, Bluetooth, no account, no internet, and has an English version', /Terakhir diperbarui: 17 Desember 2026/.test(app.text) && ['CV Nexura Gaming Indonesia', 'Ruko Melody 2 Summarecon Serpong MLDD No. 27, Medang, Pagedangan, Kab. Tangerang, Banten 15334', 'support@nexuragear.com', 'FrostNova', 'Bluetooth', 'nggak butuh akun', 'nggak terhubung ke internet', 'English version', 'does not connect to the internet'].every((w) => app.text.includes(w)));
  await page.screenshot({ path: `${OUT}/appsprivacy.png`, fullPage: true });
  const linked = await read0('kebijakan-privasi/');
  check('the website privacy page links to it', linked.includes('../appsprivacy/'));
  const bare = await fetch(`${BASE}/appsprivacy`, { redirect: 'follow' });
  check('/appsprivacy (no slash) opens the app privacy page', bare.status === 200 && new URL(bare.url).pathname === '/appsprivacy/' && (await bare.text()).includes('Privasi Aplikasi'), `${bare.status} ${bare.url}`);
  for (const short of ['contact', 'contact/']) {
    const r = await fetch(`${BASE}/${short}`, { redirect: 'manual' });
    check(`/${short} sends people to Hubungi Kami`, r.status === 301 && new URL(r.headers.get('location'), BASE).pathname === '/hubungi-kami/', `${r.status} ${r.headers.get('location')}`);
  }
}

console.log('What the owner has decided is written in');
const read = async (path) => { await page.goto(`${BASE}/${path}`, { waitUntil: 'networkidle0' }); return page.evaluate(() => ({ text: document.querySelector('main').textContent.replace(/\s+/g, ' '), blanks: [...document.querySelectorAll('.legal__fill')].map((n) => n.textContent.trim()) })); };
const has = (doc, ...parts) => parts.every((t) => doc.text.includes(t));
const HOURS = 'setiap hari, 09.00–23.59 WIB';
const SHIPS_FROM = 'Ruko Bolsena, Jl. Boulevard Bolsena Blok A No. 22, Gading Serpong, Kab. Tangerang, Banten 15810';
const retur = await read('pengembalian/');
check('Pengembalian: a complaint within 7 days of the parcel being received', has(retur, 'paling lambat 7 hari sejak paket diterima'), retur.text.slice(600, 900));
check('...accepted for: items missing, defective, damaged, not as ordered', has(retur, 'Isi paket kurang', 'Barang cacat.', 'Barang rusak.', 'Barang nggak sesuai pesanan.'));
check('...not for a change of mind or a wrong choice (colour, model)', has(retur, 'Berubah pikiran, atau salah pilih dari pembeli (misalnya warna atau model), nggak bisa jadi alasan pengembalian'));
check('...return shipping is on Nexura for an accepted reason', has(retur, 'Ongkos kirim pengembalian ditanggung Nexura kalau pengembaliannya karena salah satu alasan yang diterima di atas (kesalahan dari toko)'));
check('...fan coolers carry a one-month warranty; nothing else has a separate one', has(retur, 'Fan cooler bergaransi 1 bulan sejak paket diterima', 'Produk lain nggak punya garansi terpisah'));
check('...complaints are processed in 1–3 working days; customer service hours', has(retur, 'kami proses dalam 1–3 hari kerja', HOURS));
check('...proof is an unbroken unboxing video; cut hydrogel only when the fault is the shop\'s', has(retur, 'video saat membuka paket, direkam tanpa terputus', 'Hydrogel yang sudah dipotong hanya bisa dikembalikan kalau cacat, atau kalau potongannya beda dari tipe HP yang kamu tulis'));
check('...a replacement first, a refund by transfer in 3–7 working days; returns go to Ruko Bolsena', has(retur, 'mengirim barang pengganti lebih dulu', 'dalam 3–7 hari kerja setelah barang yang dikembalikan kami terima dan periksa', `kirim barangnya ke: ${SHIPS_FROM}`));
check('...and nothing is left open', retur.blanks.length === 0, `${retur.blanks.length}: ${retur.blanks.join(' ')}`);
const syarat = await read('syarat-ketentuan/');
check('Syarat & Ketentuan: QRIS only, no cash on delivery', has(syarat, 'hanya lewat QRIS', 'nggak melayani bayar di tempat (COD)'));
check('...delivery takes about 2–10 days depending on the location; where parcels ship from', has(syarat, 'sekitar 2–10 hari, tergantung lokasi kamu', `Paket dikirim dari ${SHIPS_FROM}`));
check('...customer service hours; the returns terms in short', has(syarat, HOURS, 'paling lambat 7 hari sejak paket diterima', 'fan cooler bergaransi 1 bulan sejak paket diterima'));
check('...nothing is left open, and nothing is said on what the owner has not decided (tax, liability, governing law)', syarat.blanks.length === 0 && !/PPN|pajak|tanggung jawab penjual|hukum yang berlaku/i.test(syarat.text), `${syarat.blanks.length}`);
const privasi = await read('kebijakan-privasi/');
check('Kebijakan Privasi: customer service hours; nothing left open; data questions go to the support email', has(privasi, HOURS, 'support@nexuragear.com', 'disimpan selama akunmu masih ada') && privasi.blanks.length === 0, `${privasi.blanks.length}`);
for (const [name, doc] of [['Pengembalian', retur], ['Syarat & Ketentuan', syarat], ['Kebijakan Privasi', privasi]]) {
  check(`${name}: the registered address is unchanged, and no law is cited or compliance claimed`, has(doc, 'Ruko Melody 2 Summarecon Serpong MLDD No. 27, Medang, Pagedangan, Kab. Tangerang, Banten 15334') && !/Undang-Undang|\bUU\b|\bPasal\b|Peraturan (Pemerintah|Menteri)|sesuai (dengan )?(hukum|peraturan)|mematuhi/i.test(doc.text.replace(/\[ISI:[^\]]*\]/g, '')));
}

console.log('Footer links');
// ...and, beside them, the two help pages, which nothing else on the site linked to.
const HELP = [['faq/', 'FrequentlyAskedQuestions'], ['hubungi-kami/', 'HubungiKami']];
const want = [...POLICIES, ...HELP].map(([path]) => `${BASE}/${path}`);
for (const path of PAGES) {
  const html = await (await fetch(`${BASE}/${path}`)).text();
  const nav = (html.match(/<nav class="footer__legal"[\s\S]*?<\/nav>/) || [''])[0];
  const links = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => new URL(m[1], `${BASE}/${path}`).href);
  const statuses = await Promise.all(links.map(async (u) => (await fetch(u)).status));
  check(`/${path}: the footer links to the three policy pages, FAQ and Hubungi Kami, and each opens`, links.join() === want.join() && statuses.every((s) => s === 200), `${links.join()} ${statuses.join()}`);
}
await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
for (const [path, title] of POLICIES) {
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.$eval(`.footer__legal a[href$="${path}"]`, (a) => a.click())]);
  check(`a click on "${title}" in the footer opens it`, page.url() === `${BASE}/${path}` && (await page.$eval('main h1', (n) => n.textContent.replace(/\s+/g, ''))) === squash(title), page.url());
  await page.goBack({ waitUntil: 'load' });
}
for (const [path, h1] of HELP) {
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.$eval(`.footer__legal a[href$="${path}"]`, (a) => a.click())]);
  check(`a click on "${path}" in the footer opens it`, page.url() === `${BASE}/${path}` && (await page.$eval('main h1', (n) => n.textContent.replace(/\s+/g, ''))) === h1, `${page.url()} ${await page.$eval('main h1', (n) => n.textContent.replace(/\s+/g, ''))}`);
  await page.goBack({ waitUntil: 'load' });
}
const legal = await page.evaluate(() => { const nav = document.querySelector('.footer__legal'); const tops = [...nav.querySelectorAll('a')].map((a) => getComputedStyle(a).color + getComputedStyle(a).fontSize); return { same: new Set(tops).size === 1, n: tops.length, over: document.documentElement.scrollWidth > innerWidth }; });
check('the two new links look like the policy links beside them, and the footer still fits a phone', legal.same && legal.n === 5 && !legal.over, JSON.stringify(legal));
await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
await page.goto(`${BASE}/faq/`, { waitUntil: 'networkidle0' });
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await new Promise((r) => setTimeout(r, 400));
await page.screenshot({ path: `${OUT}/kebijakan-footer-desktop.png` });

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall policy page checks passed');
process.exit(failed ? 1 : 0);
