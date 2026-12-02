// The address book in Chrome: a guest's stays in the browser, an account's lives on the server
// and follows it across devices, and a failed save loses nothing.
//   node test/address-pages.mjs <base url> <screenshot folder>
import puppeteer from 'puppeteer-core';
const [BASE, OUT] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name} ${ok ? '' : detail}`); };
const mail = `wulan.${Date.now()}@example.com`;
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--no-proxy-server'] });
const errors = [];
async function newPage(context) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  return page;
}
const go = async (page, path) => { await page.goto(BASE + path, { waitUntil: 'networkidle0' }); await new Promise((r) => setTimeout(r, 500)); await page.waitForNetworkIdle({ idleTime: 300 }).catch(() => {}); };
const settle = async (page) => { await new Promise((r) => setTimeout(r, 300)); await page.waitForNetworkIdle({ idleTime: 400 }).catch(() => {}); };
const setValue = (page, sel, value) => page.$eval(sel, (n, v) => { n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); }, value);
const fill = async (page, prefix, a) => { for (const [k, v] of Object.entries(a)) await setValue(page, `#${prefix}-${k}`, v); };
const serverBook = (page) => page.evaluate(async () => (await (await fetch('/api/me/addresses')).json()).addresses);
const local = (page) => page.evaluate(() => ({
  list: JSON.parse(localStorage.getItem('nexura-addresses-v1') || '[]'), main: JSON.parse(localStorage.getItem('nexura-address-v1')), mark: JSON.parse(localStorage.getItem('nexura-addresses-sync-v1')),
}));
const shipTo = (page) => page.evaluate(() => (document.querySelector('[data-co-address-filled]').hidden ? '' : `${document.querySelector('[data-co-addr-name]').textContent} | ${document.querySelector('[data-co-addr-line]').textContent}`));
const cards = (page) => page.$$eval('[data-acc-addr-list] .acc-addr-card', (n) => n.map((c) => `${c.classList.contains('is-main') ? '*' : ''}${c.querySelector('.acc-addr-card__name').textContent}`));
const trouble = (page, sel) => page.$eval(sel, (n) => (n.hidden ? '' : n.textContent));
const cart = (page) => page.evaluate(() => localStorage.setItem('nexura-cart-v1', JSON.stringify([{ id: 'vortex', color: 'ungu', qty: 1, checked: true, phone: '' }])));
const signIn = async (page) => {
  await go(page, '/masuk/');
  await page.type('#in-email', mail);
  await page.type('#in-password', 'rahasia-wulan-1');
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-login-form] [type="submit"]', (b) => b.click())]);
};
const openBook = async (page) => { await go(page, '/akun/#pengaturan'); await page.$eval('[data-acc-addr-open]', (b) => b.click()); await page.waitForSelector('[data-acc-addr-dialog][open]'); };
const addInAkun = async (page, a) => {
  await page.$eval('[data-acc-addr-add]', (b) => b.click());
  await fill(page, 'acc-addr', a);
  await page.$eval('[data-acc-addr-form] [type="submit"]', (b) => b.click());
  await settle(page);
};

const home = { name: 'Wulan Sari', phone: '0812 3456 7890', street: 'Jl. Cendana No. 7, Sukajadi', city: 'Bandung', postal: '40162' };
const office = { name: 'Wulan (kantor)', phone: '081298765432', street: 'Jl. Asia Afrika No. 100', city: 'Bandung', postal: '40111' };
const kost = { name: 'Wulan (kost)', phone: '081211112222', street: 'Jl. Dipatiukur No. 35', city: 'Bandung', postal: '40132' };

console.log('A guest');
const phone = await browser.createBrowserContext();
let page = await newPage(phone);
await go(page, '/');
await cart(page);
await go(page, '/checkout/');
await page.$eval('[data-co-address-edit]', (b) => b.click());
await fill(page, 'co', { ...home, 'courier-note': 'Pagar hijau, titip satpam', email: 'wulan.tamu@example.com' });
await page.$eval('[data-co-address-form] [type="submit"]', (b) => b.click());
await settle(page);
let l = await local(page);
check('the address typed at checkout is kept in this browser, and nothing is said about an account', (await shipTo(page)).startsWith('Wulan Sari | Jl. Cendana') && l.list.length === 1 && l.main.courierNote === 'Pagar hijau, titip satpam' && !l.mark && (await trouble(page, '[data-co-address-trouble]')) === '', JSON.stringify(l));

