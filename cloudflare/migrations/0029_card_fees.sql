CREATE TABLE IF NOT EXISTS card_fee_settings(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  provider TEXT NOT NULL,
  commission_bps INTEGER NOT NULL,
  fixed INTEGER NOT NULL,
  withholding_bps INTEGER NOT NULL,
  vat_bps INTEGER NOT NULL,
  other_bps INTEGER NOT NULL,
  other_fixed INTEGER NOT NULL,
  cover_withholding INTEGER NOT NULL,
  cover_vat INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  pass_through INTEGER NOT NULL,
  user_id INTEGER REFERENCES users(id),
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_fee_settings_business ON card_fee_settings(business_id,id DESC);
INSERT INTO card_fee_settings(business_id,provider,commission_bps,fixed,withholding_bps,vat_bps,other_bps,other_fixed,cover_withholding,cover_vat,enabled,pass_through,created)
SELECT b.id,'Bold',269,30000,150,0,0,0,1,0,1,0,'1970-01-01T00:00:00Z' FROM businesses b
WHERE NOT EXISTS(SELECT 1 FROM card_fee_settings f WHERE f.business_id=b.id);
CREATE TABLE IF NOT EXISTS card_fee_transactions(
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL UNIQUE REFERENCES sales(id) ON DELETE CASCADE,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  cash_id INTEGER NOT NULL REFERENCES cash_sessions(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created TEXT NOT NULL,
  setting_id INTEGER NOT NULL REFERENCES card_fee_settings(id),
  sale_total INTEGER NOT NULL,
  principal INTEGER NOT NULL CHECK(principal>0),
  percentage INTEGER NOT NULL,
  fixed INTEGER NOT NULL,
  withholding INTEGER NOT NULL,
  vat INTEGER NOT NULL,
  other INTEGER NOT NULL,
  surcharge INTEGER NOT NULL CHECK(surcharge>=0),
  gross INTEGER NOT NULL CHECK(gross=principal+surcharge),
  net INTEGER NOT NULL,
  actual_net INTEGER,
  provider_reference TEXT,
  settled_by INTEGER REFERENCES users(id),
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_card_fee_cash ON card_fee_transactions(cash_id);
CREATE INDEX IF NOT EXISTS idx_card_fee_date ON card_fee_transactions(business_id,created);

CREATE TABLE IF NOT EXISTS card_cash_counts(
  cash_id INTEGER PRIMARY KEY REFERENCES cash_sessions(id) ON DELETE CASCADE,
  expected INTEGER NOT NULL,
  counted INTEGER NOT NULL CHECK(counted>=0),
  note TEXT NOT NULL DEFAULT ''
);
