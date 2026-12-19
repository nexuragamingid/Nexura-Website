# Jubelio WMS API: notes for the website connection

First read 8 Dec 2026; the OpenAPI file (https://docs-wms.jubelio.com/dist.yaml, 1.2 MB,
"Jubelio API Reference" version 1.0) was read endpoint by endpoint on 15 Dec 2026 and the field
names below are the ones the code relies on. Base URL: https://api2.jubelio.com

Code: `server/src/jubelio.js` (client), `server/src/jubelio-sync.js` (stock, orders, shipping
news), `server/src/jubelio-skus.js` (which Jubelio item each website product is),
`server/test/mock-jubelio.mjs` (the stand-in the tests run against).

## Settings (Cloudflare dashboard, per Worker)

| Name | Kind | What |
|---|---|---|
| `JUBELIO_EMAIL`, `JUBELIO_PASSWORD` | secret | the Jubelio user made for the website |
| `JUBELIO_WEBHOOK_SECRET` | secret | the "Webhook Secret Key" typed into Jubelio (Pengaturan -> Developer -> Webhook) |
| `JUBELIO_LOCATION` | plain | the location the website sells from, by name exactly as Jubelio shows it or by its id. Production: **`Pusat`** |
| `JUBELIO_STOCK_BUFFER` | plain, optional | units of each item left to the marketplaces, a whole number 0 or more; default **2** (also when empty or not a valid number) |
| `JUBELIO_SIGNATURE_HEADER` | plain, optional | the webhook signature header's name, once confirmed |
| `JUBELIO_TIMEOUT_MS` | plain, optional | per-call timeout, default 10000 |

All four of the first rows must be set, or the connection is off and the shop behaves exactly
as without it.

**One stock for every channel (decided 17 Dec 2026).** The website sells from "Pusat", the same
location Shopee, Tokopedia and TikTok Shop sell from. There is no separate web warehouse and
no stock is moved between locations. Because the marketplaces can sell the last units at the
same moment as the website, the website leaves a buffer to them: for each mapped item it shows
and sells `max(0, available at Pusat - JUBELIO_STOCK_BUFFER)` (less its own unpaid / not yet
delivered orders, see jubelio-sync.js). With the default 2: available 10 -> 8 on the site,
available 2 or 1 -> 0. A bundle (SJP-BUNDLE) is one Jubelio item whose `available` Jubelio
works out itself; the buffer is taken off that figure like any other item. The admin page's
Jubelio tab shows the buffer in force. `JUBELIO_BASE_URL` and `JUBELIO_SKU_MAP_TEST` exist for the tests and are
ignored unless the base URL is `http://localhost:<port>`.

## What the specification says, and the fields used

