-- Nexura database (Cloudflare D1 / SQLite).
-- Money is whole Rupiah (INTEGER). Times are Unix milliseconds (INTEGER).
-- Nothing here stores a password or a payment credential in readable form.

PRAGMA foreign_keys = ON;

-- Accounts. The password is never stored: only a salted PBKDF2 hash of it.
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL DEFAULT '',     -- optional: sign-up does not ask for it
  birth       TEXT NOT NULL DEFAULT '',     -- optional, YYYY-MM-DD
  pw_hash     TEXT NOT NULL,
  pw_salt     TEXT NOT NULL,
  pw_iter     INTEGER NOT NULL,
  pw_changed  INTEGER,
  is_admin    INTEGER NOT NULL DEFAULT 0,   -- set by hand in the database, never from the site
  created_at  INTEGER NOT NULL
);

-- Who is signed in. Only a hash of the session token is kept, so a copy of this table
-- cannot be used to sign in as anyone.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS addresses (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,           -- 0 is Utama
  name        TEXT NOT NULL,
  phone       TEXT NOT NULL,
  street      TEXT NOT NULL,
  city        TEXT NOT NULL,
  postal      TEXT NOT NULL,
  courier_note TEXT NOT NULL DEFAULT '',  -- optional note for the courier
  pin         TEXT                        -- optional map pin, JSON {title, sub, street, city, postal}
);
CREATE INDEX IF NOT EXISTS addresses_user ON addresses(user_id, position);

-- Catalogue: the server's own copy of what is for sale and for how much. Orders are priced
-- from these rows, never from numbers the browser sends.
CREATE TABLE IF NOT EXISTS products (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  category     TEXT NOT NULL,
  price        INTEGER NOT NULL CHECK (price > 0),
  phone_model  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS variants (
  product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  label       TEXT NOT NULL,
  price       INTEGER CHECK (price IS NULL OR price > 0),   -- NULL: the product's price
  PRIMARY KEY (product_id, id)
);

-- Units set aside for the website (the marketplaces have their own). One row per variant;
-- variant_id is '' for a product without variants. An order takes its units the moment it is
-- placed and gives them back if it is not paid in time. The CHECK is what stops the last unit
-- being sold twice: a sale that would go below zero fails as a whole.
CREATE TABLE IF NOT EXISTS stock (
  product_id  TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id  TEXT NOT NULL DEFAULT '',
  qty         INTEGER NOT NULL CHECK (qty >= 0),
  PRIMARY KEY (product_id, variant_id)
);

CREATE TABLE IF NOT EXISTS couriers (
  id        TEXT PRIMARY KEY,
  label     TEXT NOT NULL,
  price     INTEGER NOT NULL CHECK (price >= 0),
  days_min  INTEGER NOT NULL,
  days_max  INTEGER NOT NULL,
  position  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS promos (
  code   TEXT PRIMARY KEY,                -- stored upper case
  label  TEXT NOT NULL,
  off    INTEGER NOT NULL CHECK (off > 0)
);

-- Small settings: insurance rate, payment window, enabled payment methods.
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL                    -- JSON
);

-- Orders. `holder` is who may see the order: 'u:<user id>' or 'g:<guest id>' (a guest's
-- orders move to their account when they sign in on the same browser).
-- An order becomes 'paid' only when the payment gateway says so, never on the browser's word.
CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  holder        TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'expired', 'cancelled')),
  goods         INTEGER NOT NULL,
  shipping      INTEGER NOT NULL,
  insurance     INTEGER NOT NULL,
  discount      INTEGER NOT NULL,
  ship_off      INTEGER NOT NULL DEFAULT 0, -- part of `shipping` the shop pays for the buyer (FREE_SHIPPING)
  total         INTEGER NOT NULL CHECK (total > 0),
  courier_id    TEXT NOT NULL,
  courier_name  TEXT,                       -- the service's name as sold (live Jubelio Shipment services are not in `couriers`)
  pay_method    TEXT NOT NULL,
  promo_code    TEXT,
  note          TEXT NOT NULL DEFAULT '',
  buyer_email   TEXT NOT NULL DEFAULT '',   -- the account's email, or the one a guest gave at checkout ('' on orders older than this column)
  addr_name     TEXT NOT NULL,
  addr_phone    TEXT NOT NULL,
  addr_street   TEXT NOT NULL,
  addr_city     TEXT NOT NULL,
  addr_postal   TEXT NOT NULL,
  gateway_ref   TEXT,                       -- the gateway's own number for this payment
  qr_string     TEXT,                       -- the QRIS text the gateway issued for this order
  flag          TEXT,                       -- 'stock_short': paid late, after its stock went to someone else
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  paid_at       INTEGER,
  shipped_at    INTEGER,
  tracking_no   TEXT,
  -- Jubelio (all NULL / 0 for an order that has nothing to do with it):
  jubelio_state       TEXT,                 -- 'queued': paid, to be delivered to Jubelio; 'sent': it is there; 'skipped': none of its items is a Jubelio item
  jubelio_so_id       INTEGER,              -- Jubelio's salesorder_id
  jubelio_sent_at     INTEGER,
  jubelio_tries       INTEGER NOT NULL DEFAULT 0,
  jubelio_next_at     INTEGER,              -- not before this time is the next delivery attempt made
  jubelio_lock        INTEGER,              -- an attempt is running until this time
  jubelio_error       TEXT,                 -- the last failed attempt, JSON {code, status, detail, at}
  jubelio_contact_id  INTEGER,              -- the buyer as a Jubelio customer
  jubelio_flag        TEXT,                 -- 'canceled' / 'missing' in Jubelio: for the admin to look at
  jubelio_checked_at  INTEGER               -- when Jubelio was last asked whether it has shipped
);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status, expires_at);
CREATE INDEX IF NOT EXISTS orders_holder ON orders(holder, created_at);

