PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS businesses(id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, nit TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', receipt_width INTEGER NOT NULL DEFAULT 80);
INSERT OR IGNORE INTO businesses(id,name,kind) VALUES(1,'Mini market','market'),(2,'Ferretería','hardware');
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','cashier')), businesses TEXT NOT NULL DEFAULT '[1,2]', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), sku TEXT NOT NULL, barcode TEXT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL CHECK(unit IN ('und','g','m')), price INTEGER NOT NULL CHECK(price>=0), min_stock INTEGER NOT NULL DEFAULT 0, perishable INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, track_inventory INTEGER NOT NULL DEFAULT 1, fixed_price INTEGER NOT NULL DEFAULT 1, third_party INTEGER NOT NULL DEFAULT 0, UNIQUE(business_id,sku), UNIQUE(business_id,barcode));
CREATE INDEX IF NOT EXISTS idx_products_business ON products(business_id,active);
CREATE TABLE IF NOT EXISTS lots(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), product_id INTEGER NOT NULL REFERENCES products(id), code TEXT NOT NULL, expires TEXT, qty INTEGER NOT NULL CHECK(qty>=0), cost INTEGER NOT NULL CHECK(cost>=0), supplier TEXT NOT NULL, reference TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_lots_product ON lots(business_id,product_id,expires);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), name TEXT NOT NULL, document TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', credit_limit INTEGER NOT NULL DEFAULT 0, request_id TEXT, active INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS idx_customers_business ON customers(business_id);
CREATE TABLE IF NOT EXISTS cash_sessions(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), user_id INTEGER NOT NULL REFERENCES users(id), opened TEXT NOT NULL, opening INTEGER NOT NULL CHECK(opening>=0), closed TEXT, counted INTEGER, expected INTEGER, note TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS idx_open_cash ON cash_sessions(business_id) WHERE closed IS NULL;
CREATE TABLE IF NOT EXISTS quotes(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), customer_id INTEGER REFERENCES customers(id), user_id INTEGER NOT NULL REFERENCES users(id), created TEXT NOT NULL, valid_until TEXT NOT NULL, lines TEXT NOT NULL, total INTEGER NOT NULL, converted_sale INTEGER, note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS sales(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), number INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), customer_id INTEGER REFERENCES customers(id), created TEXT NOT NULL, total INTEGER NOT NULL, third_party_total INTEGER NOT NULL DEFAULT 0, cost INTEGER NOT NULL, debt INTEGER NOT NULL DEFAULT 0, original_debt INTEGER NOT NULL DEFAULT 0, due TEXT, status TEXT NOT NULL DEFAULT 'active', void_reason TEXT, request_id TEXT NOT NULL, quote_id INTEGER REFERENCES quotes(id), cash_received INTEGER NOT NULL DEFAULT 0, change_given INTEGER NOT NULL DEFAULT 0, UNIQUE(business_id,number), UNIQUE(business_id,request_id));
CREATE INDEX IF NOT EXISTS idx_sales_business_date ON sales(business_id,created);
CREATE INDEX IF NOT EXISTS idx_sales_cash_status ON sales(cash_id,status);
CREATE TABLE IF NOT EXISTS sale_lines(id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id), product_id INTEGER NOT NULL REFERENCES products(id), name TEXT NOT NULL, sku TEXT NOT NULL, unit TEXT NOT NULL, qty INTEGER NOT NULL CHECK(qty>0), price INTEGER NOT NULL, total INTEGER NOT NULL, cost INTEGER NOT NULL, allocations TEXT NOT NULL, third_party INTEGER NOT NULL DEFAULT 0, third_party_name TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS unregistered_options(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(business_id,name));
INSERT OR IGNORE INTO unregistered_options(business_id,name) SELECT id,'OTROS' FROM businesses;
INSERT OR IGNORE INTO unregistered_options(business_id,name) SELECT id,'DULCES DETAL' FROM businesses WHERE id=1;
INSERT OR IGNORE INTO unregistered_options(business_id,name) SELECT id,'PAPELERIA' FROM businesses WHERE id=1;
CREATE TABLE IF NOT EXISTS unregistered_sale_lines(id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id), option_id INTEGER REFERENCES unregistered_options(id), description TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL, unit TEXT NOT NULL DEFAULT 'und', price INTEGER NOT NULL, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_unregistered_sale_lines_sale ON unregistered_sale_lines(sale_id);
CREATE INDEX IF NOT EXISTS idx_unregistered_options_business ON unregistered_options(business_id,active,name);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), sale_id INTEGER REFERENCES sales(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), user_id INTEGER NOT NULL REFERENCES users(id), created TEXT NOT NULL, method TEXT NOT NULL, amount INTEGER NOT NULL, kind TEXT NOT NULL, reference TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_payments_cash ON payments(cash_id);
CREATE TABLE IF NOT EXISTS cash_moves(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), user_id INTEGER NOT NULL REFERENCES users(id), created TEXT NOT NULL, amount INTEGER NOT NULL, reason TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'Movimiento de caja', request_id TEXT);
CREATE TABLE IF NOT EXISTS cash_nequi_reviews(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), user_id INTEGER NOT NULL REFERENCES users(id), created TEXT NOT NULL, nequi_amount INTEGER NOT NULL DEFAULT 0, decision TEXT NOT NULL, adjustment_amount INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS stock_moves(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), product_id INTEGER NOT NULL REFERENCES products(id), lot_id INTEGER NOT NULL REFERENCES lots(id), user_id INTEGER NOT NULL REFERENCES users(id), created TEXT NOT NULL, qty INTEGER NOT NULL, kind TEXT NOT NULL, reference TEXT NOT NULL, cost INTEGER NOT NULL DEFAULT 0, cost_basis INTEGER NOT NULL DEFAULT 1000, balance_before INTEGER NOT NULL DEFAULT 0, balance_after INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', request_id TEXT);
CREATE INDEX IF NOT EXISTS idx_stock_moves_business ON stock_moves(business_id,created);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, business_id INTEGER REFERENCES businesses(id), user_id INTEGER REFERENCES users(id), created TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS email_queue(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), sale_id INTEGER NOT NULL REFERENCES sales(id), recipient TEXT NOT NULL, created TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS receivables(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), customer_id INTEGER NOT NULL REFERENCES customers(id), sale_id INTEGER NOT NULL UNIQUE REFERENCES sales(id), created TEXT NOT NULL, original_amount INTEGER NOT NULL, paid_amount INTEGER NOT NULL DEFAULT 0, returned_amount INTEGER NOT NULL DEFAULT 0, balance INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('Pendiente','Parcialmente pagado','Pagado','Anulado')));
CREATE INDEX IF NOT EXISTS idx_receivables_customer ON receivables(business_id,customer_id,status);
CREATE TABLE IF NOT EXISTS receivable_moves(id INTEGER PRIMARY KEY, receivable_id INTEGER NOT NULL REFERENCES receivables(id), business_id INTEGER NOT NULL REFERENCES businesses(id), customer_id INTEGER NOT NULL REFERENCES customers(id), sale_id INTEGER NOT NULL REFERENCES sales(id), payment_id INTEGER REFERENCES payments(id), created TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, balance_after INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), note TEXT NOT NULL DEFAULT '', request_id TEXT UNIQUE);
CREATE INDEX IF NOT EXISTS idx_receivable_moves_customer ON receivable_moves(business_id,customer_id,created);
CREATE TABLE IF NOT EXISTS purchases(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), number INTEGER NOT NULL, supplier TEXT NOT NULL, reference TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'Activa', note TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL, UNIQUE(business_id,number), UNIQUE(business_id,request_id));
CREATE TABLE IF NOT EXISTS purchase_lines(id INTEGER PRIMARY KEY, purchase_id INTEGER NOT NULL REFERENCES purchases(id), product_id INTEGER NOT NULL REFERENCES products(id), lot_id INTEGER NOT NULL REFERENCES lots(id), qty INTEGER NOT NULL, returned_qty INTEGER NOT NULL DEFAULT 0, cost INTEGER NOT NULL, cost_basis INTEGER NOT NULL DEFAULT 1000, total INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS purchase_returns(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), number INTEGER NOT NULL, purchase_id INTEGER REFERENCES purchases(id), supplier TEXT NOT NULL, created TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), reason TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'Registrada', manual INTEGER NOT NULL DEFAULT 0, request_id TEXT NOT NULL, UNIQUE(business_id,number), UNIQUE(business_id,request_id));
CREATE TABLE IF NOT EXISTS purchase_return_lines(id INTEGER PRIMARY KEY, return_id INTEGER NOT NULL REFERENCES purchase_returns(id), purchase_line_id INTEGER REFERENCES purchase_lines(id), product_id INTEGER NOT NULL REFERENCES products(id), lot_id INTEGER REFERENCES lots(id), qty INTEGER NOT NULL, cost INTEGER NOT NULL, cost_basis INTEGER NOT NULL DEFAULT 1000, total INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sales_returns(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), number INTEGER NOT NULL, sale_id INTEGER REFERENCES sales(id), customer_id INTEGER REFERENCES customers(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), created TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), reason TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', refund_method TEXT NOT NULL, total INTEGER NOT NULL, debt_reduction INTEGER NOT NULL DEFAULT 0, stock_return INTEGER NOT NULL DEFAULT 1, request_id TEXT NOT NULL, UNIQUE(business_id,number), UNIQUE(business_id,request_id));
CREATE TABLE IF NOT EXISTS sales_return_lines(id INTEGER PRIMARY KEY, return_id INTEGER NOT NULL REFERENCES sales_returns(id), sale_line_id INTEGER REFERENCES sale_lines(id), product_id INTEGER NOT NULL REFERENCES products(id), qty INTEGER NOT NULL, price INTEGER NOT NULL, price_basis INTEGER NOT NULL DEFAULT 1000, total INTEGER NOT NULL, cost INTEGER NOT NULL, restock INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS idx_sales_returns_sale ON sales_returns(sale_id);
CREATE INDEX IF NOT EXISTS idx_sales_return_lines_return ON sales_return_lines(return_id);
CREATE INDEX IF NOT EXISTS idx_sales_return_lines_sale_line ON sales_return_lines(sale_line_id);
CREATE TABLE IF NOT EXISTS third_party_collections(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), sale_id INTEGER NOT NULL REFERENCES sales(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), method TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_third_party_collections_sale ON third_party_collections(sale_id);
CREATE TABLE IF NOT EXISTS third_party_payments(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), sale_id INTEGER NOT NULL REFERENCES sales(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), beneficiary TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), method TEXT NOT NULL, created TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), note TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'confirmed', UNIQUE(business_id,request_id));
CREATE INDEX IF NOT EXISTS idx_third_party_payments_sale ON third_party_payments(sale_id,status);
CREATE TABLE IF NOT EXISTS inventory_reservation_uses(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),sale_id INTEGER NOT NULL REFERENCES sales(id),sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id),product_id INTEGER NOT NULL REFERENCES products(id),qty INTEGER NOT NULL CHECK(qty>0),reason TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_inventory_reservation_uses_product ON inventory_reservation_uses(business_id,product_id,created);
CREATE TABLE IF NOT EXISTS transport_services(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),sale_id INTEGER NOT NULL REFERENCES sales(id),sale_line_id INTEGER NOT NULL UNIQUE REFERENCES sale_lines(id),service_date TEXT NOT NULL,customer_name TEXT NOT NULL,provider_name TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount>0),status TEXT NOT NULL DEFAULT 'Pendiente de pago' CHECK(status IN ('Pendiente de pago','Completado','Cancelado')),created_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_transport_services_business_status ON transport_services(business_id,status,service_date,id);
CREATE TABLE IF NOT EXISTS transport_service_payments(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),service_id INTEGER NOT NULL UNIQUE REFERENCES transport_services(id),amount INTEGER NOT NULL CHECK(amount>0),origin TEXT NOT NULL CHECK(origin IN ('Caja actual','Banco de dinero')),method TEXT NOT NULL,account_id INTEGER REFERENCES finance_accounts(id),cash_id INTEGER REFERENCES cash_sessions(id),paid_at TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),finance_movement_id INTEGER REFERENCES finance_movements(id),cash_move_id INTEGER REFERENCES cash_moves(id),request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_transport_service_payments_business ON transport_service_payments(business_id,paid_at,id);

