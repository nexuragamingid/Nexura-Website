/* The admin page (admin/index.html): the numbers at the top, orders, and stock. */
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
  const STATUS = { pending: 'Menunggu bayar', paid: 'Perlu dikirim', shipped: 'Dikirim', expired: 'Kedaluwarsa', cancelled: 'Dibatalkan' };
  const EMPTY = { paid: 'Nggak ada pesanan yang nunggu dikirim.', pending: 'Nggak ada pesanan yang lagi nunggu dibayar.', shipped: 'Belum ada pesanan yang dikirim.', expired: 'Nggak ada pesanan kedaluwarsa.', '': 'Belum ada pesanan.' };
  const ERRORS = { wrong_email_or_password: 'Email atau password salah.', too_many_attempts: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.', not_paid: 'Pesanan ini belum dibayar.', invalid_field: 'Ada isian yang belum benar.', wrong_password: 'Password kamu salah.', no_such_account: 'Belum ada akun dengan email itu. Minta orangnya daftar di toko dulu, lalu coba lagi.', not_yourself: 'Kamu nggak bisa mencabut akses admin kamu sendiri.', stock_from_jubelio: 'Stok produk ini ikut Jubelio, jadi nggak bisa diubah di sini. Ubah stoknya di Jubelio (lokasi Pusat, stok yang sama dengan marketplace). Belum ada yang disimpan.', jubelio_off: 'Jubelio belum aktif.', stock_changed: 'Stok berubah sejak tabel ini dibuka (ada pesanan masuk), jadi belum ada yang disimpan. Tabel sudah dimuat ulang: cek angkanya, lalu isi dan simpan lagi.' };
  const title = (s) => String(s || '').replace(/^./, (c) => c.toUpperCase());

  async function api(method, path, body) {
    const res = await fetch('../api' + path, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) { const e = new Error(ERRORS[data.error] || 'Gagal. Coba lagi.'); e.status = res.status; e.code = data.error; throw e; }
    return data;
  }

  function show(view) {
    $('login').hidden = view !== 'login';
    $('denied').hidden = view !== 'denied';
    $('app').hidden = view !== 'app';
    $('logout').hidden = view === 'login';
    if (view === 'login') $('who').textContent = '';
  }

  async function start() {
    let me = null;
    try { me = (await api('GET', '/me')).user; } catch { /* treated as signed out */ }
    if (!me) return show('login');
    $('who').textContent = me.name || me.email;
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

  let lowAt = 3; // a stock row at or under this is "menipis"; the server says the real number
  /* The numbers at the top. A failure here leaves the dashes: the lists below still work. */
  async function loadSummary() {
    try {
      const s = await api('GET', '/admin/summary');
      const set = (id, n) => { $(id).textContent = String(n); $(id).parentElement.classList.toggle('is-zero', !n); };
      set('n-paid', s.orders.paid);
      set('n-pending', s.orders.pending);
      set('n-shipped', s.orders.shipped);
      set('n-stock', s.stock.low + s.stock.empty);
      lowAt = s.stock.lowAt;
    } catch { /* kept as it was */ }
  }

  /* Orders */
  const JB_ORDER = { queued: 'belum masuk (dicoba otomatis, lihat tab Jubelio)', sent: 'sudah masuk, resi diisi otomatis setelah dikirim dari Jubelio', skipped: 'tidak dikirim ke Jubelio (produknya belum punya SKU), proses manual' };
  const JB_FLAG = {
    canceled: 'Pesanan ini dibatalkan di Jubelio. Status di website belum diubah: cek dulu dengan tim gudang, lalu hubungi pembeli.',
    missing: 'Pesanan ini sudah nggak ada di Jubelio (terhapus). Status di website belum diubah: cek dulu dengan tim gudang.',
  };
  let status = 'paid';
  let orders = [];
  function orderCard(o) {
    const head = el('div', { class: 'order-head' },
      el('strong', { text: o.id }),
      el('span', { class: 'pill ' + o.status, text: STATUS[o.status] || o.status }),
      el('time', { text: when(o.created) + (o.guest ? ' · tamu' : '') }),
      el('span', { class: 'total', text: rupiah(o.totals.total) }));
    const items = el('ul', { class: 'items' }, ...o.items.map((it) => el('li', {},
      el('span', { class: 'qty', text: it.qty + '×' }),
      el('span', { class: 'name', text: it.name.split(' | ')[0] }, el('small', { text: [it.variantLabel, it.phoneModel && 'Tipe HP: ' + it.phoneModel].filter(Boolean).join(' · ') })),
      el('span', { class: 'sum', text: rupiah(it.price * it.qty) }))));
    const place = o.address.street + ', ' + o.address.city + ' ' + o.address.postal;
    const addr = el('p', { class: 'addr' }, el('b', { text: o.address.name + ' · ' + o.address.phone }), (o.email ? '\n' + o.email : '') + '\n' + place);
    const copy = el('button', { class: 'btn btn--quiet btn--small', type: 'button', text: 'Salin alamat' });
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText([o.address.name, o.address.phone, place].join('\n')); copy.textContent = 'Tersalin'; }
      catch { copy.textContent = 'Gagal menyalin'; }
      setTimeout(() => { copy.textContent = 'Salin alamat'; }, 1800);
    });
    const meta = el('p', { class: 'meta', text: [
      'Kurir: ' + title(o.courier) + ' (' + rupiah(o.totals.shipping) + ')' + (o.totals.insurance ? ' · Asuransi ' + rupiah(o.totals.insurance) : ''),
      'Bayar: ' + String(o.pay).toUpperCase() + (o.paid ? ' · lunas ' + when(o.paid) : ''),
      o.promo && 'Promo: ' + o.promo + ' (−' + rupiah(o.totals.discount) + ')',
      o.note && 'Catatan: ' + o.note,
      o.jubelio && 'Jubelio: ' + (JB_ORDER[o.jubelio.state] || o.jubelio.state),
    ].filter(Boolean).join('\n') });
    const card = el('article', { class: 'order ' + o.status });
    card.append(head);
    // Paid after its time ran out, when the stock had already gone to someone else.
    if (o.flag === 'stock_short') card.append(el('p', { class: 'alert', text: 'Dibayar setelah waktunya habis dan stoknya sudah terpakai. Hubungi pembeli: kirim kalau barang ada, atau kembalikan uangnya.' }));
    // Cancelled or deleted in Jubelio: the order here is left as it is, for a person to decide.
    if (o.jubelio && JB_FLAG[o.jubelio.flag]) card.append(el('p', { class: 'alert', text: JB_FLAG[o.jubelio.flag] }));
    card.append(el('div', { class: 'order-body' },
      el('div', {}, el('h3', { text: 'Barang' }), items),
      el('div', {}, el('div', { class: 'to-head' }, el('h3', { text: 'Kirim ke' }), copy), addr, meta)));
    if (o.status === 'paid') {
      const input = el('input', { type: 'text', placeholder: 'Nomor resi', 'aria-label': 'Nomor resi ' + o.id, maxlength: '60' });
      const btn = el('button', { class: 'btn btn--go', text: 'Tandai dikirim' });
      const msg = el('p', { class: 'msg bad', role: 'alert' });
      btn.addEventListener('click', async () => {
        msg.textContent = '';
        btn.disabled = true;
        try { await api('POST', '/admin/orders/' + encodeURIComponent(o.id) + '/ship', { tracking: input.value }); loadOrders(); }
        catch (err) { msg.textContent = err.message; btn.disabled = false; }
      });
      card.append(el('div', { class: 'order-foot' }, el('div', { class: 'ship' }, input, btn), msg));
    } else if (o.tracking) {
      card.append(el('div', { class: 'order-foot' }, el('p', { class: 'resi' }, 'Resi: ', el('b', { text: o.tracking }), o.shipped ? ' · dikirim ' + when(o.shipped) : '')));
    }
    return card;
  }

  function renderOrders() {
    const q = $('order-search').value.trim().toLowerCase();
    const digits = q.replace(/\D/g, '');
    const shown = !q ? orders : orders.filter((o) => [o.id, o.address.name, o.email, o.tracking].some((v) => String(v || '').toLowerCase().includes(q))
      || (digits.length >= 4 && String(o.address.phone).replace(/\D/g, '').includes(digits)));
    $('order-count').textContent = (q ? shown.length + ' dari ' + orders.length : orders.length) + ' pesanan';
    $('order-list').replaceChildren(...(shown.length ? shown.map(orderCard) : [el('p', { class: 'empty', text: q ? 'Nggak ada yang cocok dengan "' + q + '".' : EMPTY[status] })]));
  }

  async function loadOrders() {
    loadSummary();
    try {
      orders = (await api('GET', '/admin/orders' + (status ? '?status=' + status : ''))).orders;
      renderOrders();
    } catch (err) {
      if (err.status === 401 || err.status === 403) return start();
      $('order-list').replaceChildren(el('p', { class: 'empty', text: err.message }));
    }
  }
  function setStatus(next) {
    status = next;
    for (const b of $('filter').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.status === status));
    loadOrders();
  }
  $('filter').addEventListener('click', (e) => { const b = e.target.closest('button[data-status]'); if (b) setStatus(b.dataset.status); });
  $('refresh').addEventListener('click', loadOrders);
  $('order-search').addEventListener('input', renderOrders);

  /* Stock */
  let onlyLow = false;
  const changedRows = () => [...document.querySelectorAll('#stock-rows tr.changed')];
  function stockChanged() {
    const n = changedRows().length;
    $('save-stock').disabled = !n;
    $('save-stock').textContent = n ? 'Simpan (' + n + ')' : 'Simpan';
    $('undo-stock').hidden = !n;
  }
  function stockRow(s) {
    const product = s.name.split(' | ')[0];
    const input = el('input', { type: 'number', min: '0', max: '100000', step: '1', inputmode: 'numeric', value: String(s.qty), 'aria-label': 'Jumlah ' + product + ' ' + (s.label || '') });
    const minus = el('button', { type: 'button', 'aria-label': 'Kurangi ' + product + ' ' + (s.label || ''), text: '−' });
    const plus = el('button', { type: 'button', 'aria-label': 'Tambah ' + product + ' ' + (s.label || ''), text: '+' });
    const badge = s.qty === 0 ? el('span', { class: 'badge out', text: 'Habis' }) : s.qty <= lowAt ? el('span', { class: 'badge low', text: 'Menipis' }) : null;
    // A number that follows Jubelio is shown, not typed: no buttons, and it says where it comes from.
    if (s.jubelio) input.disabled = true;
    const row = el('tr', {},
      el('td', { class: 'prod', text: product }),
      el('td', { class: 'var' }, el('small', { text: product }), s.label || 'Tanpa varian'),
      el('td', { class: 'state' }, badge),
      el('td', { class: 'qty' }, s.jubelio
        ? el('div', {}, el('div', { class: 'step' }, input), el('small', { text: 'Dari Jubelio · ' + s.jubelio }))
        : el('div', { class: 'step' }, minus, input, plus)));
    if (s.jubelio) row.dataset.jubelio = s.jubelio;
    const touched = () => {
      row.classList.toggle('changed', input.value !== String(s.qty));
      stockChanged();
      $('stock-msg').textContent = '';
    };
    input.addEventListener('input', touched);
    const bump = (by) => { const n = /^\d+$/.test(input.value.trim()) ? Number(input.value) : s.qty; input.value = String(Math.min(100000, Math.max(0, n + by))); touched(); };
    minus.addEventListener('click', () => bump(-1));
    plus.addEventListener('click', () => bump(1));
    row.dataset.product = s.product;
    row.dataset.variant = s.variant;
    row.dataset.was = String(s.qty); // what this table shows, sent along with the new number
    row.dataset.find = (product + ' ' + (s.label || '')).toLowerCase();
    row.dataset.low = String(s.qty <= lowAt);
    return row;
  }
  // Which rows show, and which of them opens a product's group (it carries the product's name).
  function filterStock() {
    const q = $('stock-search').value.trim().toLowerCase();
    let last = null;
    for (const row of $('stock-rows').children) {
      row.hidden = !row.classList.contains('changed') && ((q && !row.dataset.find.includes(q)) || (onlyLow && row.dataset.low !== 'true'));
      if (row.hidden) continue;
      row.classList.toggle('first', row.dataset.product !== last);
      last = row.dataset.product;
    }
  }
  const STOCK_NOTE = $('stock-note').textContent;
  function renderStock(stock) {
    $('stock-note').textContent = STOCK_NOTE + (stock.some((s) => s.jubelio) ? ' Yang bertanda "Dari Jubelio" mengikuti stok lokasi Pusat di Jubelio (dikurangi stok cadangan untuk marketplace) dan nggak bisa diubah di sini.' : '');
    $('stock-rows').replaceChildren(...stock.map(stockRow));
    filterStock();
    stockChanged();
  }
  async function loadStock() {
    loadSummary();
    try { renderStock((await api('GET', '/admin/stock')).stock); }
    catch (err) { if (err.status === 401 || err.status === 403) return start(); $('stock-msg').className = 'msg bad'; $('stock-msg').textContent = err.message; }
  }
  $('stock-search').addEventListener('input', filterStock);
  $('stock-low').addEventListener('click', () => { onlyLow = !onlyLow; $('stock-low').setAttribute('aria-pressed', String(onlyLow)); filterStock(); });
  $('undo-stock').addEventListener('click', () => {
    for (const row of changedRows()) { const input = row.querySelector('input'); input.value = row.dataset.was; input.removeAttribute('aria-invalid'); row.classList.remove('changed'); }
    stockChanged();
    filterStock();
    $('stock-msg').textContent = '';
  });
  /* Saving. An empty or non-numeric box is refused here (it used to be read as 0 and saved).
     Each changed row goes with the quantity this table was showing; if an order changed the
     stock meanwhile the server refuses the whole save, and the table is loaded again. */
  const QTY = /^\d{1,6}$/;
  $('save-stock').addEventListener('click', async () => {
    const changed = changedRows();
    const msg = $('stock-msg');
    const wrong = changed.filter((row) => { const v = row.querySelector('input').value.trim(); return !QTY.test(v) || Number(v) > 100000; });
    for (const row of changed) row.querySelector('input').setAttribute('aria-invalid', String(wrong.includes(row)));
    if (wrong.length) {
      msg.className = 'msg bad';
      msg.textContent = 'Jumlah harus diisi angka bulat, 0 sampai 100.000. Belum ada yang disimpan.';
      wrong[0].querySelector('input').focus();
      return;
    }
    const items = changed.map((row) => ({ product: row.dataset.product, variant: row.dataset.variant, qty: Number(row.querySelector('input').value.trim()), was: Number(row.dataset.was) }));
    try {
      renderStock((await api('PUT', '/admin/stock', { items })).stock);
      loadSummary();
      msg.className = 'msg ok';
      msg.textContent = 'Tersimpan.';
    } catch (err) {
      if (err.code === 'stock_changed') await loadStock();
      msg.className = 'msg bad';
      msg.textContent = err.message;
    }
  });

  /* Team: who the admins are. Adding or removing one asks for this admin's own password. */
  const teamSay = (text, kind) => { $('team-msg').className = 'msg' + (kind ? ' ' + kind : ''); $('team-msg').textContent = text; };
  function renderTeam(admins) {
    $('team-list').replaceChildren(...admins.map((a) => {
      const row = el('li', {}, el('div', { class: 'who-name' }, el('b', { text: a.name + (a.you ? ' (kamu)' : '') }), el('small', { text: a.email })));
      if (a.you) return row;
      const open = el('button', { class: 'btn btn--quiet btn--small', type: 'button', text: 'Cabut akses' });
      open.addEventListener('click', () => {
        const pw = el('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Password kamu sendiri', 'aria-label': 'Password kamu, untuk mencabut akses ' + a.email });
        const go = el('button', { class: 'btn btn--small', type: 'button', text: 'Cabut' });
        go.addEventListener('click', async () => {
          go.disabled = true;
          try { renderTeam((await api('POST', '/admin/team', { email: a.email, admin: false, password: pw.value })).admins); teamSay('Akses admin ' + a.email + ' dicabut.', 'ok'); }
          catch (err) { teamSay(err.message, 'bad'); go.disabled = false; }
        });
        open.replaceWith(el('div', { class: 'ask' }, pw, go));
        pw.focus();
      });
      row.append(open);
      return row;
    }));
  }
  async function loadTeam() {
    teamSay('');
    try { renderTeam((await api('GET', '/admin/team')).admins); }
    catch (err) { if (err.status === 401 || err.status === 403) return start(); teamSay(err.message, 'bad'); }
  }
  $('team-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    const mail = $('team-email').value.trim();
    if (!mail || !$('team-pw').value) return teamSay('Isi email orangnya dan password kamu.', 'bad');
    try {
      renderTeam((await api('POST', '/admin/team', { email: mail, admin: true, password: $('team-pw').value })).admins);
      $('team-email').value = '';
      teamSay(mail + ' sekarang admin.', 'ok');
    } catch (err) { teamSay(err.message, 'bad'); }
    $('team-pw').value = '';
  });

  /* Jubelio: on or off; when on, the last stock sync, what is waiting and why, what has no SKU. */
  const JB_ERROR = {
    unreachable: 'Jubelio nggak bisa dihubungi (nggak menjawab).',
    server_error: 'Jubelio lagi bermasalah di sisi mereka.',
    login_failed: 'Email atau password akun Jubelio ditolak. Cek pengaturannya di Cloudflare.',
    login_busy: 'Masih proses masuk ke Jubelio. Coba lagi sebentar.',
    unauthorized: 'Jubelio menolak akses akun ini.',
    rate_limited: 'Terlalu banyak permintaan ke Jubelio dalam semenit. Nanti dicoba lagi otomatis.',
    rejected: 'Jubelio menolak datanya',
    unmapped_item: 'Ada produk di pesanan ini yang belum punya SKU Jubelio',
    location_unknown: 'Lokasi stok website nggak ketemu di Jubelio. Cek nama lokasinya di pengaturan.',
    bad_answer: 'Jawaban Jubelio nggak seperti biasanya.',
  };
  const noDot = (t) => String(t || '').replace(/[.\s]+$/, '');
  /* The login itself failed for a reason other than a wrong password: Jubelio's own words
     (its `code`, e.g. "Email not confirmed") and what to do about it. */
  function loginError(e) {
    const said = noDot(e.detail);
    const hint = /email not confirmed/i.test(said)
      ? 'Buka email verifikasi dari Jubelio untuk user website dan konfirmasi dulu.'
      : 'Cek email dan password user website di Cloudflare.';
    return 'Jubelio menolak login' + (e.status ? ' (status ' + e.status + ')' : '') + (said ? ': ' + said : '') + '. ' + hint;
  }
  const jbError = (e) => (!e ? '' : e.code === 'login_error' ? loginError(e)
    : (JB_ERROR[e.code] || 'Ada kendala di sistem website. Coba lagi; kalau tetap begini, kabari developer.') + (e.detail && (e.code === 'rejected' || e.code === 'unmapped_item') ? ': ' + e.detail : ''));
  // A SKU whose look-up failed (not a "Jubelio does not have it"): Jubelio's error, said as such.
  const skuProblem = (p) => 'Jubelio error waktu mengecek SKU ini' + (p.status ? ' (status ' + p.status + ')' : '') + (p.detail ? ': ' + noDot(p.detail) : '') + '. Stoknya masih diisi manual; dicek lagi otomatis.';
  const jbRow = (head, sub) => el('li', {}, el('div', { class: 'who-name' }, el('b', { text: head }), el('small', { text: sub })));
  const jbList = (id, rows, none) => { $(id).replaceChildren(...rows); $(id).hidden = !rows.length; $(id + '-note').textContent = rows.length ? '' : none; };
  const rowName = (r) => r.name + (r.label ? ' · ' + r.label : '');
  function renderJubelio(j) {
    $('jb-body').hidden = !j.on;
    $('jb-sync-error').textContent = '';
    if (!j.on) { $('jb-state').textContent = 'Jubelio belum aktif. Stok diisi manual di tab Stok, dan pesanan diproses manual seperti biasa.'; return; }
    const synced = j.sync && j.sync.at ? 'Stok terakhir disamakan dengan Jubelio: ' + when(j.sync.at) + '.' : 'Stok belum pernah disamakan dengan Jubelio.';
    $('jb-state').textContent = 'Jubelio aktif · lokasi stok: ' + j.location + '. ' + synced;
    $('jb-buffer').textContent = 'Stok cadangan untuk marketplace: ' + j.buffer + ' unit per produk (website menjual stok Jubelio dikurangi angka ini).';
    if (j.sync && !j.sync.ok) $('jb-sync-error').textContent = 'Percobaan terakhir menyamakan stok gagal' + (j.sync.failedAt ? ' (' + when(j.sync.failedAt) + ')' : '') + ': ' + jbError(j.sync.error);
    jbList('jb-waiting', j.waiting.map((o) => jbRow(o.id + ' · lunas ' + when(o.paid), (o.error ? jbError(o.error) : 'Lagi antre dikirim.') + ' Sudah dicoba ' + o.tries + '×.')), 'Semua pesanan lunas sudah masuk Jubelio.');
    jbList('jb-flagged', j.flagged.map((o) => jbRow(o.id, JB_FLAG[o.flag] || o.flag)), 'Nggak ada pesanan yang dibatalkan atau hilang di Jubelio.');
    jbList('jb-unknown', j.unknownSkus.map((u) => jbRow(u.sku, 'Dipakai untuk: ' + u.rows.map(rowName).join(', ') + '. ' + (u.problem ? skuProblem(u.problem) : u.checked ? 'Jubelio nggak punya SKU ini, jadi stoknya masih diisi manual.' : 'Belum dicek ke Jubelio.'))), 'Semua SKU di daftar website dikenal Jubelio.');
    jbList('jb-unmapped', j.unmapped.map((r) => jbRow(rowName(r), 'Belum punya SKU: stok diisi manual, pesanannya nggak dikirim ke Jubelio.')), 'Semua produk sudah punya SKU.');
    const refused = j.webhook.refused;
    $('jb-webhook').textContent = (j.webhook.last ? 'Kabar terakhir dari Jubelio (webhook): ' + when(j.webhook.last) + '.' : 'Belum ada kabar (webhook) dari Jubelio.')
      + (refused ? ' Terakhir ada yang ditolak: ' + when(refused.at) + ' (' + (refused.reason === 'no_signature' ? 'tanpa tanda tangan' : 'tanda tangan salah') + '; header yang datang: ' + (refused.headers || []).join(', ') + ').' : '');
  }
  async function loadJubelio() {
    $('jb-msg').textContent = '';
    try { renderJubelio(await api('GET', '/admin/jubelio')); }
    catch (err) { if (err.status === 401 || err.status === 403) return start(); $('jb-state').textContent = err.message; }
  }
  $('jb-retry').addEventListener('click', async () => {
    const btn = $('jb-retry'); const msg = $('jb-msg');
    btn.disabled = true;
    msg.className = 'msg'; msg.textContent = 'Lagi dicoba…';
    try {
      const j = await api('POST', '/admin/jubelio/retry', {});
      renderJubelio(j);
      // "Beres" only after a sync that really reached Jubelio, nothing waiting, and no SKU look-up that failed.
      const bad = !j.sync || !j.sync.ok || j.waiting.length || j.unknownSkus.some((u) => u.problem);
      msg.className = 'msg ' + (bad ? 'bad' : 'ok');
      msg.textContent = bad ? 'Sudah dicoba, tapi masih ada yang belum beres. Lihat di bawah.' : 'Beres: stok sudah disamakan dan nggak ada pesanan yang tertinggal.';
      loadSummary();
    } catch (err) { msg.className = 'msg bad'; msg.textContent = err.message; }
    btn.disabled = false;
  });

  /* Email: on or off, the last messages (recipients masked by the server), and on the practice
     site the outbox, where mail goes instead of being sent. */
  const MAIL_KIND = { order_placed: 'Pesanan dibuat (menunggu bayar)', order_paid: 'Pembayaran diterima', order_shipped: 'Pesanan dikirim', team_alert: 'Notifikasi pesanan baru ke tim', password_reset: 'Link reset password', email_confirm: 'Konfirmasi email baru', email_changed: 'Pemberitahuan email diganti' };
  const MAIL_STATUS = { sent: 'terkirim', outbox: 'kotak keluar (tidak dikirim)', failed: 'GAGAL', sending: 'sedang dikirim' };
  function renderMail(m) {
    $('mail-state').textContent = m.mode === 'send'
      ? 'Email aktif: dikirim lewat Cloudflare Email Service dari noreply@nexuragear.com. ' + (m.alerts ? 'Notifikasi pesanan baru dikirim ke ' + m.alerts + ' alamat tim.' : 'Notifikasi pesanan baru ke tim belum diatur (ORDER_ALERT_TO).')
      : m.mode === 'outbox'
        ? 'Website percobaan: email TIDAK dikirim ke siapa pun, hanya dicatat di kotak keluar di bawah.'
        : 'Email belum aktif. Pembeli belum dapat email pesanan, dan lupa password atau ganti email masih lewat CS.';
    jbList('mail-log', m.log.map((e) => jbRow((MAIL_KIND[e.kind] || e.kind) + ' · ' + (MAIL_STATUS[e.status] || e.status) + (e.error ? ' (' + e.error + ')' : ''), when(e.at) + ' · ' + e.to + (e.order ? ' · ' + e.order : ''))), 'Belum ada email.');
    $('mail-outbox-box').hidden = !m.outbox;
    if (m.outbox) {
      $('mail-outbox').replaceChildren(...m.outbox.map((x) => el('li', {}, el('div', { class: 'who-name' }, el('b', { text: x.subject }), el('small', { text: when(x.at) + ' · ' + x.to }), el('p', { class: 'addr', text: x.body })))));
    }
  }
  async function loadMail() {
    try { renderMail(await api('GET', '/admin/mail')); }
    catch (err) { if (err.status === 401 || err.status === 403) return start(); $('mail-state').textContent = err.message; }
  }

  /* Tabs, and the numbers at the top that lead into them */
  const TABS = ['orders', 'stock', 'team', 'jubelio', 'mail'];
  function openTab(name) {
    for (const other of TABS) { $(other).hidden = other !== name; $('tab-' + other).setAttribute('aria-selected', String(other === name)); }
    if (name === 'stock') loadStock(); else if (name === 'team') loadTeam(); else if (name === 'jubelio') loadJubelio(); else if (name === 'mail') loadMail(); else loadOrders();
  }
  for (const name of TABS) $('tab-' + name).addEventListener('click', () => openTab(name));
  $('stats').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-go]');
    if (!b) return;
    if (b.dataset.go === 'stock') {
      onlyLow = true;
      $('stock-low').setAttribute('aria-pressed', 'true');
      openTab('stock');
    } else {
      for (const other of TABS) { $(other).hidden = other !== 'orders'; $('tab-' + other).setAttribute('aria-selected', String(other === 'orders')); }
      setStatus(b.dataset.go);
    }
  });

  start();
})();