CREATE TABLE IF NOT EXISTS order_items (
  order_id     TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  line         INTEGER NOT NULL,
  product_id   TEXT NOT NULL,
  variant_id   TEXT,
  name         TEXT NOT NULL,             -- as sold, so later catalogue edits don't rewrite history
  variant      TEXT,
  phone_model  TEXT,
  qty          INTEGER NOT NULL CHECK (qty > 0),
  unit_price   INTEGER NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (order_id, line)
);

-- Sensi Pro Player.
CREATE TABLE IF NOT EXISTS sensi_players (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  role      TEXT NOT NULL,
  image     TEXT NOT NULL,
  settings  TEXT NOT NULL                 -- JSON [[label, value], ...]
);

-- One row per printed pack. The code itself is not stored, only a keyed hash of it, and a
-- code can be claimed once: `holder` is set by the first claim and never changes hands.
CREATE TABLE IF NOT EXISTS sensi_codes (
  code_hash   TEXT PRIMARY KEY,
  player_id   TEXT NOT NULL REFERENCES sensi_players(id),
  batch       TEXT NOT NULL,
  holder      TEXT,
  claimed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS sensi_holder ON sensi_codes(holder);

-- The QR printed on today's packs is the same on every pack, so it cannot be one-time.
-- Opening it needs an account instead, and each account's opened players are kept here.
-- player_id NULL on a shared code means it opens every player.
CREATE TABLE IF NOT EXISTS sensi_shared (
  code_hash  TEXT PRIMARY KEY,
  player_id  TEXT REFERENCES sensi_players(id),
  label      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sensi_claims (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  player_id   TEXT NOT NULL REFERENCES sensi_players(id),
  claimed_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, player_id)
);

-- Attempt counter behind the rate limits (sign-in, sign-up, code guessing).
CREATE TABLE IF NOT EXISTS rate_events (
  bucket  TEXT NOT NULL,
  at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_bucket ON rate_events(bucket, at);

-- Jubelio. The item behind each SKU of src/jubelio-skus.js, asked from Jubelio and remembered
-- (item_id NULL: Jubelio does not know the SKU), with the last "available" figure read at the
-- configured location (JUBELIO_LOCATION, "Pusat"), before the stock buffer is taken off.
CREATE TABLE IF NOT EXISTS jubelio_items (
  sku            TEXT PRIMARY KEY,
  item_id        INTEGER,
  item_group_id  INTEGER,
  unit           TEXT,
  note           TEXT,                      -- why the look-up failed, when it did
  checked_at     INTEGER NOT NULL,
  available      INTEGER,
  synced_at      INTEGER
);
-- Jubelio: the login token in use (private: this table is never read by a page), the website
-- location's id, when stock was last synced, the last webhook. JSON values.
CREATE TABLE IF NOT EXISTS jubelio_state (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- TikTok Shop figures for the admin page (src/tiktok.js): a tidied copy of the small files of
-- totals that the owner's server commits to the data repository. Never read by a shop page.
-- Keys: 'state' (when it was last read, and how that went), 'status' (the server's own word
-- on its last run), 'latest' (the newest day), 'day:YYYY-MM-DD' (that day's totals). JSON values.
CREATE TABLE IF NOT EXISTS tiktok_data (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL,
  at     INTEGER NOT NULL
);

-- Email (src/mail.js). One row per message, under the event it belongs to ("order_paid:NXR-...",
-- "reset:<id>"): the event key is claimed before anything is sent, so one event never sends
-- twice. No message bodies here: what was sent, to whom, and how it went.
CREATE TABLE IF NOT EXISTS mail_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  event     TEXT NOT NULL UNIQUE,
  kind      TEXT NOT NULL,              -- order_placed, order_paid, order_shipped, team_alert, password_reset, email_confirm, email_changed
  to_addr   TEXT NOT NULL,              -- comma-separated when more than one
  order_id  TEXT,
  status    TEXT NOT NULL,              -- 'sending', then 'sent', 'outbox' (not really sent) or 'failed'
  error     TEXT,
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_log_at ON mail_log(at);
-- Where mail goes instead of being sent, on staging and in the tests (MAIL_OUTBOX = "yes").
-- Never written on the real shop. Cleared after a week by the scheduled job.
CREATE TABLE IF NOT EXISTS mail_outbox (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  event    TEXT NOT NULL,
  to_addr  TEXT NOT NULL,
  subject  TEXT NOT NULL,
  body     TEXT NOT NULL,
  at       INTEGER NOT NULL
);
-- Single-use links sent by email: 'reset' (a new password) and 'email' (confirm a new sign-in
-- address, held in new_email). Only a hash of the token is kept, so a copy of this table opens
-- nothing. Valid until expires_at, and once (used_at).
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  new_email   TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX IF NOT EXISTS auth_tokens_user ON auth_tokens(user_id, kind);
-- Job applications from /karier/ (src/karier.js), kept here until the Google Sheet has them and
-- deleted three months after the vacancy closes. `answers` is JSON, and state is 'pending' or 'sent'.
CREATE TABLE IF NOT EXISTS lamaran (
  id       TEXT PRIMARY KEY,
  at       INTEGER NOT NULL,
  answers  TEXT NOT NULL,
  state    TEXT NOT NULL DEFAULT 'pending',
  tries    INTEGER NOT NULL DEFAULT 0,
  next_at  INTEGER NOT NULL,
  sent_at  INTEGER,
  error    TEXT
);
CREATE INDEX IF NOT EXISTS lamaran_state ON lamaran(state, next_at);
-- The applicant's screenshot (base64), only until it has been handed over.
CREATE TABLE IF NOT EXISTS lamaran_foto (
  id    TEXT PRIMARY KEY,
  type  TEXT NOT NULL,
  data  TEXT NOT NULL
);