console.log('Signing up on that browser');
await go(page, '/daftar/');
await page.type('#up-name', 'Wulan Sari');
await page.type('#up-email', mail);
await page.type('#up-password', 'rahasia-wulan-1');
await page.type('#up-password2', 'rahasia-wulan-1');
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-signup-form] [type="submit"]', (b) => b.click())]);
await settle(page);
let book = await serverBook(page);
check('the address saved as a guest is uploaded to the new account, courier note and all', book.length === 1 && book[0].street === home.street && book[0].phone === '081234567890' && book[0].courierNote === 'Pagar hijau, titip satpam', JSON.stringify(book));
check('...and this browser\'s copy is marked as that account\'s', (await local(page)).mark?.owner === mail && (await local(page)).mark.pending === false);

console.log('Another device');
const laptop = await browser.createBrowserContext();
let other = await newPage(laptop);
await signIn(other);
await go(other, '/akun/#pengaturan');
check('Akun there shows the address', (await other.$eval('[data-acc-addr-text]', (n) => n.textContent)).includes('Jl. Cendana No. 7'), await other.$eval('[data-acc-addr-text]', (n) => n.textContent));
await cart(other);
await go(other, '/checkout/');
check('...and checkout there ships to it without asking again', (await shipTo(other)).startsWith('Wulan Sari | Jl. Cendana'), await shipTo(other));
await other.$eval('[data-co-address-edit]', (b) => b.click());
check('...the courier note came along', (await other.$eval('#co-courier-note', (n) => n.value)) === 'Pagar hijau, titip satpam');
await other.$eval('[data-co-dialog-close]', (b) => b.click());
await openBook(other);
await addInAkun(other, office);
check('an address added in Akun is saved to the account', (await serverBook(other)).map((a) => a.name).join('|') === 'Wulan Sari|Wulan (kantor)' && (await trouble(other, '[data-acc-addr-trouble]')) === '', JSON.stringify(await serverBook(other)));
await other.$eval('[data-addr-main]', (b) => b.click());
await settle(other);
check('Jadikan utama changes the order on the account', (await serverBook(other)).map((a) => a.name).join('|') === 'Wulan (kantor)|Wulan Sari' && (await cards(other)).join('|') === '*Wulan (kantor)|Wulan Sari', (await cards(other)).join('|'));
await other.screenshot({ path: `${OUT}/alamat-1-akun.png` });

console.log('Back on the first device');
await go(page, '/checkout/');
check('checkout now ships to the new Utama', (await shipTo(page)).startsWith('Wulan (kantor) | Jl. Asia Afrika'), await shipTo(page));
await page.$eval('[data-co-address-edit]', (b) => b.click());
check('...and a signed-in buyer is still not asked for an email', await page.$eval('[data-co-email-field]', (n) => n.hidden));
await setValue(page, '#co-street', 'Jl. Asia Afrika No. 100, Lantai 5');
await page.$eval('[data-co-address-form] [type="submit"]', (b) => b.click());
await settle(page);
book = await serverBook(page);
check('an edit at checkout changes Utama on the account and leaves the other address', book.length === 2 && book[0].street === 'Jl. Asia Afrika No. 100, Lantai 5' && book[1].name === 'Wulan Sari' && book[1].courierNote === 'Pagar hijau, titip satpam', JSON.stringify(book));