**Login.** `POST /login` body `loginRequest` {`email`, `password`} -> 200 `loginResponse`
{`token`, ...}. A wrong email or password is answered **500** with `loginError`
{statusCode, error, message, `code`: "Invalid email or password"}; 429 past the limit (60 per
minute per IP and per email). The token goes in the `authorization` header as is, is valid 12
hours, and a 401 (`unauthorizedError` {statusCode, error, message}) means log in again.
General limit 600 requests/minute per company (429).
Seen on the real account (staging, Dec 2026): a user whose email was not yet verified gets
**500** {statusCode: 500, error, message: "An internal server error occurred", `code`: "Email not
confirmed"}. The useful words are in `code`, so the admin page shows `code` first. Only a
wrong email or password (and 400/401) is `login_failed` and blocks logins for 5 minutes; every
other refused login is `login_error` (status and Jubelio's words kept), which stops the round
(nothing is marked, "last synced" is not moved) but does not block the next try. The login
answer also carries `location_names` [{location_id: -1, location_name: "Pusat"}] and `roles`.

**Locations.** `GET /locations/?page=&pageSize=&q=` (`pageSize` is required on list endpoints,
200 at most; `q` filters by name) -> `getLocationsResponse` {`data`: [{`location_id`,
`location_name`, ...}], `totalCount`}. The account has "Pusat" (all real stock, the one the
marketplaces and the website sell from), "Transit", and "GUDANG WEBSITE" (made for a web-only
stock that is no longer planned: unused, it can be left empty or removed). On the real account
**Pusat's id is -1** and Transit's 0: ids may be 0 or negative and are never taken as "missing".
If `GET /locations/` does not list the name, the `locations` of `GET /inventory/` are used
(real answer: [{location_id: -1, location_name: "Pusat"}, {location_id: 0, location_name: "Transit"}]).

**Item by SKU.** `GET /inventory/items/by-sku/{sku}` -> `getProductResponse`: the item's whole
group, {`item_group_id`, `sell_unit`, `product_skus`: [{`item_id`, `item_code`, ...}], ...}. The
item is the entry whose `item_code` is the SKU. 404 `notFoundError` is taken to mean "no such
SKU" (the path documents only 200/401/500).
**The real account answers differently** (staging, Dec 2026, FCB-HITAM-03): 200 with the group's
own fields only (`item_group_id`, `item_group_name`, `sell_unit`, ..., `variations`, `sell_price`,
...) and NO `product_skus`; `variations` is only the label list [{label: "Warna", values: [...]}].
So when by-sku does not name the item (in `product_skus`, `variants` or any list of the group),
`GET /inventory/items/?page=1&pageSize=10&q={sku}` is asked: {`data`: [{`item_group_id`,
`item_name`, `variations`, `variants`: [{`item_group_id`, `item_id`, `item_code`, `is_bundle`,
`variation_values`, `end_qty`, `available_qty`, ...}]}], `totalCount`}. Only an entry whose
`item_code` is exactly the SKU (capitals aside) counts; 404 or no exact match: no such SKU.

**Stock.** `POST /inventory/items/all-stocks/` body {`ids`: [item_id, ...]} (1 to 200) ->
`getProductStocksResponse` {`locations`, `data`: [{`item_id`, `item_code`, `location_stocks`:
[{`location_id`, `on_hand`, `on_order`, `reserved`, `available`}], `total_stocks`}]}. In the
specification's examples `item_id` and `location_id` are strings here, so they are compared as
text. Not yet seen on the real account (the staging probe now shows its answer for a resolved
SKU): any item it does not give with a `location_stocks` list, or all of them if it fails for a
reason that is not Jubelio as a whole, is read one by one from `GET /inventory/?page=1&pageSize=10&q={sku}`
(real answer: {`channels`, `locations`, `data`: [{`item_id`, `item_code`, `is_bundle`,
`location_stocks`: [{`item_id`, `location_id`, `location_code`, `on_hand`, `on_order`,
`reserved`, `available`}], `total_stocks`}], `totalCount`, `channel_status`}), the entry with
exactly this item code and item id. These are the four figures of Jubelio's Posisi Stok screen:

| Screen | API field |
|---|---|
| On Hand | `on_hand` |
| On Order | `on_order` |
| On Reserve | `reserved` |
| On Available | `available` |

The site uses `available` at the configured location (Pusat) only, less the stock buffer. It can be negative (HDL-CLR-02 shows
-1): below zero counts as zero. An item with no row for the location has none there.
(`GET /inventory/qty-by-location/` gives per-bin rows and is not used.)

**Customers.** A sales order must name a `contact_id`. `GET /contacts/customers/?page=&pageSize=&q=`
(`q` filters by name, primary contact or phone) -> `getContactsResponse` {`data`:
[{`contact_id`, `contact_name`, `phone`, `mobile`, ...}]}; `POST /contacts/` body
`saveContactRequest` (required: `contact_name`, `contact_type` 0 = customer; used also:
`contact_id` 0, `primary_contact`, `phone`, `mobile`, `email`, `s_address`, `s_city`,
`s_post_code`) -> {`status`, `contact_id`}.

**Create a sales order.** `POST /sales/orders/` body `saveSalesOrderRequest` -> `saveID` {`id`}.
Required: `salesorder_id` (0 = new), `salesorder_no` ("[auto]"), `contact_id`, `customer_name`,
`transaction_date`, `sub_total`, `total_disc`, `total_tax`, `grand_total`, `location_id`,
`source` (1 = internal), `add_fee`, `add_disc`, `service_fee`, `items`; per item:
`salesorder_detail_id` (0), `item_id`, `tax_id`, `price`, `unit`, `qty_in_base`, `disc`,
`disc_amount`, `tax_amount`, `amount`, `location_id`. Optional and sent: `ref_no` (our order
number), `is_paid` (true), `note`, `payment_method`, `shipping_cost`, `insurance_cost`,
`is_tax_included`, `is_canceled`, `shipping_full_name`, `shipping_phone`, `shipping_address`,
`shipping_city`, `shipping_post_code`, `shipping_country`, item `description`.

**The address.** `shipping_area`, `shipping_city`, `shipping_province`, `shipping_subdistrict`
and the four ids (`shipping_province_id`, `shipping_city_id`, `shipping_district_id`,
`shipping_subdistrict_id`, "from the Region endpoints") are all OPTIONAL in the specification:
none is in the `required` list. The website therefore sends what it has (name, phone, street,
city, postal code) and its address form is unchanged. The region lists exist if they are ever
needed: `GET /region/provinces` -> [{`province_id`, `name`}], `/region/cities?province_id=` ->
[{`city_id`, `province_id`, `name`}], `/region/districts?city_id=` -> [{`district_id`,
`city_id`, `name`}], `/region/subdistricts?district_id=` -> [{`subdistrict_id`, `district_id`,
`name`}].

**Find and read a sales order.** `GET /sales/v2/orders/?page=&page_size=&q=` (both paging
parameters required; `q` searches SO number, customer, shipping name, tracking, reference,
booking number) -> {`data`: [{`salesorder_id`, `ref_no`, `is_canceled`, `wms_status`,
`internal_status`, `tracking_no`, ...}], `totalCount`}: used before a delivery is retried, to
see whether the order is already there. `GET /sales/orders/{id}` -> `getSalesOrderResponse`
(404 `notFoundError` if gone); used: `salesorder_id`, `ref_no`, `is_canceled`, `wms_status`,
`internal_status`, `tracking_no`, `tracking_number`.

**Webhooks.** Set in Pengaturan -> Developer -> Webhook (or `POST /systemsetting/webhook`
{`webhooks`: [{`action`, `url`, `action_status`}]}, which REPLACES every webhook setting).
Both go to `https://<site>/api/jubelio/webhook`.
- `update-qty` (`webhookStock`): {`action`, `item_group_id`, `item_group_name`, `item_ids`
  (may be empty: the whole group), `location_id` (may be null)}.
- `update-salesorder` (`webhookSalesOrder`): the whole order; used: `action`, `salesorder_id`,
  `ref_no`, `is_canceled`, `status`, `wms_status`, `internal_status`, `tracking_no`,
  `tracking_number`.
- Signature: "make the payload body a string, add the secret key, encrypt the result using
  SHA256". If no secret key is set Jubelio uses the value `Jubelio`. Anything but a 200 is
  resent up to 3 times.
- `wms_status` values listed by the order search: PENDING, PAID, READY_TO_PROCESS, PROCESS,
  PICK, FINISH_PICK, CANCEL_PICK, PACK, FINISH_PACK, CANCEL_PACK, READY_TO_SHIP, SHIPPED,
  CANCEL_SHIP, EMPTY_STOCK, COMPLETED, CANCELED, REQUEST_CANCEL.

Jubelio has no shipping-rate endpoint: checkout shipping prices stay as they are.

## Not settled by the documentation: to confirm with the real account

Each is one named constant or setting, so confirming it is a one-line change.

1. **Webhook signature header and form** (`SIGNATURE_HEADERS` in jubelio.js, or the setting
   `JUBELIO_SIGNATURE_HEADER`). The header's name and the digest's form are shown only as
   pictures. Assumed: header `webhook-signature` or `sign`; digest as hex or base64; the string
   is the request body as received (or re-serialised). When a webhook is refused, the admin
   page's Jubelio tab shows which header names arrived: that is how the real name is read off
   the first real delivery.
2. **Which field says "shipped"** (`SHIPPED_WORDS` in jubelio-sync.js): SHIPPED or COMPLETED in
   `wms_status`, `internal_status` or `status`, plus a non-empty `tracking_no` /
   `tracking_number`.
3. **"available" already counts a new sales order when the create call has answered**
   (`STOCK_SETTLE_MS` in jubelio-sync.js, 0). If the real account shows a delay, put it there.
4. **How Jubelio adds an order up**: grand_total = sub_total - total_disc + total_tax
   + shipping_cost + insurance_cost + add_fee - add_disc; the site's promo discount goes in
   `add_disc`.
5. **Tax** (`LINE_TAX_ID`, -1 = "No Tax" in the examples; `is_tax_included` false, `total_tax` 0).
6. **`q` on the order search finds an order by `ref_no` straight after it is created.** The
   no-duplicate guarantee on a retry rests on it.
7. **Status codes** for an unknown SKU (404 assumed) and a refused order (any 4xx/5xx keeps the
   order waiting, with Jubelio's message shown to the admin).
8. **Courier booking with the site's address only.** Province and kecamatan are optional for
   creating the order; whether Jubelio's own courier booking then needs them filled in by hand
   is to be seen on the first real order.
9. **Bundles**: that `available` of SJP-BUNDLE at the location is the number of bundles that
   can be sold.
10. **One customer per buyer** (matched on phone and name, else created) is what operations want.
11. **SKU choices** marked TO CONFIRM in jubelio-skus.js.