CREATE TABLE IF NOT EXISTS transport_historical_payments(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  service_id INTEGER NOT NULL UNIQUE REFERENCES transport_services(id),
  amount INTEGER NOT NULL CHECK(amount>0),
  method TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  note TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_transport_historical_payments_business ON transport_historical_payments(business_id,paid_at,id);
CREATE TABLE IF NOT EXISTS document_emails(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), kind TEXT NOT NULL CHECK(kind IN ('sale','quote')), document_id INTEGER NOT NULL, recipient TEXT NOT NULL, created TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS collections(id INTEGER PRIMARY KEY, business_id INTEGER NOT NULL REFERENCES businesses(id), customer_id INTEGER NOT NULL REFERENCES customers(id), cash_id INTEGER NOT NULL REFERENCES cash_sessions(id), user_id INTEGER NOT NULL REFERENCES users(id), created TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, reference TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL UNIQUE, payment_id INTEGER REFERENCES payments(id));
CREATE TABLE IF NOT EXISTS collection_allocations(id INTEGER PRIMARY KEY, collection_id INTEGER NOT NULL REFERENCES collections(id), receivable_id INTEGER NOT NULL REFERENCES receivables(id), sale_id INTEGER NOT NULL REFERENCES sales(id), amount INTEGER NOT NULL, balance_after INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_collections_customer_date ON collections(business_id,customer_id,created);
CREATE INDEX IF NOT EXISTS idx_collections_cash_method ON collections(business_id,cash_id,method);
CREATE INDEX IF NOT EXISTS idx_collections_business_date ON collections(business_id,created,id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_business_date ON sales_returns(business_id,created,id);
CREATE INDEX IF NOT EXISTS idx_email_queue_business_id ON email_queue(business_id,id);
CREATE TABLE IF NOT EXISTS payment_corrections(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),collection_id INTEGER NOT NULL REFERENCES collections(id),original_payment_id INTEGER REFERENCES payments(id),original_cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),adjustment_cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,amount INTEGER NOT NULL,old_method TEXT NOT NULL,new_method TEXT NOT NULL,reason TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_payment_corrections_business_date ON payment_corrections(business_id,created);
CREATE TABLE IF NOT EXISTS customer_deposits(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),number INTEGER NOT NULL,customer_id INTEGER NOT NULL REFERENCES customers(id),cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,original_amount INTEGER NOT NULL,returned_amount INTEGER NOT NULL DEFAULT 0,balance INTEGER NOT NULL,received_method TEXT NOT NULL,product_note TEXT NOT NULL DEFAULT '',description TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Pendiente' CHECK(status IN ('Pendiente','Parcial','Devuelto','Aplicado')),request_id TEXT NOT NULL,UNIQUE(business_id,number),UNIQUE(business_id,request_id));
CREATE INDEX IF NOT EXISTS idx_customer_deposits_business_date ON customer_deposits(business_id,created);
CREATE INDEX IF NOT EXISTS idx_customer_deposits_customer_status ON customer_deposits(business_id,customer_id,status);
CREATE TABLE IF NOT EXISTS deposit_returns(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),deposit_id INTEGER NOT NULL REFERENCES customer_deposits(id),cash_id INTEGER NOT NULL REFERENCES cash_sessions(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,amount INTEGER NOT NULL,method TEXT NOT NULL,reason TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_deposit_returns_deposit ON deposit_returns(deposit_id,created);
CREATE TABLE IF NOT EXISTS deposit_applications(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),deposit_id INTEGER NOT NULL REFERENCES customer_deposits(id),sale_id INTEGER NOT NULL REFERENCES sales(id),user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,amount INTEGER NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_deposit_applications_deposit ON deposit_applications(deposit_id,created);
CREATE INDEX IF NOT EXISTS idx_collection_allocations_collection ON collection_allocations(collection_id);

-- Modulo de contabilidad y finanzas

CREATE TABLE IF NOT EXISTS finance_permissions(user_id INTEGER NOT NULL, business_id INTEGER NOT NULL, can_view INTEGER NOT NULL DEFAULT 0, can_write INTEGER NOT NULL DEFAULT 0, can_create INTEGER NOT NULL DEFAULT 0, can_edit INTEGER NOT NULL DEFAULT 0, can_authorize INTEGER NOT NULL DEFAULT 0, can_report INTEGER NOT NULL DEFAULT 0, can_export INTEGER NOT NULL DEFAULT 0, can_configure INTEGER NOT NULL DEFAULT 0, can_void INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,business_id));
INSERT OR IGNORE INTO finance_permissions(user_id,business_id,can_view,can_write,can_edit,can_authorize,can_report,can_configure,can_void) SELECT u.id,b.id,1,1,1,1,1,1,1 FROM users u CROSS JOIN businesses b WHERE u.role='admin';

CREATE TABLE IF NOT EXISTS finance_settings(business_id INTEGER PRIMARY KEY, distribution_pct INTEGER NOT NULL DEFAULT 3000, reinvestment_pct INTEGER NOT NULL DEFAULT 1700, updated_by INTEGER, updated_at TEXT);
INSERT OR IGNORE INTO finance_settings(business_id) SELECT id FROM businesses;
CREATE TABLE IF NOT EXISTS finance_accounts(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,name TEXT NOT NULL,type TEXT NOT NULL,opening_balance INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,shared_reference TEXT NOT NULL DEFAULT '',UNIQUE(business_id,name));
INSERT OR IGNORE INTO finance_accounts(id,business_id,name,type) VALUES(101,1,'Efectivo','cash'),(102,1,'Nequi','wallet'),(103,1,'Bancolombia','bank'),(104,1,'Caja menor','petty_cash'),(201,2,'Efectivo','cash'),(202,2,'Nequi','wallet'),(203,2,'Bancolombia','bank'),(204,2,'Caja menor','petty_cash');
CREATE TABLE IF NOT EXISTS finance_movements(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,account_id INTEGER NOT NULL,created TEXT NOT NULL,effective_date TEXT NOT NULL,kind TEXT NOT NULL,concept TEXT NOT NULL,source_type TEXT,source_id INTEGER,direction INTEGER NOT NULL,amount INTEGER NOT NULL,balance_after INTEGER NOT NULL,user_id INTEGER NOT NULL,request_id TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'confirmed',reversal_of INTEGER,UNIQUE(business_id,request_id));
CREATE INDEX IF NOT EXISTS idx_finance_movements_account ON finance_movements(business_id,account_id,effective_date,id);
CREATE TABLE IF NOT EXISTS finance_bank_closures(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,cash_id INTEGER NOT NULL,closed_at TEXT NOT NULL,efectivo INTEGER NOT NULL DEFAULT 0,nequi INTEGER NOT NULL DEFAULT 0,bancolombia INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,posted_by INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(business_id,cash_id));
CREATE INDEX IF NOT EXISTS idx_finance_bank_closures_business ON finance_bank_closures(business_id,closed_at,id);

CREATE TABLE IF NOT EXISTS finance_invoices(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,number TEXT NOT NULL,invoice_date TEXT NOT NULL,description TEXT NOT NULL,total INTEGER NOT NULL,tax INTEGER NOT NULL DEFAULT 0,supplier TEXT NOT NULL DEFAULT '',supplier_document TEXT NOT NULL DEFAULT '',category TEXT NOT NULL DEFAULT '',due_date TEXT,note TEXT NOT NULL DEFAULT '',attachment TEXT NOT NULL DEFAULT '',purchase_id INTEGER,status TEXT NOT NULL DEFAULT 'pending',created_by INTEGER NOT NULL,created_at TEXT NOT NULL,request_id TEXT NOT NULL,UNIQUE(business_id,request_id));
CREATE TABLE IF NOT EXISTS finance_invoice_payments(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,invoice_id INTEGER NOT NULL,account_id INTEGER NOT NULL,amount INTEGER NOT NULL,paid_at TEXT NOT NULL,user_id INTEGER NOT NULL,movement_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'confirmed',request_id TEXT NOT NULL,UNIQUE(business_id,request_id));

CREATE TABLE IF NOT EXISTS finance_employees(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,name TEXT NOT NULL,document TEXT NOT NULL DEFAULT '',position TEXT NOT NULL DEFAULT '',salary INTEGER NOT NULL,started TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,usual_account_id INTEGER,note TEXT NOT NULL DEFAULT '',UNIQUE(business_id,document));
CREATE TABLE IF NOT EXISTS finance_payrolls(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,employee_id INTEGER NOT NULL,period TEXT NOT NULL,days_worked INTEGER NOT NULL,base_salary INTEGER NOT NULL,bonuses INTEGER NOT NULL DEFAULT 0,advances INTEGER NOT NULL DEFAULT 0,deductions INTEGER NOT NULL DEFAULT 0,net_total INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_by INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(business_id,employee_id,period));
CREATE TABLE IF NOT EXISTS finance_payroll_payments(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,payroll_id INTEGER NOT NULL,account_id INTEGER NOT NULL,amount INTEGER NOT NULL,paid_at TEXT NOT NULL,user_id INTEGER NOT NULL,movement_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'confirmed',request_id TEXT NOT NULL,UNIQUE(business_id,request_id));

CREATE TABLE IF NOT EXISTS finance_profits(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,period TEXT NOT NULL,profit INTEGER NOT NULL,distribution_pct INTEGER NOT NULL,reinvestment_pct INTEGER NOT NULL,distribution_fund INTEGER NOT NULL,reinvestment INTEGER NOT NULL,available_distribution INTEGER NOT NULL,remaining_profit INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '',created_by INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(business_id,period));
CREATE TABLE IF NOT EXISTS finance_beneficiaries(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,name TEXT NOT NULL,document TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS finance_profit_payouts(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,profit_id INTEGER NOT NULL,beneficiary_id INTEGER NOT NULL,account_id INTEGER NOT NULL,amount INTEGER NOT NULL,paid_at TEXT NOT NULL,user_id INTEGER NOT NULL,movement_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'confirmed',request_id TEXT NOT NULL,UNIQUE(business_id,request_id));
CREATE TABLE IF NOT EXISTS finance_reinvestment_uses(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,account_id INTEGER NOT NULL,amount INTEGER NOT NULL,used_at TEXT NOT NULL,concept TEXT NOT NULL,invoice_id INTEGER,note TEXT NOT NULL DEFAULT '',user_id INTEGER NOT NULL,movement_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'confirmed',request_id TEXT NOT NULL,UNIQUE(business_id,request_id));
CREATE TABLE IF NOT EXISTS finance_reconciliations(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,account_id INTEGER NOT NULL,observed INTEGER NOT NULL,book_balance INTEGER NOT NULL,difference INTEGER NOT NULL,reconciled_at TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',user_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS finance_profit_funding(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL,profit_id INTEGER NOT NULL,account_id INTEGER NOT NULL,amount INTEGER NOT NULL,movement_id INTEGER NOT NULL,UNIQUE(profit_id,account_id));

-- Recaudo de lácteos caseros por cuenta de terceros
CREATE TABLE IF NOT EXISTS dairy_products(id INTEGER PRIMARY KEY,code TEXT UNIQUE NOT NULL,name TEXT NOT NULL,unit TEXT NOT NULL,price INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1);
INSERT OR IGNORE INTO dairy_products(id,code,name,unit) VALUES(1,'LECHE','Leche de ordeño','litro'),(2,'QUESO','Queso campesino','libra');
CREATE TABLE IF NOT EXISTS dairy_permissions(user_id INTEGER PRIMARY KEY,can_view INTEGER NOT NULL DEFAULT 0,can_price INTEGER NOT NULL DEFAULT 0,can_void INTEGER NOT NULL DEFAULT 0,can_close INTEGER NOT NULL DEFAULT 0,can_reopen INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO dairy_permissions(user_id,can_view,can_price,can_void,can_close,can_reopen) SELECT id,1,1,1,1,1 FROM users WHERE role='admin';
CREATE TABLE IF NOT EXISTS dairy_sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER NOT NULL,product_id INTEGER NOT NULL,qty INTEGER NOT NULL,price INTEGER NOT NULL,total INTEGER NOT NULL,created TEXT NOT NULL,user_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'active');
CREATE INDEX IF NOT EXISTS idx_dairy_sales_date ON dairy_sale_lines(created,status);
CREATE TABLE IF NOT EXISTS dairy_payments(id INTEGER PRIMARY KEY,sale_id INTEGER NOT NULL,method TEXT NOT NULL,amount INTEGER NOT NULL,created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dairy_returns(id INTEGER PRIMARY KEY,line_id INTEGER NOT NULL,qty INTEGER NOT NULL,amount INTEGER NOT NULL,created TEXT NOT NULL,user_id INTEGER NOT NULL,reason TEXT NOT NULL,request_id TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS dairy_closures(id INTEGER PRIMARY KEY,day TEXT UNIQUE NOT NULL,expected INTEGER NOT NULL,counted INTEGER NOT NULL,difference INTEGER NOT NULL,closed_at TEXT NOT NULL,closed_by INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'closed',reopened_at TEXT,reopened_by INTEGER,reopen_reason TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS dairy_reservations(id INTEGER PRIMARY KEY,product_id INTEGER NOT NULL REFERENCES dairy_products(id),qty INTEGER NOT NULL CHECK(qty>0),customer_name TEXT NOT NULL DEFAULT '',phone TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',created TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),status TEXT NOT NULL DEFAULT 'Pendiente' CHECK(status IN ('Pendiente','Vendida','Eliminada')),sale_id INTEGER REFERENCES sales(id),updated TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS idx_dairy_reservations_status ON dairy_reservations(status,created);

-- Despachos y formatos de etiquetas
CREATE TABLE IF NOT EXISTS dispatches(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),number INTEGER NOT NULL,sale_id INTEGER NOT NULL REFERENCES sales(id),created TEXT NOT NULL,scheduled_date TEXT NOT NULL,scheduled_time TEXT NOT NULL DEFAULT '',contact_phone TEXT NOT NULL DEFAULT '',recipient_name TEXT NOT NULL DEFAULT '',recipient_phone TEXT NOT NULL DEFAULT '',address TEXT NOT NULL DEFAULT '',neighborhood TEXT NOT NULL DEFAULT '',city TEXT NOT NULL DEFAULT '',department TEXT NOT NULL DEFAULT '',reference_point TEXT NOT NULL DEFAULT '',address_note TEXT NOT NULL DEFAULT '',instructions TEXT NOT NULL DEFAULT '',responsible TEXT NOT NULL DEFAULT '',driver TEXT NOT NULL DEFAULT '',vehicle_plate TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Pendiente',delivered_at TEXT,received_by TEXT NOT NULL DEFAULT '',delivery_note TEXT NOT NULL DEFAULT '',confirmed_by INTEGER REFERENCES users(id),created_by INTEGER NOT NULL REFERENCES users(id),request_id TEXT NOT NULL,UNIQUE(business_id,number),UNIQUE(business_id,request_id));
CREATE INDEX IF NOT EXISTS idx_dispatches_business_date ON dispatches(business_id,created);
CREATE TABLE IF NOT EXISTS dispatch_lines(id INTEGER PRIMARY KEY,dispatch_id INTEGER NOT NULL REFERENCES dispatches(id),sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id),product_id INTEGER NOT NULL REFERENCES products(id),name TEXT NOT NULL,sku TEXT NOT NULL,unit TEXT NOT NULL,qty INTEGER NOT NULL,delivered_qty INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS dispatch_history(id INTEGER PRIMARY KEY,dispatch_id INTEGER NOT NULL REFERENCES dispatches(id),created TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),from_status TEXT NOT NULL DEFAULT '',to_status TEXT NOT NULL,note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS label_settings(business_id INTEGER PRIMARY KEY REFERENCES businesses(id),format TEXT NOT NULL DEFAULT 'large',width_mm INTEGER NOT NULL DEFAULT 58,height_mm INTEGER NOT NULL DEFAULT 38,margin_mm INTEGER NOT NULL DEFAULT 2,name_size INTEGER NOT NULL DEFAULT 13,price_size INTEGER NOT NULL DEFAULT 24,barcode_height INTEGER NOT NULL DEFAULT 10,gap_mm INTEGER NOT NULL DEFAULT 2,row_gap_mm INTEGER NOT NULL DEFAULT 0,page_margin_mm INTEGER NOT NULL DEFAULT 0,barcode_gap_mm INTEGER NOT NULL DEFAULT 2,updated_by INTEGER REFERENCES users(id),updated_at TEXT);
INSERT OR IGNORE INTO label_settings(business_id) SELECT id FROM businesses;

-- Catálogo incremental e índices para reducir lecturas D1.
-- Migración aditiva: no elimina ni reescribe productos, ventas o inventario.
CREATE TABLE IF NOT EXISTS catalog_changes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_catalog_changes_business_id ON catalog_changes(business_id,id);
CREATE INDEX IF NOT EXISTS idx_products_catalog_page ON products(business_id,active,id);
CREATE TABLE IF NOT EXISTS catalog_epochs(
  business_id INTEGER PRIMARY KEY REFERENCES businesses(id),
  epoch INTEGER NOT NULL DEFAULT 1,
  changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO catalog_epochs(business_id,epoch) SELECT id,1 FROM businesses;
CREATE INDEX IF NOT EXISTS idx_products_name ON products(business_id,active,name COLLATE NOCASE,id);
CREATE INDEX IF NOT EXISTS idx_products_category_name ON products(business_id,active,category,name,id);
CREATE INDEX IF NOT EXISTS idx_lots_product_available ON lots(business_id,product_id,expires,qty);
CREATE INDEX IF NOT EXISTS idx_sales_customer_status ON sales(customer_id,status);
CREATE INDEX IF NOT EXISTS idx_payments_sale ON payments(sale_id);
CREATE INDEX IF NOT EXISTS idx_sale_lines_sale ON sale_lines(sale_id);
CREATE INDEX IF NOT EXISTS idx_sale_lines_product ON sale_lines(product_id,sale_id);
CREATE INDEX IF NOT EXISTS idx_cash_moves_cash ON cash_moves(cash_id);
CREATE INDEX IF NOT EXISTS idx_cash_nequi_reviews_cash ON cash_nequi_reviews(cash_id,id);
CREATE INDEX IF NOT EXISTS idx_quotes_business_id ON quotes(business_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_dairy_payments_sale ON dairy_payments(sale_id);
CREATE INDEX IF NOT EXISTS idx_payments_business_date ON payments(business_id,created);
CREATE INDEX IF NOT EXISTS idx_cash_moves_business_date ON cash_moves(business_id,created);
CREATE INDEX IF NOT EXISTS idx_audit_business_date ON audit(business_id,created);
CREATE INDEX IF NOT EXISTS idx_receivable_moves_business_date ON receivable_moves(business_id,created);

INSERT INTO catalog_changes(business_id,product_id)
SELECT p.business_id,p.id FROM products p WHERE NOT EXISTS(SELECT 1 FROM catalog_changes);
CREATE TRIGGER IF NOT EXISTS catalog_products_insert AFTER INSERT ON products BEGIN
  INSERT INTO catalog_changes(business_id,product_id) VALUES(NEW.business_id,NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS catalog_products_update AFTER UPDATE ON products BEGIN
  INSERT INTO catalog_changes(business_id,product_id) VALUES(NEW.business_id,NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS catalog_products_delete AFTER DELETE ON products BEGIN
  INSERT INTO catalog_changes(business_id,product_id) VALUES(OLD.business_id,OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS catalog_lots_insert AFTER INSERT ON lots BEGIN
  INSERT INTO catalog_changes(business_id,product_id) VALUES(NEW.business_id,NEW.product_id);
END;
CREATE TRIGGER IF NOT EXISTS catalog_lots_update AFTER UPDATE ON lots BEGIN
  INSERT INTO catalog_changes(business_id,product_id) VALUES(NEW.business_id,NEW.product_id);
END;
CREATE TRIGGER IF NOT EXISTS catalog_lots_delete AFTER DELETE ON lots BEGIN
  INSERT INTO catalog_changes(business_id,product_id) VALUES(OLD.business_id,OLD.product_id);
END;

-- Índice de búsqueda parcial para nombre, referencia, código y descripción.
CREATE VIRTUAL TABLE IF NOT EXISTS product_search USING fts5(
  business_id UNINDEXED,
  product_id UNINDEXED,
  searchable,
  tokenize='trigram remove_diacritics 1'
);
INSERT INTO product_search(rowid,business_id,product_id,searchable)
SELECT p.id,p.business_id,p.id,
  trim(COALESCE(p.name,'') || ' ' || COALESCE(p.sku,'') || ' ' ||
       COALESCE(p.barcode,'') || ' ' ||
       CASE WHEN lower(trim(COALESCE(p.description,''))) LIKE 'importado desde excel,%' THEN '' ELSE COALESCE(p.description,'') END || ' ' ||
       COALESCE(p.category,''))
FROM products p
WHERE NOT EXISTS(SELECT 1 FROM product_search s WHERE s.rowid=p.id);
CREATE TRIGGER IF NOT EXISTS product_search_insert AFTER INSERT ON products WHEN NEW.active=1 BEGIN
  INSERT INTO product_search(rowid,business_id,product_id,searchable)
  VALUES(NEW.id,NEW.business_id,NEW.id,trim(COALESCE(NEW.name,'') || ' ' || COALESCE(NEW.sku,'') || ' ' || COALESCE(NEW.barcode,'') || ' ' || CASE WHEN lower(trim(COALESCE(NEW.description,''))) LIKE 'importado desde excel,%' THEN '' ELSE COALESCE(NEW.description,'') END || ' ' || COALESCE(NEW.category,'')));
END;
CREATE TRIGGER IF NOT EXISTS product_search_update AFTER UPDATE OF business_id,sku,barcode,name,description,category,active ON products BEGIN
  DELETE FROM product_search WHERE rowid=OLD.id;
  INSERT INTO product_search(rowid,business_id,product_id,searchable)
  SELECT NEW.id,NEW.business_id,NEW.id,trim(COALESCE(NEW.name,'') || ' ' || COALESCE(NEW.sku,'') || ' ' || COALESCE(NEW.barcode,'') || ' ' || CASE WHEN lower(trim(COALESCE(NEW.description,''))) LIKE 'importado desde excel,%' THEN '' ELSE COALESCE(NEW.description,'') END || ' ' || COALESCE(NEW.category,'')) WHERE NEW.active=1;
END;
CREATE TRIGGER IF NOT EXISTS product_search_delete AFTER DELETE ON products BEGIN
  DELETE FROM product_search WHERE rowid=OLD.id;
END;
CREATE TABLE IF NOT EXISTS hardware_deliveries (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK(number > 0),
  request_id TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  receipt TEXT NOT NULL,
  pending_count INTEGER NOT NULL CHECK(pending_count >= 0),
  has_delivered INTEGER NOT NULL CHECK(has_delivered IN (0,1)),
  UNIQUE(sale_id, number)
);
CREATE TABLE IF NOT EXISTS hardware_delivery_lines (
  delivery_id INTEGER NOT NULL REFERENCES hardware_deliveries(id) ON DELETE CASCADE,
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id) ON DELETE CASCADE,
  stock_before INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK(qty > 0),
  stock_after INTEGER NOT NULL CHECK(stock_after >= 0 AND stock_after = stock_before - qty),
  pending_before INTEGER NOT NULL,
  pending_after INTEGER NOT NULL CHECK(pending_after >= 0 AND pending_after = pending_before - qty),
  PRIMARY KEY(delivery_id, sale_line_id)
);
CREATE INDEX IF NOT EXISTS idx_hardware_delivery_sale_line ON hardware_delivery_lines(sale_line_id);
CREATE TABLE IF NOT EXISTS inventory_reservation_releases (
  return_line_id INTEGER PRIMARY KEY REFERENCES sales_return_lines(id) ON DELETE CASCADE,
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL CHECK(qty > 0)
);
CREATE INDEX IF NOT EXISTS idx_inventory_reservation_releases_sale_line ON inventory_reservation_releases(sale_line_id);
CREATE VIEW IF NOT EXISTS hardware_delivery_quantities AS
SELECT l.id, l.sale_id, l.product_id, l.name, l.sku, l.unit, l.qty, l.price, l.price_basis, l.total,
       COALESCE(SUM(d.qty),0) AS delivered,
       CASE WHEN p.track_inventory=0 THEN 0 ELSE MAX(0,l.qty - COALESCE(SUM(d.qty),0) - COALESCE((SELECT SUM(rr.qty) FROM inventory_reservation_releases rr WHERE rr.sale_line_id=l.id),0)) END AS pending
FROM sale_lines l JOIN products p ON p.id=l.product_id JOIN hardware_deliveries initial ON initial.sale_id=l.sale_id AND initial.number=1
LEFT JOIN hardware_delivery_lines d ON d.sale_line_id=l.id
GROUP BY l.id;
CREATE INDEX IF NOT EXISTS idx_hardware_delivery_initial ON hardware_deliveries(sale_id) WHERE number=1;
CREATE VIEW IF NOT EXISTS hardware_delivery_sales AS
SELECT s.id,s.number,s.quote_id,s.created,s.total,s.debt,s.status,
       COALESCE(c.name,'Consumidor final') AS customer,c.document,c.phone,
       initial.id AS initial_delivery_id,latest.number AS version,
       (SELECT COUNT(*) FROM hardware_delivery_quantities q WHERE q.sale_id=s.id AND q.pending>0) AS pending_count,
       CASE WHEN s.status='void' THEN 'Anulada'
            WHEN NOT EXISTS(SELECT 1 FROM hardware_delivery_quantities q WHERE q.sale_id=s.id AND q.pending>0) THEN 'Entregada completamente'
            WHEN latest.has_delivered=1 THEN 'Parcialmente entregada'
            ELSE 'Pendiente de entrega' END AS dispatch_status
FROM hardware_deliveries initial JOIN sales s ON s.id=initial.sale_id
JOIN hardware_deliveries latest ON latest.id=(
  SELECT d.id FROM hardware_deliveries d WHERE d.sale_id=s.id ORDER BY d.number DESC LIMIT 1
)
LEFT JOIN customers c ON c.id=s.customer_id
WHERE initial.number=1 AND s.business_id=2;
CREATE VIEW IF NOT EXISTS inventory_reservations AS
SELECT s.business_id,q.product_id,SUM(q.pending) AS reserved
FROM hardware_delivery_quantities q JOIN sales s ON s.id=q.sale_id
WHERE s.status='active' AND q.pending>0
GROUP BY s.business_id,q.product_id;
CREATE TRIGGER IF NOT EXISTS inventory_reservation_catalog_delivery AFTER INSERT ON hardware_deliveries BEGIN
  INSERT INTO catalog_changes(business_id,product_id) SELECT s.business_id,l.product_id FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE l.sale_id=NEW.sale_id;
END;
CREATE TRIGGER IF NOT EXISTS inventory_reservation_catalog_release AFTER INSERT ON inventory_reservation_releases BEGIN
  INSERT INTO catalog_changes(business_id,product_id) SELECT s.business_id,l.product_id FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE l.id=NEW.sale_line_id;
END;
CREATE TRIGGER IF NOT EXISTS inventory_reservation_catalog_sale_status AFTER UPDATE OF status ON sales WHEN OLD.status<>NEW.status BEGIN
  INSERT INTO catalog_changes(business_id,product_id) SELECT NEW.business_id,l.product_id FROM sale_lines l WHERE l.sale_id=NEW.id AND EXISTS(SELECT 1 FROM hardware_deliveries d WHERE d.sale_id=NEW.id AND d.number=1);
END;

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
