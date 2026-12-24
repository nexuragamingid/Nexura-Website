/*
 * Email, through Cloudflare Email Service (the Worker's `send_email` binding named EMAIL).
 * https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 *
 * `mode(env)` is the one place that decides what happens to a message:
 *   'send'    the real shop (ENVIRONMENT = production) with the EMAIL binding: really sent
 *   'outbox'  anywhere else with MAIL_OUTBOX = "yes" (staging, the tests): written to the
 *             mail_outbox table and the log, never sent, so nobody testing can email a buyer
 *   'off'     neither: nothing is sent and the pages keep their "not available yet" answers
 * A Worker that is not production never sends, whatever bindings it has.
 *
 * Every message is recorded in mail_log (to, kind, order, status, error, time; never the body)
 * under an event key such as "order_paid:NXR-...". The key is claimed before anything is sent,
 * so the same event never sends twice, however many times it is reported. A send that fails
 * is logged as 'failed' and not retried; it never throws into the request or job that asked.
 */

export const FROM = { email: 'noreply@nexuragear.com', name: 'Nexura Gear' };
export const REPLY_TO = 'support@nexuragear.com';
const SEND_TIMEOUT_MS = 15000;

export function mode(env) {
  if (env.ENVIRONMENT === 'production') return env.EMAIL && typeof env.EMAIL.send === 'function' ? 'send' : 'off';
  return env.MAIL_OUTBOX === 'yes' ? 'outbox' : 'off';
}
export const configured = (env) => mode(env) !== 'off';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// ORDER_ALERT_TO: the team's addresses for "new paid order", comma-separated. Empty: none.
export function alertList(env) {
  return [...new Set(String(env.ORDER_ALERT_TO || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length <= 254 && EMAIL_RE.test(s)))].slice(0, 20);
}

// b***@gmail.com: enough for the admin page to tell entries apart, not the whole address.
export function mask(addr) {
  return String(addr || '').split(',').map((a) => {
    const [user, domain] = a.trim().split('@');
    return domain ? `${user.slice(0, 1)}***@${domain}` : '***';
  }).join(', ');
}

/* Sends (or files) one message for one event. Answers 'sent', 'outbox', 'failed', 'duplicate'
   or 'off'. Never throws. */
export async function deliver(env, { event, kind, to, orderId = null, subject, text }) {
  const how = mode(env);
  if (how === 'off') return 'off';
  const db = env.DB;
  const list = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (!list.length) return 'off';
  try {
    const claim = await db.prepare("INSERT OR IGNORE INTO mail_log (event, kind, to_addr, order_id, status, at) VALUES (?, ?, ?, ?, 'sending', ?)")
      .bind(event, kind, list.join(','), orderId, Date.now()).run();
    if (!claim.meta.changes) return 'duplicate';
  } catch (e) {
    console.error(`mail log: ${e && e.message}`);
    return 'failed'; // without the log entry there is no guard against sending twice: nothing is sent
  }
  let status = how === 'send' ? 'sent' : 'outbox';
  let error = null;
  try {
    const body = `${text.trim()}\n\n-- \nNexura Gear · nexuragear.com\nEmail ini dikirim otomatis. Ada pertanyaan? Balas aja email ini atau tulis ke ${REPLY_TO}.\n`;
    if (how === 'send') {
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'E_TIMEOUT' })), SEND_TIMEOUT_MS); });
      try {
        await Promise.race([env.EMAIL.send({ from: FROM, to: list.length === 1 ? list[0] : list, replyTo: REPLY_TO, subject, text: body }), timeout]);
      } finally { clearTimeout(timer); }
    } else {
      await db.prepare('INSERT INTO mail_outbox (event, to_addr, subject, body, at) VALUES (?, ?, ?, ?, ?)').bind(event, list.join(','), subject, body, Date.now()).run();
      console.log(`[mail outbox] ${kind} to ${mask(list.join(','))}: ${subject}`);
    }
  } catch (e) {
    status = 'failed';
    error = `${(e && e.code) || (e && e.name) || 'Error'}: ${String((e && e.message) || '').slice(0, 200)}`;
    console.error(`mail ${kind}: ${error}`);
  }
  try {
    await db.prepare('UPDATE mail_log SET status = ?, error = ? WHERE event = ?').bind(status, error, event).run();
  } catch (e) { console.error(`mail log: ${e && e.message}`); }
  return status;
}

