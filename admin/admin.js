/* The admin page (admin/index.html): orders and stock. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  // Every value from the server is placed as text, never as HTML: names, addresses and notes
  // are typed by buyers, and this page must not run anything they type.
  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) { if (k === 'class') node.className = v; else if (k === 'text') node.textContent = v; else node.setAttribute(k, v); }
    node.append(...children.filter((c) => c != null));
    return node;
  };
  const rupiah = (n) => 'Rp' + Number(n).toLocaleString('id-ID');
  const when = (ms) => new Date(ms).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const STATUS = { pending: 'Menunggu bayar', paid: 'Dibayar', shipped: 'Dikirim', expired: 'Kedaluwarsa', cancelled: 'Dibatalkan' };
  const ERRORS = { wrong_email_or_password: 'Email atau password salah.', too_many_attempts: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.', not_paid: 'Pesanan ini belum dibayar.', invalid_field: 'Ada isian yang belum benar.' };

  async function api(method, path, body) {
    const res = await fetch('../api' + path, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) { const e = new Error(ERRORS[data.error] || 'Gagal. Coba lagi.'); e.status = res.status; throw e; }
    return data;
  }

  function show(view) {
    $('login').hidden = view !== 'login';
    $('denied').hidden = view !== 'denied';
    $('app').hidden = view !== 'app';
    $('logout').hidden = view === 'login';
  }

  async function start() {
    let me = null;
    try { me = (await api('GET', '/me')).user; } catch { /* treated as signed out */ }
    if (!me) return show('login');
    if (!me.admin) return show('denied');
    show('app');
    loadOrders();
  }

  $('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('login-msg').textContent = '';
    try {
      await api('POST', '/auth/login', { email: $('email').value, password: $('password').value });
      $('password').value = '';
      start();
    } catch (err) { $('login-msg').textContent = err.message; }
  });
  $('logout').addEventListener('click', async () => { try { await api('POST', '/auth/logout', {}); } finally { show('login'); } });

  /* Orders */
  function orderCard(o) {
    const head = el('div', { class: 'order-head' },
      el('strong', { text: o.id }),
      el('span', { class: 'pill ' + o.status, text: STATUS[o.status] || o.status }),
      el('time', { text: when(o.created) + (o.guest ? ' · tamu' : '') }),
      el('span', { class: 'total', text: rupiah(o.totals.total) }));
    const items = el('ul', { class: 'items' }, ...o.items.map((it) => el('li', {},
      el('span', { class: 'qty', text: it.qty + '×' }),
      el('span', { class: 'name', text: it.name }, el('small', { text: [it.variantLabel, it.phoneModel && 'Tipe HP: ' + it.phoneModel].filter(Boolean).join(' · ') })),
      el('span', { text: rupiah(it.price * it.qty) }))));
    const addr = el('p', { class: 'addr' },
      el('b', { text: o.address.name + ' · ' + o.address.phone }),
      (o.email ? '\n' + o.email : '') +
      '\n' + o.address.street + ', ' + o.address.city + ' ' + o.address.postal +
      '\nKurir: ' + o.courier + ' · Bayar: ' + o.pay + (o.note ? '\nCatatan: ' + o.note : '') + (o.tracking ? '\nResi: ' + o.tracking : ''));
    const card = el('article', { class: 'card' }, head, items, addr);
    // Paid after its time ran out, when the stock had already gone to someone else.
    if (o.flag === 'stock_short') card.append(el('p', { class: 'msg bad', text: 'Dibayar setelah waktunya habis dan stoknya sudah terpakai. Hubungi pembeli: kirim kalau barang ada, atau kembalikan uangnya.' }));
    if (o.status === 'paid') {
      const input = el('input', { type: 'text', placeholder: 'Nomor resi', 'aria-label': 'Nomor resi ' + o.id, maxlength: '60' });
      const btn = el('button', { text: 'Tandai dikirim' });
      const msg = el('p', { class: 'msg bad', role: 'alert' });
      btn.addEventListener('click', async () => {
        msg.textContent = '';
        btn.disabled = true;
        try { await api('POST', '/admin/orders/' + encodeURIComponent(o.id) + '/ship', { tracking: input.value }); loadOrders(); }
        catch (err) { msg.textContent = err.message; btn.disabled = false; }
      });
      card.append(el('div', { class: 'ship' }, input, btn), msg);
    }
    return card;
  }

  async function loadOrders() {
    const list = $('order-list');
    try {
      const status = $('filter').value;
      const { orders } = await api('GET', '/admin/orders' + (status ? '?status=' + status : ''));
      $('order-count').textContent = orders.length + ' pesanan';
      list.replaceChildren(...(orders.length ? orders.map(orderCard) : [el('p', { class: 'empty', text: 'Belum ada pesanan di sini.' })]));
    } catch (err) {
      if (err.status === 401 || err.status === 403) return start();
      list.replaceChildren(el('p', { class: 'empty', text: err.message }));
    }
  }
  $('filter').addEventListener('change', loadOrders);
  $('refresh').addEventListener('click', loadOrders);

  /* Stock */
  let saved = [];
  function stockRow(s) {
    const input = el('input', { type: 'number', min: '0', max: '100000', step: '1', inputmode: 'numeric', value: String(s.qty), 'aria-label': 'Jumlah ' + s.name + ' ' + (s.label || '') });
    const row = el('tr', {}, el('td', { text: s.name.split(' | ')[0] }), el('td', { text: s.label || '-' }), el('td', { class: 'qty' }, input));
    input.addEventListener('input', () => {
      row.classList.toggle('changed', input.value !== String(s.qty));
      $('save-stock').disabled = !document.querySelector('#stock-rows tr.changed');
      $('stock-msg').textContent = '';
    });
    row.dataset.product = s.product;
    row.dataset.variant = s.variant;
    return row;
  }
  function renderStock(stock) {
    saved = stock;
    $('stock-rows').replaceChildren(...stock.map(stockRow));
    $('save-stock').disabled = true;
  }
  async function loadStock() {
    try { renderStock((await api('GET', '/admin/stock')).stock); }
    catch (err) { if (err.status === 401 || err.status === 403) return start(); $('stock-msg').className = 'msg bad'; $('stock-msg').textContent = err.message; }
  }
  $('save-stock').addEventListener('click', async () => {
    const items = [...document.querySelectorAll('#stock-rows tr.changed')].map((row) => ({ product: row.dataset.product, variant: row.dataset.variant, qty: Number(row.querySelector('input').value) }));
    const msg = $('stock-msg');
    if (items.some((it) => !Number.isInteger(it.qty) || it.qty < 0)) { msg.className = 'msg bad'; msg.textContent = 'Jumlah harus angka bulat, minimal 0.'; return; }
    try {
      renderStock((await api('PUT', '/admin/stock', { items })).stock);
      msg.className = 'msg ok';
      msg.textContent = 'Tersimpan.';
    } catch (err) { msg.className = 'msg bad'; msg.textContent = err.message; }
  });

  /* Tabs */
  for (const name of ['orders', 'stock']) {
    $('tab-' + name).addEventListener('click', () => {
      for (const other of ['orders', 'stock']) { $(other).hidden = other !== name; $('tab-' + other).setAttribute('aria-selected', String(other === name)); }
      if (name === 'stock') loadStock(); else loadOrders();
    });
  }

  start();
})();
