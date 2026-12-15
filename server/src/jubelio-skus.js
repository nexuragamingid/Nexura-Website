/*
 * WHICH JUBELIO ITEM EACH WEBSITE PRODUCT IS.  This file is data only: replace it freely.
 *
 *   'product id/variant id': 'Jubelio SKU (item code)'
 *
 * The ids on the left are the ones in assets/js/data.js (a product without variants ends in
 * a bare slash, e.g. 'yinyang/'). The SKU on the right is the item code exactly as Jubelio
 * shows it. Rules:
 *   - A row that is not here is "unmapped": the website keeps selling it as before, with its
 *     stock typed in by hand on the admin page, and its orders are not sent to Jubelio.
 *   - Two rows may carry the same SKU. They then share one stock figure on the website.
 *   - A SKU Jubelio does not know is reported on the admin page (tab Jubelio) and treated as
 *     unmapped until it is fixed here or created in Jubelio.
 *   - Put in only what is certain. A wrong SKU would sell another item's stock.
 *
 * State of this list (15 Dec 2026): filled in from the owner's own Jubelio screen (Posisi Stok,
 * 46 items). Every row the website sells has one item there. Three choices between two
 * candidate items, and the hydrogel type codes, are marked "TO CONFIRM" for the owner.
 * Jubelio items that are deliberately NOT here: SJP-BUNDLE-04, SJP-UNGU-03, FHD-PUTIH-002,
 * FHD-UNGU-001 (the alternatives below), HDL-PVC-03 (a test item: never map), SJP-3IN1 and
 * SGD-HITAM-01 (not sold on the website), the pouches (PCB-POUCH, FCN-POUCH, SJP-POUCH) and
 * the stock-holding items SFCB-* and SFCN-*.
 */
export const SKU_MAP = {
  // Sarung Jempol Vortex
  'vortex/merah': 'SJP-RED-01',
  'vortex/biru': 'SJP-BLUE-02',
  'vortex/ungu': 'SJP-PURPLE-03',        // TO CONFIRM: Jubelio also has SJP-UNGU-03 (a second purple, priced 0)
  'vortex-bundle/': 'SJP-BUNDLE',        // TO CONFIRM: Jubelio also has SJP-BUNDLE-04 (priced 0, probably a marketplace bundle)
  'yinyang/': 'SJP-YINYANG-01',

  // Sarung Jempol Reflex
  'reflex/merah': 'SJR-MERAH',
  'reflex/biru': 'SJR-BIRU',
  'reflex/kuning': 'SJR-KUNING',
  'reflex/hijau': 'SJR-HIJAU',
  'reflex/ungu': 'SJR-UNGU',
  'reflex/cosmic': 'SJR-KOSMIK',

  // Fan coolers
  'iceglow/ungu': 'FCI-UNGU',
  'iceglow/pink': 'FCI-PINK',
  'iceglow/hitam': 'FCI-HITAM',
  'frostbyte/ungu': 'FCB-UNGU-01',
  'frostbyte/putih': 'FCB-PUTIH-02',
  'frostbyte/hitam': 'FCB-HITAM-03',
  'frostspire/hitam': 'FCF-HITAM',
  'frostspire/silver': 'FCF-SILVER',
  'frostnova/ungu-gelap': 'FCN-UNGU-01', // TO CONFIRM: Jubelio also has FHD-UNGU-001 ("NXC05 + free hydrogel", a second listing)
  'frostnova/putih': 'FCN-PUTIH-01',     // TO CONFIRM: Jubelio also has FHD-PUTIH-002 (same second listing)

  // Hydrogel: each option is its own item, -01 Fullscreen and -02 Case Friendly.
  // TO CONFIRM: which type code is which website product (MTE matte, CLR clear HD, PM privacy
  // matte, PH privacy HD, PVC privacy) is from operations' list of 8 Dec.
  'hydrogel-matte/fullscreen': 'HDL-MTE-01',
  'hydrogel-matte/case-friendly': 'HDL-MTE-02',
  'hydrogel-clear/fullscreen': 'HDL-CLR-01',
  'hydrogel-clear/case-friendly': 'HDL-CLR-02',
  'hydrogel-privacy/fullscreen': 'HDL-PM-01',
  'hydrogel-privacy/case-friendly': 'HDL-PM-02',
  'hydrogel-privacy-hd/fullscreen': 'HDL-PH-01',
  'hydrogel-privacy-hd/case-friendly': 'HDL-PH-02',
  'hydrogel-privacy-std/fullscreen': 'HDL-PVC-01',
  'hydrogel-privacy-std/case-friendly': 'HDL-PVC-02',
};
