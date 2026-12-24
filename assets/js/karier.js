/* The application form on /karier/: checks the answers, shrinks the screenshot, sends both to
   /api/karier. What is typed is kept in this browser until it has been sent, because the form is
   long and opening the photo picker can make a phone drop the page. */
(() => {
  'use strict';
  const form = document.querySelector('[data-karier-form]');
  if (!form) return;
  const $ = (s, from = form) => from.querySelector(s);
  const card = form.parentElement;
  const button = $('[data-send]');
  const status = $('[data-status]');
  const DRAFT = 'nexura-karier-draft-v1';
  const MAX_SIDE = 1600;
  const MAX_TEXT = 900000; // base64 characters; the server takes a little more
  let picture = '';        // the shrunk screenshot, base64 without its prefix
  let working = null;      // the shrinking in progress
  let sending = false;

  const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  let id = newId();        // one per filled-in form: sending again is still one application

  const fieldOf = (key) => $(`[data-q="${key}"]`);
  const show = (key, text) => {
    const field = fieldOf(key);
    if (!field) return;
    field.classList.toggle('is-invalid', Boolean(text));
    $('[data-hint]', field).textContent = text || '';
    field.querySelectorAll('input, textarea').forEach((el) => { if (text) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid'); });
  };
  const say = (text) => { status.textContent = text || ''; status.hidden = !text; };
  const swap = (what) => {
    form.hidden = true;
    const panel = card.querySelector(what);
    panel.hidden = false;
    return panel;
  };
  const closed = () => {
    swap('[data-closed]');
    const apply = document.querySelector('[data-apply]');
    if (apply) apply.hidden = true;
    const when = document.querySelector('[data-closes]');
    if (when) when.textContent = 'Sudah ditutup';
  };

  /* ---------------- the draft ---------------- */
  const values = () => {
    const out = {};
    new FormData(form).forEach((v, k) => { if (typeof v === 'string' && k !== 'situs' && k !== 'setuju') out[k] = v; });
    return out;
  };
  const save = () => { try { localStorage.setItem(DRAFT, JSON.stringify({ id, values: values() })); } catch { /* private mode */ } };
  const forget = () => { try { localStorage.removeItem(DRAFT); } catch { /* the same */ } };
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT) || 'null');
    if (draft && draft.values) {
      if (/^[0-9a-f]{32}$/.test(draft.id)) id = draft.id;
      form.querySelectorAll('input[name], textarea[name]').forEach((el) => {
        const v = draft.values[el.name];
        if (typeof v !== 'string') return;
        if (el.type === 'radio') el.checked = el.value === v; else if (el.type !== 'checkbox') el.value = v;
      });
    }
  } catch { /* nothing kept, or not readable */ }
  let timer;
  form.addEventListener('input', (e) => {
    const field = e.target.closest('[data-q]');
    if (field && field.classList.contains('is-invalid') && field.dataset.q !== 'foto') show(field.dataset.q, '');
    clearTimeout(timer);
    timer = setTimeout(save, 400);
  });
  window.addEventListener('pagehide', () => { if (!form.hidden) save(); });

  /* ---------------- the screenshot ---------------- */
  const load = (file) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable')); };
    img.src = url;
  });
  const shrink = async (file) => {
    const img = await load(file);
    let side = MAX_SIDE;
    for (let i = 0; i < 5; i += 1) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const pen = canvas.getContext('2d');
      pen.fillStyle = '#fff';
      pen.fillRect(0, 0, canvas.width, canvas.height);
      pen.drawImage(img, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL('image/jpeg', 0.8);
      if (url.startsWith('data:image/jpeg') && url.length < MAX_TEXT) return url;
      side = Math.round(side * 0.75);
    }
    throw new Error('too_large');
  };
  const input = $('#k-foto');
  const box = $('[data-file-box]');
  const label = $('[data-file-text]');
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    if (!file) return; // the picker was closed: what was chosen before stays
    picture = '';
    show('foto', '');
    label.textContent = 'Memproses gambar…';
    const job = shrink(file).then((url) => {
      if (working !== job) return;
      picture = url.slice(url.indexOf(',') + 1);
      const old = $('img', box);
      const view = old || document.createElement('img');
      view.src = url;
      view.alt = 'Screenshot yang dipilih';
      if (!old) { const icon = $('svg', box); if (icon) icon.remove(); box.prepend(view); }
      label.textContent = 'Ganti gambar';
    }).catch(() => {
      if (working !== job) return;
      label.textContent = 'Pilih gambar';
      show('foto', 'Gambar ini tidak bisa dibaca. Coba pakai screenshot lain (JPG atau PNG).');
    });
    working = job;
  });

  /* ---------------- checking and sending ---------------- */
  const EMPTY = 'Bagian ini perlu diisi.';
  const WRONG = {
    wa: 'Isi nomor WhatsApp yang benar, contoh 081234567890.',
    link: 'Link ini belum benar. Contoh: https://drive.google.com/…',
    foto: 'Pilih screenshot profil Mobile Legends Anda.',
    setuju: 'Centang persetujuan ini untuk mengirim lamaran.',
  };
  const problem = (key) => {
    if (key === 'foto') return picture ? '' : WRONG.foto;
    if (key === 'setuju') return form.elements.setuju.checked ? '' : WRONG.setuju;
    const control = form.elements[key];
    const value = String(control.value || '').trim();
    if (control instanceof RadioNodeList) return value ? '' : 'Pilih salah satu.';
    if (key === 'link') return !value || /^(https?:\/\/)?[^\s/]+\.[^\s]{2,}$/i.test(value) ? '' : WRONG.link;
    if (!value) return EMPTY;
    if (key === 'wa') return /^\+?\d{9,15}$/.test(value.replace(/[\s().-]/g, '')) ? '' : WRONG.wa;
    if (value.length < 2 && !['gaji', 'game', 'ai'].includes(key)) return 'Jawabannya terlalu pendek.';
    return '';
  };
  const goTo = (key) => {
    const field = fieldOf(key);
    if (!field) return;
    const el = field.querySelector('input, textarea');
    if (el) el.focus({ preventScroll: true });
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    field.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (sending) return;
    sending = true;
    button.disabled = true;
    say('');
    const stop = (text) => { sending = false; button.disabled = false; button.textContent = 'Kirim lamaran'; say(text); };
    if (working) await working;
    const wrong = [...form.querySelectorAll('[data-q]')].map((f) => f.dataset.q).filter((key) => {
      const text = problem(key);
      // An unreadable picture already says why; "choose one" would hide that.
      if (!(key === 'foto' && text && fieldOf('foto').classList.contains('is-invalid'))) show(key, text);
      return text;
    });
    if (wrong.length) {
      stop(wrong.length === 1 ? 'Ada 1 bagian yang belum lengkap.' : `Ada ${wrong.length} bagian yang belum lengkap.`);
      goTo(wrong[0]);
      return;
    }
    save();
    button.textContent = 'Mengirim…';
    let response;
    let answer = {};
    try {
      response = await fetch('/api/karier', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...values(), id, situs: form.elements.situs.value, setuju: true, foto: picture }),
      });
      answer = await response.json().catch(() => ({}));
    } catch {
      stop('Lamaran belum terkirim. Periksa koneksi internet Anda, lalu tekan Kirim lagi. Isian Anda tidak hilang.');
      return;
    }
    if (response.ok) {
      clearTimeout(timer);
      forget();
      const panel = swap('[data-done]');
      card.scrollIntoView({ block: 'start' });
      $('h2', panel).focus({ preventScroll: true });
    } else if (response.status === 410) {
      closed();
      card.scrollIntoView({ block: 'start' });
    } else if (answer.error === 'invalid_field' && fieldOf(answer.field)) {
      show(answer.field, WRONG[answer.field] || 'Periksa lagi bagian ini.');
      stop('Ada 1 bagian yang perlu diperiksa.');
      goTo(answer.field);
    } else if (response.status === 429) {
      stop('Sedang banyak lamaran masuk. Isian Anda tidak hilang, coba kirim lagi sekitar satu jam lagi.');
    } else {
      stop('Lamaran belum terkirim karena gangguan di sistem kami. Isian Anda tidak hilang, coba kirim lagi beberapa menit lagi.');
    }
  });

  fetch('/api/karier').then((r) => (r.ok ? r.json() : null)).then((a) => { if (a && a.open === false) closed(); }).catch(() => {});
})();