/* ------------------------------ the messages ------------------------------ */

const rupiah = (n) => `Rp${Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
// Jakarta time (WIB, UTC+7, no daylight saving), written out by hand so it does not depend on
// the runtime's locale data.
export function wib(ms) {
  const d = new Date(ms + 7 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}.${pad(d.getUTCMinutes())} WIB`;
}
const itemLines = (items) => items.map((l) => `- ${l.qty}x ${String(l.name).split(' | ')[0]}${[l.variant, l.phone_model && `Tipe HP: ${l.phone_model}`].filter(Boolean).map((s) => ` (${s})`).join('')}: ${rupiah(l.unit_price * l.qty)}`).join('\n');

/* An order as the emails need it, with where to write to: the account's current email for an
   account's order, or the one a guest gave at checkout. */
export async function orderFacts(db, id) {
  const order = await db.prepare('SELECT o.*, u.email AS account_email, COALESCE(o.courier_name, c.label) AS courier_label FROM orders o LEFT JOIN users u ON o.holder = \'u:\' || u.id LEFT JOIN couriers c ON c.id = o.courier_id WHERE o.id = ?').bind(id).first();
  if (!order) return null;
  const { results } = await db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY line').bind(id).all();
  return { order, items: results, to: order.account_email || order.buyer_email || '' };
}

export async function orderPlaced(env, origin, id) {
  if (!configured(env)) return 'off';
  const f = await orderFacts(env.DB, id);
  if (!f || !f.to) return 'off';
  const o = f.order;
  return deliver(env, {
    event: `order_placed:${id}`, kind: 'order_placed', to: f.to, orderId: id,
    subject: `Pesanan ${id} nunggu pembayaran`,
    text: `Halo,

makasih udah belanja di Nexura Gear! Pesanan kamu udah kami catat dan lagi nunggu pembayaran.

No. pesanan: ${id}
Total: ${rupiah(o.total)}
Bayar sebelum: ${wib(o.expires_at)}

Bayar lewat halaman ini:
${origin}/pembayaran/?id=${id}

Barang:
${itemLines(f.items)}

Kalau belum dibayar sampai batas waktunya, pesanan otomatis batal. Udah bayar? Abaikan email ini, nanti kami kabarin lagi.`,
  });
}

export async function orderPaid(env, origin, id) {
  if (!configured(env)) return 'off';
  const f = await orderFacts(env.DB, id);
  if (!f || !f.to) return 'off';
  return deliver(env, {
    event: `order_paid:${id}`, kind: 'order_paid', to: f.to, orderId: id,
    subject: `Pembayaran pesanan ${id} udah kami terima`,
    text: `Halo,

pembayaran kamu udah masuk. Makasih!

No. pesanan: ${id}
Total dibayar: ${rupiah(f.order.total)}

Barang:
${itemLines(f.items)}

Pesanan kamu lagi kami siapin. Begitu dikirim, nomor resinya kami kabarin lewat email.

Lihat pesanan kamu:
${origin}/pembayaran/?id=${id}`,
  });
}

