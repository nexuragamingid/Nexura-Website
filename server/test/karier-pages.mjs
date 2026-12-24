// The careers page in Chrome: its questions are the server's, a phone photo is shrunk, gaps are
// pointed out, a draft survives a reload, an application goes through, and nothing else on the
// site links here.   node test/karier-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QUESTIONS } from '../src/karier.js';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const page = await (await browser.createBrowserContext()).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (/Content Security Policy|Refused to /i.test(m.text())) errors.push(m.text().slice(0, 200)); });
await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
const open = async (w, h) => { await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 }); await page.goto(`${BASE}/karier/`, { waitUntil: 'networkidle2' }); await wait(400); };

await open(1366, 900);
await page.screenshot({ path: `${OUT}/karier-1-laptop.png` });
const asked = await page.evaluate(() => [...document.querySelectorAll('[data-karier-form] [data-q]')].map((f) => ({
  key: f.dataset.q, label: f.querySelector('.karier-q')?.textContent, options: [...f.querySelectorAll('input[type="radio"]')].map((i) => i.value),
  shown: [...f.querySelectorAll('.contact-topic span')].map((i) => i.textContent), max: Number(f.querySelector('input:not([type="radio"]), textarea')?.maxLength) || 0,
})).filter((q) => !['foto', 'setuju'].includes(q.key)));
const same = QUESTIONS.length === asked.length && QUESTIONS.every((q, i) => asked[i].key === q.key && asked[i].label === q.label && JSON.stringify(asked[i].options) === JSON.stringify(q.options || []) && JSON.stringify(asked[i].shown) === JSON.stringify(asked[i].options) && (!q.max || asked[i].max === q.max));
check('the questions, choices and lengths are the server\'s, in the same order', same, JSON.stringify(asked));

for (const w of [320, 360, 390, 768, 1024, 1366]) {
  await open(w, 844);
  const g = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, w: innerWidth, small: [...document.querySelectorAll('.contact-topic span, [data-send]')].filter((e) => e.getBoundingClientRect().height < 43.5).length,
    cut: [...document.querySelectorAll('.contact-topic span, .karier-q')].filter((e) => e.scrollWidth > e.clientWidth + 1).length }));
  const apart = await page.evaluate(() => { const [a, b] = [...document.querySelectorAll('.karier > *')].map((e) => e.getBoundingClientRect()); return innerWidth >= 1024 ? a.right <= b.left && Math.abs(a.top - b.top) < 2 : a.bottom <= b.top; });
  check(`at ${w}px: the vacancy and the form ${w >= 1024 ? 'stand side by side' : 'follow each other'}`, apart);
  // Between 768 and 900 every page of the site is a little wider than the screen (the header); this one is no wider than those.
  if (g.doc > g.w) { await page.goto(`${BASE}/hubungi-kami/`, { waitUntil: 'networkidle2' }); g.usual = await page.evaluate(() => document.documentElement.scrollWidth); }
  check(`at ${w}px: no sideways panning, nothing cut off, choices big enough to tap`, g.doc <= (g.usual || g.w) && !g.small && !g.cut, JSON.stringify(g));
}

await open(390, 844);
await page.screenshot({ path: `${OUT}/karier-2-hp.png`, fullPage: true });
await page.$eval('[data-send]', (b) => b.click());
await wait(300);
let s = await page.evaluate(() => ({ bad: document.querySelectorAll('.is-invalid').length, status: document.querySelector('[data-status]').textContent, focus: document.activeElement.id }));
check('sending it empty marks every required part and goes to the first', s.bad === 30 - 1 && /29 bagian/.test(s.status) && s.focus === 'k-nama', JSON.stringify(s));
await page.screenshot({ path: `${OUT}/karier-3-kosong.png` });

