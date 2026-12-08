// Things the site cannot do yet are said plainly, in Chrome with practice payments on: no
// pretend reset code, no pretend email change, no promised WhatsApp updates, no "Lihat Semua"
// over a single payment method.   node test/honest-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const errors = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = await browser.createBrowserContext();
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
const go = async (path) => { await page.goto(BASE + path, { waitUntil: 'networkidle0' }); await wait(600); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
// What an open dialog says and offers.
const dialog = (sel) => page.$eval(sel, (d) => ({
  open: d.open, text: d.textContent.replace(/\s+/g, ' ').trim(),
  // only what is on show
  shown: [...d.querySelectorAll('h2, p, a, button')].filter((n) => n.getBoundingClientRect().height > 0).map((n) => n.textContent.replace(/\s+/g, ' ').trim()).join(' | '),
  inputs: [...d.querySelectorAll('input')].filter((n) => n.getBoundingClientRect().height > 0).length,
  submits: [...d.querySelectorAll('[type="submit"]')].filter((n) => n.getBoundingClientRect().height > 0).length,
  cs: [...d.querySelectorAll('a[data-cs-link]')].filter((n) => n.getBoundingClientRect().height > 0).map((a) => a.href),
}));
const PRETEND = /kode verifikasi|kode dikirim|udah kami kirim|cek inbox/i;

console.log('Checkout on a first visit');
await go('/checkout/'); // nothing kept from the server yet: data.js lists five methods
await page.evaluate(() => {
  localStorage.setItem('nexura-cart-v1', JSON.stringify([{ id: 'iceglow', color: 'hitam', qty: 1, checked: true, phone: '' }]));
  localStorage.setItem('nexura-address-v1', JSON.stringify({ name: 'Sari Dewi', phone: '081234567890', street: 'Jl. Kenanga No. 7', city: 'Depok', postal: '16411' }));
  localStorage.setItem('nexura-guest-email-v1', JSON.stringify('sari.tamu@example.com'));
  localStorage.removeItem('nexura-catalog-v1');
});
await go('/checkout/');
let pm = await page.evaluate(() => ({
  methods: [...document.querySelectorAll('[data-co-pay-list] input[name="pay"]')].map((i) => i.value),
  toggle: document.querySelector('[data-co-pay-toggle]').getBoundingClientRect().height > 0,
}));
check('one payment method on offer (QRIS): no "Lihat Semua" toggle', pm.methods.join() === 'qris' && !pm.toggle, JSON.stringify(pm));
await page.screenshot({ path: `${OUT}/jujur-1-checkout-metode.png`, fullPage: true });

console.log('Pembayaran Berhasil, as a guest');
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-co-submit]', (b) => b.click())]);
const orderId = await page.$eval('[data-pay-id]', (n) => n.textContent.trim());
await page.waitForSelector('[data-pay-demo]');
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-pay-demo]', (b) => b.click())]);
let paid = await page.evaluate(() => {
  const card = document.querySelector('[data-paid-filled]');
  const shown = (sel) => { const n = card.querySelector(sel); return !!n && n.getBoundingClientRect().height > 0; };
  return { text: card.innerText.replace(/\s+/g, ' '), guest: shown('[data-paid-guest]'), member: shown('[data-paid-member]'), signup: card.querySelector('[data-paid-signup]')?.href || '' };
});
check('no claim of WhatsApp updates', !/whatsapp/i.test(paid.text) && !/0812/.test(paid.text), paid.text);
check('a guest is invited to make an account to follow the order', paid.guest && !paid.member && paid.signup === `${BASE}/daftar/?lanjut=${encodeURIComponent('akun/#pesanan')}` && /Buat akun/.test(paid.text), JSON.stringify(paid));
await page.screenshot({ path: `${OUT}/jujur-2-berhasil-tamu.png`, fullPage: true });
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-paid-signup]', (a) => a.click())]);
const mail = `sari.${Date.now()}@example.com`;
await page.type('#up-name', 'Sari Dewi');
await page.type('#up-email', mail);
await page.type('#up-password', 'rahasia-sari-1');
await page.type('#up-password2', 'rahasia-sari-1');
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-signup-form] [type="submit"]', (b) => b.click())]);
await page.waitForFunction((id) => [...document.querySelectorAll('.acc-order')].some((n) => n.textContent.includes(id)), { timeout: 8000 }, orderId).catch(() => {});
check('...and after signing up lands on Pesanan Saya with that order in it', page.url() === `${BASE}/akun/#pesanan` && (await page.$$eval('.acc-order', (n) => n.map((x) => x.textContent))).some((t) => t.includes(orderId)), page.url());
await go('/pembayaran/berhasil/');
paid = await page.evaluate(() => {
  const card = document.querySelector('[data-paid-filled]');
  const shown = (sel) => { const n = card.querySelector(sel); return !!n && n.getBoundingClientRect().height > 0; };
  return { text: card.innerText.replace(/\s+/g, ' '), guest: shown('[data-paid-guest]'), member: shown('[data-paid-member]'), orders: card.querySelector('[data-paid-orders]')?.href || '' };
});
check('a signed-in buyer gets a link to Pesanan Saya instead', paid.member && !paid.guest && paid.orders === `${BASE}/akun/#pesanan` && !/whatsapp/i.test(paid.text), JSON.stringify(paid));

