// Layout at the sizes where it broke, in Chrome: the FAQ headline on phones, the header logo on
// tablets, the hero buttons on short windows, the promo field over checkout's pay bar, and the
// cart's reason for a disabled button.   node test/layout-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]); // scrolling lands at once
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const open = async (path, w, h) => { await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 }); await page.goto(BASE + path, { waitUntil: 'networkidle2' }); await wait(400); };

console.log('FAQ and Hubungi Kami on phones');
for (const path of ['/faq/', '/hubungi-kami/']) {
  const got = [];
  for (const w of [360, 390, 430]) {
    await open(path, w, 844);
    got.push(await page.evaluate(() => { const r = document.querySelector('.help-page__title').getBoundingClientRect(); return { w: innerWidth, doc: document.documentElement.scrollWidth, left: Math.round(r.left), right: Math.round(r.right) }; }));
  }
  check(`${path}: the page is as wide as the screen at 360, 390 and 430 (no sideways panning), headline inside it`, got.every((g) => g.doc <= g.w && g.left >= 0 && g.right <= g.w), JSON.stringify(got));
}
await page.screenshot({ path: `${OUT}/tata-1-faq-390.png` });
await open('/faq/', 1280, 800);
const wide = await page.evaluate(() => { const h = document.querySelector('.help-page__title'); const r = h.getBoundingClientRect(); return { fs: getComputedStyle(h).fontSize, mid: Math.round(r.left + r.width / 2), doc: document.documentElement.scrollWidth, clip: getComputedStyle(h.parentElement).overflowX }; });
check('on a wide screen the headline is as it was: 48px, centred, its box not clipped', wide.fs === '48px' && Math.abs(wide.mid - 640) <= 1 && wide.doc === 1280 && wide.clip === 'visible', JSON.stringify(wide));

console.log('Header logo');
const RATIO = 532 / 127;
const logos = [];
for (const w of [360, 600, 767, 768, 800, 850, 899, 900, 1024, 1366]) {
  await open('/produk/', w, 800);
  logos.push(await page.evaluate(() => {
    const box = (sel) => { const n = document.querySelector(sel); const r = n.getBoundingClientRect(); return { l: r.left, r: r.right, w: r.width, h: r.height, shown: r.width > 0 }; };
    const img = box('.nav__logo img'); const links = box('.nav__links'); const actions = box('.nav__actions');
    return { w: innerWidth, logo: `${Math.round(img.w)}x${Math.round(img.h)}`, ratio: img.w / img.h, doc: document.documentElement.scrollWidth,
      clear: (!links.shown || (img.r <= links.l && links.r <= actions.l)) && img.r <= actions.l && actions.r <= innerWidth && img.l >= 0 };
  }));
}
check('keeps its 532:127 shape at every width (it was 21 x 32 at 768)', logos.every((l) => Math.abs(l.ratio - RATIO) < 0.06 && Number(l.logo.split('x')[1]) >= 24), logos.map((l) => `${l.w}: ${l.logo}`).join(', '));
check('...and logo, links and icons sit side by side inside the bar, nothing overlapping', logos.every((l) => l.clear && l.doc <= l.w), JSON.stringify(logos.filter((l) => !l.clear || l.doc > l.w)));
await open('/', 768, 700);
await page.screenshot({ path: `${OUT}/tata-2-header-768.png` });

console.log('Home hero buttons');
// Where each slide's art puts its button: a share of the width down a 16:9 picture (styles.css).
const CTA_Y = [31.7, 38.5, 40.8];
const hero = () => page.evaluate(() => [...document.querySelectorAll('.hero .hero__track > .hero__slide')].slice(0, 3).map((s) => {
  const m = s.querySelector('.hero__media').getBoundingClientRect(); const c = s.querySelector('.hero__cta').getBoundingClientRect();
  return { top: c.top, bottom: c.bottom, mid: c.top + c.height / 2 - m.top, foot: Math.min(m.bottom, innerHeight), width: m.width, shown: c.height > 0 };
}));
const short = [];
for (const [w, h] of [[1366, 650], [1280, 600], [1536, 730], [1440, 700], [1024, 560], [800, 500], [1366, 560]]) {
  await open('/', w, h);
  const s = await hero();
  short.push({ size: `${w}x${h}`, ok: s.length === 3 && s.every((b) => b.shown && b.bottom <= b.foot && b.top > 0), cta: s.map((b) => `${Math.round(b.top)}-${Math.round(b.bottom)}/${Math.round(b.foot)}`).join(' ') });
  if (w === 1366 && h === 650) {
    await page.evaluate(() => { const t = document.querySelector('.hero__track'); t.scrollTo({ left: 2 * t.clientWidth, behavior: 'instant' }); });
    await wait(500);
    await page.screenshot({ path: `${OUT}/tata-3-hero-iceglow-1366x650.png` });
  }
}
check('on short windows all three "Lihat Produk" buttons are whole, above the fold (slide 3 was cut at 1366 x 650)', short.every((s) => s.ok), JSON.stringify(short.filter((s) => !s.ok)));
const tall = [];
for (const [w, h] of [[1366, 900], [1280, 900], [1024, 800]]) {
  await open('/', w, h);
  const s = await hero();
  tall.push({ size: `${w}x${h}`, ok: s.every((b, i) => Math.abs(b.mid - (CTA_Y[i] * b.width) / 100) <= 1.5), mid: s.map((b, i) => `${b.mid.toFixed(1)} vs ${((CTA_Y[i] * b.width) / 100).toFixed(1)}`).join(', ') });
}
check('on windows tall enough for the whole art, each button is exactly where the art puts it', tall.every((t) => t.ok), JSON.stringify(tall));