export async function orderShipped(env, origin, id) {
  if (!configured(env)) return 'off';
  const f = await orderFacts(env.DB, id);
  if (!f || !f.to) return 'off';
  return deliver(env, {
    event: `order_shipped:${id}`, kind: 'order_shipped', to: f.to, orderId: id,
    subject: `Pesanan ${id} udah dikirim`,
    text: `Halo,

pesanan kamu udah dikirim!

No. pesanan: ${id}
Kurir: ${f.order.courier_label || f.order.courier_id}
No. resi: ${f.order.tracking_no}

Barang:
${itemLines(f.items)}

Lacak paketnya pakai nomor resi di atas di situs atau aplikasi kurirnya. Semoga gear barunya bikin makin gacor!`,
  });
}

// One email to the team when an order is paid (ORDER_ALERT_TO). No buyer address in it: the
// admin page has that, behind a sign-in.
export async function teamAlert(env, origin, id) {
  if (!configured(env)) return 'off';
  const to = alertList(env);
  if (!to.length) return 'off';
  const f = await orderFacts(env.DB, id);
  if (!f) return 'off';
  const o = f.order;
  return deliver(env, {
    event: `team_paid:${id}`, kind: 'team_alert', to, orderId: id,
    subject: `Pesanan baru dibayar: ${id} (${rupiah(o.total)})`,
    text: `Ada pesanan baru yang udah dibayar dan perlu dikirim.

No. pesanan: ${id}
Total: ${rupiah(o.total)}
Kurir: ${o.courier_label || o.courier_id}
${o.flag === 'stock_short' ? '\nPERHATIAN: dibayar setelah waktunya habis dan stoknya udah terpakai. Cek di halaman admin.\n' : ''}
Barang:
${itemLines(f.items)}

Buka halaman admin:
${origin}/admin/`,
  });
}

// Applications the Google Sheet keeps refusing: at most one notice a day, and no applicant data.
export async function karierStuck(env, origin, count) {
  if (!configured(env)) return 'off';
  const to = alertList(env);
  if (!to.length) return 'off';
  return deliver(env, {
    event: `karier_stuck:${new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)}`, kind: 'karier_stuck', to,
    subject: `${count} lamaran belum masuk ke Google Sheets`,
    text: `Ada ${count} lamaran dari ${origin}/karier/ yang belum berhasil masuk ke Google Sheets "Lamaran Nexura".

Datanya aman di database website dan terus dicoba kirim ulang. Yang perlu dicek: apakah Sheet atau Apps Script-nya terhapus, atau izin Google-nya dicabut.`,
  });
}

export const passwordReset = (env, { event, to, link }) => deliver(env, {
  event, kind: 'password_reset', to,
  subject: 'Link reset password akun Nexura Gear',
  text: `Halo,

ada permintaan reset password buat akun Nexura Gear dengan email ini. Buat password baru lewat link ini:

${link}

Link-nya cuma bisa dipakai sekali dan berlaku 30 menit. Setelah password diganti, semua perangkat yang lagi masuk ke akun ini bakal keluar.

Nggak merasa minta reset? Abaikan aja email ini, password kamu nggak berubah.`,
});

export const emailConfirm = (env, { event, to, link }) => deliver(env, {
  event, kind: 'email_confirm', to,
  subject: 'Konfirmasi email baru akun Nexura Gear',
  text: `Halo,

ada permintaan buat ganti email akun Nexura Gear ke alamat ini. Buka link ini buat konfirmasi:

${link}

Email akun baru berganti setelah link ini dibuka. Link-nya cuma bisa dipakai sekali dan berlaku 30 menit.

Nggak merasa minta? Abaikan aja email ini, nggak ada yang berubah.`,
});

export const emailChanged = (env, { event, to, newEmail }) => deliver(env, {
  event, kind: 'email_changed', to,
  subject: 'Email akun Nexura Gear kamu udah diganti',
  text: `Halo,

email buat masuk ke akun Nexura Gear kamu baru aja diganti ke ${mask(newEmail)}. Mulai sekarang, masuk pakai email yang baru.

Bukan kamu yang ganti? Segera hubungi kami di ${REPLY_TO} biar akunnya kami amankan.`,
});