console.log('Akun: Ganti Email and Lupa password');
await go('/akun/#pengaturan');
// There is no customer-service WhatsApp number yet, so every "Hubungi CS" link is the contact page.
const number = await page.evaluate(() => window.NEXURA.store.whatsapp);
const bubbleHost = number ? `https://wa.me/${number}?text=` : `${BASE}/hubungi-kami/`;
check('no WhatsApp number is set, so customer-service links stay on the site', number === '' && bubbleHost === `${BASE}/hubungi-kami/`);
await page.$eval('[data-acc-mail-open]', (b) => b.click());
let d = await dialog('[data-acc-mail-dialog]');
check('Ganti Email says up front that it cannot be done from the site, and how to ask', d.open && /belum bisa dari website/.test(d.shown) && /hubungi CS/i.test(d.shown) && d.shown.includes(mail) && !PRETEND.test(d.shown), d.shown);
check('...with nothing to fill in or save, and the site\'s own customer-service link', d.inputs === 0 && d.submits === 0 && d.cs.length === 1 && d.cs[0].startsWith(bubbleHost), JSON.stringify(d));
await page.screenshot({ path: `${OUT}/jujur-3-ganti-email.png` });
await page.$eval('[data-acc-mail-dialog] [data-acc-mail-close]', (b) => b.click());
await page.$eval('[data-acc-pw-open]', (b) => b.click());
await page.$eval('[data-acc-pw-forgot]', (b) => b.click());
d = await dialog('[data-acc-pw-dialog]');
check('Lupa password inside Ganti Password: not available from the site yet, ask customer service', d.open && /belum tersedia/.test(d.shown) && !PRETEND.test(d.shown) && d.inputs === 0 && d.submits === 0 && d.cs.length === 1 && d.cs[0].startsWith(bubbleHost), d.shown);
await page.screenshot({ path: `${OUT}/jujur-4-lupa-password-akun.png` });
await page.$eval('[data-acc-pw-back]', (b) => b.click());
d = await dialog('[data-acc-pw-dialog]');
check('...and Kembali returns to the three password fields', d.inputs === 3 && d.submits === 1, JSON.stringify(d));

console.log('Masuk: Lupa password');
const guest = await (await browser.createBrowserContext()).newPage();
guest.on('pageerror', (e) => errors.push(String(e)));
await guest.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
await guest.goto(`${BASE}/masuk/`, { waitUntil: 'networkidle0' });
await guest.type('#in-email', 'siapa.saja@example.com');
await guest.$eval('[data-forgot]', (b) => b.click());
d = await guest.$eval('[data-reset-dialog]', (dl) => ({
  open: dl.open, shown: dl.innerText.replace(/\s+/g, ' ').trim(), inputs: dl.querySelectorAll('input').length, submits: dl.querySelectorAll('[type="submit"]').length,
  cs: [...dl.querySelectorAll('a[data-cs-link]')].map((a) => a.href),
}));
check('says plainly that a reset from the site is not available yet, and points to customer service', d.open && /belum tersedia/.test(d.shown) && /hubungi CS/i.test(d.shown) && !PRETEND.test(d.shown) && d.cs.length === 1 && d.cs[0].startsWith(bubbleHost), d.shown);
check('...with no email field and no "send code" button', d.inputs === 0 && d.submits === 0, JSON.stringify(d));
await guest.screenshot({ path: `${OUT}/jujur-5-lupa-password-masuk.png` });
await guest.$eval('[data-reset-dialog] button[data-reset-close]', (b) => b.click());
check('...and it closes', !(await guest.$eval('[data-reset-dialog]', (dl) => dl.open)));

console.log('FAQ');
await guest.goto(`${BASE}/faq/`, { waitUntil: 'networkidle0' });
const answer = await guest.evaluate(() => [...document.querySelectorAll('.faq__item')].find((n) => /Bisa bayar pakai apa/.test(n.textContent))?.querySelector('p').textContent || '');
check('payment is described as QRIS, which those apps can scan (not as separate methods)', /^Pembayarannya pakai QRIS\./.test(answer) && /di-scan dari GoPay, OVO, DANA, ShopeePay/.test(answer), answer);

console.log('No WhatsApp number yet: nothing on the site sends a buyer to one');
for (const path of ['', 'produk/', 'faq/', 'hubungi-kami/', 'pengembalian/', 'keranjang/']) {
  await guest.goto(`${BASE}/${path}`, { waitUntil: 'networkidle0' });
  const wa = await guest.evaluate(() => [...document.querySelectorAll('a[href]')].map((x) => x.href).filter((h) => /wa\.me|whatsapp\.com/.test(h)));
  check(`/${path}: no link to WhatsApp`, wa.length === 0, wa.join(' '));
}
await guest.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
const bubble = await guest.$eval('.chat-bubble', (x) => ({ href: x.href, label: x.getAttribute('aria-label'), target: x.target }));
check('the chat bubble leads to Hubungi Kami, in the same tab, and says so', bubble.href === `${BASE}/hubungi-kami/` && bubble.label === 'Hubungi Nexura' && !bubble.target, JSON.stringify(bubble));
await guest.goto(`${BASE}/hubungi-kami/`, { waitUntil: 'networkidle0' });
const contact = await guest.evaluate(() => ({
  bubble: !!document.querySelector('.chat-bubble'),
  buttons: [...document.querySelectorAll('[data-contact-form] [type="submit"]')].map((b) => b.textContent.trim()),
  mail: [...document.querySelectorAll('main a[href^="mailto:"]')].map((x) => x.getAttribute('href')),
  text: document.querySelector('main').textContent,
}));
check('Hubungi Kami: one way to send the form (email), the support address, no bubble pointing back at itself', !contact.bubble && contact.buttons.length === 1 && /Email/.test(contact.buttons[0]) && contact.mail.includes('mailto:support@nexuragear.com') && !/WhatsApp/.test(contact.text), JSON.stringify({ ...contact, text: undefined }));
await guest.screenshot({ path: `${OUT}/jujur-6-hubungi-kami.png`, fullPage: true });

check('no script errors on any page', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall honest-answer page checks passed');
process.exit(failed ? 1 : 0);