console.log('Checkout on a phone: the promo row just above the pay bar');
await open('/', 390, 844);
await page.evaluate(() => {
  localStorage.setItem('nexura-cart-v1', JSON.stringify([{ id: 'iceglow', color: 'hitam', qty: 1, checked: true, phone: '' }, { id: 'iceglow', color: 'pink', qty: 1, checked: false, phone: '' }]));
  localStorage.setItem('nexura-address-v1', JSON.stringify({ name: 'Tata Letak', phone: '081234567890', street: 'Jl. Flamboyan No. 2', city: 'Bandung', postal: '40111' }));
});
await open('/checkout/', 390, 844);
// The buyer has scrolled until the promo row sits right on top of the fixed bar.
await page.evaluate(() => { const t = document.querySelector('[data-co-promo-toggle]').getBoundingClientRect(); const bar = document.querySelector('[data-pay-dock]').getBoundingClientRect(); window.scrollBy(0, t.bottom - bar.top + 2); });
await wait(300);
const place = (sel) => page.evaluate((s) => {
  const r = document.querySelector(s).getBoundingClientRect(); const bar = document.querySelector('[data-pay-dock]'); const head = document.querySelector('header.site-header').getBoundingClientRect();
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), bar: Math.round(bar.getBoundingClientRect().top), fixed: getComputedStyle(bar).position === 'fixed', head: Math.round(head.bottom), h: Math.round(r.height) };
}, sel);
const before = await place('[data-co-promo-toggle]');
await page.$eval('[data-co-promo-toggle]', (b) => b.click());
await wait(700);
let p = await place('[data-co-promo-form]');
check('opened there, the code field is scrolled clear of the bar', before.fixed && before.bottom <= before.bar + 4 && p.h > 0 && p.bottom <= p.bar && p.top >= p.head, JSON.stringify({ before, p }));
await page.type('#co-promo-input', 'NGASAL123');
await page.$eval('[data-co-promo-form] [type="submit"]', (b) => b.click());
await wait(700);
p = await place('[data-co-promo-msg]');
const said = await page.$eval('[data-co-promo-msg]', (n) => n.textContent);
check('...and so is the error for a wrong code', /nggak ketemu/.test(said) && p.h > 0 && p.bottom <= p.bar && p.top >= p.head, JSON.stringify(p));
await page.screenshot({ path: `${OUT}/tata-4-checkout-promo.png` });

console.log('Cart on a phone');
await page.evaluate(() => localStorage.setItem('nexura-cart-v1', JSON.stringify([{ id: 'iceglow', color: 'hitam', qty: 1, checked: false, phone: '' }])));
await open('/keranjang/', 390, 844);
const cartBar = () => page.evaluate(() => {
  const hint = document.querySelector('[data-pay-hint]'); const r = hint.getBoundingClientRect(); const bar = document.querySelector('.cart-pay').getBoundingClientRect(); const btn = document.querySelector('[data-cartpage-checkout]');
  return { hint: r.height > 0 ? hint.textContent.trim() : '', inBar: r.top >= bar.top && r.bottom <= bar.bottom && r.bottom <= innerHeight, button: btn.textContent.trim(), off: btn.disabled, doc: document.documentElement.scrollWidth };
});
let c = await cartBar();
check('nothing ticked: the disabled "Buat Pesanan (0)" says why, inside the bar', c.off && c.button === 'Buat Pesanan (0)' && /Centang produk/.test(c.hint) && c.inBar && c.doc <= 390, JSON.stringify(c));
await page.screenshot({ path: `${OUT}/tata-5-keranjang-kosong-centang.png` });
await page.$eval('.cp-item [data-act="check"]', (b) => b.click());
c = await cartBar();
check('...and the line goes once something is ticked', !c.off && c.hint === '' && c.button === 'Buat Pesanan (1)', JSON.stringify(c));

check('no script errors on any page', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall layout page checks passed');
process.exit(failed ? 1 : 0);
