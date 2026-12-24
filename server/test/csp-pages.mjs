// Opens every page (and the states that load something extra) in Chrome and fails if the
// browser reports anything refused by the Content-Security-Policy, or if the policy is missing.
//   node test/csp-pages.mjs <base url>
import puppeteer from 'puppeteer-core';
const [BASE] = process.argv.slice(2);
const PAGES = ['/', '/produk/', '/produk/detail/?id=iceglow', '/produk/detail/?id=hydrogel-matte', '/keranjang/', '/checkout/', '/pembayaran/', '/pembayaran/berhasil/',
  '/masuk/', '/daftar/', '/akun/', '/faq/', '/hubungi-kami/', '/karier/', '/scan/', '/admin/', '/kebijakan-privasi/', '/appsprivacy/', '/syarat-ketentuan/', '/pengembalian/', '/halaman-yang-nggak-ada/'];
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await browser.newPage();
const refused = [];
page.on('console', (m) => { if (/Content Security Policy|Refused to /i.test(m.text())) refused.push(`${page.url()} :: ${m.text().slice(0, 200)}`); });
await page.setViewport({ width: 1366, height: 768 });

const first = await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
const policy = first.headers()['content-security-policy'] || '';
check('pages are served with a policy that allows only this site\'s own scripts', /script-src 'self'(;|$)/.test(policy) && !/unsafe-eval/.test(policy) && /object-src 'none'/.test(policy) && /frame-ancestors 'none'/.test(policy), policy);

// As a signed-in buyer with a cart, an address and a paid order, so every page draws its full state.
await page.goto(BASE + '/daftar/', { waitUntil: 'networkidle0' });
await page.type('#up-name', 'Cek Kebijakan'); await page.type('#up-email', `csp.${Date.now()}@example.com`);
await page.type('#up-password', 'rahasia-csp-1'); await page.type('#up-password2', 'rahasia-csp-1');
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-signup-form] [type="submit"]', (b) => b.click())]);
await page.evaluate(async () => {
  await fetch('/api/me/addresses', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ addresses: [{ name: 'Cek Kebijakan', phone: '081234567890', street: 'Jl. Uji No. 3', city: 'Tangerang', postal: '15334' }] }) });
  localStorage.setItem('nexura-cart-v1', JSON.stringify([{ id: 'vortex', color: 'ungu', qty: 1, checked: true, phone: '' }]));
});
for (const path of PAGES) {
  await page.goto(BASE + path, { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 700));
  if (path === '/checkout/') { // go on to a real payment page, with its drawn QR or placeholder
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }).catch(() => {}), page.$eval('[data-co-submit]', (b) => b.click())]);
    await new Promise((r) => setTimeout(r, 700));
  }
}
// A profile photo is drawn from a data: picture.
await page.goto(BASE + '/akun/#pengaturan', { waitUntil: 'networkidle0' });
check('nothing on any page was refused by the policy', refused.length === 0, '\n    ' + [...new Set(refused)].join('\n    '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall policy checks passed');
process.exit(failed ? 1 : 0);
