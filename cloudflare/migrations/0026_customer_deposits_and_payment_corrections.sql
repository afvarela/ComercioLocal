ALTER TABLE collections ADD COLUMN payment_id INTEGER REFERENCES payments(id);

CREATE TABLE IF NOT EXISTS payment_corrections(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),collection_id INTEGER NOT NULL REFERENCES collections(id),original_payment_id INTEGER REFERENCES payments(id),original_cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),adjustment_cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,amount INTEGER NOT NULL,old_method TEXT NOT NULL,new_method TEXT NOT NULL,reason TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_payment_corrections_business_date ON payment_corrections(business_id,created);

CREATE TABLE IF NOT EXISTS customer_deposits(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),number INTEGER NOT NULL,customer_id INTEGER NOT NULL REFERENCES customers(id),cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,original_amount INTEGER NOT NULL,returned_amount INTEGER NOT NULL DEFAULT 0,balance INTEGER NOT NULL,received_method TEXT NOT NULL,product_note TEXT NOT NULL DEFAULT '',description TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Pendiente' CHECK(status IN ('Pendiente','Parcial','Devuelto','Aplicado')),request_id TEXT NOT NULL,UNIQUE(business_id,number),UNIQUE(business_id,request_id));
CREATE INDEX IF NOT EXISTS idx_customer_deposits_business_date ON customer_deposits(business_id,created);
CREATE INDEX IF NOT EXISTS idx_customer_deposits_customer_status ON customer_deposits(business_id,customer_id,status);

CREATE TABLE IF NOT EXISTS deposit_returns(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),deposit_id INTEGER NOT NULL REFERENCES customer_deposits(id),cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,amount INTEGER NOT NULL,method TEXT NOT NULL,reason TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_deposit_returns_deposit ON deposit_returns(deposit_id,created);

CREATE TABLE IF NOT EXISTS deposit_applications(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),deposit_id INTEGER NOT NULL REFERENCES customer_deposits(id),sale_id INTEGER NOT NULL REFERENCES sales(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,amount INTEGER NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_deposit_applications_deposit ON deposit_applications(deposit_id,created);
