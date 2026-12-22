-- Changes to tables that already exist in a live database (schema.sql only creates what is
-- missing). One statement per line; each is run once and a "duplicate column" answer is ignored.
ALTER TABLE orders ADD COLUMN qr_string TEXT;
ALTER TABLE orders ADD COLUMN flag TEXT;
ALTER TABLE orders ADD COLUMN buyer_email TEXT NOT NULL DEFAULT '';
ALTER TABLE addresses ADD COLUMN courier_note TEXT NOT NULL DEFAULT '';
ALTER TABLE addresses ADD COLUMN pin TEXT;
ALTER TABLE orders ADD COLUMN jubelio_state TEXT;
ALTER TABLE orders ADD COLUMN jubelio_so_id INTEGER;
ALTER TABLE orders ADD COLUMN jubelio_sent_at INTEGER;
ALTER TABLE orders ADD COLUMN jubelio_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN jubelio_next_at INTEGER;
ALTER TABLE orders ADD COLUMN jubelio_lock INTEGER;
ALTER TABLE orders ADD COLUMN jubelio_error TEXT;
ALTER TABLE orders ADD COLUMN jubelio_contact_id INTEGER;
ALTER TABLE orders ADD COLUMN jubelio_flag TEXT;
ALTER TABLE orders ADD COLUMN jubelio_checked_at INTEGER;
CREATE INDEX IF NOT EXISTS orders_jubelio ON orders(jubelio_state, jubelio_next_at);
ALTER TABLE orders ADD COLUMN courier_name TEXT;
ALTER TABLE orders ADD COLUMN ship_off INTEGER NOT NULL DEFAULT 0;
