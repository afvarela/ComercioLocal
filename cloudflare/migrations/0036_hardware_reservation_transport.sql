ALTER TABLE sale_lines ADD COLUMN third_party_name TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS inventory_reservation_uses(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK(qty>0),
  reason TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_inventory_reservation_uses_product ON inventory_reservation_uses(business_id,product_id,created);

CREATE TABLE IF NOT EXISTS transport_services(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  sale_line_id INTEGER NOT NULL UNIQUE REFERENCES sale_lines(id),
  service_date TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0),
  status TEXT NOT NULL DEFAULT 'Pendiente de pago' CHECK(status IN ('Pendiente de pago','Completado','Cancelado')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transport_services_business_status ON transport_services(business_id,status,service_date,id);

CREATE TABLE IF NOT EXISTS transport_service_payments(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  service_id INTEGER NOT NULL UNIQUE REFERENCES transport_services(id),
  amount INTEGER NOT NULL CHECK(amount>0),
  origin TEXT NOT NULL CHECK(origin IN ('Caja actual','Banco de dinero')),
  method TEXT NOT NULL,
  account_id INTEGER REFERENCES finance_accounts(id),
  cash_id INTEGER REFERENCES cash_sessions(id),
  paid_at TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  finance_movement_id INTEGER REFERENCES finance_movements(id),
  cash_move_id INTEGER REFERENCES cash_moves(id),
  request_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_transport_service_payments_business ON transport_service_payments(business_id,paid_at,id);