console.log('When a save does not reach the server');
await page.setRequestInterception(true);
let down = true;
page.on('request', (req) => { if (down && req.url().endsWith('/api/me/addresses') && req.method() === 'PUT') req.abort(); else req.continue(); });
await openBook(page);
await addInAkun(page, kost);
let said = await trouble(page, '[data-acc-addr-trouble]');
l = await local(page);
check('Akun says the address is only on this device for now', /baru tersimpan di perangkat ini/.test(said), said);
check('...keeps it on screen and in this browser, marked to send again', (await cards(page)).includes('Wulan (kost)') && l.list.some((a) => a.name === 'Wulan (kost)') && l.mark.pending === true && (await serverBook(page)).length === 2, JSON.stringify(l.mark));
await page.screenshot({ path: `${OUT}/alamat-2-gagal-simpan.png` });
await openBook(page); // a reload, the server still refusing
check('a reload does not swap it for the account\'s older list, and says so again', (await cards(page)).includes('Wulan (kost)') && /baru tersimpan di perangkat ini/.test(await trouble(page, '[data-acc-addr-trouble]')) && (await serverBook(page)).length === 2, (await cards(page)).join('|'));
await go(page, '/checkout/');
await page.$eval('[data-co-address-edit]', (b) => b.click());
await setValue(page, '#co-city', 'Kota Bandung');
await page.$eval('[data-co-address-form] [type="submit"]', (b) => b.click());
await settle(page);
said = await trouble(page, '[data-co-address-trouble]');
check('checkout says the same when its save fails, and still shows the address', /baru tersimpan di perangkat ini/.test(said) && /Kota Bandung/.test(await shipTo(page)), said);
down = false;
await openBook(page); // the next page view, the server back
book = await serverBook(page);
check('once the server is back the next page view sends everything, and the notice goes', book.length === 3 && book[0].city === 'Kota Bandung' && book.some((a) => a.name === 'Wulan (kost)') && (await trouble(page, '[data-acc-addr-trouble]')) === '' && (await local(page)).mark.pending === false, JSON.stringify(book.map((a) => a.name)));
await page.$eval('[data-addr-del]', (b) => b.click()); // Utama
await settle(page);
check('deleting an address deletes it on the account', (await serverBook(page)).map((a) => a.name).join('|') === 'Wulan Sari|Wulan (kost)', JSON.stringify(await serverBook(page)));

console.log('Signing out');
await page.$eval('[data-acc-addr-close]', (b) => b.click());
await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.$eval('[data-acc-logout]', (b) => b.click())]);
l = await local(page);
check('this browser no longer holds the account\'s addresses', l.list.length === 0 && !l.main && !l.mark, JSON.stringify(l));
await cart(page);
await go(page, '/checkout/');
check('...so a guest on it starts with none', (await shipTo(page)) === '');

console.log('Signing in with a guest address when the account already has some');
const tablet = await browser.createBrowserContext();
const third = await newPage(tablet);
await go(third, '/');
const pin = { title: 'Jl. Braga No. 10', sub: 'Braga, Sumur Bandung, Kota Bandung', street: 'Jl. Braga No. 10', city: 'Bandung', postal: '40111' };
await third.evaluate((p) => localStorage.setItem('nexura-address-v1', JSON.stringify({ name: 'Wulan (toko)', phone: '081233334444', street: 'Jl. Braga No. 10', city: 'Bandung', postal: '40111', courierNote: '', pin: p })), pin);
await signIn(third);
await go(third, '/akun/#pengaturan');
book = await serverBook(third);
check('it joins the account\'s list after the ones already there, map pin included', book.map((a) => a.name).join('|') === 'Wulan Sari|Wulan (kost)|Wulan (toko)' && book[2].pin?.title === pin.title, JSON.stringify(book));
await go(third, '/akun/#pengaturan');
check('...once: another page view does not add it again', (await serverBook(third)).length === 3);
await cart(third);
await go(third, '/checkout/');
await third.$eval('[data-co-address-edit]', (b) => b.click());
check('checkout on that device ships to the account\'s Utama', (await shipTo(third)).startsWith('Wulan Sari |'), await shipTo(third));

check('no script errors on any page', errors.length === 0, errors.join(' | '));
await browser.close();
console.log(failed ? `\n${failed} FAILED` : '\nall address page checks passed');
process.exit(failed ? 1 : 0);
