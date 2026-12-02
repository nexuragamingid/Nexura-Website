// An address that is not a page: the site's own not-found page with status 404, at any depth;
// unknown /api/ paths keep answering JSON.   node test/notfound-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };

console.log('What the server answers');
for (const path of ['/halaman-yang-nggak-ada', '/produk/detail/apa/saja/', '/keranjang/x.html', '/admin/rahasia']) {
  const r = await fetch(BASE + path, { headers: { Accept: 'text/html' } });
  const body = await r.text();
  check(`${path}: status 404, the site's page (not JSON)`, r.status === 404 && (r.headers.get('content-type') || '').startsWith('text/html') && body.includes('Halaman nggak ketemu') && body.includes('site-header') && body.includes('site-footer') && !body.includes('"error"'), `${r.status} ${r.headers.get('content-type')} ${body.slice(0, 60)}`);
  if (path === '/halaman-yang-nggak-ada') {
    check('...served with the same security headers as every page', /script-src 'self'/.test(r.headers.get('content-security-policy') || '') && r.headers.get('x-content-type-options') === 'nosniff', r.headers.get('content-security-policy') || 'no CSP');
    check('...with no inline script and no event-handler attributes', !/<script(?![^>]*\bsrc=)/i.test(body) && !/\son[a-z]+\s*=/i.test(body));
  }
}
for (const [method, path] of [['GET', '/api/tidak-ada'], ['GET', '/api/'], ['POST', '/api/orders/NXR-000000-AAAAAA/apa'], ['DELETE', '/api/me']]) {
  const r = await fetch(BASE + path, { method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
  let data = null;
  try { data = await r.json(); } catch { /* not JSON */ }
  check(`${method} ${path}: still JSON {"error":"not_found"}, status 404`, r.status === 404 && (r.headers.get('content-type') || '').startsWith('application/json') && data?.error === 'not_found', `${r.status} ${r.headers.get('content-type')} ${JSON.stringify(data)}`);
}
const real = await fetch(`${BASE}/produk/`);
check('a real page is still 200', real.status === 200);

console.log('In Chrome');
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = [];
const broken = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) errors.push(m.text()); });
const deep = `${BASE}/promo/lama/halaman-hilang/`;
page.on('response', (r) => { if (r.url().startsWith(BASE) && r.status() >= 400 && r.url() !== deep) broken.push(`${r.status()} ${r.url()}`); });
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
const res = await page.goto(deep, { waitUntil: 'networkidle0' });
const seen = await page.evaluate(() => ({
  h1: document.querySelector('main h1')?.textContent.trim(), title: document.title,
  header: document.querySelector('header.site-header')?.getBoundingClientRect().height > 0, footer: !!document.querySelector('footer.site-footer'),
  styled: getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)' && getComputedStyle(document.querySelector('.btn--primary')).display !== 'inline',
  logo: document.querySelector('.nav__logo img').naturalWidth > 0,
  scripted: !!document.querySelector('[data-account-link]')?.getAttribute('aria-label'),
  links: [...document.querySelectorAll('main a')].map((a) => `${a.textContent.trim()}=${a.getAttribute('href')}`).join(', '),
  robots: document.querySelector('meta[name="robots"]')?.content || '', overflow: document.documentElement.scrollWidth > innerWidth,
}));
check('three folders deep: status 404, header, a short message, footer', res.status() === 404 && seen.h1 === 'Halaman nggak ketemu' && seen.header && seen.footer && /nggak ketemu/.test(seen.title), JSON.stringify(seen));
check('...in the site\'s style: styles, logo and scripts all load from there', seen.styled && seen.logo && seen.scripted && broken.length === 0 && errors.length === 0, [...broken, ...errors].join(' | '));
check('...with links to Beranda and Produk, kept out of search engines, fitting a phone', seen.links === 'Ke Beranda=/, Lihat Produk=/produk/' && /noindex/.test(seen.robots) && !seen.overflow, seen.links);
await page.screenshot({ path: `${OUT}/404-hp.png`, fullPage: true });
await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.$eval('main a.btn--primary', (a) => a.click())]);
check('Lihat Produk opens the catalogue', page.url() === `${BASE}/produk/`, page.url());
await page.goBack({ waitUntil: 'load' });
await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.$eval('main a.btn--secondary', (a) => a.click())]);
check('Ke Beranda opens the home page', page.url() === `${BASE}/`, page.url());
await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
await page.goto(`${BASE}/tidak-ada`, { waitUntil: 'networkidle0' });
await page.screenshot({ path: `${OUT}/404-desktop.png` });

await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall not-found checks passed');
process.exit(failed ? 1 : 0);
