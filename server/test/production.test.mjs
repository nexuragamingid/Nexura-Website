// A Worker that calls itself production, started WITHOUT gateway keys and with the practice
// setting wrongly left on: it must neither take orders nor simulate payments.
//   node test/production.test.mjs <worker base>
const [BASE] = process.argv.slice(2);
let failed = 0; let passed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name} ${detail}`); } };
const call = async (method, path, body) => { const res = await fetch(BASE + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); let data = null; try { data = await res.json(); } catch { /* none */ } return { status: res.status, data }; };
const cart = { items: [{ id: 'vortex', variant: 'ungu', qty: 1 }], courier: 'hemat', insured: false, pay: 'qris', email: 'uji.produksi@example.com', address: { name: 'Uji Produksi', phone: '081234567890', street: 'Jl. Uji No. 1', city: 'Tangerang', postal: '15334' } };

console.log('Production without gateway keys');
let r = await call('GET', '/api/catalog');
check('the catalogue is served', r.status === 200 && r.data.products.length > 0);
check('the pages are not told a practice mode exists', r.data.demoPayments === undefined && r.data.gateway === false, JSON.stringify({ d: r.data.demoPayments, g: r.data.gateway }));
r = await call('POST', '/api/orders', cart);
check('no order is made while payment cannot be taken', r.status === 503 && r.data.error === 'payment_unavailable', `${r.status} ${JSON.stringify(r.data)}`);
r = await call('POST', '/api/payments/demo/pay', { id: 'NXR-000000-AAAAAA' });
check('the practice payment endpoint does not exist, even with its setting left on', r.status === 404, String(r.status));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