const fill = () => page.evaluate((Q) => {
  for (const q of Q) {
    if (q.type === 'pick') { document.querySelector(`input[name="${q.key}"]`).click(); continue; }
    const el = document.getElementById(`k-${q.key}`);
    el.value = q.type === 'phone' ? '0812 3456 7890' : q.type === 'link' ? '' : `=1+1 jawaban ${q.key}`;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}, QUESTIONS);
await fill(); await wait(600);
await page.reload({ waitUntil: 'networkidle2' });
s = await page.evaluate(() => ({ nama: document.getElementById('k-nama').value, g9: document.querySelector('input[name="g9"]:checked')?.value, ok: document.querySelector('[name="setuju"]').checked }));
check('what was typed is still there after a reload, the consent is asked again', s.nama === '=1+1 jawaban nama' && Boolean(s.g9) && !s.ok, JSON.stringify(s));

const dir = mkdtempSync(join(tmpdir(), 'karier-'));
const bad = join(dir, 'bukan.png'); writeFileSync(bad, 'ini bukan gambar');
const file = await page.$('#k-foto');
await file.uploadFile(bad); await wait(500);
check('a file that is not a picture is explained', /tidak bisa dibaca/.test(await page.$eval('#k-foto-hint', (e) => e.textContent)));
const big = join(dir, 'layar.png');
const png = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 1320; c.height = 2868; const p = c.getContext('2d'); for (let y = 0; y < 2868; y += 6) for (let x = 0; x < 1320; x += 6) { p.fillStyle = `rgb(${(x * y) % 255},${(x * 7) % 255},${(y * 3) % 255})`; p.fillRect(x, y, 6, 6); } return c.toDataURL('image/png').split(',')[1]; });
writeFileSync(big, Buffer.from(png, 'base64'));
await file.uploadFile(big);
await page.waitForFunction(() => document.querySelector('[data-file-text]').textContent === 'Ganti gambar');
await page.click('[name="setuju"]');
await page.screenshot({ path: `${OUT}/karier-4-terisi.png`, fullPage: true });

let sent = null;
await page.setRequestInterception(true);
let offline = true;
page.on('request', (r) => {
  if (r.url().endsWith('/api/karier') && r.method() === 'POST') { sent = JSON.parse(r.postData()); if (offline) { r.abort('internetdisconnected'); return; } }
  r.continue();
});
await page.$eval('[data-send]', (b) => b.click()); await wait(500);
s = await page.evaluate(() => ({ status: document.querySelector('[data-status]').textContent, off: document.querySelector('[data-send]').disabled, nama: document.getElementById('k-nama').value }));
const firstId = sent.id;
check('with no connection it says so, keeps the answers and can be sent again', /koneksi/.test(s.status) && !s.off && Boolean(s.nama), JSON.stringify(s));
offline = false;
await page.$eval('[data-send]', (b) => b.click());
await page.waitForFunction(() => !document.querySelector('[data-done]').hidden, { timeout: 10000 }).catch(() => {});
s = await page.evaluate(() => ({ done: !document.querySelector('[data-done]').hidden, form: document.querySelector('[data-karier-form]').hidden, draft: localStorage.getItem('nexura-karier-draft-v1') }));
await page.screenshot({ path: `${OUT}/karier-5-terkirim.png` });
check('it goes through on the second try as the same application, and the draft is gone', s.done && s.form && s.draft === null && sent.id === firstId, JSON.stringify(s));
check('the screenshot was made smaller than the limit', sent.foto.length < 900000 && sent.foto.startsWith('/9j/'), String(sent.foto.length));

const links = [];
for (const path of ['/', '/produk/', '/hubungi-kami/', '/faq/', '/akun/']) if (/href="[^"]*karier/.test(await (await fetch(BASE + path)).text())) links.push(path);
check('no other page links here', links.length === 0, links.join(' '));
check('no script errors, and nothing refused by the content policy', errors.length === 0, errors.join('\n'));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall careers page checks passed');
process.exit(failed ? 1 : 0);
