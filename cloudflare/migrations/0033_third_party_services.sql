ALTER TABLE products ADD COLUMN fixed_price INTEGER NOT NULL DEFAULT 1;
ALTER TABLE products ADD COLUMN third_party INTEGER NOT NULL DEFAULT 0;
UPDATE products SET fixed_price=0 WHERE price=0;

ALTER TABLE sales ADD COLUMN third_party_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN third_party INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS third_party_collections(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),
  method TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0),
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_third_party_collections_sale ON third_party_collections(sale_id);

CREATE TABLE IF NOT EXISTS third_party_payments(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),
  beneficiary TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0),
  method TEXT NOT NULL,
  created TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  note TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed',
  UNIQUE(business_id,request_id)
);
CREATE INDEX IF NOT EXISTS idx_third_party_payments_sale ON third_party_payments(sale_id,status);
