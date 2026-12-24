/*
 * Penerima lamaran dari nexuragear.com/karier/.
 *
 * Berkas ini hidup di Apps Script milik Google Sheet "Lamaran Nexura" (Ekstensi > Apps Script).
 * Website mengirim satu lamaran per panggilan; skrip ini menambah satu baris di Sheet dan
 * menyimpan screenshot-nya di folder Drive yang dibuat skrip ini sendiri.
 *
 * Izin yang diminta sengaja sesempit mungkin (lihat appsscript.json): Sheet ini saja, dan
 * berkas Drive yang dibuat skrip ini saja. Isi Drive yang lain tidak bisa dibuka olehnya.
 *
 * Kuncinya dibuat oleh siapkan() dan disimpan di Script Properties, tidak pernah di kode.
 */

var TAB = 'Lamaran';
var DEPAN = ['Masuk (WIB)', 'Status', 'Catatan'];
var BELAKANG = ['Screenshot Mobile Legends', 'ID'];

// Dijalankan sekali dari editor: membuat kunci dan folder screenshot.
function siapkan() {
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('KUNCI')) p.setProperty('KUNCI', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  folder_();
  tab_();
  console.log('Siap. Kunci tersimpan di Setelan proyek > Properti skrip.');
}

function doGet() { return jawab_({ ok: true, service: 'lamaran' }); }

function doPost(e) {
  var data;
  try { data = JSON.parse(e.postData.contents); } catch (x) { return jawab_({ ok: false, error: 'json' }); }
  var kunci = PropertiesService.getScriptProperties().getProperty('KUNCI');
  if (!kunci || !data || data.key !== kunci) return jawab_({ ok: false, error: 'key' });
  if (!/^[0-9a-f]{32}$/.test(data.id || '') || !Array.isArray(data.rows)) return jawab_({ ok: false, error: 'data' });

  var gembok = LockService.getScriptLock();
  if (!gembok.tryLock(20000)) return jawab_({ ok: false, error: 'busy' });
  try {
    var sheet = tab_();
    var kepala = kepala_(sheet, data.rows.map(function (r) { return String(r[0]); }));
    // Lamaran yang sudah ada tidak ditulis dua kali (website mengirim ulang kalau ragu).
    var kolomId = kepala.indexOf('ID') + 1;
    if (sheet.getLastRow() > 1) {
      var ada = sheet.getRange(2, kolomId, sheet.getLastRow() - 1, 1).createTextFinder(data.id).matchEntireCell(true).findNext();
      if (ada) return jawab_({ ok: true, already: true });
    }
    var isi = { 'Masuk (WIB)': Utilities.formatDate(new Date(data.at), 'Asia/Jakarta', 'yyyy-MM-dd HH:mm'), 'Status': 'Baru', 'ID': data.id };
    data.rows.forEach(function (r) { isi[String(r[0])] = String(r[1] == null ? '' : r[1]); });
    if (data.foto && data.foto.data) isi['Screenshot Mobile Legends'] = simpanFoto_(data);
    var baris = sheet.getLastRow() + 1;
    if (baris > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 50);
    var tempat = sheet.getRange(baris, 1, 1, kepala.length);
    // Format teks dulu: jawaban yang diawali = + - @ tetap jadi tulisan, bukan rumus, dan nol
    // di depan nomor WhatsApp tidak hilang.
    tempat.setNumberFormat('@').setValues([kepala.map(function (k) { return isi[k] == null ? '' : isi[k]; })]);
    tempat.setVerticalAlignment('top').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
    SpreadsheetApp.flush();
    return jawab_({ ok: true });
  } catch (x) {
    console.error(x);
    return jawab_({ ok: false, error: 'write' });
  } finally {
    gembok.releaseLock();
  }
}

function tab_() {
  var buku = SpreadsheetApp.getActiveSpreadsheet();
  return buku.getSheetByName(TAB) || buku.insertSheet(TAB, 0);
}

// Judul kolom di baris 1. Kolom dicari lewat judulnya, jadi boleh dipindah atau ditambah sendiri.
function kepala_(sheet, pertanyaan) {
  var lebar = sheet.getLastColumn();
  var kini = lebar ? sheet.getRange(1, 1, 1, lebar).getValues()[0].map(String) : [];
  var perlu = DEPAN.concat(pertanyaan, BELAKANG);
  var kurang = perlu.filter(function (k) { return kini.indexOf(k) < 0; });
  if (!kurang.length) return kini;
  var total = kini.length + kurang.length;
  if (total > sheet.getMaxColumns()) sheet.insertColumnsAfter(sheet.getMaxColumns(), total - sheet.getMaxColumns());
  sheet.getRange(1, kini.length + 1, 1, kurang.length).setNumberFormat('@').setValues([kurang])
    .setFontWeight('bold').setBackground('#efe9fb').setVerticalAlignment('top').setWrap(true);
  if (!kini.length) {
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, total, 220);
    sheet.setColumnWidth(1, 130);
    sheet.setColumnWidth(2, 90);
  }
  return kini.concat(kurang);
}

function folder_() {
  var p = PropertiesService.getScriptProperties();
  var id = p.getProperty('FOLDER');
  if (id) return id;
  id = Drive.Files.create({ name: 'Lamaran Nexura - screenshot', mimeType: 'application/vnd.google-apps.folder' }).id;
  p.setProperty('FOLDER', id);
  return id;
}

function simpanFoto_(data) {
  var akhir = { 'image/png': '.png', 'image/webp': '.webp' }[data.foto.type] || '.jpg';
  var nama = String(data.nama || 'Pelamar').replace(/[^\w .-]/g, '').slice(0, 60) + ' ' + data.id.slice(0, 6) + akhir;
  var blob = Utilities.newBlob(Utilities.base64Decode(data.foto.data), data.foto.type || 'image/jpeg', nama);
  var file = Drive.Files.create({ name: nama, parents: [folder_()] }, blob, { fields: 'id' });
  return 'https://drive.google.com/file/d/' + file.id + '/view';
}

function jawab_(isi) {
  return ContentService.createTextOutput(JSON.stringify(isi)).setMimeType(ContentService.MimeType.JSON);
}
