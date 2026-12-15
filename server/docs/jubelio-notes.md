# Jubelio WMS API: notes for the website connection (read 8 Dec 2026)

Source: https://docs-wms.jubelio.com (the page loads its OpenAPI file from /dist.yaml, 1.2 MB;
it only renders in a real browser). Base URL: https://api2.jubelio.com

- Login: POST /login {email, password} -> {token, ...}. Token goes in the `authorization`
  header as is. Valid 12 hours; a 401 means log in again. Limit 60 logins/minute.
- General limit: 600 requests/minute per company (429 beyond).
- Stock: GET /inventory/items/by-sku/{sku}; POST /inventory/items/all-stocks/ (up to 200
  item_id); GET /inventory/qty-by-location/?locationId=...
- Orders: POST /sales/orders/ (source = 1, is_paid, ref_no = our order id, shipping_* fields,
  shipping_cost, location_id, items); GET /sales/orders/{id}; POST /sales/orders/set-as-paid;
  POST /sales/orders/cancel/. The order carries shipping_area, shipping_city,
  shipping_province and shipping_post_code: our checkout keeps street, city and postal code
  only, so the address form may need kecamatan and province (GET /region/* lists them).
- Shipping: is_jubelio_shipment on the order; POST /sales/request-awb-order/ {salesorder_id};
  GET /reports/shipping-label/; GET /couriers.
- Webhooks (Pengaturan -> Developer -> Webhook, or POST /systemsetting/webhook):
  `update-qty` {item_group_id, item_ids[] (may be empty: re-fetch the group), location_id
  (may be null)} and `update-salesorder` {salesorder_id, salesorder_no, status, ref_no,
  is_canceled, is_paid, ...}. Signature: SHA256 of (payload as a string + secret key); the
  exact header name and string form are shown only as images in the docs, to be confirmed
  with a real delivery. Resent up to 3 times unless answered 200; can arrive twice.

SKUs from ops (8 Dec): SJP-RED-01, SJP-BLUE-02, SJP-PURPLE-03 (Vortex merah/biru/ungu),
SJP-BUNDLE, SJP-YINYANG-01, SJR-MERAH/BIRU/HIJAU/UNGU/KUNING/KOSMIK (Reflex),
FCI-HITAM/PINK/UNGU (IceGlow), HDL-MTE, HDL-CLR, HDL-PM, HDL-PH, HDL-PVC (hydrogel, one SKU
per type: the site's Fullscreen/Case Friendly options would share it, to be confirmed).
No SKU yet: Frostbyte, FrostSpire, FrostNova (out of stock until 1 Jan).
