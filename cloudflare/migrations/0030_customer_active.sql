ALTER TABLE customers ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_customers_business_active_name ON customers(business_id,active,name);
