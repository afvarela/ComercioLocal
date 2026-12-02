"""Comercio Local: local-only POS, Python 3.11+, no external dependencies."""
from __future__ import annotations
import argparse, csv, hashlib, hmac, html, io, json, os, re, secrets, smtplib, sqlite3, ssl, textwrap, time, unicodedata
from datetime import datetime, date, timedelta
from decimal import Decimal, ROUND_HALF_UP, InvalidOperation
from email.message import EmailMessage
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from contextlib import closing
from excel_report import inventory_xlsx, report_xlsx
import card_fees
import hardware_deliveries as hardware
from finance import finance_state, finance_command, register_nequi_return
from dairy import dairy_state, dairy_command
from logistics import logistics_state, logistics_command, sale_options, dispatch_receipt, labels_html
from receipt_layout import product_receipt_lines,pos_product_receipt_lines
from invoice_document import invoice_html, invoice_pdf

try:
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.lib.units import mm
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table as PdfTable, TableStyle, Image as PdfImage
    from reportlab.lib import colors
except ImportError:
    letter=getSampleStyleSheet=mm=SimpleDocTemplate=Paragraph=Spacer=PdfTable=TableStyle=PdfImage=colors=None

ROOT=Path(__file__).resolve().parent
METHODS=['Efectivo','Nequi','Daviplata','Bancolombia','Datáfono']
PRODUCT_BALANCES="""COALESCE((SELECT SUM(l.qty) FROM lots l WHERE l.product_id=p.id AND l.business_id=p.business_id),0) stock,
  COALESCE((SELECT r.reserved FROM inventory_reservations r WHERE r.product_id=p.id AND r.business_id=p.business_id),0) reserved,
  MAX(0,COALESCE((SELECT SUM(l.qty) FROM lots l WHERE l.product_id=p.id AND l.business_id=p.business_id AND (l.expires IS NULL OR l.expires>=date('now','-5 hours'))),0)-COALESCE((SELECT r.reserved FROM inventory_reservations r WHERE r.product_id=p.id AND r.business_id=p.business_id),0)) available"""
def load_env():
    file=ROOT/'.env'
    if file.exists():
        for line in file.read_text('utf-8').splitlines():
            line=line.strip()
            if line and not line.startswith('#') and '=' in line:
                key,value=line.split('=',1); os.environ.setdefault(key.strip(),value.strip().strip('"').strip("'"))
load_env()
def now(): return datetime.now().astimezone().isoformat(timespec='seconds')
def today(): return date.today().isoformat()
def require(ok,msg):
    if not ok: raise ValueError(msg)
def money(v):
    try:
        d=Decimal(str(v)); require(d.is_finite() and d>=0 and d<=Decimal('100000000000'), 'Valor monetario inválido')
        return int((d*100).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
    except InvalidOperation: raise ValueError('Valor monetario inválido')
def quantity(v,unit):
    try:
        d=Decimal(str(v)); factor=1000 if unit=='m' else 1
        require(d.is_finite() and d>=0 and d<=1000000000,'Cantidad inválida')
        require(d*factor==(d*factor).to_integral_value(),'Use gramos o unidades enteras; metros con máximo tres decimales')
        return int(d*factor)
    except InvalidOperation: raise ValueError('Cantidad inválida')
def amount(q,p,u,basis=1000): return int((Decimal(q)*p/(basis if u=='g' else 1000 if u=='m' else 1)).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
def iso(v,optional=False):
    if optional and not v: return None
    try: return date.fromisoformat(str(v)).isoformat()
    except ValueError: raise ValueError('Fecha inválida')
def clean(v,n=200): return str(v or '').strip()[:n]
def simple_pdf(lines):
    """Dependency-free letter PDF fallback for Windows/offline installations."""
    safe=[]
    for line in lines:
        text=str(line).encode('latin-1','replace').decode('latin-1').replace('\\','\\\\').replace('(','\\(').replace(')','\\)')
        safe.append(text)
    pages=[safe[i:i+45] for i in range(0,len(safe),45)] or [[]]; objects=[]
    objects.append(b'<< /Type /Catalog /Pages 2 0 R >>'); kids=' '.join(f'{3+i*2} 0 R' for i in range(len(pages)))
    objects.append(f'<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>'.encode())
    font_id=3+len(pages)*2
    for index,page in enumerate(pages):
        page_id=3+index*2; content_id=page_id+1
        objects.append(f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>'.encode())
        commands=['BT /F1 10 Tf 50 750 Td 14 TL']+[f'({x}) Tj T*' for x in page]+['ET']; stream='\n'.join(commands).encode('latin-1')
        objects.append(b'<< /Length '+str(len(stream)).encode()+b' >>\nstream\n'+stream+b'\nendstream')
    objects.append(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    out=bytearray(b'%PDF-1.4\n'); offsets=[0]
    for i,obj in enumerate(objects,1): offsets.append(len(out)); out.extend(f'{i} 0 obj\n'.encode()+obj+b'\nendobj\n')
    xref=len(out); out.extend(f'xref\n0 {len(objects)+1}\n0000000000 65535 f \n'.encode())
    for offset in offsets[1:]: out.extend(f'{offset:010d} 00000 n \n'.encode())
    out.extend(f'trailer << /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF'.encode()); return bytes(out)
def _password_derive(p,salt):
    return salt+':'+hashlib.pbkdf2_hmac('sha256',p.encode(),salt.encode(),300000).hex()
def password_hash(p,salt=None):
    require(bool(re.fullmatch(r'\d{4}',p)),'El PIN debe tener exactamente 4 numeros')
    return _password_derive(p,salt or secrets.token_hex(16))
def password_check(p,stored):
    try: return hmac.compare_digest(_password_derive(p,stored.split(':',1)[0]),stored)
    except (ValueError, AttributeError): return False

class ClosingConnection(sqlite3.Connection):
    def __exit__(self, exc_type, exc_value, traceback):
        try: return super().__exit__(exc_type, exc_value, traceback)
        finally: self.close()

class Store:
    def __init__(self,path,seed_catalog=True):
        self.path=Path(path); self.path.parent.mkdir(parents=True,exist_ok=True)
        with self.connect() as db:
            db.executescript((ROOT/'schema.sql').read_text('utf-8'))
            db.execute("CREATE TABLE IF NOT EXISTS app_migrations(name TEXT PRIMARY KEY,applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")
            unregistered_columns={row['name'] for row in db.execute('PRAGMA table_info(unregistered_sale_lines)')}
            if 'option_id' not in unregistered_columns: db.execute('ALTER TABLE unregistered_sale_lines ADD COLUMN option_id INTEGER REFERENCES unregistered_options(id)')
            if 'note' not in unregistered_columns: db.execute("ALTER TABLE unregistered_sale_lines ADD COLUMN note TEXT NOT NULL DEFAULT ''")
            if not db.execute("SELECT 1 FROM app_migrations WHERE name='0013_clean_product_search'").fetchone():
                # Rebuild only the derived search index. Excel traceability stays
                # in products.description but no longer pollutes commercial search.
                db.execute('DROP TRIGGER IF EXISTS product_search_insert')
                db.execute('DROP TRIGGER IF EXISTS product_search_update')
                db.execute('DELETE FROM product_search')
                db.execute("""INSERT INTO product_search(rowid,business_id,product_id,searchable)
                    SELECT p.id,p.business_id,p.id,
                      trim(COALESCE(p.name,'') || ' ' || COALESCE(p.sku,'') || ' ' || COALESCE(p.barcode,'') || ' ' ||
                        CASE WHEN lower(trim(COALESCE(p.description,''))) LIKE 'importado desde excel,%' THEN '' ELSE COALESCE(p.description,'') END || ' ' ||
                        COALESCE(p.category,''))
                    FROM products p WHERE p.active=1""")
                db.executescript("""
                    CREATE TRIGGER product_search_insert AFTER INSERT ON products WHEN NEW.active=1 BEGIN
                      INSERT INTO product_search(rowid,business_id,product_id,searchable)
                      VALUES(NEW.id,NEW.business_id,NEW.id,trim(COALESCE(NEW.name,'') || ' ' || COALESCE(NEW.sku,'') || ' ' || COALESCE(NEW.barcode,'') || ' ' || CASE WHEN lower(trim(COALESCE(NEW.description,''))) LIKE 'importado desde excel,%' THEN '' ELSE COALESCE(NEW.description,'') END || ' ' || COALESCE(NEW.category,'')));
                    END;
                    CREATE TRIGGER product_search_update AFTER UPDATE OF business_id,sku,barcode,name,description,category,active ON products BEGIN
                      DELETE FROM product_search WHERE rowid=OLD.id;
                      INSERT INTO product_search(rowid,business_id,product_id,searchable)
                      SELECT NEW.id,NEW.business_id,NEW.id,trim(COALESCE(NEW.name,'') || ' ' || COALESCE(NEW.sku,'') || ' ' || COALESCE(NEW.barcode,'') || ' ' || CASE WHEN lower(trim(COALESCE(NEW.description,''))) LIKE 'importado desde excel,%' THEN '' ELSE COALESCE(NEW.description,'') END || ' ' || COALESCE(NEW.category,'')) WHERE NEW.active=1;
                    END;
                """)
                db.execute("INSERT INTO app_migrations(name) VALUES('0013_clean_product_search')")
            if not db.execute("SELECT 1 FROM app_migrations WHERE name='0025_unregistered_options_business_scope'").fetchone():
                db.execute("UPDATE unregistered_sale_lines SET option_id=NULL WHERE option_id IN (SELECT id FROM unregistered_options WHERE business_id=2 AND name IN ('DULCES DETAL','PAPELERIA'))")
                db.execute("DELETE FROM unregistered_options WHERE business_id=2 AND name IN ('DULCES DETAL','PAPELERIA')")
                db.execute("INSERT INTO app_migrations(name) VALUES('0025_unregistered_options_business_scope')")
            db.execute('PRAGMA journal_mode=WAL')
            # Additive migrations preserve all existing prices, quantities and sales.
            for table,column,definition in [('products','price_basis','INTEGER NOT NULL DEFAULT 1000'),('products','image','TEXT NOT NULL DEFAULT \'\''),('lots','cost_basis','INTEGER NOT NULL DEFAULT 1000'),('sale_lines','price_basis','INTEGER NOT NULL DEFAULT 1000')]:
                if column not in [r['name'] for r in db.execute(f'PRAGMA table_info({table})')]:
                    db.execute(f'ALTER TABLE {table} ADD COLUMN {column} {definition}')
            for table,column,definition in [
                ('products','current_cost','INTEGER NOT NULL DEFAULT 0'),
                ('lots','original_qty','INTEGER NOT NULL DEFAULT 0'),
                ('lots','purchase_id','INTEGER'),
                ('lots','status',"TEXT NOT NULL DEFAULT 'Activa'"),
                ('stock_moves','cost','INTEGER NOT NULL DEFAULT 0'),
                ('stock_moves','cost_basis','INTEGER NOT NULL DEFAULT 1000'),
                ('stock_moves','balance_before','INTEGER NOT NULL DEFAULT 0'),
                ('stock_moves','balance_after','INTEGER NOT NULL DEFAULT 0'),
                ('stock_moves','note',"TEXT NOT NULL DEFAULT ''"),
                ('stock_moves','request_id','TEXT'),
                ('businesses','email',"TEXT NOT NULL DEFAULT ''"),
                ('products','max_stock','INTEGER NOT NULL DEFAULT 0'),
                ('products','reorder_point','INTEGER NOT NULL DEFAULT 0'),
                ('products','lead_time_days','INTEGER NOT NULL DEFAULT 3'),
                ('products','track_inventory','INTEGER NOT NULL DEFAULT 1'),
                ('products','fixed_price','INTEGER NOT NULL DEFAULT 1'),
                ('products','third_party','INTEGER NOT NULL DEFAULT 0'),
                ('cash_sessions','difference','INTEGER NOT NULL DEFAULT 0'),
                ('cash_sessions','difference_type',"TEXT NOT NULL DEFAULT ''"),
                ('cash_sessions','difference_reason',"TEXT NOT NULL DEFAULT ''"),
                ('cash_sessions','difference_note',"TEXT NOT NULL DEFAULT ''"),
                ('cash_sessions','closed_by','INTEGER'),
                ('sales','dairy_total','INTEGER NOT NULL DEFAULT 0'),
                ('sales','cash_received','INTEGER NOT NULL DEFAULT 0'),
                ('sales','change_given','INTEGER NOT NULL DEFAULT 0'),
                ('sales','third_party_total','INTEGER NOT NULL DEFAULT 0'),
                ('sale_lines','third_party','INTEGER NOT NULL DEFAULT 0'),
                ('sale_lines','third_party_name',"TEXT NOT NULL DEFAULT ''"),
                ('label_settings','row_gap_mm','INTEGER NOT NULL DEFAULT 0'),
                ('label_settings','page_margin_mm','INTEGER NOT NULL DEFAULT 0'),
                ('label_settings','barcode_gap_mm','INTEGER NOT NULL DEFAULT 2'),
                ('customers','request_id','TEXT'),
                ('customers','active','INTEGER NOT NULL DEFAULT 1'),
                ('cash_moves','kind',"TEXT NOT NULL DEFAULT 'Movimiento de caja'"),
                ('cash_moves','request_id','TEXT'),
                ('collections','payment_id','INTEGER REFERENCES payments(id)'),
            ]:
                if column not in [r['name'] for r in db.execute(f'PRAGMA table_info({table})')]:
                    db.execute(f'ALTER TABLE {table} ADD COLUMN {column} {definition}')
            if not db.execute("SELECT 1 FROM app_migrations WHERE name='0033_third_party_services'").fetchone():
                db.execute('UPDATE products SET fixed_price=0 WHERE price=0')
                db.execute("INSERT INTO app_migrations(name) VALUES('0033_third_party_services')")
            if not db.execute("SELECT 1 FROM app_migrations WHERE name='0035_inventory_reservations'").fetchone():
                db.executescript("""
                    DROP VIEW IF EXISTS inventory_reservations;
                    DROP VIEW IF EXISTS hardware_delivery_sales;
                    DROP VIEW IF EXISTS hardware_delivery_quantities;
                    CREATE VIEW hardware_delivery_quantities AS
                    SELECT l.id,l.sale_id,l.product_id,l.name,l.sku,l.unit,l.qty,l.price,l.price_basis,l.total,
                      COALESCE(SUM(d.qty),0) delivered,
                      CASE WHEN p.track_inventory=0 THEN 0 ELSE MAX(0,l.qty-COALESCE(SUM(d.qty),0)-COALESCE((SELECT SUM(rr.qty) FROM inventory_reservation_releases rr WHERE rr.sale_line_id=l.id),0)) END pending
                    FROM sale_lines l JOIN products p ON p.id=l.product_id
                    JOIN hardware_deliveries initial ON initial.sale_id=l.sale_id AND initial.number=1
                    LEFT JOIN hardware_delivery_lines d ON d.sale_line_id=l.id GROUP BY l.id;
                    CREATE VIEW hardware_delivery_sales AS
                    SELECT s.id,s.number,s.quote_id,s.created,s.total,s.debt,s.status,
                      COALESCE(c.name,'Consumidor final') customer,c.document,c.phone,
                      initial.id initial_delivery_id,latest.number version,
                      (SELECT COUNT(*) FROM hardware_delivery_quantities q WHERE q.sale_id=s.id AND q.pending>0) pending_count,
                      CASE WHEN s.status='void' THEN 'Anulada'
                        WHEN NOT EXISTS(SELECT 1 FROM hardware_delivery_quantities q WHERE q.sale_id=s.id AND q.pending>0) THEN 'Entregada completamente'
                        WHEN latest.has_delivered=1 THEN 'Parcialmente entregada' ELSE 'Pendiente de entrega' END dispatch_status
                    FROM hardware_deliveries initial JOIN sales s ON s.id=initial.sale_id
                    JOIN hardware_deliveries latest ON latest.id=(SELECT d.id FROM hardware_deliveries d WHERE d.sale_id=s.id ORDER BY d.number DESC LIMIT 1)
                    LEFT JOIN customers c ON c.id=s.customer_id WHERE initial.number=1 AND s.business_id=2;
                    CREATE VIEW inventory_reservations AS
                    SELECT s.business_id,q.product_id,SUM(q.pending) reserved
                    FROM hardware_delivery_quantities q JOIN sales s ON s.id=q.sale_id
                    WHERE s.status='active' AND q.pending>0 GROUP BY s.business_id,q.product_id;
                """)
                db.execute("INSERT INTO app_migrations(name) VALUES('0035_inventory_reservations')")
            if not db.execute("SELECT 1 FROM app_migrations WHERE name='0036_hardware_reservation_transport'").fetchone():
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS inventory_reservation_uses(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),sale_id INTEGER NOT NULL REFERENCES sales(id),sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id),product_id INTEGER NOT NULL REFERENCES products(id),qty INTEGER NOT NULL CHECK(qty>0),reason TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),created TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
                    CREATE INDEX IF NOT EXISTS idx_inventory_reservation_uses_product ON inventory_reservation_uses(business_id,product_id,created);
                    CREATE TABLE IF NOT EXISTS transport_services(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),sale_id INTEGER NOT NULL REFERENCES sales(id),sale_line_id INTEGER NOT NULL UNIQUE REFERENCES sale_lines(id),service_date TEXT NOT NULL,customer_name TEXT NOT NULL,provider_name TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount>0),status TEXT NOT NULL DEFAULT 'Pendiente de pago' CHECK(status IN ('Pendiente de pago','Completado','Cancelado')),created_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
                    CREATE INDEX IF NOT EXISTS idx_transport_services_business_status ON transport_services(business_id,status,service_date,id);
                    CREATE TABLE IF NOT EXISTS transport_service_payments(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),service_id INTEGER NOT NULL UNIQUE REFERENCES transport_services(id),amount INTEGER NOT NULL CHECK(amount>0),origin TEXT NOT NULL CHECK(origin IN ('Caja actual','Banco de dinero')),method TEXT NOT NULL,account_id INTEGER REFERENCES finance_accounts(id),cash_id INTEGER REFERENCES cash_sessions(id),paid_at TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),finance_movement_id INTEGER REFERENCES finance_movements(id),cash_move_id INTEGER REFERENCES cash_moves(id),request_id TEXT NOT NULL UNIQUE);
                    CREATE INDEX IF NOT EXISTS idx_transport_service_payments_business ON transport_service_payments(business_id,paid_at,id);
                """)
                db.execute("INSERT INTO app_migrations(name) VALUES('0036_hardware_reservation_transport')")
            if not db.execute("SELECT 1 FROM app_migrations WHERE name='0037_transport_history'").fetchone():
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS transport_historical_payments(id INTEGER PRIMARY KEY,business_id INTEGER NOT NULL REFERENCES businesses(id),service_id INTEGER NOT NULL UNIQUE REFERENCES transport_services(id),amount INTEGER NOT NULL CHECK(amount>0),method TEXT NOT NULL,paid_at TEXT NOT NULL,note TEXT NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE);
                    CREATE INDEX IF NOT EXISTS idx_transport_historical_payments_business ON transport_historical_payments(business_id,paid_at,id);
                    INSERT OR IGNORE INTO transport_services(business_id,sale_id,sale_line_id,service_date,customer_name,provider_name,amount,status,created_by,created_at,updated_at)
                    SELECT 2,s.id,sl.id,s.created,COALESCE(c.name,'Consumidor final'),COALESCE(NULLIF(TRIM(sl.third_party_name),''),NULLIF((SELECT tp.beneficiary FROM third_party_payments tp WHERE tp.sale_id=s.id ORDER BY tp.id LIMIT 1),''),'Por definir'),sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl WHERE rl.sale_line_id=sl.id),0),'Pendiente de pago',s.user_id,datetime('now'),datetime('now')
                    FROM sale_lines sl JOIN sales s ON s.id=sl.sale_id LEFT JOIN customers c ON c.id=s.customer_id
                    WHERE s.business_id=2 AND s.status='active' AND sl.third_party=1 AND sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl WHERE rl.sale_line_id=sl.id),0)>0;
                """)
                db.execute("INSERT INTO app_migrations(name) VALUES('0037_transport_history')")
            db.execute('UPDATE stock_moves SET balance_before=balance_after-qty WHERE balance_before=0 AND (balance_after!=0 OR qty!=0)')
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_moves_request ON stock_moves(business_id,request_id) WHERE request_id IS NOT NULL AND request_id!=''")
            db.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_offline_request ON customers(business_id,request_id) WHERE request_id IS NOT NULL')
            db.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_moves_request ON cash_moves(request_id) WHERE request_id IS NOT NULL')
            for column,definition,source in [('can_create','INTEGER NOT NULL DEFAULT 0','can_write'),('can_export','INTEGER NOT NULL DEFAULT 0','can_report')]:
                if column not in [r['name'] for r in db.execute('PRAGMA table_info(finance_permissions)')]:
                    db.execute(f'ALTER TABLE finance_permissions ADD COLUMN {column} {definition}')
                    db.execute(f'UPDATE finance_permissions SET {column}={source}')
            db.execute("UPDATE finance_accounts SET active=0 WHERE type='petty_cash'")
            # Existing lot costs remain the source of truth; initialize the
            # displayed moving average without rewriting historical sales.
            db.execute("UPDATE lots SET original_qty=qty WHERE original_qty=0 AND qty>0")
            db.execute("""UPDATE products SET current_cost=COALESCE((
                SELECT CAST(ROUND(SUM(l.qty*l.cost*1.0/CASE WHEN products.unit='g' THEN l.cost_basis WHEN products.unit='m' THEN 1000 ELSE 1 END)*
                  CASE WHEN products.unit='g' THEN products.price_basis WHEN products.unit='m' THEN 1000 ELSE 1 END/SUM(l.qty)) AS INTEGER)
                FROM lots l WHERE l.product_id=products.id AND l.qty>0),0)
                WHERE current_cost=0""")
            db.execute("""INSERT OR IGNORE INTO receivables(business_id,customer_id,sale_id,created,original_amount,paid_amount,returned_amount,balance,status)
                SELECT business_id,customer_id,id,created,original_debt,original_debt-debt,0,debt,
                  CASE WHEN status='void' THEN 'Anulado' WHEN debt=0 THEN 'Pagado' WHEN debt<original_debt THEN 'Parcialmente pagado' ELSE 'Pendiente' END
                FROM sales WHERE customer_id IS NOT NULL AND original_debt>0""")
            db.execute("""INSERT OR IGNORE INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,created,kind,amount,balance_after,user_id,note,request_id)
                SELECT r.id,r.business_id,r.customer_id,r.sale_id,r.created,'Saldo migrado',r.original_amount,r.balance,s.user_id,'Cuenta por cobrar incorporada a la trazabilidad','migracion-' || r.sale_id
                FROM receivables r JOIN sales s ON s.id=r.sale_id
                WHERE NOT EXISTS(SELECT 1 FROM receivable_moves m WHERE m.receivable_id=r.id)""")
            if seed_catalog:
                catalog=ROOT/'vegetables.json'
                if catalog.exists():
                    for p in json.loads(catalog.read_text('utf-8')):
                        unit=p.get('unit','g'); basis=int(p.get('price_basis',500 if unit=='g' else 1))
                        description='Venta por peso · libra de 500 g' if unit=='g' and basis==500 else 'Venta por unidad / manojo' if unit=='und' else 'Producto de minimercado'
                        db.execute("INSERT OR IGNORE INTO products(business_id,sku,name,description,category,unit,price,min_stock,perishable,price_basis,image) VALUES(1,?,?,?,'Verduras',?,0,0,1,?,?)",(p['sku'],p['name'],description,unit,basis,p.get('image','')))
    def connect(self):
        db=sqlite3.connect(self.path,timeout=15,factory=ClosingConnection); db.row_factory=sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON'); return db
    def rows(self,db,sql,args=()): return [dict(x) for x in db.execute(sql,args)]
    def one(self,db,sql,args=()):
        r=db.execute(sql,args).fetchone(); return dict(r) if r else None
    def scoped(self,db,table,id,b):
        require(table in ('products','lots','customers','sales','quotes','cash_sessions'),'Tabla inválida')
        r=self.one(db,f'SELECT * FROM {table} WHERE id=? AND business_id=?',(id,b)); require(r,'Registro no encontrado en este negocio'); return r
    def audit(self,db,u,b,action,detail): db.execute('INSERT INTO audit(business_id,user_id,created,action,detail) VALUES(?,?,?,?,?)',(b,u['id'],now(),action,json.dumps(detail,ensure_ascii=False)))
    def audit_failure(self,u,b,action,detail,error):
        safe={k:v for k,v in (detail or {}).items() if k not in ('password','current')}; safe['error']=clean(error,500)
        try:
            with self.connect() as db: self.audit(db,u,b,action+':fallida',safe)
        except Exception as ex: print('AUDIT_FAILURE',type(ex).__name__,str(ex),flush=True)
    def admin(self,u): require(u['role']=='admin','Esta operación requiere administrador')
    def cash(self,db,b):
        c=self.one(db,'SELECT * FROM cash_sessions WHERE business_id=? AND closed IS NULL',(b,)); require(c,'Abra la caja de este negocio antes de continuar'); return c
    def expected(self,db,c):
        regular=db.execute("SELECT COALESCE(SUM(amount),0) FROM payments WHERE cash_id=? AND method='Efectivo'",(c['id'],)).fetchone()[0]
        moves=db.execute('SELECT COALESCE(SUM(amount),0) FROM cash_moves WHERE cash_id=?',(c['id'],)).fetchone()[0]
        return c['opening']+regular+moves
    def cash_summary(self,db,c):
        cash_id=c['id']
        sales=self.one(db,"""SELECT COALESCE(SUM(total),0) sales_total,
          COALESCE(SUM(third_party_total),0) third_party_total,COALESCE(SUM(cost),0) sales_cost,
          COALESCE(SUM(original_debt),0) credit_sales
          FROM sales WHERE cash_id=? AND status='active'""",(cash_id,))
        returns=self.one(db,"""SELECT COALESCE(SUM(rl.total),0) returned_total,COALESCE(SUM(rl.cost),0) returned_cost,
          COALESCE(SUM(CASE WHEN sl.third_party=1 THEN rl.total ELSE 0 END),0) returned_third_party
          FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id JOIN sales s ON s.id=sl.sale_id
          WHERE s.cash_id=? AND s.status='active'""",(cash_id,))
        third_paid=db.execute("SELECT COALESCE((SELECT SUM(amount) FROM third_party_payments WHERE cash_id=? AND status='confirmed'),0)+COALESCE((SELECT SUM(amount) FROM transport_service_payments WHERE cash_id=?),0)",(cash_id,cash_id)).fetchone()[0]
        third_pending=db.execute("""SELECT COALESCE(SUM(MAX(0,s.third_party_total
          -COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=s.id AND sl.third_party=1),0)
          -COALESCE((SELECT SUM(tp.amount) FROM third_party_payments tp WHERE tp.sale_id=s.id AND tp.status='confirmed'),0)
          -COALESCE((SELECT SUM(tsp.amount) FROM transport_service_payments tsp JOIN transport_services ts ON ts.id=tsp.service_id WHERE ts.sale_id=s.id),0)
          -COALESCE((SELECT SUM(thp.amount) FROM transport_historical_payments thp JOIN transport_services ts ON ts.id=thp.service_id WHERE ts.sale_id=s.id),0))),0)
          FROM sales s WHERE s.business_id=? AND s.status='active' AND s.third_party_total>0""",(c['business_id'],)).fetchone()[0]
        payments=self.one(db,"""SELECT
          COALESCE(SUM(CASE WHEN method='Efectivo' AND kind='Venta' THEN amount ELSE 0 END),0) cash_sales,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind='Venta' THEN amount ELSE 0 END),0) nequi_sales,
          COALESCE(SUM(CASE WHEN method='Datáfono' AND kind='Venta' THEN amount ELSE 0 END),0) card_sales,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind!='Devolución' THEN amount ELSE 0 END),0) nequi_total,
          COALESCE(SUM(CASE WHEN method='Efectivo' AND kind='Abono' THEN amount ELSE 0 END),0) cash_collections,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind='Abono' THEN amount ELSE 0 END),0) nequi_collections,
          COALESCE(SUM(CASE WHEN method='Datáfono' AND kind='Abono' THEN amount ELSE 0 END),0) card_collections,
          COALESCE(SUM(CASE WHEN method='Efectivo' AND kind IN ('Anulación','Devolución') AND amount<0 THEN -amount ELSE 0 END),0) cash_refunds,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind='Anulación' AND amount<0 THEN -amount ELSE 0 END),0) nequi_refunds,
          COALESCE(SUM(CASE WHEN method='Datáfono' AND kind IN ('Anulación','Devolución') AND amount<0 THEN -amount ELSE 0 END),0) card_refunds,
          COALESCE(SUM(CASE WHEN method='Efectivo' AND kind='Depósito recibido' THEN amount ELSE 0 END),0) cash_deposits_received,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind='Depósito recibido' THEN amount ELSE 0 END),0) nequi_deposits_received,
          COALESCE(SUM(CASE WHEN method='Efectivo' AND kind='Depósito devuelto' THEN -amount ELSE 0 END),0) cash_deposits_returned,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind='Depósito devuelto' THEN -amount ELSE 0 END),0) nequi_deposits_returned,
          COALESCE(SUM(CASE WHEN method='Efectivo' AND kind='Corrección abono' THEN amount ELSE 0 END),0) cash_payment_corrections,
          COALESCE(SUM(CASE WHEN method='Nequi' AND kind='Corrección abono' THEN amount ELSE 0 END),0) nequi_payment_corrections,
          COALESCE(SUM(CASE WHEN method='Datáfono' AND kind='Corrección abono' THEN amount ELSE 0 END),0) card_payment_corrections,
          COALESCE(SUM(CASE WHEN method='Efectivo' THEN amount ELSE 0 END),0) cash_payment_net
          FROM payments WHERE cash_id=?""",(cash_id,))
        moves=self.one(db,"""SELECT
          COALESCE(SUM(CASE WHEN kind='Ajuste efectivo y Nequi' AND amount<0 THEN -amount ELSE 0 END),0) adjustments_total,
          COALESCE(SUM(amount),0) moves_net
          FROM cash_moves WHERE cash_id=?""",(cash_id,))
        last=self.one(db,'SELECT nequi_amount,decision,created FROM cash_nequi_reviews WHERE cash_id=? ORDER BY id DESC LIMIT 1',(cash_id,)) or {}
        cash_sales_net=payments['cash_sales']-payments['cash_refunds']; nequi_sales_net=payments['nequi_sales']-payments['nequi_refunds']; card_sales_net=payments['card_sales']-payments['card_refunds']
        expected_without_opening=payments['cash_payment_net']+moves['moves_net']; expected_total=c['opening']+expected_without_opening
        cash_collections_net=payments['cash_collections']+payments['cash_payment_corrections']; nequi_collections_net=payments['nequi_collections']+payments['nequi_payment_corrections']; card_collections_net=payments['card_collections']+payments['card_payment_corrections']
        total_invoiced=sales['sales_total']-returns['returned_total']; third_party_services=sales['third_party_total']-returns['returned_third_party']; own_sales=total_invoiced-third_party_services; real_profit=own_sales-(sales['sales_cost']-returns['returned_cost'])
        return {'sales_total':sales['sales_total'],'total_invoiced':total_invoiced,'own_sales':own_sales,'third_party_services':third_party_services,'third_party_collected':third_party_services,'third_party_paid':third_paid,'third_party_pending':third_pending,'real_profit':real_profit,'collected_sales_total':cash_sales_net+nequi_sales_net+card_sales_net,'received_total':cash_sales_net+nequi_sales_net+card_sales_net+cash_collections_net+nequi_collections_net+card_collections_net,'cash_income_total':cash_sales_net+cash_collections_net,'nequi_income_total':nequi_sales_net+nequi_collections_net,'card_income_total':card_sales_net+card_collections_net,'cash_sales':payments['cash_sales'],'cash_sales_net':cash_sales_net,'nequi_sales':payments['nequi_sales'],'nequi_sales_net':nequi_sales_net,'card_sales':payments['card_sales'],'card_sales_net':card_sales_net,'nequi_total':payments['nequi_total'],'credit_sales':sales['credit_sales'],'cash_collections':payments['cash_collections'],'nequi_collections':payments['nequi_collections'],'card_collections':payments['card_collections'],'cash_collections_net':cash_collections_net,'nequi_collections_net':nequi_collections_net,'card_collections_net':card_collections_net,'cash_refunds':payments['cash_refunds'],'nequi_refunds':payments['nequi_refunds'],'card_refunds':payments['card_refunds'],'cash_deposits_received':payments['cash_deposits_received'],'nequi_deposits_received':payments['nequi_deposits_received'],'cash_deposits_returned':payments['cash_deposits_returned'],'nequi_deposits_returned':payments['nequi_deposits_returned'],'cash_payment_corrections':payments['cash_payment_corrections'],'nequi_payment_corrections':payments['nequi_payment_corrections'],'card_payment_corrections':payments['card_payment_corrections'],'adjustments_total':moves['adjustments_total'],'cash_moves_net':moves['moves_net'],'expected_total':expected_total,'expected_without_opening':expected_without_opening,'reviewed_nequi_amount':last.get('nequi_amount',0),'nequi_review_required':bool(payments['nequi_total']>last.get('nequi_amount',0))}
    def ensure_receivables(self,db,b,customer_id=None,sale_id=None):
        filters=['s.business_id=?','s.customer_id IS NOT NULL','s.original_debt>0']; args=[b]
        if customer_id is not None: filters.append('s.customer_id=?'); args.append(customer_id)
        if sale_id is not None: filters.append('s.id=?'); args.append(sale_id)
        db.execute(f"""INSERT OR IGNORE INTO receivables(business_id,customer_id,sale_id,created,original_amount,paid_amount,returned_amount,balance,status)
          SELECT s.business_id,s.customer_id,s.id,s.created,s.original_debt,MAX(0,s.original_debt-s.debt),0,s.debt,
          CASE WHEN s.status='void' THEN 'Anulado' WHEN s.debt=0 THEN 'Pagado' WHEN s.debt<s.original_debt THEN 'Parcialmente pagado' ELSE 'Pendiente' END
          FROM sales s WHERE {' AND '.join(filters)}""",args)
        db.execute("""INSERT OR IGNORE INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,created,kind,amount,balance_after,user_id,note,request_id)
          SELECT r.id,r.business_id,r.customer_id,r.sale_id,r.created,'Saldo reparado',r.original_amount,r.balance,s.user_id,'Cuenta por cobrar recuperada automáticamente','reparacion-'||r.sale_id
          FROM receivables r JOIN sales s ON s.id=r.sale_id
          WHERE r.business_id=? AND NOT EXISTS(SELECT 1 FROM receivable_moves m WHERE m.receivable_id=r.id)""",(b,))
    def update_average(self,db,p):
        lots=self.rows(db,'SELECT qty,cost,cost_basis FROM lots WHERE product_id=? AND qty>0',(p['id'],)); total_qty=sum(x['qty'] for x in lots)
        if not total_qty: average=0
        else:
            total=sum(amount(x['qty'],x['cost'],p['unit'],x['cost_basis']) for x in lots); divisor=p['price_basis'] if p['unit']=='g' else 1000 if p['unit']=='m' else 1
            average=int((Decimal(total)*divisor/Decimal(total_qty)).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
        db.execute('UPDATE products SET current_cost=? WHERE id=?',(average,p['id'])); return average
    def setup(self,data):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE'); require(not db.execute('SELECT 1 FROM users WHERE active=1').fetchone(),'El administrador ya está configurado')
            name=clean(data.get('name')); username=clean(data.get('username')).lower()
            require(name and username,'Complete nombre y usuario')
            user_id=db.execute("INSERT INTO users(username,name,password,role) VALUES(?,?,?,'admin')",(username,name,password_hash(str(data.get('password',''))))).lastrowid
            db.execute('INSERT OR REPLACE INTO dairy_permissions(user_id,can_view,can_price,can_void,can_close,can_reopen) VALUES(?,1,1,1,1,1)',(user_id,))
            for business_id in (1,2): db.execute('INSERT OR REPLACE INTO finance_permissions(user_id,business_id,can_view,can_write,can_create,can_edit,can_authorize,can_report,can_export,can_configure,can_void) VALUES(?,?,1,1,1,1,1,1,1,1,1)',(user_id,business_id))
        return {'ok':True}
    def login(self,data):
        with self.connect() as db:
            u=self.one(db,'SELECT * FROM users WHERE username=? AND active=1',(clean(data.get('username')).lower(),))
            require(u and password_check(str(data.get('password','')),u['password']),'Usuario o contraseña incorrectos')
            token=secrets.token_urlsafe(32); db.execute('DELETE FROM sessions WHERE expires<?',(int(time.time()),))
            db.execute('INSERT INTO sessions VALUES(?,?,?)',(token,u['id'],int(time.time())+43200))
            return token
    def user(self,token):
        with self.connect() as db:
            return self.one(db,'SELECT u.id,u.username,u.name,u.role,u.businesses FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.token=? AND s.expires>? AND u.active=1',(token,int(time.time())))
    def catalog(self,b,after=0,since=0,limit=30):
        limit=max(1,min(100,int(limit or 30))); after=max(0,int(after or 0)); since=max(0,int(since or 0))
        with self.connect() as db:
            def product_rows(ids):
                if not ids: return []
                marks=','.join('?' for _ in ids)
                return self.rows(db,f'''SELECT p.*,{PRODUCT_BALANCES} FROM products p WHERE p.business_id=? AND p.active=1 AND p.id IN ({marks}) ORDER BY p.name''',(b,*ids))
            if since:
                changes=self.rows(db,'SELECT id,product_id FROM catalog_changes WHERE business_id=? AND id>? ORDER BY id LIMIT ?',(b,since,limit)); ids=list(dict.fromkeys(x['product_id'] for x in changes)); products=product_rows(ids); active={x['id'] for x in products}
                return {'mode':'incremental','products':products,'deleted':[x for x in ids if x not in active],'cursor':changes[-1]['id'] if changes else since,'has_more':len(changes)==limit}
            products=self.rows(db,f'''WITH page AS (SELECT * FROM products WHERE business_id=? AND active=1 AND id>? ORDER BY id LIMIT ?) SELECT p.*,{PRODUCT_BALANCES} FROM page p ORDER BY p.id''',(b,after,limit))
            latest=self.one(db,'SELECT id FROM catalog_changes WHERE business_id=? ORDER BY id DESC LIMIT 1',(b,))
            return {'mode':'full','products':products,'deleted':[],'after':products[-1]['id'] if products else after,'cursor':latest['id'] if latest else 0,'has_more':len(products)==limit}
    def product_search(self,b,value,limit=90,exact=False):
        raw=str(value or '').strip()[:120]; limit=max(1,min(90,int(limit or 90)))
        if not raw: return {'products':[]}
        select=f'''SELECT p.*,{PRODUCT_BALANCES} FROM products p'''
        with self.connect() as db:
            if exact:
                products=self.rows(db,select+''' WHERE p.business_id=? AND p.active=1 AND (p.barcode=? OR p.sku=?) ORDER BY p.name LIMIT ?''',(b,raw,raw,limit))
                return {'products':products}
            normalized=''.join(char for char in unicodedata.normalize('NFD',raw.lower()) if unicodedata.category(char)!='Mn')
            terms=[term for term in re.sub(r'[^a-z0-9]+',' ',normalized).split() if term]
            if not terms: return {'products':[]}
            if all(len(term)>=3 for term in terms):
                match=' AND '.join('"'+term.replace('"','""')+'"' for term in terms)
                products=self.rows(db,f'''WITH matches AS (SELECT product_id,rank FROM product_search WHERE product_search MATCH ? AND business_id=? ORDER BY rank LIMIT ?) SELECT p.*,{PRODUCT_BALANCES},m.rank search_rank FROM matches m JOIN products p ON p.id=m.product_id WHERE p.business_id=? AND p.active=1 ORDER BY search_rank,p.name LIMIT ?''',(match,b,limit,b,limit))
                return {'products':products}
            escaped=raw.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')+'%'
            products=self.rows(db,select+''' WHERE p.business_id=? AND p.active=1 AND (p.name LIKE ? ESCAPE '\\' OR p.sku LIKE ? ESCAPE '\\' OR p.barcode LIKE ? ESCAPE '\\') ORDER BY p.name LIMIT ?''',(b,escaped,escaped,escaped,limit))
            return {'products':products}
    def state(self,u,b,include_catalog=True,details=True,include_customers=True):
        with self.connect() as db:
            products=self.rows(db,f'''SELECT p.*,{PRODUCT_BALANCES} FROM products p WHERE p.business_id=? AND p.active=1 ORDER BY p.name''',(b,)) if include_catalog else []
            inactive_products=self.rows(db,f'''SELECT p.*,{PRODUCT_BALANCES} FROM products p WHERE p.business_id=? AND p.active=0 ORDER BY p.name''',(b,)) if details else []
            lots=self.rows(db,'SELECT l.*,p.name,p.unit FROM lots l JOIN products p ON p.id=l.product_id WHERE l.business_id=? AND l.qty>0 ORDER BY COALESCE(l.expires,\'9999\'),l.id',(b,)) if details else []
            if u['role']!='admin':
                for l in lots: l.pop('cost',None)
            c=self.one(db,'SELECT c.*,u.name operator FROM cash_sessions c JOIN users u ON u.id=c.user_id WHERE c.business_id=? AND c.closed IS NULL',(b,))
            if c: c.update(self.cash_summary(db,c),expected=self.expected(db,c))
            customers=self.rows(db,"""SELECT c.*,COALESCE(s.balance,0) balance,COALESCE(s.total_purchases,0) total_purchases,COALESCE(s.purchase_count,0) purchase_count
              FROM customers c
              LEFT JOIN (SELECT sales.customer_id,SUM(CASE WHEN r.id IS NULL THEN sales.debt ELSE r.balance END) balance,SUM(sales.total) total_purchases,COUNT(*) purchase_count
                FROM sales LEFT JOIN receivables r ON r.sale_id=sales.id
                WHERE sales.business_id=? AND sales.status='active' GROUP BY sales.customer_id) s ON s.customer_id=c.id
              WHERE c.business_id=? AND c.active=1 ORDER BY c.name""",(b,b)) if include_customers else []
            deposits=self.rows(db,"SELECT d.*,c.name customer,c.document customer_document,u.name operator FROM customer_deposits d JOIN customers c ON c.id=d.customer_id JOIN users u ON u.id=d.user_id WHERE d.business_id=? ORDER BY d.id DESC LIMIT 500",(b,))
            third_party_pending=self.rows(db,"""SELECT * FROM (SELECT s.id sale_id,s.number,s.created,COALESCE(c.name,'Consumidor final') customer,s.third_party_total,
              s.third_party_total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=s.id AND sl.third_party=1),0)-COALESCE((SELECT SUM(tp.amount) FROM third_party_payments tp WHERE tp.sale_id=s.id AND tp.status='confirmed'),0)-COALESCE((SELECT SUM(tsp.amount) FROM transport_service_payments tsp JOIN transport_services ts ON ts.id=tsp.service_id WHERE ts.sale_id=s.id),0)-COALESCE((SELECT SUM(thp.amount) FROM transport_historical_payments thp JOIN transport_services ts ON ts.id=thp.service_id WHERE ts.sale_id=s.id),0) pending
              FROM sales s LEFT JOIN customers c ON c.id=s.customer_id WHERE s.business_id=? AND s.status='active' AND s.third_party_total>0) WHERE pending>0 ORDER BY created,sale_id""",(b,)) if details else []
            return {'user':u,'businesses':self.rows(db,'SELECT * FROM businesses WHERE id IN (%s)' % ','.join('?' for _ in json.loads(u['businesses'])),json.loads(u['businesses'])), 'products':products,'inactive_products':inactive_products,'lots':lots,'customers':customers,'customer_deposits':deposits,'third_party_pending':third_party_pending,'card_fee_settings':card_fees.current(self,db,b),'cash':c,'unregistered_options':self.rows(db,'SELECT * FROM unregistered_options WHERE business_id=? AND (active=1 OR ?=1) ORDER BY active DESC,name',(b,int(u['role']=='admin'))),'finance_access':self.one(db,'SELECT * FROM finance_permissions WHERE user_id=? AND business_id=?',(u['id'],b)),'dairy_products':self.rows(db,'SELECT * FROM dairy_products WHERE active=1 ORDER BY id') if b==1 else [],'dairy_reservations':self.rows(db,"SELECT r.*,p.name product_name,p.unit FROM dairy_reservations r JOIN dairy_products p ON p.id=r.product_id WHERE r.status='Pendiente' ORDER BY r.created,r.id") if b==1 else [],'dairy_access':self.one(db,'SELECT * FROM dairy_permissions WHERE user_id=?',(u['id'],)) if b==1 else None,'smtp_configured':bool(os.getenv('POS_SMTP_HOST'))}
    def inventory_lots(self,u,b):
        with self.connect() as db:
            lots=self.rows(db,"SELECT l.*,p.name,p.sku,p.barcode,p.unit FROM lots l JOIN products p ON p.id=l.product_id WHERE l.business_id=? AND l.qty>0 ORDER BY p.name,COALESCE(l.expires,'9999'),l.id",(b,))
            if u['role']!='admin':
                for lot in lots: lot.pop('cost',None)
            return {'lots':lots}
    def lines(self,db,b,raw,stock=True,reservation_reason=''):
        require(isinstance(raw,list) and 0<len(raw)<=300,'Agregue productos a la venta')
        combined={}
        for item in raw:
            p=self.scoped(db,'products',int(item['product_id']),b); require(p['active'],'Producto inactivo')
            q=quantity(item['qty'],p['unit']); require(q>0,'La cantidad debe ser mayor que cero')
            line_price=money(item['price']) if not p['fixed_price'] and item.get('price') not in (None,'') else p['price']
            provider=clean(item.get('third_party_name')) if p['third_party'] else ''
            if b==2 and p['third_party']: require(provider,'Escriba el nombre del tercero o conductor')
            key=(p['id'],provider) if p['third_party'] else p['id']
            if key in combined:
                require(combined[key]['price']==line_price,'El mismo producto tiene precios diferentes'); combined[key]['qty']+=q
            else: combined[key]={**p,'product_id':p['id'],'qty':q,'price':line_price,'third_party_name':provider}
        result=[]
        for p in combined.values():
            p['total']=amount(p['qty'],p['price'],p['unit'],p['price_basis']); require(p['total']>0,f'Indique un precio válido para {p["name"]}')
            p['cost']=0 if p['third_party'] else (amount(p['qty'],p['current_cost'],p['unit'],p['price_basis']) if not p['track_inventory'] else 0); p['allocations']=[]; p['reservation_used']=0
            if stock and p['track_inventory']:
                p['balance_before']=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE business_id=? AND product_id=?',(b,p['id'])).fetchone()[0]
                eligible=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE business_id=? AND product_id=? AND qty>0 AND (expires IS NULL OR expires>=?)',(b,p['id'],today())).fetchone()[0]
                reservation=self.one(db,'SELECT reserved FROM inventory_reservations WHERE business_id=? AND product_id=?',(b,p['id'])) if b==2 else None; reserved=reservation['reserved'] if reservation else 0
                available=max(0,eligible-reserved); require(p['qty']<=eligible,f'Existencias insuficientes: {p["name"]}. Existencia física: {eligible}')
                if b==2 and p['qty']>available:
                    require(reservation_reason,'Escriba el motivo obligatorio para utilizar inventario reservado'); p['reservation_used']=p['qty']-available
                else: require(p['qty']<=available,f'Existencias insuficientes: {p["name"]}. Disponible: {available}')
                remaining=p['qty']
                for lot in self.rows(db,"SELECT * FROM lots WHERE business_id=? AND product_id=? AND qty>0 AND (expires IS NULL OR expires>=?) ORDER BY CASE WHEN code LIKE 'INICIAL-%' THEN 0 ELSE 1 END, CASE WHEN expires IS NULL THEN 1 ELSE 0 END, expires,id",(b,p['id'],today())):
                    take=min(remaining,lot['qty'])
                    if take:
                        p['allocations'].append({'lot_id':lot['id'],'qty':take}); p['cost']+=amount(take,lot['cost'],p['unit'],lot['cost_basis']); remaining-=take
                    if not remaining: break
                require(not remaining,'Existencias insuficientes o vencidas: '+p['name'])
            result.append(p)
        return result
    def command(self,u,b,action,d):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            result={ 'ok':True }
            if action=='product':
                self.admin(u); name=clean(d.get('name')); unit=d.get('unit')
                old=self.scoped(db,'products',d['id'],b) if d.get('id') else None
                sku=clean(d.get('sku')) or (old['sku'] if old else f'AUTO-{b}-{secrets.token_hex(6).upper()}')
                require(name and unit in ('und','g','m'),'Nombre y unidad son obligatorios')
                active=(int(str(d['active']).lower() not in ('','0','false','no')) if 'active' in d else int(old['active'])) if old else 1
                third_party=int(bool(d.get('third_party',old['third_party'] if old else False)))
                track_inventory=0 if third_party else int(bool(d.get('track_inventory',old['track_inventory'] if old else True)))
                fixed_price=int(bool(d.get('fixed_price',old['fixed_price'] if old else money(d.get('price',0))>0)))
                if old and old['track_inventory'] and not track_inventory:
                    open_stock=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE business_id=? AND product_id=?',(b,old['id'])).fetchone()[0]
                    require(not open_stock,'Deja la existencia en cero antes de desactivar el control de inventario')
                current_cost=money(d['current_cost']) if old and 'current_cost' in d else int(old['current_cost']) if old else 0
                cost_changed=bool(old and current_cost!=int(old['current_cost']))
                price=money(d.get('price',0)); require(not fixed_price or price>0,'Ingrese el precio fijo de venta')
                vals=(sku,clean(d.get('barcode')) or None,name,clean(d.get('description'),1000),clean(d.get('category')),unit,price,quantity(d.get('min_stock',0),unit) if track_inventory else 0,int(bool(d.get('perishable'))),active,current_cost,track_inventory,fixed_price,third_party)
                basis=int(d.get('price_basis',1000)); require(basis in (500,1000),'Base de precio inválida')
                if d.get('id'):
                    require(old['unit']==unit,'No se puede cambiar la unidad de un producto existente')
                    db.execute('UPDATE products SET sku=?,barcode=?,name=?,description=?,category=?,unit=?,price=?,min_stock=?,perishable=?,active=?,current_cost=?,track_inventory=?,fixed_price=?,third_party=? WHERE id=? AND business_id=?',(*vals,d['id'],b))
                    db.execute('UPDATE products SET price_basis=? WHERE id=? AND business_id=?',(basis,d['id'],b))
                else: result['id']=db.execute('INSERT INTO products(business_id,sku,barcode,name,description,category,unit,price,min_stock,perishable,active,current_cost,track_inventory,fixed_price,third_party) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,*vals)).lastrowid
                if not d.get('id'): db.execute('UPDATE products SET price_basis=? WHERE id=?',(basis,result['id']))
                pid=int(d.get('id') or result['id']); max_stock=quantity(d.get('max_stock',0),unit) if track_inventory else 0; reorder=quantity(d.get('reorder_point',0),unit) if track_inventory else 0; lead=int(d.get('lead_time_days',3) or 0)
                require(max_stock>=0 and reorder>=0 and 0<=lead<=365,'Revise los parámetros de reposición')
                db.execute('UPDATE products SET max_stock=?,reorder_point=?,lead_time_days=? WHERE id=? AND business_id=?',(max_stock,reorder,lead,pid,b))
                if cost_changed:
                    open_lots=self.rows(db,'SELECT * FROM lots WHERE product_id=? AND business_id=? AND qty>0 ORDER BY id',(pid,b)); balance=sum(x['qty'] for x in open_lots); changed=now()
                    for open_lot in open_lots:
                        db.execute('UPDATE lots SET cost=?,cost_basis=? WHERE id=? AND business_id=?',(current_cost,basis,open_lot['id'],b))
                        db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,pid,open_lot['id'],u['id'],changed,0,'Ajuste de costo','MAESTRO',current_cost,basis,balance,balance,'Costo actualizado desde el maestro de productos'))
            elif action=='initial_stock':
                self.admin(u); require(b==1,'La carga rápida de existencia inicial solo está disponible en mini market')
                request_id=clean(d.get('request_id')) or secrets.token_urlsafe(18); existing=self.one(db,'SELECT lot_id FROM stock_moves WHERE business_id=? AND request_id=?',(b,request_id))
                if existing: return {'ok':True,'id':existing['lot_id']}
                p=self.scoped(db,'products',d['product_id'],b); require(p['track_inventory'],'Este artículo no maneja inventario'); q=quantity(d['qty'],p['unit']); require(q>0,'Ingrese cantidad positiva')
                unit_cost=money(d.get('cost',0)); old_qty=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(p['id'],)).fetchone()[0]
                old_total=amount(old_qty,p['current_cost'],p['unit'],p['price_basis']); new_total=amount(q,unit_cost,p['unit'],p['price_basis'])
                divisor=p['price_basis'] if p['unit']=='g' else 1000 if p['unit']=='m' else 1
                average=int((Decimal(old_total+new_total)*divisor/Decimal(old_qty+q)).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
                created=now(); code='INICIAL-'+created.replace('-','').replace(':','').replace('.','')[:15]+'-'+str(p['id'])
                lid=db.execute('INSERT INTO lots(business_id,product_id,code,expires,qty,cost,supplier,reference,created,cost_basis,original_qty,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],code,None,q,unit_cost,'Inventario inicial','Carga rápida',created,p['price_basis'],q,'Activo')).lastrowid
                db.execute('UPDATE products SET current_cost=? WHERE id=?',(average,p['id']))
                db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],lid,u['id'],created,q,'Inventario inicial',code,unit_cost,p['price_basis'],old_qty,old_qty+q,clean(d.get('note'),1000),request_id))
                result.update(id=lid)
            elif action=='receive':
                self.admin(u); request_id=clean(d.get('request_id')) or secrets.token_urlsafe(18); existing=self.one(db,'SELECT p.id purchase_id,pl.lot_id FROM purchases p LEFT JOIN purchase_lines pl ON pl.purchase_id=p.id WHERE p.business_id=? AND p.request_id=?',(b,request_id))
                if existing: return {'ok':True,'id':existing['lot_id'],'purchase_id':existing['purchase_id']}
                p=self.scoped(db,'products',d['product_id'],b); require(p['track_inventory'],'Este artículo no maneja inventario'); q=quantity(d['qty'],p['unit']); require(q>0,'Ingrese cantidad positiva')
                created=now(); code=clean(d.get('code')) or f"AUTO-{created.replace('-','').replace(':','').replace('.','')[:15]}-{p['id']}"
                expiry=iso(d.get('expires'),True); supplier=clean(d.get('supplier')) or 'Sin proveedor'
                require(not expiry or expiry>=today(),'No se permite recibir mercancia vencida')
                sale_price=money(d.get('sale_price')) if clean(d.get('sale_price')) else None
                if sale_price is not None: require(sale_price>0,'El precio de venta debe ser mayor que cero')
                unit_cost=money(d['cost']); old_qty=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(p['id'],)).fetchone()[0]
                old_total=amount(old_qty,p['current_cost'],p['unit'],p['price_basis']); new_total=amount(q,unit_cost,p['unit'],p['price_basis'])
                divisor=p['price_basis'] if p['unit']=='g' else 1000 if p['unit']=='m' else 1
                average=int((Decimal(old_total+new_total)*divisor/Decimal(old_qty+q)).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
                purchase_number=db.execute('SELECT COALESCE(MAX(number),0)+1 FROM purchases WHERE business_id=?',(b,)).fetchone()[0]
                purchase_id=db.execute("INSERT INTO purchases(business_id,number,supplier,reference,created,user_id,total,status,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?)",(b,purchase_number,supplier,clean(d.get('reference')),now(),u['id'],new_total,'Activa',clean(d.get('note'),1000),request_id)).lastrowid
                lid=db.execute('INSERT INTO lots(business_id,product_id,code,expires,qty,cost,supplier,reference,created,cost_basis,original_qty,purchase_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],code,expiry,q,unit_cost,supplier,clean(d.get('reference')),now(),p['price_basis'],q,purchase_id)).lastrowid
                db.execute('INSERT INTO purchase_lines(purchase_id,product_id,lot_id,qty,cost,cost_basis,total) VALUES(?,?,?,?,?,?,?)',(purchase_id,p['id'],lid,q,unit_cost,p['price_basis'],new_total))
                db.execute('UPDATE products SET current_cost=?,price=COALESCE(?,price) WHERE id=?',(average,sale_price,p['id']))
                db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],lid,u['id'],now(),q,'Compra',f'COMP-{purchase_number:06d}',unit_cost,p['price_basis'],old_qty,old_qty+q,clean(d.get('note'),1000),request_id+':stock')); result.update(id=lid,purchase_id=purchase_id)
            elif action=='waste':
                self.admin(u); request_id=clean(d.get('request_id')) or secrets.token_urlsafe(18); existing=self.one(db,'SELECT product_id,balance_after FROM stock_moves WHERE business_id=? AND request_id=?',(b,request_id))
                if existing: return {'ok':True,'product_id':existing['product_id'],'available':existing['balance_after']}
                lot=self.scoped(db,'lots',d['lot_id'],b); p=self.scoped(db,'products',lot['product_id'],b); q=quantity(d['qty'],p['unit']); reason=clean(d.get('reason'))
                require(0<q<=lot['qty'] and reason,'Revise la cantidad y escriba el motivo de la salida')
                db.execute('UPDATE lots SET qty=qty-? WHERE id=?',(q,lot['id']))
                balance=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(p['id'],)).fetchone()[0]
                db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],lot['id'],u['id'],now(),-q,'Ajuste negativo',reason,lot['cost'],lot['cost_basis'],balance+q,balance,reason,request_id))
                self.update_average(db,p); result.update(product_id=p['id'],available=balance)
            elif action=='customer':
                require(clean(d.get('name')),'Indique el nombre del cliente'); email=clean(d.get('email')); require(not email or re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+',email),'Correo inválido')
                credit_limit=money(d.get('credit_limit') or 0)
                if u['role']!='admin': require(credit_limit==0,'Solo el administrador asigna cupos de crédito')
                vals=(clean(d['name']),clean(d.get('document')),clean(d.get('phone')),email,credit_limit)
                if d.get('id'):
                    self.admin(u); self.scoped(db,'customers',d['id'],b); db.execute('UPDATE customers SET name=?,document=?,phone=?,email=?,credit_limit=? WHERE id=? AND business_id=?',(*vals,d['id'],b)); result['id']=int(d['id'])
                else:
                    request_id=clean(d.get('request_id')) or None
                    existing=self.one(db,'SELECT id FROM customers WHERE business_id=? AND request_id=?',(b,request_id)) if request_id else None
                    if existing: return {'ok':True,'id':existing['id']}
                    result['id']=db.execute('INSERT INTO customers(business_id,name,document,phone,email,credit_limit,request_id) VALUES(?,?,?,?,?,?,?)',(b,*vals,request_id)).lastrowid
            elif action=='delete_customer':
                self.admin(u); customer=self.scoped(db,'customers',int(d.get('customer_id') or 0),b); require(customer['active'],'El cliente ya fue eliminado')
                pending=self.one(db,"""SELECT COALESCE(SUM(CASE WHEN r.id IS NULL THEN s.debt ELSE r.balance END),0) balance
                    FROM sales s LEFT JOIN receivables r ON r.sale_id=s.id
                    WHERE s.business_id=? AND s.customer_id=? AND s.status='active'""",(b,customer['id']))['balance']
                require(not pending,'No se puede eliminar: el cliente tiene saldo fiado pendiente')
                deposits=self.one(db,'SELECT COALESCE(SUM(balance),0) balance FROM customer_deposits WHERE business_id=? AND customer_id=?',(b,customer['id']))['balance']
                require(not deposits,'No se puede eliminar: el cliente tiene depósitos o saldo a favor pendiente')
                db.execute('UPDATE customers SET active=0 WHERE id=? AND business_id=?',(customer['id'],b)); result.update(id=customer['id'],deleted=True)
            elif action=='unregistered_option':
                name=clean(d.get('name')).upper(); require(name,'Escriba el nombre de la opción')
                if d.get('id'):
                    row=self.one(db,'SELECT * FROM unregistered_options WHERE id=? AND business_id=?',(d['id'],b)); require(row,'Opción no encontrada')
                    db.execute('UPDATE unregistered_options SET name=?,active=?,updated=? WHERE id=? AND business_id=?',(name,int(bool(d.get('active',True))),now(),d['id'],b)); result['id']=d['id']
                else:
                    result['id']=db.execute('INSERT INTO unregistered_options(business_id,name,active,created,updated) VALUES(?,?,1,?,?)',(b,name,now(),now())).lastrowid
            elif action=='open_cash':
                require(not db.execute('SELECT 1 FROM cash_sessions WHERE business_id=? AND closed IS NULL',(b,)).fetchone(),'Ya hay una caja abierta')
                result['id']=db.execute('INSERT INTO cash_sessions(business_id,user_id,opened,opening,note) VALUES(?,?,?,?,?)',(b,u['id'],now(),money(d['opening']),clean(d.get('note'),1000))).lastrowid; result['receipt']='cash'
            elif action=='cash_move':
                c=self.cash(db,b); value=money(d['amount']); require(value>0 and clean(d.get('reason')),'Indique valor y motivo')
                require(d.get('direction') in ('in','out'),'Tipo de movimiento inválido')
                value*= -1 if d['direction']=='out' else 1; require(self.expected(db,c)+value>=0,'El retiro supera el efectivo esperado')
                result['id']=db.execute('INSERT INTO cash_moves(business_id,cash_id,user_id,created,amount,reason,kind) VALUES(?,?,?,?,?,?,?)',(b,c['id'],u['id'],now(),value,clean(d['reason']),'Movimiento de caja')).lastrowid
            elif action=='cash_nequi_review':
                c=self.cash(db,b); request=clean(d.get('request_id')) or secrets.token_urlsafe(18)
                existing=self.one(db,'SELECT id FROM cash_nequi_reviews WHERE request_id=?',(request,))
                if existing: return {'ok':True,'id':existing['id']}
                summary=self.cash_summary(db,c); decision=clean(d.get('decision')); require(decision in ('adjust','continue'),'Confirme si registra una salida o continúa sin ajuste')
                adjustment=money(d.get('amount') or 0); reason=clean(d.get('reason'),1000)
                if decision=='adjust':
                    require(adjustment>0 and reason,'Indique el valor retirado y el motivo real de la salida')
                    require(self.expected(db,c)-adjustment>=0,'La salida supera el efectivo esperado en caja')
                    db.execute('INSERT INTO cash_moves(business_id,cash_id,user_id,created,amount,reason,kind,request_id) VALUES(?,?,?,?,?,?,?,?)',(b,c['id'],u['id'],now(),-adjustment,reason,'Ajuste efectivo y Nequi',request+':move'))
                else:
                    require(adjustment==0,'No indique un valor si continúa sin ajuste')
                result['id']=db.execute('INSERT INTO cash_nequi_reviews(business_id,cash_id,user_id,created,nequi_amount,decision,adjustment_amount,reason,request_id) VALUES(?,?,?,?,?,?,?,?,?)',(b,c['id'],u['id'],now(),summary['nequi_total'],'Ajuste registrado' if decision=='adjust' else 'Continuar sin ajuste',adjustment,reason,request)).lastrowid
            elif action=='close_cash':
                c=self.cash(db,b); require(u['role']=='admin' or c['user_id']==u['id'],'Solo quien abrió la caja o el administrador puede cerrarla')
                require(not self.cash_summary(db,c)['nequi_review_required'],'Revise primero si necesita registrar una salida de efectivo relacionada con Nequi')
                counted=money(d['counted']); expected=self.expected(db,c); difference=counted-expected
                reason=clean(d.get('difference_reason')); note=clean(d.get('difference_note'),1000)
                if difference:
                    require(reason in ('Error de conteo','Gasto no registrado','Ingreso no registrado','Dinero entregado o retirado','Otro'),'Seleccione el motivo de la diferencia')
                    require(reason!='Otro' or note,'Describa el motivo cuando selecciona Otro')
                dtype='Sobrante' if difference>0 else 'Faltante' if difference<0 else 'Exacta'
                closing_note=clean(d.get('note'),1000); note_suffix=('\nCierre: '+closing_note) if closing_note else ''
                db.execute('UPDATE cash_sessions SET closed=?,counted=?,expected=?,difference=?,difference_type=?,difference_reason=?,difference_note=?,closed_by=?,note=note || ? WHERE id=?',(now(),counted,expected,difference,dtype,reason,note,u['id'],note_suffix,c['id']))
                card_count=card_fees.save_cash_count(self,db,b,c['id'],d)
                result.update(id=c['id'],receipt='cash',difference=difference,difference_type=dtype)
                if card_count:
                    result['card_count']=card_count
            elif action=='customer_payment':
                c=self.cash(db,b); cid=int(d.get('customer_id') or 0); self.scoped(db,'customers',cid,b)
                request=clean(d.get('request_id')) or secrets.token_urlsafe(18)
                existing=self.one(db,'SELECT id FROM collections WHERE request_id=?',(request,))
                if existing: return {'ok':True,'id':existing['id'],'receipt':'collection'}
                method=d.get('method'); require(method in METHODS,'Medio de pago inválido')
                self.ensure_receivables(db,b,customer_id=cid)
                pending=self.rows(db,"SELECT * FROM receivables WHERE business_id=? AND customer_id=? AND balance>0 AND status!='Anulado' ORDER BY created,id",(b,cid))
                require(pending,'El cliente no tiene cuentas pendientes')
                pay_all=bool(d.get('pay_all'))
                value=sum(row['balance'] for row in pending) if pay_all else money(d.get('amount'))
                require(value>0,'Ingrese un valor mayor que cero')
                requested=[] if pay_all else (d.get('allocations') or [])
                if requested:
                    pending_by_sale={int(row['sale_id']):row for row in pending}; selected=[]; seen=set()
                    for item in requested:
                        sale_id=int(item.get('sale_id') or 0); require(sale_id in pending_by_sale and sale_id not in seen,'Factura inválida o repetida')
                        applied=money(item.get('amount')); require(0<applied<=pending_by_sale[sale_id]['balance'],'El pago supera el saldo de una factura')
                        selected.append({**pending_by_sale[sale_id],'requested':applied}); seen.add(sale_id)
                    require(value==sum(row['requested'] for row in selected),'La distribución no coincide con el valor recibido'); pending=selected
                require(value<=sum(x['balance'] for x in pending),'El abono supera el saldo total del cliente')
                payment_created=now()
                collection=db.execute('INSERT INTO collections(business_id,customer_id,cash_id,user_id,created,amount,method,reference,request_id) VALUES(?,?,?,?,?,?,?,?,?)',(b,cid,c['id'],u['id'],payment_created,value,method,clean(d.get('reference')),request)).lastrowid
                payment=db.execute("INSERT INTO payments(business_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,'Abono',?)",(b,c['id'],u['id'],payment_created,method,value,clean(d.get('reference')))).lastrowid
                db.execute('UPDATE collections SET payment_id=? WHERE id=?',(payment,collection))
                remaining=value; applied_count=0
                for rec in pending:
                    applied=rec['requested'] if isinstance(rec,dict) and 'requested' in rec else min(remaining,rec['balance']); new=rec['balance']-applied; status='Pagado' if new==0 else 'Parcialmente pagado'
                    db.execute('UPDATE receivables SET paid_amount=paid_amount+?,balance=?,status=? WHERE id=?',(applied,new,status,rec['id']))
                    db.execute('UPDATE sales SET debt=? WHERE id=?',(new,rec['sale_id']))
                    db.execute('INSERT INTO collection_allocations(collection_id,receivable_id,sale_id,amount,balance_after) VALUES(?,?,?,?,?)',(collection,rec['id'],rec['sale_id'],applied,new))
                    db.execute('INSERT INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,payment_id,created,kind,amount,balance_after,user_id,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(rec['id'],b,cid,rec['sale_id'],payment,now(),'Abono automático',-applied,new,u['id'],clean(d.get('reference')),f'{request}:{rec["id"]}'))
                    remaining-=applied; applied_count+=1
                    if not remaining: break
                require(remaining==0,'No fue posible aplicar el pago completo; no se guardó ningún cambio')
                balance=db.execute("SELECT COALESCE(SUM(balance),0) FROM receivables WHERE business_id=? AND customer_id=? AND balance>0 AND status!='Anulado'",(b,cid)).fetchone()[0]
                result.update(id=collection,receipt='collection',allocations=applied_count,amount=value,balance=balance)
            elif action=='correct_collection_method':
                self.admin(u); c=self.cash(db,b); collection=self.one(db,'SELECT * FROM collections WHERE id=? AND business_id=?',(int(d.get('collection_id') or 0),b)); require(collection,'Abono no encontrado')
                request=clean(d.get('request_id')) or secrets.token_urlsafe(18); existing=self.one(db,'SELECT id FROM payment_corrections WHERE request_id=?',(request,))
                if existing: return {'ok':True,'id':existing['id']}
                new_method=clean(d.get('new_method')); reason=clean(d.get('reason'),1000); require(new_method in METHODS and new_method!=collection['method'],'Seleccione un medio de pago diferente'); require(reason,'Escriba el motivo de la corrección')
                payment=self.one(db,"SELECT * FROM payments WHERE id=? AND business_id=? AND kind IN ('Abono','Corrección abono') AND method=? AND amount=?",(collection.get('payment_id') or 0,b,collection['method'],collection['amount']))
                if not payment: payment=self.one(db,"SELECT p.* FROM payments p WHERE p.business_id=? AND p.cash_id=? AND p.kind='Abono' AND p.method=? AND p.amount=? AND NOT EXISTS(SELECT 1 FROM collections linked WHERE linked.payment_id=p.id AND linked.id<>?) AND NOT EXISTS(SELECT 1 FROM payment_corrections used WHERE used.original_payment_id=p.id AND used.collection_id<>?) ORDER BY ABS(julianday(p.created)-julianday(?)),p.id DESC LIMIT 1",(b,collection['cash_id'],collection['method'],collection['amount'],collection['id'],collection['id'],collection['created']))
                require(payment,'No fue posible localizar el movimiento de pago original')
                created=now(); reference=f"Corrección RC-{collection['id']:06d}: {reason}"
                db.execute("INSERT INTO payments(business_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,'Corrección abono',?)",(b,c['id'],u['id'],created,collection['method'],-collection['amount'],reference))
                replacement_payment=db.execute("INSERT INTO payments(business_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,'Corrección abono',?)",(b,c['id'],u['id'],created,new_method,collection['amount'],reference)).lastrowid
                correction=db.execute('INSERT INTO payment_corrections(business_id,collection_id,original_payment_id,original_cash_id,adjustment_cash_id,user_id,created,amount,old_method,new_method,reason,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(b,collection['id'],payment['id'],collection['cash_id'],c['id'],u['id'],created,collection['amount'],collection['method'],new_method,reason,request)).lastrowid
                db.execute('UPDATE collections SET method=?,payment_id=? WHERE id=? AND business_id=?',(new_method,replacement_payment,collection['id'],b)); result.update(id=correction)
            elif action=='deposit_create':
                c=self.cash(db,b); request=clean(d.get('request_id')) or secrets.token_urlsafe(18); existing=self.one(db,'SELECT id FROM customer_deposits WHERE business_id=? AND request_id=?',(b,request))
                if existing: return {'ok':True,'id':existing['id'],'receipt':'deposit'}
                cid=int(d.get('customer_id') or 0); self.scoped(db,'customers',cid,b); value=money(d.get('amount')); method=clean(d.get('method')); description=clean(d.get('description'),1000); require(value>0,'Ingrese un valor mayor que cero'); require(method in METHODS,'Medio de pago inválido'); require(description,'Escriba la descripción del depósito')
                number=db.execute('SELECT COALESCE(MAX(number),0)+1 FROM customer_deposits WHERE business_id=?',(b,)).fetchone()[0]; created=now()
                deposit=db.execute('INSERT INTO customer_deposits(business_id,number,customer_id,cash_id,user_id,created,original_amount,returned_amount,balance,received_method,product_note,description,status,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,number,cid,c['id'],u['id'],created,value,0,value,method,clean(d.get('product_note'),500),description,'Pendiente',request)).lastrowid
                db.execute("INSERT INTO payments(business_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,'Depósito recibido',?)",(b,c['id'],u['id'],created,method,value,f'DEP-{number:06d}')); result.update(id=deposit,receipt='deposit')
            elif action=='deposit_return':
                self.admin(u); c=self.cash(db,b); request=clean(d.get('request_id')) or secrets.token_urlsafe(18); existing=self.one(db,'SELECT id FROM deposit_returns WHERE request_id=?',(request,))
                if existing: return {'ok':True,'id':existing['id'],'receipt':'deposit_return'}
                deposit=self.one(db,'SELECT * FROM customer_deposits WHERE id=? AND business_id=?',(int(d.get('deposit_id') or 0),b)); require(deposit,'Depósito no encontrado'); value=money(d.get('amount')); method=clean(d.get('method')); reason=clean(d.get('reason'),1000); require(0<value<=deposit['balance'],'La devolución supera el saldo disponible'); require(method in METHODS,'Medio de pago inválido'); require(reason,'Escriba el motivo de la devolución')
                if method=='Efectivo': require(self.expected(db,c)>=value,'No hay efectivo suficiente para la devolución')
                created=now(); returned=deposit['returned_amount']+value; balance=deposit['balance']-value; status='Devuelto' if balance==0 else 'Parcial'
                return_id=db.execute('INSERT INTO deposit_returns(business_id,deposit_id,cash_id,user_id,created,amount,method,reason,request_id) VALUES(?,?,?,?,?,?,?,?,?)',(b,deposit['id'],c['id'],u['id'],created,value,method,reason,request)).lastrowid
                changed=db.execute('UPDATE customer_deposits SET returned_amount=?,balance=?,status=? WHERE id=? AND business_id=? AND balance>=?',(returned,balance,status,deposit['id'],b,value)); require(changed.rowcount==1,'El depósito cambió; actualice e intente nuevamente')
                db.execute("INSERT INTO payments(business_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,'Depósito devuelto',?)",(b,c['id'],u['id'],created,method,-value,f'DEV-DEP-{deposit["number"]:06d}: {reason}')); result.update(id=return_id,receipt='deposit_return')
            elif action=='quote':
                require(b==2,'Las cotizaciones están disponibles en ferretería'); raw=d.get('lines') or []; lines=self.lines(db,b,raw,False) if raw else []
                for item in d.get('unregistered_lines') or []:
                    q=quantity(item.get('qty',1),'und'); price=money(item.get('price')); description=clean(item.get('description')) or 'OTROS'; require(q>0 and price>0,'Revise el producto no registrado de la cotización')
                    option_id=int(item.get('option_id') or 0) or None
                    if option_id: require(self.one(db,'SELECT id FROM unregistered_options WHERE id=? AND business_id=?',(option_id,b)),'Tipo de producto no registrado inválido')
                    note=clean(item.get('note'),500); lines.append({'product_id':None,'option_id':option_id,'note':note,'unregistered':True,'name':description,'description':note or 'Concepto sin control de inventario','sku':'NO-CATALOGADO','unit':'und','qty':q,'price':price,'price_basis':1,'total':q*price,'cost':0,'allocations':[]})
                require(lines,'Agregue productos a la cotización'); cid=d.get('customer_id') or None
                if cid: self.scoped(db,'customers',cid,b)
                valid=iso(d.get('valid_until')); require(valid>=today(),'La vigencia no puede estar en el pasado')
                quote_id=int(d.get('quote_id') or 0); total=sum(l['total'] for l in lines); serialized=json.dumps(lines); note=clean(d.get('note'),1000)
                if quote_id:
                    quote=self.scoped(db,'quotes',quote_id,b); require(not quote['converted_sale'],'No se puede editar una cotización convertida en venta')
                    require(not self.one(db,'SELECT id FROM sales WHERE business_id=? AND quote_id=?',(b,quote_id)),'No se puede editar una cotización relacionada con una venta')
                    db.execute('UPDATE quotes SET customer_id=?,valid_until=?,lines=?,total=?,note=? WHERE id=? AND business_id=?',(cid,valid,serialized,total,note,quote_id,b)); result.update(id=quote_id,updated=True)
                else: result['id']=db.execute('INSERT INTO quotes(business_id,customer_id,user_id,created,valid_until,lines,total,note) VALUES(?,?,?,?,?,?,?,?)',(b,cid,u['id'],now(),valid,serialized,total,note)).lastrowid
                result['receipt']='quote'
            elif action=='delete_quote':
                require(b==2,'Las cotizaciones están disponibles únicamente en ferretería'); quote=self.scoped(db,'quotes',int(d.get('quote_id') or 0),b); reason=clean(d.get('reason'),500)
                require(reason,'Escriba el motivo de eliminación'); require(not quote['converted_sale'],'No se puede eliminar una cotización convertida en venta')
                require(not self.one(db,'SELECT id FROM sales WHERE business_id=? AND quote_id=?',(b,quote['id'])),'No se puede eliminar una cotización relacionada con una venta')
                db.execute("DELETE FROM document_emails WHERE business_id=? AND kind='quote' AND document_id=?",(b,quote['id']))
                db.execute('DELETE FROM quotes WHERE id=? AND business_id=?',(quote['id'],b)); result.update(id=quote['id'],deleted=True,reason=reason)
            elif action in ('card_fee_settings','card_fee_settle'):
                result['id']=card_fees.command(self,db,u,b,action,d)
            elif action=='hardware_deliver':
                result['id']=hardware.confirm(self,db,u,b,d)
            elif action=='sale':
                request=clean(d.get('request_id')); require(len(request)>=16,'Identificador de venta inválido')
                old=self.one(db,'SELECT id,number,created FROM sales WHERE business_id=? AND request_id=?',(b,request))
                if old:
                    initial=self.one(db,'SELECT id FROM hardware_deliveries WHERE sale_id=? AND number=1',(old['id'],)) if b==2 else None
                    return {**old,'receipt':'sale','ok':True,**({'delivery_id':initial['id']} if initial else {})}
                c=self.cash(db,b); raw_lines=d.get('lines') or []; extras=d.get('unregistered_lines') or []; dairy_raw=d.get('dairy_lines') or []
                quote_id=d.get('quote_id') or None
                quote=None
                require(not d.get('delivery_mode') or (b==2 and quote_id),'Despacho disponible para cotizaciones de ferretería')
                if quote_id:
                    require(b==2 and not d.get('offline') and not dairy_raw,'La cotización de ferretería requiere conexión')
                    quote=self.scoped(db,'quotes',quote_id,b); require(not quote['converted_sale'],'La cotización ya fue convertida'); require(quote['valid_until']>=today(),'La cotización está vencida; genere una nueva')
                require(quote or raw_lines or extras or dairy_raw,'Agregue productos a la venta'); lines=self.lines(db,b,raw_lines,True,clean(d.get('reservation_override_reason'),1000)) if raw_lines and not quote else []
                dairy=[]
                if dairy_raw:
                    require(b==1 and not db.execute("SELECT 1 FROM dairy_closures WHERE day=? AND status='closed'",(today(),)).fetchone(),'El recaudo de lácteos de hoy ya está cerrado')
                    reservation_ids=set()
                    for item in dairy_raw:
                        product=self.one(db,'SELECT * FROM dairy_products WHERE id=? AND active=1',(int(item['product_id']),)); q=round(float(item['qty'])*1000)
                        require(product and product['price']>0 and q>0,'Revise el lácteo, su precio y cantidad')
                        reservation_id=int(item.get('reservation_id') or 0) or None
                        if reservation_id:
                            require(reservation_id not in reservation_ids,'La misma reserva no puede cobrarse dos veces')
                            reservation=self.one(db,"SELECT * FROM dairy_reservations WHERE id=? AND status='Pendiente'",(reservation_id,))
                            require(reservation and reservation['product_id']==product['id'] and reservation['qty']*1000==q,'La reserva cambió o ya no está pendiente; actualice el punto de venta')
                            reservation_ids.add(reservation_id)
                        dairy.append({**product,'qty':q,'total':round(q*product['price']/1000),'reservation_id':reservation_id})
                require(isinstance(extras,list) and len(extras)<=50,'Productos no registrados inválidos'); clean_extras=[]
                for item in ([] if quote else extras):
                    description=clean(item.get('description')); q=quantity(item.get('qty',1),'und'); price=money(item.get('price')); discount=money(item.get('discount',0))
                    require(description and q>0 and price>0 and discount<=price*q,'Revise el producto no registrado')
                    option_id=int(item.get('option_id') or 0) or None
                    if option_id: require(self.one(db,'SELECT id FROM unregistered_options WHERE id=? AND business_id=?',(option_id,b)),'Tipo de producto no registrado inválido')
                    clean_extras.append({'option_id':option_id,'description':description,'note':clean(item.get('note'),500),'qty':q,'unit':'und','price':price,'discount':discount,'total':price*q-discount})
                if quote:
                    lines,clean_extras=hardware.quote_dispatch(d,quote)
                    require(sum(l['total'] for l in lines+clean_extras)==quote['total'],'El total de la cotización cambió')
                total=sum(l['total'] for l in lines)+sum(x['total'] for x in clean_extras); third_party_total=sum(l['total'] for l in lines if l.get('third_party')); own_total=total-third_party_total; dairy_total=sum(x['total'] for x in dairy); grand_total=total+dairy_total; cost=sum(l['cost'] for l in lines if not l.get('third_party'))
                cid=d.get('customer_id') or None; customer=self.scoped(db,'customers',cid,b) if cid else None
                payments=d.get('payments',[]); require(isinstance(payments,list) and len(payments)<=20,'Medios de pago inválidos')
                parts=[]
                for p in payments:
                    require(p['method'] in METHODS or p['method']=='Saldo a favor','Medio de pago inválido'); val=money(p['amount'])
                    if val: parts.append((p['method'],val,clean(p.get('reference'))))
                deposit_value=sum(p[1] for p in parts if p[0]=='Saldo a favor')
                if deposit_value:
                    require(customer,'Seleccione el cliente dueño del saldo a favor')
                    available=db.execute("SELECT COALESCE(SUM(balance),0) FROM customer_deposits WHERE business_id=? AND customer_id=? AND balance>0",(b,cid)).fetchone()[0]
                    require(deposit_value<=available,'El valor supera el saldo a favor disponible del cliente')
                paid=sum(p[1] for p in parts); require(paid>=dairy_total+third_party_total,'Los servicios de terceros deben quedar pagados completamente'); debt=max(0,own_total-max(0,paid-dairy_total-third_party_total)); change=max(0,paid-grand_total); cash=sum(p[1] for p in parts if p[0]=='Efectivo')
                require(change<=cash,'El excedente solo puede devolverse del efectivo recibido')
                if debt:
                    require(d.get('allow_credit') and customer,'Seleccione un cliente y autorice el saldo fiado')
                    current=db.execute("SELECT COALESCE(SUM(debt),0) FROM sales WHERE customer_id=? AND status='active'",(cid,)).fetchone()[0]
                    require(not customer['credit_limit'] or current+debt<=customer['credit_limit'],'El saldo excede el cupo de crédito del cliente')
                    due=iso(d.get('due')); require(due>=today(),'La fecha de pago no puede estar en el pasado')
                else: due=None
                number=db.execute('SELECT COALESCE(MAX(number),0)+1 FROM sales WHERE business_id=?',(b,)).fetchone()[0]; sale_time=now()
                sid=db.execute('INSERT INTO sales(business_id,number,user_id,cash_id,customer_id,created,total,third_party_total,dairy_total,cost,debt,original_debt,due,request_id,quote_id,cash_received,change_given) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,number,u['id'],c['id'],cid,sale_time,total,third_party_total,dairy_total,cost,debt,debt,due,request,quote_id,cash,change)).lastrowid
                if debt:
                    rid=db.execute("INSERT INTO receivables(business_id,customer_id,sale_id,created,original_amount,balance,status) VALUES(?,?,?,?,?,?,?)",(b,cid,sid,now(),debt,debt,'Pendiente')).lastrowid
                    db.execute("INSERT INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,created,kind,amount,balance_after,user_id,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",(rid,b,cid,sid,now(),'Venta fiada',debt,debt,u['id'],'Cuenta por cobrar creada',request+':credito'))
                for l in lines:
                    l['id']=db.execute('INSERT INTO sale_lines(sale_id,product_id,name,sku,unit,qty,price,total,cost,allocations,price_basis,third_party,third_party_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',(sid,l['product_id'],l['name'],l['sku'],l['unit'],l['qty'],l['price'],l['total'],l['cost'],json.dumps(l['allocations']),l['price_basis'],int(bool(l.get('third_party'))),clean(l.get('third_party_name')))).lastrowid
                    if l.get('reservation_used',0)>0:
                        db.execute('INSERT INTO inventory_reservation_uses(business_id,sale_id,sale_line_id,product_id,qty,reason,user_id,created,request_id) VALUES(?,?,?,?,?,?,?,?,?)',(b,sid,l['id'],l['product_id'],l['reservation_used'],clean(d.get('reservation_override_reason'),1000),u['id'],sale_time,f'{request}:reservation:{l["product_id"]}'))
                    if b==2 and l.get('third_party'):
                        db.execute("INSERT INTO transport_services(business_id,sale_id,sale_line_id,service_date,customer_name,provider_name,amount,status,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'Pendiente de pago',?,?,?)",(2,sid,l['id'],sale_time,customer['name'] if customer else 'Consumidor final',clean(l.get('third_party_name')),l['total'],u['id'],sale_time,sale_time))
                    for a in l['allocations']:
                        db.execute('UPDATE lots SET qty=qty-? WHERE id=?',(a['qty'],a['lot_id']))
                        lot=self.one(db,'SELECT cost,cost_basis FROM lots WHERE id=?',(a['lot_id'],)); balance=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(l['product_id'],)).fetchone()[0]
                        note=f'Uso autorizado de reserva: {clean(d.get("reservation_override_reason"),1000)}' if l.get('reservation_used',0)>0 else ''
                        db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,l['product_id'],a['lot_id'],u['id'],now(),-a['qty'],'Venta',f'VTA-{number:06d}',lot['cost'],lot['cost_basis'],balance+a['qty'],balance,note,f'{request}:stock:{l["product_id"]}:{a["lot_id"]}'))
                for x in clean_extras:
                    db.execute('INSERT INTO unregistered_sale_lines(sale_id,option_id,description,note,qty,unit,price,discount,total) VALUES(?,?,?,?,?,?,?,?,?)',(sid,x['option_id'],x['description'],x['note'],x['qty'],x['unit'],x['price'],x['discount'],x['total']))
                remaining_deposit=deposit_value
                if remaining_deposit:
                    for deposit in self.rows(db,"SELECT * FROM customer_deposits WHERE business_id=? AND customer_id=? AND balance>0 ORDER BY created,id",(b,cid)):
                        applied=min(remaining_deposit,deposit['balance']); balance=deposit['balance']-applied; status='Aplicado' if balance==0 else 'Parcial'
                        db.execute('UPDATE customer_deposits SET balance=?,status=? WHERE id=? AND business_id=?',(balance,status,deposit['id'],b))
                        db.execute('INSERT INTO deposit_applications(business_id,deposit_id,sale_id,user_id,created,amount,request_id) VALUES(?,?,?,?,?,?,?)',(b,deposit['id'],sid,u['id'],sale_time,applied,f'{request}:deposit:{deposit["id"]}'))
                        remaining_deposit-=applied
                        if not remaining_deposit: break
                    require(remaining_deposit==0,'No fue posible aplicar el saldo a favor completo')
                for x in dairy: db.execute('INSERT INTO dairy_sale_lines(sale_id,product_id,qty,price,total,created,user_id) VALUES(?,?,?,?,?,?,?)',(sid,x['id'],x['qty'],x['price'],x['total'],sale_time,u['id']))
                for x in dairy:
                    if x.get('reservation_id'): db.execute("UPDATE dairy_reservations SET status='Vendida',sale_id=?,updated=? WHERE id=? AND status='Pendiente'",(sid,sale_time,x['reservation_id']))
                pending_change=change; dairy_remaining=dairy_total; third_party_remaining=third_party_total
                for method,val,ref in parts:
                    if method=='Efectivo': back=min(val,pending_change); val-=back; pending_change-=back
                    dairy_part=min(val,dairy_remaining)
                    if dairy_part: db.execute('INSERT INTO dairy_payments(sale_id,method,amount,created) VALUES(?,?,?,?)',(sid,method,dairy_part,sale_time)); dairy_remaining-=dairy_part; val-=dairy_part
                    third_party_part=min(val,third_party_remaining)
                    if third_party_part:
                        db.execute('INSERT INTO third_party_collections(business_id,sale_id,cash_id,method,amount,created) VALUES(?,?,?,?,?,?)',(b,sid,c['id'],method,third_party_part,sale_time)); third_party_remaining-=third_party_part
                    if val: db.execute('INSERT INTO payments(business_id,sale_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,?,?,?)',(b,sid,c['id'],u['id'],sale_time,method,val,'Venta',ref))
                require(third_party_remaining==0,'No fue posible registrar el recaudo del servicio de terceros')
                card_fees.record(self,db,u,b,sid,c['id'],sale_time,grand_total,parts,d)
                if quote:
                    db.execute('UPDATE quotes SET converted_sale=? WHERE id=?',(sid,quote_id))
                    sale=dict(id=sid,number=number,quote_id=quote_id,customer_id=cid,total=total,debt=debt,reservation_override_reason=clean(d.get('reservation_override_reason'),1000))
                    result['delivery_id']=hardware.record(self,db,u,sale,lines,clean_extras,1,'initial:'+request)
                result.update(id=sid,number=number,created=sale_time,receipt='sale',change=change)
            elif action=='third_party_payment':
                self.admin(u); require(b!=2,'Use el módulo Servicios de transporte para pagar los servicios de la ferretería'); c=self.cash(db,b); request=clean(d.get('request_id')) or secrets.token_urlsafe(18)
                existing=self.one(db,'SELECT id FROM third_party_payments WHERE business_id=? AND request_id=?',(b,request))
                if existing: return {'ok':True,'id':existing['id']}
                sale=self.scoped(db,'sales',int(d.get('sale_id') or 0),b); require(sale['status']=='active' and sale.get('third_party_total',0)>0,'La venta no tiene un servicio de terceros pendiente')
                beneficiary=clean(d.get('beneficiary')); value=money(d.get('amount')); method=clean(d.get('method')); note=clean(d.get('note'),1000)
                require(beneficiary and value>0,'Indique beneficiario y valor entregado'); require(method in METHODS,'Medio de pago inválido')
                returned=db.execute('SELECT COALESCE(SUM(rl.total),0) FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=? AND sl.third_party=1',(sale['id'],)).fetchone()[0]
                paid=db.execute("SELECT COALESCE(SUM(amount),0) FROM third_party_payments WHERE sale_id=? AND status='confirmed'",(sale['id'],)).fetchone()[0]
                pending=max(0,sale['third_party_total']-returned-paid); require(value<=pending,'El pago supera el saldo pendiente por entregar al tercero')
                created=now(); result['id']=db.execute('INSERT INTO third_party_payments(business_id,sale_id,cash_id,beneficiary,amount,method,created,user_id,note,request_id,status) VALUES(?,?,?,?,?,?,?,?,?,?,?)',(b,sale['id'],c['id'],beneficiary,value,method,created,u['id'],note,request,'confirmed')).lastrowid
                if method=='Efectivo':
                    require(self.expected(db,c)>=value,'No hay efectivo suficiente para entregar este dinero')
                    db.execute('INSERT INTO cash_moves(business_id,cash_id,user_id,created,amount,reason,kind,request_id) VALUES(?,?,?,?,?,?,?,?)',(b,c['id'],u['id'],created,-value,f'Pago a {beneficiary}. Venta #{sale["number"]:06d}'+(f' · {note}' if note else ''),'Pago a tercero',request+':cash'))
                result['pending']=pending-value
            elif action=='repay':
                c=self.cash(db,b); sale=self.scoped(db,'sales',d['sale_id'],b); val=money(d['amount']); method=d['method']
                request=clean(d.get('request_id')) or secrets.token_urlsafe(18)
                existing=self.one(db,'SELECT payment_id FROM receivable_moves WHERE request_id=?',(request,))
                if existing: return {'ok':True,'id':existing['payment_id'],'receipt':'payment'}
                require(sale['status']=='active' and 0<val<=sale['debt'],'El abono debe ser positivo y no superar el saldo'); require(method in METHODS,'Medio inválido')
                self.ensure_receivables(db,b,sale_id=sale['id'])
                receivable=self.one(db,'SELECT * FROM receivables WHERE sale_id=?',(sale['id'],)); require(receivable,'No fue posible recuperar la cuenta por cobrar')
                result['id']=db.execute('INSERT INTO payments(business_id,sale_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,?,?,?)',(b,sale['id'],c['id'],u['id'],now(),method,val,'Abono',clean(d.get('reference')))).lastrowid
                db.execute('UPDATE sales SET debt=debt-? WHERE id=?',(val,sale['id']))
                balance=receivable['balance']-val
                status='Pagado' if balance==0 else 'Parcialmente pagado'
                db.execute('UPDATE receivables SET paid_amount=paid_amount+?,balance=?,status=? WHERE id=?',(val,balance,status,receivable['id']))
                db.execute('INSERT INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,payment_id,created,kind,amount,balance_after,user_id,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(receivable['id'],b,receivable['customer_id'],sale['id'],result['id'],now(),'Abono',-val,balance,u['id'],clean(d.get('reference')),request))
                result['receipt']='payment'
            elif action=='void_sale':
                self.admin(u); s=self.scoped(db,'sales',d['sale_id'],b); c=self.cash(db,b)
                require(s['status']=='active' and s['cash_id']==c['id'],'Solo se puede anular una venta activa de la caja actual')
                require(not db.execute("SELECT 1 FROM payments WHERE sale_id=? AND kind='Abono'",(s['id'],)).fetchone(),'La venta tiene abonos; requiere conciliación antes de anular')
                require(clean(d.get('reason')),'Escriba el motivo de anulación')
                if b==2: hardware.validate_void(self,db,s,d)
                require(not self.one(db,'SELECT id FROM sales_returns WHERE sale_id=?',(s['id'],)),
                        'La venta tiene devoluciones; requiere conciliación antes de anular')
                require(not self.one(db,"SELECT id FROM third_party_payments WHERE sale_id=? AND status='confirmed'",(s['id'],)),
                        'Ya se entregó dinero al tercero; concilie ese pago antes de anular')
                require(not self.one(db,'SELECT 1 FROM transport_services t WHERE t.sale_id=? AND (EXISTS(SELECT 1 FROM transport_service_payments p WHERE p.service_id=t.id) OR EXISTS(SELECT 1 FROM transport_historical_payments hp WHERE hp.service_id=t.id))',(s['id'],)),
                        'Ya se registró el pago de un servicio de transporte; concilie ese pago antes de anular')
                cash_return=db.execute("SELECT COALESCE(SUM(amount),0) FROM payments WHERE sale_id=? AND method='Efectivo'",(s['id'],)).fetchone()[0]
                require(self.expected(db,c)>=cash_return,'Efectivo insuficiente para la devolución')
                for l in self.rows(db,'SELECT * FROM sale_lines WHERE sale_id=?',(s['id'],)):
                    for a in json.loads(l['allocations']):
                        db.execute('UPDATE lots SET qty=qty+? WHERE id=?',(a['qty'],a['lot_id']))
                        lot=self.one(db,'SELECT cost,cost_basis FROM lots WHERE id=?',(a['lot_id'],)); balance=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(l['product_id'],)).fetchone()[0]
                        db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,l['product_id'],a['lot_id'],u['id'],now(),a['qty'],'Anulación de venta',f'VTA-{s["number"]:06d}',lot['cost'],lot['cost_basis'],balance-a['qty'],balance,clean(d['reason']),f'void-sale:{s["id"]}:stock:{l["product_id"]}:{a["lot_id"]}'))
                for p in self.rows(db,'SELECT * FROM payments WHERE sale_id=?',(s['id'],)):
                    db.execute('INSERT INTO payments(business_id,sale_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,?,?,?)',(b,s['id'],c['id'],u['id'],now(),p['method'],-p['amount'],'Anulación',clean(d['reason'])))
                for application in self.rows(db,'SELECT * FROM deposit_applications WHERE sale_id=? AND business_id=?',(s['id'],b)):
                    deposit=self.one(db,'SELECT * FROM customer_deposits WHERE id=? AND business_id=?',(application['deposit_id'],b)); require(deposit,'Depósito aplicado no encontrado')
                    restored=deposit['balance']+application['amount']; require(restored<=deposit['original_amount']-deposit['returned_amount'],'El saldo del depósito no se puede restaurar automáticamente')
                    db.execute('UPDATE customer_deposits SET balance=?,status=? WHERE id=? AND business_id=?',(restored,'Pendiente' if deposit['returned_amount']==0 else 'Parcial',deposit['id'],b))
                db.execute("UPDATE sales SET status='void',debt=0,void_reason=? WHERE id=?",(clean(d['reason']),s['id'])); db.execute("UPDATE dairy_sale_lines SET status='void' WHERE sale_id=?",(s['id'],)); db.execute("UPDATE transport_services SET status='Cancelado',updated_at=? WHERE sale_id=? AND status='Pendiente de pago'",(now(),s['id']))
                receivable=self.one(db,'SELECT * FROM receivables WHERE sale_id=?',(s['id'],))
                if receivable:
                    db.execute("UPDATE receivables SET balance=0,status='Anulado' WHERE id=?",(receivable['id'],))
                    db.execute('INSERT INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,created,kind,amount,balance_after,user_id,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',(receivable['id'],b,receivable['customer_id'],s['id'],now(),'Anulación',-receivable['balance'],0,u['id'],clean(d['reason']),f'anulacion-{s["id"]}'))
            elif action=='void_purchase':
                self.admin(u); purchase=self.one(db,"SELECT * FROM purchases WHERE id=? AND business_id=?",(d['purchase_id'],b)); require(purchase and purchase['status']=='Activa','Compra no disponible para anular'); reason=clean(d.get('reason')); require(reason,'Escriba el motivo')
                pls=self.rows(db,'SELECT pl.*,l.qty lot_qty FROM purchase_lines pl JOIN lots l ON l.id=pl.lot_id WHERE pl.purchase_id=?',(purchase['id'],))
                for line in pls: require(line['lot_qty']>=line['qty']-line['returned_qty'],'No se puede anular: existen ventas o movimientos posteriores. Registre una devolución parcial.')
                for line in pls:
                    remaining=line['qty']-line['returned_qty']; p=self.scoped(db,'products',line['product_id'],b); db.execute('UPDATE lots SET qty=qty-?,status=? WHERE id=?',(remaining,'Anulada',line['lot_id'])); balance=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(p['id'],)).fetchone()[0]
                    db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],line['lot_id'],u['id'],now(),-remaining,'Anulación de compra',f'COMP-{purchase["number"]:06d}',line['cost'],line['cost_basis'],balance+remaining,balance,reason,f'void-purchase:{purchase["id"]}:stock:{line["lot_id"]}')); self.update_average(db,p)
                db.execute("UPDATE purchases SET status='Anulada',note=note || ? WHERE id=?",('\nAnulación: '+reason,purchase['id']))
            elif action in ('purchase_return','manual_purchase_return'):
                self.admin(u); manual=action=='manual_purchase_return'; reason=clean(d.get('reason')); require(reason,'Escriba el motivo de la devolución'); request=clean(d.get('request_id')) or secrets.token_urlsafe(18)
                existing=self.one(db,'SELECT id FROM purchase_returns WHERE business_id=? AND request_id=?',(b,request))
                if existing: return {'ok':True,'id':existing['id']}
                if manual:
                    lot=self.scoped(db,'lots',d['lot_id'],b); p=self.scoped(db,'products',lot['product_id'],b); q=quantity(d['qty'],p['unit']); require(0<q<=lot['qty'],'Cantidad superior al inventario disponible'); cost=money(d.get('cost') or lot['cost']); basis=lot['cost_basis']; purchase=None; purchase_line=None; supplier=clean(d.get('supplier')) or lot['supplier']
                else:
                    purchase_line=self.one(db,'SELECT pl.*,p.business_id,p.unit,pu.supplier,pu.status purchase_status FROM purchase_lines pl JOIN products p ON p.id=pl.product_id JOIN purchases pu ON pu.id=pl.purchase_id WHERE pl.id=? AND p.business_id=?',(d['purchase_line_id'],b)); require(purchase_line and purchase_line['purchase_status']!='Anulada','Línea de compra no disponible'); lot=self.scoped(db,'lots',purchase_line['lot_id'],b); p=self.scoped(db,'products',purchase_line['product_id'],b); q=quantity(d['qty'],p['unit']); require(0<q<=purchase_line['qty']-purchase_line['returned_qty'] and q<=lot['qty'],'Cantidad superior a la comprada o disponible'); cost=purchase_line['cost']; basis=purchase_line['cost_basis']; purchase=purchase_line['purchase_id']; supplier=purchase_line['supplier']
                total=amount(q,cost,p['unit'],basis); number=db.execute('SELECT COALESCE(MAX(number),0)+1 FROM purchase_returns WHERE business_id=?',(b,)).fetchone()[0]
                rid=db.execute('INSERT INTO purchase_returns(business_id,number,purchase_id,supplier,created,user_id,reason,note,total,manual,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',(b,number,purchase,supplier,now(),u['id'],reason,clean(d.get('note'),1000),total,int(manual),request)).lastrowid
                db.execute('INSERT INTO purchase_return_lines(return_id,purchase_line_id,product_id,lot_id,qty,cost,cost_basis,total) VALUES(?,?,?,?,?,?,?,?)',(rid,purchase_line['id'] if purchase_line else None,p['id'],lot['id'],q,cost,basis,total)); db.execute('UPDATE lots SET qty=qty-? WHERE id=?',(q,lot['id']))
                if purchase_line:
                    db.execute('UPDATE purchase_lines SET returned_qty=returned_qty+? WHERE id=?',(q,purchase_line['id'])); pending=db.execute('SELECT SUM(qty-returned_qty) FROM purchase_lines WHERE purchase_id=?',(purchase,)).fetchone()[0]; db.execute('UPDATE purchases SET status=? WHERE id=?',('Devuelta' if pending==0 else 'Parcialmente devuelta',purchase))
                balance=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(p['id'],)).fetchone()[0]; db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,p['id'],lot['id'],u['id'],now(),-q,'Devolución de compra',f'DCP-{number:06d}',cost,basis,balance+q,balance,reason,request+':stock')); self.update_average(db,p); result['id']=rid
            elif action=='sale_return':
                self.admin(u); c=self.cash(db,b); request=clean(d.get('request_id')) or secrets.token_urlsafe(18)
                existing=self.one(db,'SELECT id FROM sales_returns WHERE business_id=? AND request_id=?',(b,request))
                if existing: return {'ok':True,'id':existing['id'],'receipt':'sale_return'}
                requested=d.get('lines') if isinstance(d.get('lines'),list) else [{'sale_line_id':d.get('sale_line_id'),'qty':d.get('qty'),'restock':d.get('restock')}]
                require(requested and len(requested)<=100,'Seleccione al menos un producto para devolver')
                prepared=[]; seen=set(); sale_id=None; sale=None; third_total=0
                for item in requested:
                    line_id=int(item.get('sale_line_id') or 0); require(line_id and line_id not in seen,'Hay productos repetidos en la nota de devolución'); seen.add(line_id)
                    line=self.one(db,'SELECT l.*,s.business_id,s.number sale_number,s.customer_id,s.cash_id,s.debt,s.third_party_total,s.status sale_status,p.track_inventory FROM sale_lines l JOIN sales s ON s.id=l.sale_id JOIN products p ON p.id=l.product_id WHERE l.id=? AND s.business_id=?',(line_id,b))
                    require(line and line['sale_status']=='active','Línea de venta no disponible')
                    sale_id=sale_id or line['sale_id']; require(line['sale_id']==sale_id,'Todos los productos deben pertenecer a la misma factura')
                    if d.get('sale_id'): require(int(d['sale_id'])==sale_id,'La factura de la devolución no coincide')
                    q=quantity(item.get('qty'),line['unit']); returned=db.execute('SELECT COALESCE(SUM(qty),0) FROM sales_return_lines WHERE sale_line_id=?',(line['id'],)).fetchone()[0]
                    require(0<q<=line['qty']-returned,'La devolución supera la cantidad vendida')
                    delivery=self.one(db,'SELECT delivered,pending FROM hardware_delivery_quantities WHERE id=?',(line['id'],)) if b==2 else None
                    pending_release=min(q,delivery['pending'] if delivery else 0); physical_qty=q-pending_release
                    released_before=db.execute('SELECT COALESCE(SUM(qty),0) FROM inventory_reservation_releases WHERE sale_line_id=?',(line['id'],)).fetchone()[0] if b==2 else 0
                    physical_returned=max(0,returned-released_before)
                    total=amount(q,line['price'],line['unit'],line['price_basis'])
                    if b==2 and delivery: cost=int((Decimal(physical_qty)*line['cost']/(delivery['delivered'] or 1)).quantize(Decimal('1'),rounding=ROUND_HALF_UP)) if physical_qty else 0
                    else: cost=int((Decimal(q)*line['cost']/line['qty']).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
                    # En Ferretería, todo artículo inventariable devuelto regresa obligatoriamente a su lote original.
                    restock=int(bool(line['track_inventory'] and physical_qty and (b==2 or item.get('restock'))))
                    prepared.append({'line':line,'qty':q,'returned':returned,'total':total,'cost':cost,'restock':restock,'pending_release':pending_release,'physical_qty':physical_qty,'physical_returned':physical_returned})
                    if line.get('third_party'): third_total+=total
                    sale=sale or line
                method=d.get('method'); require(method in METHODS,'Medio de devolución inválido'); reason=clean(d.get('reason')); require(reason,'Escriba el motivo')
                if third_total:
                    prior_returned=db.execute('SELECT COALESCE(SUM(rl.total),0) FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=? AND sl.third_party=1',(sale_id,)).fetchone()[0]
                    paid_to_third=db.execute("SELECT COALESCE((SELECT SUM(amount) FROM third_party_payments WHERE sale_id=? AND status='confirmed'),0)+COALESCE((SELECT SUM(tsp.amount) FROM transport_service_payments tsp JOIN transport_services ts ON ts.id=tsp.service_id WHERE ts.sale_id=?),0)+COALESCE((SELECT SUM(thp.amount) FROM transport_historical_payments thp JOIN transport_services ts ON ts.id=thp.service_id WHERE ts.sale_id=?),0)",(sale_id,sale_id,sale_id)).fetchone()[0]
                    require(sale['third_party_total']-prior_returned-third_total>=paid_to_third,'Ya se entregó dinero al tercero; concilie ese pago antes de devolver el servicio')
                total=sum(item['total'] for item in prepared); own_total=sum(item['total'] for item in prepared if not item['line'].get('third_party'))
                debt_reduction=min(own_total,sale['debt']); refund=total-debt_reduction
                if method=='Efectivo': require(self.expected(db,c)>=refund,'No hay efectivo suficiente para realizar la devolución')
                number=db.execute('SELECT COALESCE(MAX(number),0)+1 FROM sales_returns WHERE business_id=?',(b,)).fetchone()[0]; created=now(); reference=f'DVT-{number:06d}'
                rid=db.execute('INSERT INTO sales_returns(business_id,number,sale_id,customer_id,cash_id,created,user_id,reason,note,refund_method,total,debt_reduction,stock_return,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,number,sale_id,sale['customer_id'],c['id'],created,u['id'],reason,clean(d.get('note'),1000),method,total,debt_reduction,int(any(item['restock'] for item in prepared)),request)).lastrowid
                for item in prepared:
                    line=item['line']; return_line=db.execute('INSERT INTO sales_return_lines(return_id,sale_line_id,product_id,qty,price,price_basis,total,cost,restock) VALUES(?,?,?,?,?,?,?,?,?)',(rid,line['id'],line['product_id'],item['qty'],line['price'],line['price_basis'],item['total'],item['cost'],item['restock'])).lastrowid
                    if item['pending_release']: db.execute('INSERT INTO inventory_reservation_releases(return_line_id,sale_line_id,qty) VALUES(?,?,?)',(return_line,line['id'],item['pending_release']))
                    if line.get('third_party'):
                        remaining=max(0,round(line['total']-(item['returned']+item['qty'])*line['total']/line['qty']))
                        db.execute("UPDATE transport_services SET amount=?,status=CASE WHEN ?=0 THEN 'Cancelado' ELSE status END,updated_at=? WHERE sale_line_id=? AND status='Pendiente de pago'",(remaining,remaining,created,line['id']))
                if debt_reduction:
                    db.execute('UPDATE sales SET debt=debt-? WHERE id=?',(debt_reduction,sale_id)); rec=self.one(db,'SELECT * FROM receivables WHERE sale_id=?',(sale_id,)); require(rec and rec['balance']>=debt_reduction,'Cuenta por cobrar no disponible'); new=rec['balance']-debt_reduction; db.execute('UPDATE receivables SET returned_amount=returned_amount+?,balance=?,status=? WHERE id=?',(debt_reduction,new,'Pagado' if new==0 else 'Parcialmente pagado',rec['id'])); db.execute('INSERT INTO receivable_moves(receivable_id,business_id,customer_id,sale_id,created,kind,amount,balance_after,user_id,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',(rec['id'],b,rec['customer_id'],sale_id,created,'Devolución',-debt_reduction,new,u['id'],reason,request+':cartera'))
                if refund:
                    db.execute('INSERT INTO payments(business_id,sale_id,cash_id,user_id,created,method,amount,kind,reference) VALUES(?,?,?,?,?,?,?,?,?)',(b,sale_id,c['id'],u['id'],created,method,-refund,'Devolución',reference))
                    if method=='Nequi':
                        register_nequi_return(db,b,rid,number,sale['sale_number'],created,u['id'],refund)
                for item in prepared:
                    if not item['restock']: continue
                    line=item['line']; remaining,skip=item['physical_qty'],item['physical_returned']
                    for a in json.loads(line['allocations']):
                        ignored=min(skip,a['qty']); skip-=ignored; take=min(remaining,a['qty']-ignored)
                        if take:
                            db.execute('UPDATE lots SET qty=qty+? WHERE id=?',(take,a['lot_id'])); lot=self.one(db,'SELECT cost,cost_basis FROM lots WHERE id=?',(a['lot_id'],)); require(lot,'Lote original no disponible'); balance=db.execute('SELECT COALESCE(SUM(qty),0) FROM lots WHERE product_id=?',(line['product_id'],)).fetchone()[0]; db.execute('INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(b,line['product_id'],a['lot_id'],u['id'],created,take,'Devolución de venta',reference,lot['cost'],lot['cost_basis'],balance-take,balance,reason,f'{request}:stock:{line["id"]}:{a["lot_id"]}')); remaining-=take
                        if not remaining: break
                    require(not remaining,'No hay suficientes unidades registradas en los lotes originales')
                result.update({'id':rid,'receipt':'sale_return','total':total,'refund':refund})
            elif action=='settings':
                self.admin(u); require(clean(d.get('name')),'Indique nombre del negocio'); require(int(d.get('receipt_width',80)) in (58,80),'Ancho inválido')
                email=clean(d.get('email')); require(not email or re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+',email),'Correo inválido')
                db.execute('UPDATE businesses SET name=?,nit=?,address=?,phone=?,email=?,receipt_width=? WHERE id=?',(clean(d['name']),clean(d.get('nit')),clean(d.get('address')),clean(d.get('phone')),email,int(d.get('receipt_width',80)),b))
            elif action=='user':
                self.admin(u); role=d.get('role'); businesses=d.get('businesses',[1,2]); require(role in ('admin','cashier') and businesses and all(x in (1,2) for x in businesses),'Permisos inválidos')
                require(clean(d.get('username')) and clean(d.get('name')),'Complete usuario y nombre'); user_id=int(d.get('id') or 0)
                if user_id:
                    target=self.one(db,'SELECT * FROM users WHERE id=?',(user_id,)); require(target,'Usuario no encontrado')
                    require(user_id!=u['id'] or bool(d.get('active',True)),'No puede desactivar su propia cuenta')
                    db.execute('UPDATE users SET username=?,name=?,role=?,businesses=?,active=? WHERE id=?',(clean(d['username']).lower(),clean(d['name']),role,json.dumps(businesses),int(bool(d.get('active',True))),user_id))
                    if d.get('password'): db.execute('UPDATE users SET password=? WHERE id=?',(password_hash(str(d['password'])),user_id))
                    db.execute('DELETE FROM finance_permissions WHERE user_id=?',(user_id,))
                    if not d.get('active',True): db.execute('DELETE FROM sessions WHERE user_id=?',(user_id,))
                else:
                    user_id=db.execute('INSERT INTO users(username,name,password,role,businesses) VALUES(?,?,?,?,?)',(clean(d['username']).lower(),clean(d['name']),password_hash(str(d.get('password',''))),role,json.dumps(businesses))).lastrowid
                for business_id in businesses:
                    keys=('view','create','edit','void','authorize','export'); values=[int(bool(d.get(f'finance_{business_id}_{key}'))) for key in keys]
                    db.execute('INSERT INTO finance_permissions(user_id,business_id,can_view,can_create,can_edit,can_void,can_authorize,can_export,can_write,can_report) VALUES(?,?,?,?,?,?,?,?,?,?)',(user_id,business_id,*values,values[1],values[5]))
                db.execute('INSERT OR REPLACE INTO dairy_permissions(user_id,can_view,can_price,can_void,can_close,can_reopen) VALUES(?,?,?,?,?,?)',(user_id,*[int(bool(d.get('dairy_'+key))) for key in ('view','price','void','close','reopen')]))
                result['id']=user_id
            elif action=='change_password':
                old=db.execute('SELECT password FROM users WHERE id=?',(u['id'],)).fetchone()[0]; require(password_check(str(d.get('current','')),old),'Contraseña actual incorrecta')
                db.execute('UPDATE users SET password=? WHERE id=?',(password_hash(str(d.get('password',''))),u['id'])); db.execute('DELETE FROM sessions WHERE user_id=?',(u['id'],))
            elif action=='email':
                self.scoped(db,'sales',d['sale_id'],b); recipient=clean(d.get('recipient')); require(re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+',recipient),'Correo inválido')
                result['id']=db.execute("INSERT INTO document_emails(business_id,kind,document_id,recipient,created) VALUES(?,'sale',?,?,?)",(b,d['sale_id'],recipient,now())).lastrowid
            elif action=='quote_email':
                self.scoped(db,'quotes',d['quote_id'],b); recipient=clean(d.get('recipient')); require(re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+',recipient),'Correo inválido')
                result['id']=db.execute("INSERT INTO document_emails(business_id,kind,document_id,recipient,created) VALUES(?,'quote',?,?,?)",(b,d['quote_id'],recipient,now())).lastrowid
            elif action=='test_email':
                self.admin(u); recipient=clean(d.get('recipient')); require(re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+',recipient),'Correo inválido')
                self.send_test_email(recipient); result['tested']=True
            else: raise ValueError('Acción desconocida')
            # Never persist secrets in the audit trail.
            detail={k:v for k,v in d.items() if k not in ('password','current')}
            self.audit(db,u,b,action,detail)
            return result
    def customer_statement(self,u,b,customer_id):
        with self.connect() as db:
            customer=self.scoped(db,'customers',customer_id,b)
            self.ensure_receivables(db,b,customer_id=customer_id)
            sales=self.rows(db,"""SELECT s.id,s.number,s.created,s.total+COALESCE(s.dairy_total,0) total,s.original_debt,
              MAX(0,s.total+COALESCE(s.dairy_total,0)-s.original_debt) initial_paid,r.balance debt,s.due,r.paid_amount,r.returned_amount
              FROM sales s JOIN receivables r ON r.sale_id=s.id
              WHERE s.business_id=? AND s.customer_id=? AND r.balance>0 AND r.status IN ('Pendiente','Parcialmente pagado') AND s.status='active'
              ORDER BY s.created,s.id""",(b,customer_id))
            if not sales: return {'customer':customer,'sales':[],'total_sales':0,'initial_payments':0,'total_credit':0,'payments':0,'returns':0,'balance':0}
            ids=[x['id'] for x in sales]; marks=','.join('?' for _ in ids)
            lines=self.rows(db,f'SELECT sale_id,name,unit,qty,price,total,price_basis FROM sale_lines WHERE sale_id IN ({marks}) ORDER BY id',ids)
            lines+=self.rows(db,f"SELECT sale_id,description name,unit,qty,price,total,1 price_basis FROM unregistered_sale_lines WHERE sale_id IN ({marks}) ORDER BY id",ids)
            lines+=self.rows(db,f"SELECT l.sale_id,p.name,p.unit,l.qty,l.price,l.total,1000 price_basis FROM dairy_sale_lines l JOIN dairy_products p ON p.id=l.product_id WHERE l.sale_id IN ({marks}) AND l.status='active' ORDER BY l.id",ids)
            grouped={x['id']:[] for x in sales}
            for line in lines: grouped[line['sale_id']].append(line)
            for sale in sales: sale['lines']=grouped[sale['id']]
            return {'customer':customer,'sales':sales,'total_sales':sum(x['total'] for x in sales),'initial_payments':sum(x['initial_paid'] for x in sales),'total_credit':sum(x['original_debt'] for x in sales),'payments':sum(x['paid_amount'] for x in sales),'returns':sum(x['returned_amount'] for x in sales),'balance':sum(x['debt'] for x in sales)}
    def history(self,u,b,start,end):
        start=iso(start); end=iso(end); require(start<=end,'Rango de fechas inválido')
        with self.connect() as db:
            sales=self.rows(db,"SELECT s.*,(SELECT id FROM hardware_deliveries WHERE sale_id=s.id AND number=1) initial_delivery_id,s.total+COALESCE(s.dairy_total,0) receipt_total,COALESCE((SELECT GROUP_CONCAT(CAST(r.id AS TEXT)||':'||CAST(r.number AS TEXT),'|') FROM sales_returns r WHERE r.sale_id=s.id),'') return_notes,COALESCE((SELECT SUM(r.total) FROM sales_returns r WHERE r.sale_id=s.id),0) returned_total,COALESCE((SELECT SUM(rl.cost) FROM sales_return_lines rl JOIN sales_returns r ON r.id=rl.return_id WHERE r.sale_id=s.id),0) returned_cost,COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=s.id AND sl.third_party=1),0) returned_third_party,c.name customer,c.phone customer_phone,c.document customer_document,c.email customer_email,u.name operator,COALESCE((SELECT GROUP_CONCAT(method||': '||printf('%.0f',amount/100.0),' · ') FROM (SELECT method,SUM(amount) amount FROM (SELECT method,amount FROM payments WHERE sale_id=s.id AND amount>0 UNION ALL SELECT method,amount FROM dairy_payments WHERE sale_id=s.id AND amount>0) GROUP BY method)),'Fiado') payment_methods FROM sales s LEFT JOIN customers c ON c.id=s.customer_id JOIN users u ON u.id=s.user_id WHERE s.business_id=? AND (s.total>0 OR COALESCE(s.dairy_total,0)>0) AND date(s.created,'-5 hours') BETWEEN ? AND ? ORDER BY s.id DESC",(b,start,end))
            debts=self.rows(db,"SELECT s.*,COALESCE(r.balance,s.debt) debt,c.name customer,c.phone,c.document FROM sales s LEFT JOIN receivables r ON r.sale_id=s.id JOIN customers c ON c.id=s.customer_id WHERE s.business_id=? AND COALESCE(r.balance,s.debt)>0 AND COALESCE(r.status,'Pendiente')!='Anulado' AND s.status='active' ORDER BY s.due,s.id",(b,))
            if u['role']!='admin':
                for s in sales+debts: s.pop('cost',None); s.pop('returned_cost',None)
            result={'sales':sales,'debts':debts,'credit_sales':self.rows(db,"SELECT s.id,s.number,s.created,s.customer_id,c.name customer,s.original_debt,s.debt,s.status FROM sales s JOIN customers c ON c.id=s.customer_id WHERE s.business_id=? AND s.original_debt>0 AND s.status='active' AND date(s.created,'-5 hours') BETWEEN ? AND ? ORDER BY s.created DESC,s.id DESC",(b,start,end)),'collections':self.rows(db,"SELECT x.*,c.name customer,c.document,u.name operator FROM collections x JOIN customers c ON c.id=x.customer_id JOIN users u ON u.id=x.user_id WHERE x.business_id=? AND date(x.created,'-5 hours') BETWEEN ? AND ? ORDER BY x.id DESC",(b,start,end)),'receivable_moves':self.rows(db,'SELECT m.*,c.name customer FROM receivable_moves m JOIN customers c ON c.id=m.customer_id WHERE m.business_id=? ORDER BY m.id DESC LIMIT 500',(b,)),'quotes':self.rows(db,'SELECT q.id,q.created,q.valid_until,q.total,q.converted_sale,cs.number converted_sale_number,c.name customer,c.phone customer_phone,c.email customer_email,ds.dispatch_status,ds.initial_delivery_id FROM quotes q LEFT JOIN sales cs ON cs.id=q.converted_sale AND cs.business_id=q.business_id LEFT JOIN hardware_delivery_sales ds ON ds.id=q.converted_sale LEFT JOIN customers c ON c.id=q.customer_id WHERE q.business_id=? ORDER BY q.id DESC',(b,)), 'cash_sessions':self.rows(db,'SELECT * FROM cash_sessions WHERE business_id=? ORDER BY id DESC LIMIT 200',(b,)), 'emails':self.rows(db,'SELECT * FROM document_emails WHERE business_id=? ORDER BY id DESC LIMIT 100',(b,)), 'purchases':self.rows(db,'SELECT p.*,u.name operator FROM purchases p JOIN users u ON u.id=p.user_id WHERE p.business_id=? ORDER BY p.id DESC',(b,)), 'purchase_lines':self.rows(db,'SELECT pl.*,p.name,p.unit,pu.number purchase_number,pu.supplier,pu.status purchase_status FROM purchase_lines pl JOIN products p ON p.id=pl.product_id JOIN purchases pu ON pu.id=pl.purchase_id WHERE pu.business_id=? ORDER BY pl.id DESC',(b,)), 'purchase_returns':self.rows(db,'SELECT r.*,u.name operator FROM purchase_returns r JOIN users u ON u.id=r.user_id WHERE r.business_id=? ORDER BY r.id DESC',(b,)), 'sale_lines':self.rows(db,"SELECT l.*,p.category,s.number sale_number,s.status sale_status,c.name customer FROM sale_lines l JOIN sales s ON s.id=l.sale_id JOIN products p ON p.id=l.product_id LEFT JOIN customers c ON c.id=s.customer_id WHERE s.business_id=? AND date(s.created,'-5 hours') BETWEEN ? AND ? ORDER BY l.id DESC",(b,start,end)), 'sales_returns':self.rows(db,"SELECT r.*,s.number sale_number,COALESCE(c.name,'Consumidor final') customer,u.name operator FROM sales_returns r JOIN sales s ON s.id=r.sale_id LEFT JOIN customers c ON c.id=r.customer_id JOIN users u ON u.id=r.user_id WHERE r.business_id=? AND date(r.created,'-5 hours') BETWEEN ? AND ? ORDER BY r.id DESC",(b,start,end))}
            result['customer_deposits']=self.rows(db,"SELECT d.*,c.name customer,c.document customer_document,u.name operator FROM customer_deposits d JOIN customers c ON c.id=d.customer_id JOIN users u ON u.id=d.user_id WHERE d.business_id=? AND date(d.created,'-5 hours') BETWEEN ? AND ? ORDER BY d.id DESC",(b,start,end))
            result['deposit_returns']=self.rows(db,"SELECT r.*,d.number deposit_number,c.name customer,u.name operator FROM deposit_returns r JOIN customer_deposits d ON d.id=r.deposit_id JOIN customers c ON c.id=d.customer_id JOIN users u ON u.id=r.user_id WHERE r.business_id=? AND date(r.created,'-5 hours') BETWEEN ? AND ? ORDER BY r.id DESC",(b,start,end))
            result['deposit_applications']=self.rows(db,"SELECT a.*,d.number deposit_number,s.number sale_number,c.name customer,u.name operator FROM deposit_applications a JOIN customer_deposits d ON d.id=a.deposit_id JOIN sales s ON s.id=a.sale_id JOIN customers c ON c.id=d.customer_id JOIN users u ON u.id=a.user_id WHERE a.business_id=? AND date(a.created,'-5 hours') BETWEEN ? AND ? ORDER BY a.id DESC",(b,start,end))
            result['payment_corrections']=self.rows(db,"SELECT x.*,c.name customer,u.name operator FROM payment_corrections x JOIN collections co ON co.id=x.collection_id JOIN customers c ON c.id=co.customer_id JOIN users u ON u.id=x.user_id WHERE x.business_id=? AND date(x.created,'-5 hours') BETWEEN ? AND ? ORDER BY x.id DESC",(b,start,end))
            if u['role']=='admin':
                result['stock_moves']=self.rows(db,"SELECT m.*,p.name,p.sku,p.barcode,p.unit,l.code,u.name operator FROM stock_moves m JOIN products p ON p.id=m.product_id JOIN lots l ON l.id=m.lot_id JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND date(m.created,'-5 hours') BETWEEN ? AND ? ORDER BY m.id DESC",(b,start,end))
                result['payments']=self.rows(db,"SELECT method,kind,SUM(amount) amount FROM payments WHERE business_id=? AND date(created,'-5 hours') BETWEEN ? AND ? GROUP BY method,kind",(b,start,end))
                result['sale_payments']=self.rows(db,"SELECT sale_id,method,amount,kind FROM payments WHERE business_id=? AND date(created,'-5 hours') BETWEEN ? AND ?",(b,start,end))
                result['top']=self.rows(db,"SELECT l.product_id,l.name,l.unit,SUM(l.qty) qty,SUM(l.total) total,SUM(l.total-l.cost) margin FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE s.business_id=? AND s.status='active' AND l.third_party=0 AND date(s.created,'-5 hours') BETWEEN ? AND ? GROUP BY l.product_id,l.name,l.unit ORDER BY total DESC",(b,start,end))
                result['audit']=self.rows(db,"SELECT a.created,a.action,u.name operator,a.detail FROM audit a LEFT JOIN users u ON u.id=a.user_id WHERE a.business_id=? AND date(a.created,'-5 hours') BETWEEN ? AND ? ORDER BY a.id DESC LIMIT 500",(b,start,end))
                result['cash_moves']=self.rows(db,"SELECT m.*,u.name operator FROM cash_moves m JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND date(m.created,'-5 hours') BETWEEN ? AND ? ORDER BY m.id DESC",(b,start,end))
                result['users']=self.rows(db,'SELECT id,username,name,role,businesses,active FROM users')
                result['finance_permissions']=self.rows(db,'SELECT * FROM finance_permissions ORDER BY user_id,business_id')
                result['dairy_permissions']=self.rows(db,'SELECT * FROM dairy_permissions ORDER BY user_id')
            return result
    def sales_history(self,u,b,start,end,limit=80,before=0):
        start=iso(start); end=iso(end); require(start<=end,'Rango de fechas inválido'); limit=max(20,min(80,int(limit or 80))); before=max(0,int(before or 0))
        from_stamp=start+'T00:00:00'; to_stamp=(date.fromisoformat(end)+timedelta(days=1)).isoformat()+'T00:00:00'
        with self.connect() as db:
            where=['s.business_id=?','(s.total>0 OR COALESCE(s.dairy_total,0)>0)','s.created>=?','s.created<?']; args=[b,from_stamp,to_stamp]
            if before: where.append('s.id<?'); args.append(before)
            args.append(limit+1)
            sales=self.rows(db,f"SELECT s.*,(SELECT id FROM hardware_deliveries WHERE sale_id=s.id AND number=1) initial_delivery_id,s.total+COALESCE(s.dairy_total,0) receipt_total,COALESCE((SELECT GROUP_CONCAT(CAST(r.id AS TEXT)||':'||CAST(r.number AS TEXT),'|') FROM sales_returns r WHERE r.sale_id=s.id),'') return_notes,COALESCE((SELECT SUM(r.total) FROM sales_returns r WHERE r.sale_id=s.id),0) returned_total,COALESCE((SELECT SUM(rl.cost) FROM sales_return_lines rl JOIN sales_returns r ON r.id=rl.return_id WHERE r.sale_id=s.id),0) returned_cost,COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=s.id AND sl.third_party=1),0) returned_third_party,c.name customer,c.phone customer_phone,c.document customer_document,c.email customer_email,u.name operator,COALESCE((SELECT GROUP_CONCAT(method||': '||printf('%.0f',amount/100.0),' · ') FROM (SELECT method,SUM(amount) amount FROM (SELECT method,amount FROM payments WHERE sale_id=s.id AND amount>0 UNION ALL SELECT method,amount FROM dairy_payments WHERE sale_id=s.id AND amount>0) GROUP BY method)),'Fiado') payment_methods FROM sales s LEFT JOIN customers c ON c.id=s.customer_id JOIN users u ON u.id=s.user_id WHERE {' AND '.join(where)} ORDER BY s.id DESC LIMIT ?",args)
            has_more=len(sales)>limit; sales=sales[:limit]
            if u['role']!='admin':
                for sale in sales: sale.pop('cost',None); sale.pop('returned_cost',None)
            range_args=(b,from_stamp,to_stamp)
            summary=self.one(db,"SELECT COUNT(*) transactions,COALESCE(SUM(total+COALESCE(dairy_total,0)),0) receipt_total,COALESCE(SUM(total-third_party_total),0) own_sales,COALESCE(SUM(cost),0) cost,COALESCE(SUM(third_party_total),0) third_party FROM sales WHERE business_id=? AND (total>0 OR COALESCE(dairy_total,0)>0) AND status='active' AND created>=? AND created<?",range_args)
            returned=self.one(db,"WITH selected_returns AS (SELECT r.id,r.total FROM sales s JOIN sales_returns r ON r.sale_id=s.id WHERE s.business_id=? AND s.status='active' AND s.created>=? AND s.created<?), line_totals AS (SELECT COALESCE(SUM(rl.cost),0) returned_cost,COALESCE(SUM(CASE WHEN sl.third_party=1 THEN rl.total ELSE 0 END),0) returned_third_party FROM selected_returns r JOIN sales_return_lines rl ON rl.return_id=r.id LEFT JOIN sale_lines sl ON sl.id=rl.sale_line_id) SELECT COALESCE((SELECT SUM(total) FROM selected_returns),0) returned_total,COALESCE((SELECT returned_cost FROM line_totals),0) returned_cost,COALESCE((SELECT returned_third_party FROM line_totals),0) returned_third_party",range_args)
            collections=self.rows(db,"SELECT x.*,c.name customer,c.document,u.name operator FROM collections x JOIN customers c ON c.id=x.customer_id JOIN users u ON u.id=x.user_id WHERE x.business_id=? AND x.created>=? AND x.created<? ORDER BY x.id DESC LIMIT 200",range_args)
            collection_summary=self.one(db,"SELECT COUNT(*) count,COALESCE(SUM(amount),0) total,COALESCE(SUM(CASE WHEN method='Efectivo' THEN amount ELSE 0 END),0) cash,COALESCE(SUM(CASE WHEN method='Nequi' THEN amount ELSE 0 END),0) nequi FROM collections WHERE business_id=? AND created>=? AND created<?",range_args)
            sales_returns=self.rows(db,"SELECT r.*,s.number sale_number,COALESCE(c.name,'Consumidor final') customer,u.name operator FROM sales_returns r JOIN sales s ON s.id=r.sale_id LEFT JOIN customers c ON c.id=r.customer_id JOIN users u ON u.id=r.user_id WHERE r.business_id=? AND r.created>=? AND r.created<? ORDER BY r.id DESC LIMIT 100",range_args) if u['role']=='admin' else []
            emails=self.rows(db,'SELECT * FROM document_emails WHERE business_id=? ORDER BY id DESC LIMIT 100',(b,))
            returned_total=int(returned.get('returned_total') or 0); returned_cost=int(returned.get('returned_cost') or 0); returned_third=int(returned.get('returned_third_party') or 0); own_sales=int(summary.get('own_sales') or 0); cost=int(summary.get('cost') or 0)
            summary.update({'returned_total':returned_total,'returned_cost':returned_cost,'returned_third_party':returned_third,'net_receipt_total':int(summary.get('receipt_total') or 0)-returned_total,'real_net_sales':own_sales-(returned_total-returned_third),'real_net_cost':cost-returned_cost,'real_profit':own_sales-(returned_total-returned_third)-(cost-returned_cost)})
            return {'sales':sales,'collections':collections,'sales_returns':sales_returns,'emails':emails,'has_more':has_more,'next_before':sales[-1]['id'] if has_more and sales else 0,'sales_summary':summary,'collections_summary':collection_summary}
    def stock_history(self,u,b,start,end,search='',kind='',limit=500):
        self.admin(u); start=iso(start); end=iso(end); require(start<=end,'Rango de fechas inválido'); search=clean(search,120); kind=clean(kind,120); limit=max(1,min(1000,int(limit or 500)))
        with self.connect() as db:
            where=["m.business_id=?","date(m.created,'-5 hours') BETWEEN ? AND ?"]; args=[b,start,end]
            if search:
                pattern='%'+search.replace('\\','\\\\').replace('%','\\%').replace('_','\\_')+'%'; alternatives=["p.name LIKE ? ESCAPE '\\'","p.sku LIKE ? ESCAPE '\\'","COALESCE(p.barcode,'') LIKE ? ESCAPE '\\'","l.code LIKE ? ESCAPE '\\'","m.reference LIKE ? ESCAPE '\\'","m.note LIKE ? ESCAPE '\\'"]; search_args=[pattern]*6
                normalized=''.join(char for char in unicodedata.normalize('NFD',search.lower()) if unicodedata.category(char)!='Mn'); terms=[term for term in re.sub(r'[^a-z0-9]+',' ',normalized).split() if term]
                if terms and all(len(term)>=3 for term in terms):
                    match=' AND '.join('"'+term.replace('"','""')+'"' for term in terms); product_ids=[row['product_id'] for row in self.rows(db,'SELECT product_id FROM product_search WHERE product_search MATCH ? AND business_id=? LIMIT 500',(match,b))]
                    if product_ids: alternatives.append(f"m.product_id IN ({','.join('?' for _ in product_ids)})"); search_args.extend(product_ids)
                where.append('('+ ' OR '.join(alternatives) +')'); args.extend(search_args)
            if kind: where.append('m.kind=?'); args.append(kind)
            args.append(limit); movements=self.rows(db,f"SELECT m.*,p.name,p.sku,p.barcode,p.unit,l.code,u.name operator FROM stock_moves m JOIN products p ON p.id=m.product_id JOIN lots l ON l.id=m.lot_id JOIN users u ON u.id=m.user_id WHERE {' AND '.join(where)} ORDER BY m.id DESC LIMIT ?",args)
            return {'stock_moves':movements,'has_more':len(movements)==limit,'limit':limit}
    def analytics(self,u,b,start,end):
        self.admin(u); start=iso(start); end=iso(end); require(start<=end,'Rango de fechas inválido')
        with self.connect() as db:
            args=(b,start,end)
            summary=self.one(db,"SELECT COUNT(*) transactions,COALESCE(SUM(total-third_party_total),0) sales,COALESCE(SUM(third_party_total),0) third_party,COALESCE(SUM(total),0) total_invoiced,COALESCE(SUM(cost),0) cost,COALESCE(SUM(debt),0) pending_from_period FROM sales WHERE business_id=? AND status='active' AND total>0 AND substr(created,1,10) BETWEEN ? AND ?",args)
            summary['margin']=summary['sales']-summary['cost']; summary['average_ticket']=round(summary['sales']/summary['transactions']) if summary['transactions'] else 0
            summary['receivables']=db.execute("SELECT COALESCE(SUM(balance),0) FROM receivables WHERE business_id=? AND status IN ('Pendiente','Parcialmente pagado')",(b,)).fetchone()[0]
            summary['inventory_value']=db.execute("SELECT COALESCE(SUM(CASE p.unit WHEN 'g' THEN l.qty*l.cost/l.cost_basis WHEN 'm' THEN l.qty*l.cost/1000 ELSE l.qty*l.cost END),0) FROM lots l JOIN products p ON p.id=l.product_id WHERE l.business_id=? AND l.qty>0",(b,)).fetchone()[0]
            daily=self.rows(db,"SELECT substr(created,1,10) day,COUNT(*) transactions,SUM(total-third_party_total) sales,SUM((total-third_party_total)-cost) margin FROM sales WHERE business_id=? AND status='active' AND substr(created,1,10) BETWEEN ? AND ? GROUP BY day ORDER BY day",args)
            categories=self.rows(db,"SELECT COALESCE(NULLIF(p.category,''),'Sin categoría') category,SUM(l.total) sales,SUM(l.total-l.cost) margin FROM sale_lines l JOIN sales s ON s.id=l.sale_id JOIN products p ON p.id=l.product_id WHERE s.business_id=? AND s.status='active' AND l.third_party=0 AND substr(s.created,1,10) BETWEEN ? AND ? GROUP BY category ORDER BY sales DESC",args)
            payments=self.rows(db,"SELECT method,SUM(amount) amount FROM payments WHERE business_id=? AND substr(created,1,10) BETWEEN ? AND ? GROUP BY method ORDER BY amount DESC",args)
            sellers=self.rows(db,"SELECT u.name seller,COUNT(*) transactions,SUM(s.total-s.third_party_total) sales,SUM((s.total-s.third_party_total)-s.cost) margin FROM sales s JOIN users u ON u.id=s.user_id WHERE s.business_id=? AND s.status='active' AND s.total>0 AND substr(s.created,1,10) BETWEEN ? AND ? GROUP BY s.user_id,u.name ORDER BY sales DESC",args)
            rotation=self.rows(db,"""WITH sold AS (SELECT l.product_id,SUM(CASE WHEN substr(s.created,1,10)>=date('now','-7 day') THEN l.qty ELSE 0 END) sold7,SUM(CASE WHEN substr(s.created,1,10)>=date('now','-30 day') THEN l.qty ELSE 0 END) sold30,SUM(CASE WHEN substr(s.created,1,10)>=date('now','-90 day') THEN l.qty ELSE 0 END) sold90,SUM(CASE WHEN substr(s.created,1,10)>=date('now','-90 day') THEN l.total ELSE 0 END) revenue90 FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE s.business_id=? AND s.status='active' GROUP BY l.product_id), ranked AS (SELECT p.id,p.name,p.sku,p.category,p.unit,p.min_stock,p.max_stock,p.reorder_point,p.lead_time_days,COALESCE(SUM(l.qty),0) stock,COALESCE(x.sold7,0) sold7,COALESCE(x.sold30,0) sold30,COALESCE(x.sold90,0) sold90,COALESCE(x.revenue90,0) revenue90 FROM products p LEFT JOIN lots l ON l.product_id=p.id LEFT JOIN sold x ON x.product_id=p.id WHERE p.business_id=? AND p.active=1 GROUP BY p.id) SELECT *,ROUND(sold30/30.0,2) daily_average,CASE WHEN sold30>0 THEN ROUND(stock/(sold30/30.0),1) ELSE NULL END days_stock,CASE WHEN sold30=0 THEN 0 ELSE MAX(0,COALESCE(NULLIF(max_stock,0),MAX(min_stock*2,reorder_point))-stock) END suggested_qty FROM ranked ORDER BY revenue90 DESC,name""",(b,b))
            total_revenue=sum(x['revenue90'] for x in rotation); cumulative=0
            for item in rotation:
                cumulative+=item['revenue90']; ratio=cumulative/total_revenue if total_revenue else 1
                item['abc']='A' if ratio<=.8 else 'B' if ratio<=.95 else 'C'; item['rotation']='Alta' if item['sold30']>item['stock'] else 'Media' if item['sold30'] else 'Sin movimiento'
            suggestions=[x for x in rotation if x['suggested_qty']>0 or x['stock']<=max(x['min_stock'],x['reorder_point'])]
            aging=self.rows(db,"SELECT CASE WHEN julianday('now')-julianday(COALESCE(s.due,substr(s.created,1,10)))<=0 THEN 'Por vencer' WHEN julianday('now')-julianday(COALESCE(s.due,substr(s.created,1,10)))<=30 THEN '1 a 30 días' WHEN julianday('now')-julianday(COALESCE(s.due,substr(s.created,1,10)))<=60 THEN '31 a 60 días' ELSE 'Más de 60 días' END bucket,SUM(r.balance) amount,COUNT(*) accounts FROM receivables r JOIN sales s ON s.id=r.sale_id WHERE r.business_id=? AND r.balance>0 GROUP BY bucket",(b,))
            cash=self.rows(db,"""SELECT c.id,c.opened,c.closed,c.opening,c.expected,c.counted,c.difference,c.difference_type,c.difference_reason,c.difference_note,u.name operator,
              COALESCE((SELECT SUM(amount) FROM payments WHERE cash_id=c.id AND method='Efectivo' AND kind='Venta'),0) cash_sales,
              COALESCE((SELECT SUM(amount) FROM payments WHERE cash_id=c.id AND method='Efectivo' AND kind='Abono'),0) cash_collections,
              COALESCE((SELECT SUM(amount) FROM cash_moves WHERE cash_id=c.id AND amount>0),0) other_income,
              COALESCE((SELECT -SUM(amount) FROM cash_moves WHERE cash_id=c.id AND amount<0),0) expenses,
              COALESCE((SELECT -SUM(amount) FROM payments WHERE cash_id=c.id AND method='Efectivo' AND amount<0),0) cash_refunds
              FROM cash_sessions c JOIN users u ON u.id=c.user_id WHERE c.business_id=? AND substr(c.opened,1,10) BETWEEN ? AND ? ORDER BY c.id DESC LIMIT 200""",args)
            return {'summary':summary,'daily':daily,'categories':categories,'payments':payments,'sellers':sellers,'rotation':rotation,'suggestions':suggestions,'aging':aging,'cash':cash,'start':start,'end':end}
    def inventory_report(self,u,b,category='',status='',search='',in_stock=False):
        self.admin(u)
        with self.connect() as db:
            business=self.one(db,'SELECT * FROM businesses WHERE id=?',(b,)); items=self.rows(db,"""SELECT p.*,COALESCE(SUM(l.qty),0) stock,MAX(CASE WHEN l.purchase_id IS NOT NULL THEN substr(l.created,1,10) END) last_purchase,(SELECT MAX(substr(s.created,1,10)) FROM sale_lines sl JOIN sales s ON s.id=sl.sale_id WHERE sl.product_id=p.id AND s.status='active') last_sale,(SELECT supplier FROM lots lx WHERE lx.product_id=p.id ORDER BY lx.original_qty DESC,lx.id DESC LIMIT 1) supplier,COALESCE((SELECT SUM(sl.qty) FROM sale_lines sl JOIN sales s ON s.id=sl.sale_id WHERE sl.product_id=p.id AND s.status='active' AND substr(s.created,1,10)>=date('now','-30 day')),0) sold30 FROM products p LEFT JOIN lots l ON l.product_id=p.id WHERE p.business_id=? AND p.active=1 GROUP BY p.id ORDER BY p.category,p.name""",(b,))
            result=[]
            for x in items:
                target=x['max_stock'] or max(x['min_stock']*2,x['reorder_point']); stock=x['stock']; daily=x['sold30']/30
                state='Agotado' if stock<=0 else 'Stock crítico' if stock<=x['reorder_point'] else 'Stock bajo' if stock<=x['min_stock'] else 'Sobreinventario' if x['max_stock'] and stock>x['max_stock'] else 'Stock adecuado'
                divisor=x['price_basis'] if x['unit']=='g' else 1000 if x['unit']=='m' else 1; inv_cost=round(stock*x['current_cost']/divisor); inv_sale=round(stock*x['price']/divisor)
                x.update(status=state,target_stock=target,inventory_cost=inv_cost,inventory_sale=inv_sale,unit_margin=x['price']-x['current_cost'],margin_rate=(x['price']-x['current_cost'])/x['price'] if x['price'] else 0,days_stock=round(stock/daily,1) if daily else None)
                if category and x['category']!=category: continue
                if status and state!=status: continue
                if search.lower() not in (x['name']+' '+x['sku']+' '+(x['barcode'] or '')).lower(): continue
                if in_stock and stock<=0: continue
                result.append(x)
            return business,result
    def report_rows(self,u,b,kind,start,end):
        self.admin(u); start=iso(start); end=iso(end); require(start<=end,'Rango de fechas inválido')
        with self.connect() as db:
            business=self.one(db,'SELECT * FROM businesses WHERE id=?',(b,)); args=(b,start,end)
            if kind=='ventas': headers=['Venta','Fecha','Cliente','Usuario','Caja','Total facturado','Servicios de terceros','Venta propia','Costo','Utilidad real','Fiado','Estado']; raw=self.rows(db,"SELECT s.number,s.created,COALESCE(c.name,'Consumidor final') customer,u.name operator,s.cash_id,s.total,s.third_party_total,s.total-s.third_party_total own_sales,s.cost,(s.total-s.third_party_total)-s.cost profit,s.original_debt,CASE s.status WHEN 'void' THEN 'Anulada' ELSE 'Registrada' END state FROM sales s LEFT JOIN customers c ON c.id=s.customer_id JOIN users u ON u.id=s.user_id WHERE s.business_id=? AND s.total>0 AND substr(s.created,1,10) BETWEEN ? AND ? ORDER BY s.created",args); data=[list(x.values()) for x in raw]; money_cols=(5,6,7,8,9,10); totals=(5,6,7,8,9,10); title='Reporte de ventas'
            elif kind=='recaudos': headers=['Fecha','Cliente','Venta','Movimiento','Valor aplicado','Saldo posterior','Usuario','Observación']; raw=self.rows(db,"SELECT m.created,c.name,m.sale_id,m.kind,ABS(m.amount) amount,m.balance_after,u.name operator,m.note FROM receivable_moves m JOIN customers c ON c.id=m.customer_id JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND substr(m.created,1,10) BETWEEN ? AND ? AND m.kind LIKE 'Abono%' ORDER BY m.created",args); data=[list(x.values()) for x in raw]; money_cols=(4,5); totals=(4,); title='Reporte de recaudos'
            elif kind=='cartera': headers=['Cliente','Documento','Teléfono','Fecha venta','Vencimiento','Valor original','Valor abonado','Saldo','Estado']; raw=self.rows(db,"SELECT c.name,c.document,c.phone,substr(s.created,1,10),s.due,r.original_amount,r.paid_amount,r.balance,r.status FROM receivables r JOIN customers c ON c.id=r.customer_id JOIN sales s ON s.id=r.sale_id WHERE r.business_id=? ORDER BY c.name,s.created",(b,)); data=[list(x.values()) for x in raw]; money_cols=(5,6,7); totals=(5,6,7); title='Reporte de cartera'
            elif kind=='kardex': headers=['Fecha','Producto','Lote','Movimiento','Documento','Existencia anterior','Cantidad (+/-)','Existencia posterior','Costo unitario','Usuario','Observación']; raw=self.rows(db,"SELECT m.created,p.name product,l.code,m.kind,m.reference,m.balance_before,m.qty,m.balance_after,m.cost,u.name operator,m.note FROM stock_moves m JOIN products p ON p.id=m.product_id JOIN lots l ON l.id=m.lot_id JOIN users u ON u.id=m.user_id WHERE m.business_id=? AND date(m.created,'-5 hours') BETWEEN ? AND ? ORDER BY m.created,m.id",args); data=[list(x.values()) for x in raw]; money_cols=(8,); totals=(); title='Kardex'
            elif kind=='caja': headers=['Caja','Apertura','Cierre','Usuario','Base inicial','Esperado','Contado','Diferencia','Tipo','Razón','Observación']; raw=self.rows(db,"SELECT c.id,c.opened,c.closed,u.name,c.opening,c.expected,c.counted,c.difference,c.difference_type,c.difference_reason,c.difference_note FROM cash_sessions c JOIN users u ON u.id=c.user_id WHERE c.business_id=? AND substr(c.opened,1,10) BETWEEN ? AND ? ORDER BY c.opened",args); data=[list(x.values()) for x in raw]; money_cols=(4,5,6,7); totals=(4,7); title='Reporte de caja'
            elif kind=='auditoria': headers=['Fecha','Usuario','Acción','Detalle']; raw=self.rows(db,"SELECT a.created,COALESCE(u.name,'Sistema'),a.action,a.detail FROM audit a LEFT JOIN users u ON u.id=a.user_id WHERE a.business_id=? AND substr(a.created,1,10) BETWEEN ? AND ? ORDER BY a.created",args); data=[list(x.values()) for x in raw]; money_cols=(); totals=(); title='Reporte de auditoría'
            else: raise ValueError('Reporte inválido')
            return business,title,headers,data,money_cols,totals
    def receipt_data(self,db,b,kind,id):
        business=self.one(db,'SELECT * FROM businesses WHERE id=?',(b,))
        if kind=='sale':
            data=self.scoped(db,'sales',id,b); data['lines']=self.rows(db,'SELECT * FROM sale_lines WHERE sale_id=?',(id,)); data['payments']=self.rows(db,'SELECT * FROM payments WHERE sale_id=? ORDER BY id',(id,)); data['own_total']=data['total']-data.get('third_party_total',0); data['total']+=data.get('dairy_total',0); data['title']='Recibo de venta'; data['code']=('MM' if b==1 else 'FE')+f"-{data['number']:06d}"
            for x in self.rows(db,'SELECT * FROM unregistered_sale_lines WHERE sale_id=? ORDER BY id',(id,)):
                data['lines'].append({'name':x['description']+((f" · {x['note']}") if x['note'] else ''),'description':x['note'],'sku':'NO-CATALOGADO','unit':x['unit'],'qty':x['qty'],'price':x['price'],'total':x['total'],'price_basis':1})
            for x in self.rows(db,'SELECT l.*,p.name,p.unit FROM dairy_sale_lines l JOIN dairy_products p ON p.id=l.product_id WHERE l.sale_id=? ORDER BY l.id',(id,)):
                data['lines'].append({'name':x['name'],'sku':'LACTEO-TERCERO','unit':x['unit'],'qty':x['qty'],'price':x['price'],'total':x['total'],'price_basis':1000})
            data['card_fee']=self.one(db,'SELECT surcharge,gross FROM card_fee_transactions WHERE sale_id=?',(id,))
            data['payments']+=self.rows(db,"SELECT id,sale_id,NULL cash_id,NULL user_id,created,method,amount,'Lácteo tercero' kind,'' reference FROM dairy_payments WHERE sale_id=? ORDER BY id",(id,))
        elif kind=='sale_return':
            data=self.one(db,'SELECT * FROM sales_returns WHERE id=? AND business_id=?',(id,b)); require(data,'Nota de devolución no encontrada')
            data['lines']=self.rows(db,'SELECT rl.*,sl.name,sl.sku,sl.unit,sl.third_party FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE rl.return_id=? ORDER BY rl.id',(id,))
            data['payments']=[]; data['amount']=data['total']-data['debt_reduction']; data['method']=data['refund_method']; data['title']='Nota de devolución'; data['code']=f'ND-FE-{data["number"]:06d}' if b==2 else f'ND-MM-{data["number"]:06d}'
        elif kind=='quote':
            data=self.scoped(db,'quotes',id,b); data['lines']=json.loads(data['lines']); data['title']='Cotización'; data['code']=f'COT-{id:06d}'
        elif kind in ('cash','cash_open'):
            data=self.scoped(db,'cash_sessions',id,b); data['title']='Cierre de caja' if data['closed'] else 'Apertura de caja'; data['code']=f'CAJA-{id:06d}'; data['created']=data['opened']; data['payments']=self.rows(db,'SELECT method,SUM(amount) amount FROM payments WHERE cash_id=? GROUP BY method',(id,)); data['moves']=self.rows(db,'SELECT m.*,u.name operator FROM cash_moves m JOIN users u ON u.id=m.user_id WHERE m.cash_id=? ORDER BY m.id',(id,)); data.update(self.cash_summary(db,data)); data['expected']=data['expected'] if data['closed'] else data['expected_total']
            if kind=='cash':
                data['card_totals']=card_fees.totals(self,db,b,cash=id)
            opening_note,separator,closing_note=(data.get('note') or '').partition('\nCierre: '); data['note']=opening_note.strip(); data['closing_note']=closing_note.strip() if separator else ''
            if kind=='cash_open':
                data.update(title='Apertura de caja',closed=None,counted=None,expected=data['opening'],payments=[],moves=[],note=data['note'].split('\nCierre: ')[0])
        elif kind=='payment':
            data=self.one(db,"SELECT * FROM payments WHERE id=? AND business_id=? AND kind='Abono'",(id,b)); require(data,'Abono no encontrado'); s=self.scoped(db,'sales',data['sale_id'],b); data.update(customer_id=s['customer_id'],balance=s['debt'],title='Recibo de abono',code=f'AB-{id:06d}')
        elif kind=='collection':
            data=self.one(db,'SELECT * FROM collections WHERE id=? AND business_id=?',(id,b)); require(data,'Recaudo no encontrado')
            data.update(title='Recibo de abono a cartera',code=f'RC-{id:06d}',balance=db.execute('SELECT COALESCE(SUM(balance),0) FROM receivables WHERE customer_id=?',(data['customer_id'],)).fetchone()[0])
            data['allocations']=self.rows(db,'SELECT a.*,s.number FROM collection_allocations a JOIN sales s ON s.id=a.sale_id WHERE a.collection_id=? ORDER BY a.id',(id,))
        elif kind=='deposit':
            data=self.one(db,'SELECT * FROM customer_deposits WHERE id=? AND business_id=?',(id,b)); require(data,'Depósito no encontrado')
            data.update(title='Recibo de depósito de cliente',code=f'DEP-{data["number"]:06d}',amount=data['original_amount'],method=data['received_method'])
        elif kind=='deposit_return':
            data=self.one(db,'SELECT r.*,d.customer_id,d.number,d.balance,d.description,d.product_note FROM deposit_returns r JOIN customer_deposits d ON d.id=r.deposit_id WHERE r.id=? AND r.business_id=?',(id,b)); require(data,'Devolución de depósito no encontrada')
            data.update(title='Devolución de depósito',code=f'DEV-DEP-{data["number"]:06d}')
        else: raise ValueError('Recibo inválido')
        data['operator']=db.execute('SELECT name FROM users WHERE id=?',(data['user_id'],)).fetchone()[0]
        data['customer']=self.scoped(db,'customers',data['customer_id'],b) if data.get('customer_id') else None
        return business,data
    def receipt(self,b,kind,id):
        with self.connect() as db: business,d=self.receipt_data(db,b,kind,id)
        e=lambda x:html.escape(str(x or '')); fmt=lambda x:'$ '+f'{round(x/100):,.0f}'; rows=[]
        if kind=='quote':
            customer=d.get('customer') or {}; table=[]
            for l in d.get('lines',[]):
                q=l['qty']/1000 if l['unit'] in ('m','litro','libra') else l['qty']; unit=('libra (500 g)' if l.get('price_basis',1000)==500 else 'kg') if l['unit']=='g' else l['unit']
                table.append(f"<tr><td>{e(l['sku'])}</td><td><b>{e(l['name'])}</b><br><small>{e(l.get('description',''))}</small></td><td>{q:g}</td><td>{e(unit)}</td><td>{fmt(l['price'])}</td><td>{fmt(l['total'])}</td></tr>")
            return f'''<!doctype html><html lang="es"><meta charset="utf-8"><title>{e(d['code'])}</title><style>@page{{size:letter;margin:16mm}}*{{box-sizing:border-box}}body{{font:13px Arial,sans-serif;color:#18231b;margin:0}}header{{display:flex;justify-content:space-between;border-bottom:4px solid #d8ad20;padding-bottom:16px}}h1{{margin:0;color:#273219}}.doc{{text-align:right}}.doc b{{font-size:22px}}.parties{{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin:24px 0}}.box{{border:1px solid #d9ded8;border-radius:8px;padding:14px}}table{{width:100%;border-collapse:collapse}}th{{background:#273219;color:white;text-align:left;padding:9px}}td{{padding:9px;border-bottom:1px solid #e5e8e4}}td:nth-last-child(-n+2){{text-align:right}}.totals{{margin:18px 0 18px auto;width:280px}}.totals p{{display:flex;justify-content:space-between}}.totals .grand{{font-size:19px;border-top:2px solid #273219;padding-top:10px}}footer{{margin-top:35px;border-top:1px solid #ddd;padding-top:14px;color:#59625c}}button{{padding:10px 16px;margin-bottom:15px}}@media print{{button{{display:none}}}}</style><button onclick="window.print()">Imprimir / guardar PDF</button><header><div><h1>{e(business['name'])}</h1><p>NIT: {e(business['nit'])}<br>{e(business['address'])}<br>{e(business['phone'])}<br>{e(business.get('email',''))}</p></div><div class="doc"><b>COTIZACIÓN</b><p>{e(d['code'])}<br>Fecha: {e(d['created'][:10])}<br>Válida hasta: {e(d['valid_until'])}</p></div></header><section class="parties"><div class="box"><b>Cliente</b><p>{e(customer.get('name','Consumidor final'))}<br>{e(customer.get('document',''))}<br>{e(customer.get('phone',''))}<br>{e(customer.get('email',''))}</p></div><div class="box"><b>Preparada por</b><p>{e(d['operator'])}</p></div></section><table><thead><tr><th>Código</th><th>Descripción</th><th>Cantidad</th><th>Unidad</th><th>Precio unitario</th><th>Subtotal</th></tr></thead><tbody>{''.join(table)}</tbody></table><section class="totals"><p>Subtotal <b>{fmt(d['total'])}</b></p><p>Descuento <b>{fmt(0)}</b></p><p>Impuestos incluidos/adicionales <b>{fmt(0)}</b></p><p class="grand">Total <b>{fmt(d['total'])}</b></p></section><div class="box"><b>Observaciones y condiciones comerciales</b><p>{e(d['note'] or 'Precios sujetos a la vigencia indicada. La cotización no reserva inventario.')}</p></div><footer>Este documento es una cotización comercial y no constituye factura ni comprobante de pago.</footer></html>'''
        if d.get('customer'): rows.append('<p>Cliente: '+e(d['customer']['name'])+'<br>Documento: '+e(d['customer']['document'])+'</p>')
        for l in d.get('lines',[]):
            q=l['qty']/1000 if l['unit'] in ('m','litro','libra') else l['qty']; base=('libra (500 g)' if l.get('price_basis',1000)==500 else 'kg') if l['unit']=='g' else l['unit']
            service_label=' · SERVICIO DE TERCERO' if l.get('third_party') else ''
            rows.append(f"<p><b>{e(l['name'])}{service_label}</b><br>{q:g} {e(l['unit'])} × {fmt(l['price'])}/{base}<strong>{fmt(l['total'])}</strong></p>")
        if 'total' in d: rows.append('<hr><h2>'+('TOTAL VENTA ' if kind=='sale' else 'Total ')+fmt(d['total'])+'</h2><p>Precios finales registrados en el sistema.</p>')
        if kind not in ('cash','cash_open'):
            for p in d.get('payments',[]): rows.append('<p>'+e(p.get('kind',''))+' '+e(p['method'])+'<strong>'+fmt(p['amount'])+'</strong></p>')
        if kind=='collection':
            rows.append('<hr><h2>Abono '+fmt(d['amount'])+'</h2><p>Medio de pago<strong>'+e(d['method'])+'</strong></p>')
            for a in d['allocations']: rows.append('<p>Factura #'+str(a['number'])+'<strong>'+fmt(a['amount'])+'</strong><br>Saldo: '+fmt(a['balance_after'])+'</p>')
            rows.append('<p><b>Saldo total del cliente</b><strong>'+fmt(d['balance'])+'</strong></p>')
        if kind=='deposit':
            rows.append('<hr><h2>Depósito '+fmt(d['original_amount'])+'</h2><p>Medio de pago<strong>'+e(d['received_method'])+'</strong></p><p>Descripción<br>'+e(d['description'])+'</p>')
            if d.get('product_note'): rows.append('<p>Producto relacionado<br>'+e(d['product_note'])+'</p>')
            rows.append('<p><b>Saldo disponible</b><strong>'+fmt(d['balance'])+'</strong></p>')
        if kind=='deposit_return':
            rows.append('<hr><h2>Devolución '+fmt(d['amount'])+'</h2><p>Medio de entrega<strong>'+e(d['method'])+'</strong></p><p>Motivo<br>'+e(d['reason'])+'</p><p><b>Saldo del depósito</b><strong>'+fmt(d['balance'])+'</strong></p>')
        if kind=='sale_return':
            rows.append('<p>Dinero devuelto<strong>'+fmt(d['amount'])+'</strong></p><p>Medio de devolución<strong>'+e(d['method'])+'</strong></p><p>Motivo<br>'+e(d['reason'])+'</p>')
            if d.get('debt_reduction'): rows.append('<p>Saldo fiado reducido<strong>'+fmt(d['debt_reduction'])+'</strong></p>')
            if d.get('note'): rows.append('<p>Observaciones<br>'+e(d['note'])+'</p>')
        if kind=='sale':
            if d.get('quote_id'): rows.append('<p>Cotización origen<strong>COT-'+f'{int(d["quote_id"]):06d}'+'</strong></p>')
            if d.get('third_party_total'):
                rows.append('<p>Venta propia<strong>'+fmt(d['own_total'])+'</strong></p><p>Servicios de terceros<strong>'+fmt(d['third_party_total'])+'</strong></p>')
            if d.get('card_fee') and d['card_fee']['surcharge']:
                fee=d['card_fee']
                rows.append('<p>COMISIÓN<strong>'+fmt(fee['surcharge'])+'</strong></p><p>TOTAL PAGADO<strong>'+fmt(d['total']-d['original_debt']+fee['surcharge'])+'</strong></p>')
            if d.get('cash_received'):
                rows.append('<p>Efectivo recibido<strong>'+fmt(d['cash_received'])+'</strong></p><p>Cambio entregado<strong>'+fmt(d['change_given'])+'</strong></p>')
            rows.append('<p>Fiado original<strong>'+fmt(d['original_debt'])+'</strong></p><p>Saldo actual<strong>'+fmt(d['debt'])+'</strong></p>')
            if d['due']: rows.append('<p>Fecha acordada de pago: '+e(d['due'])+'</p>')
            if d['status']=='void': rows.append('<h2>ANULADO</h2><p>'+e(d['void_reason'])+'</p>')
        if kind=='quote': rows.append('<p>Válida hasta '+e(d['valid_until'])+'</p><p>'+e(d['note'])+'</p><p>No reserva inventario. Conversión a precios vigentes.</p>')
        if kind in ('cash','cash_open'):
            signed=lambda value: ('+ ' if value>=0 else '- ')+fmt(abs(value))
            cash_row=lambda label,value,classes='': '<p class="cash-row '+classes+'"><span>'+e(label)+'</span><strong>'+value+'</strong></p>'
            rows.append('<hr>'+cash_row('RESUMEN DE VENTAS','','cash-heading'))
            rows.append(cash_row('TOTAL VENTAS',fmt(d['collected_sales_total']),'cash-total'))
            rows.append(cash_row('Total facturado',fmt(d['total_invoiced']))+cash_row('Ventas propias',fmt(d['own_sales']))+cash_row('Servicios de terceros',fmt(d['third_party_services']))+cash_row('Recaudado para terceros',fmt(d['third_party_collected']))+cash_row('Pagado a terceros','- '+fmt(d['third_party_paid']))+cash_row('Pendiente global por entregar',fmt(d['third_party_pending']))+cash_row('Utilidad real',fmt(d['real_profit'])))
            rows.append(cash_row('Ventas netas en efectivo',fmt(d['cash_sales_net']))+cash_row('Ventas netas por Nequi',fmt(d['nequi_sales_net']))+cash_row('Ventas netas por datáfono',fmt(d['card_sales_net']))+cash_row('Ventas fiadas',fmt(d['credit_sales'])))
            for label,value in card_fees.summary_rows(d.get('card_totals')):
                rows.append('<p><b>'+e(label)+'</b></p>' if value is None else '<p>'+e(label)+'<strong>'+f'$ {value/100:,.2f}'+'</strong></p>')
            count=((d.get('card_totals') or {}).get('count') or {})
            if count.get('note'): rows.append('<p>Nota del arqueo de datáfono: '+e(count['note'])+'</p>')
            if d['cash_collections'] or d['nequi_collections'] or d['card_collections']:
                rows.append(cash_row('ABONOS RECIBIDOS','','cash-heading'))
                rows.append(cash_row('Abonos en efectivo',fmt(d['cash_collections']))+cash_row('Abonos por Nequi',fmt(d['nequi_collections']))+cash_row('Abonos por datáfono',fmt(d['card_collections'])))
            if d['cash_deposits_received'] or d['nequi_deposits_received'] or d['cash_deposits_returned'] or d['nequi_deposits_returned']:
                rows.append(cash_row('DEPÓSITOS DE CLIENTES','','cash-heading'))
                rows.append(cash_row('Recibidos en efectivo',fmt(d['cash_deposits_received']))+cash_row('Recibidos por Nequi',fmt(d['nequi_deposits_received']))+cash_row('Devueltos en efectivo','- '+fmt(d['cash_deposits_returned']))+cash_row('Devueltos por Nequi','- '+fmt(d['nequi_deposits_returned'])))
            if d['cash_payment_corrections'] or d['nequi_payment_corrections']:
                rows.append(cash_row('CORRECCIONES MEDIO DE PAGO','','cash-heading')+cash_row('Ajuste neto efectivo',signed(d['cash_payment_corrections']))+cash_row('Ajuste neto Nequi',signed(d['nequi_payment_corrections'])))
            rows.append(cash_row('CUADRE DE EFECTIVO','','cash-heading'))
            rows.append(cash_row('Base de apertura','+ '+fmt(d['opening']))+cash_row('Efectivo de ventas','+ '+fmt(d['cash_sales']))+cash_row('Abonos en efectivo','+ '+fmt(d['cash_collections']))+cash_row('Depósitos recibidos','+ '+fmt(d['cash_deposits_received']))+cash_row('Depósitos devueltos','- '+fmt(d['cash_deposits_returned']))+cash_row('Correcciones de medio',signed(d['cash_payment_corrections']))+cash_row('Devoluciones en efectivo','- '+fmt(d['cash_refunds'])))
            for m in d['moves']:
                move_label='Salida / traslado de efectivo' if m.get('kind')=='Ajuste efectivo y Nequi' else ('Entrada de efectivo' if m['amount']>=0 else 'Salida de efectivo')
                rows.append('<p class="cash-row"><span>'+e(move_label)+'<small>'+e(m['reason'])+'<br>'+e(m['created'])+' · '+e(m['operator'])+'</small></span><strong>'+signed(m['amount'])+'</strong></p>')
            rows.append(cash_row('EFECTIVO ESPERADO (SIN BASE)',signed(d['expected_without_opening']),'cash-total')+cash_row('Base de apertura','+ '+fmt(d['opening']))+cash_row('TOTAL A CONTAR EN CAJA',fmt(d['expected_total']),'cash-total'))
            if d['closed']:
                rows.append(cash_row('Efectivo contado',fmt(d['counted']))+cash_row('DIFERENCIA',signed(d['counted']-d['expected_total']),'cash-total')+'<p>Cierre: '+e(d['closed'])+'</p>')
                if d.get('closing_note'): rows.append('<p>Nota del cierre: '+e(d['closing_note'])+'</p>')
            if d.get('note'): rows.append('<p>Nota de apertura: '+e(d['note'])+'</p>')
        if kind=='payment': rows.append('<p>'+e(d['method'])+'<strong>'+fmt(d['amount'])+'</strong></p><p>Venta interna #'+e(d['sale_id'])+'</p><p>Saldo actual<strong>'+fmt(d['balance'])+'</strong></p>')
        return f'''<!doctype html><html lang="es"><meta charset="utf-8"><title>{e(d['code'])}</title><style>body{{font:13px monospace;width:{business['receipt_width']-8}mm;margin:12px auto;color:#111}}h1{{font-size:20px}}h2{{font-size:16px}}header,footer{{text-align:center}}p{{overflow-wrap:anywhere}}strong{{float:right;margin-left:6px}}hr{{border:0;border-top:1px dashed}}button{{padding:10px;margin:8px}}.cash-row{{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:6px;margin:6px 0}}.cash-row span{{min-width:0;overflow-wrap:anywhere}}.cash-row strong{{float:none;margin:0;text-align:right;white-space:nowrap}}.cash-row small{{display:block;font-size:10px;line-height:1.3;margin-top:2px}}.cash-heading{{font-weight:bold;border-bottom:1px dashed;padding:8px 0 3px;margin-top:10px}}.cash-total{{font-weight:bold}}.cash-note{{font-size:10px;line-height:1.35;margin:7px 0}}@page{{size:{business['receipt_width']}mm auto;margin:4mm}}@media print{{.toolbar{{display:none}}body{{margin:0}}}}</style><div class="toolbar"><button onclick="window.print()">Imprimir / guardar PDF</button></div><header><h1>{e(business['name'])}</h1><p>{e(business['nit'])}<br>{e(business['address'])}<br>{e(business['phone'])}</p><h2>{e(d['title'])}</h2><b>{e(d['code'])}</b></header><p>{e(d['created'])}<br>Atendió: {e(d['operator'])}</p><hr>{''.join(rows)}<hr><footer><p>Comprobante interno.<br>No es factura electrónica ni documento equivalente electrónico validado por la DIAN.</p><p>Gracias por su compra</p></footer><script>if(new URLSearchParams(location.search).has('print'))window.addEventListener('load',()=>window.print())</script></html>'''
    def quote_pdf(self,b,id):
        with self.connect() as db: business,d=self.receipt_data(db,b,'quote',id)
        if not SimpleDocTemplate:
            customer=d.get('customer') or {}; lines=[business['name'].upper(),f"NIT: {business['nit']}",business['address'],business['phone'],'',f"COTIZACION {d['code']}",f"Fecha: {d['created'][:10]}    Valida hasta: {d['valid_until']}",f"Cliente: {customer.get('name','Consumidor final')}",'','CODIGO     DESCRIPCION                         CANT.       PRECIO       SUBTOTAL','-'*92]
            for item in d['lines']: lines.append(f"{item['sku'][:10]:10} {item['name'][:34]:34} {item['qty']:8} ${round(item['price']/100):10,.0f} ${round(item['total']/100):12,.0f}")
            lines += ['-'*92,f"TOTAL: ${round(d['total']/100):,.0f}",'',f"Observaciones: {d['note'] or 'Precios sujetos a la vigencia indicada.'}",'Este documento es una cotizacion comercial y no constituye factura.']
            return simple_pdf(lines)
        out=io.BytesIO(); doc=SimpleDocTemplate(out,pagesize=letter,rightMargin=16*mm,leftMargin=16*mm,topMargin=16*mm,bottomMargin=16*mm)
        styles=getSampleStyleSheet(); logo=ROOT/'public'/'ferremontanitas-logo.png'; story=[]
        if logo.exists():
            image=PdfImage(str(logo),width=135*mm,height=45.1*mm); image.hAlign='CENTER'; story += [image,Spacer(1,3*mm)]
        else: story += [Paragraph(html.escape(business['name']),styles['Title'])]
        story += [Paragraph(f"NIT: {html.escape(business['nit'])}<br/>{html.escape(business['address'])}<br/>{html.escape(business['phone'])}<br/>{html.escape(business.get('email',''))}",styles['Normal']),Spacer(1,7*mm),Paragraph(f"<b>COTIZACIÓN {d['code']}</b>",styles['Heading1']),Paragraph(f"Fecha: {d['created'][:10]} · Válida hasta: {d['valid_until']} · Vendedor: {html.escape(d['operator'])}",styles['Normal'])]
        if d.get('customer'): story += [Spacer(1,4*mm),Paragraph(f"<b>Cliente:</b> {html.escape(d['customer']['name'])} · {html.escape(d['customer']['document'])}<br/>{html.escape(d['customer']['phone'])} · {html.escape(d['customer']['email'])}",styles['Normal'])]
        data=[['Código','Descripción','Cant.','Unidad','P. unitario','Subtotal']]
        for l in d['lines']:
            q=l['qty']/1000 if l['unit'] in ('m','litro','libra') else l['qty']; unit=('libra' if l.get('price_basis',1000)==500 else 'kg') if l['unit']=='g' else l['unit']
            data.append([l['sku'],l['name'],f'{q:g}',unit,f"${round(l['price']/100):,.0f}",f"${round(l['total']/100):,.0f}"])
        table=PdfTable(data,colWidths=[25*mm,65*mm,16*mm,18*mm,27*mm,27*mm],repeatRows=1); table.setStyle(TableStyle([('BACKGROUND',(0,0),(-1,0),colors.HexColor('#273219')),('TEXTCOLOR',(0,0),(-1,0),colors.white),('GRID',(0,0),(-1,-1),.35,colors.HexColor('#cdd5ce')),('VALIGN',(0,0),(-1,-1),'TOP'),('ALIGN',(2,1),(-1,-1),'RIGHT'),('FONTSIZE',(0,0),(-1,-1),8),('BOTTOMPADDING',(0,0),(-1,0),7),('TOPPADDING',(0,0),(-1,0),7)])); story += [Spacer(1,7*mm),table,Spacer(1,7*mm),Paragraph(f"<para alignment='right'><b>TOTAL: ${round(d['total']/100):,.0f}</b></para>",styles['Heading2']),Paragraph(f"<b>Observaciones y condiciones:</b><br/>{html.escape(d['note'] or 'Precios sujetos a vigencia. No reserva inventario.')}",styles['Normal'])]; doc.build(story); return out.getvalue()
    def invoice(self,b,id):
        require(b==2,'La factura tamaño carta está disponible únicamente en ferretería')
        with self.connect() as db: business,data=self.receipt_data(db,b,'sale',id)
        return invoice_html(business,data)
    def invoice_pdf(self,b,id):
        require(b==2,'La factura tamaño carta está disponible únicamente en ferretería')
        with self.connect() as db: business,data=self.receipt_data(db,b,'sale',id)
        return invoice_pdf(business,data)
    def receipt_text(self,b,kind,id):
        with self.connect() as db: business,d=self.receipt_data(db,b,kind,id)
        width=38 if business['receipt_width']==80 else 28; fmt=lambda x:f'$ {round(x/100):,.0f}'
        value_width=min(13,max(10,width//3)); label_width=width-value_width-1
        row=lambda label,value: str(label)[:label_width].ljust(label_width)+' '+str(value)[:value_width].rjust(value_width)
        wrap=lambda value:textwrap.wrap(str(value or ''),width) or ['']
        centered=lambda value:[line.center(width) for line in wrap(value)]
        out=[*centered(business['name']),*centered(business['nit']),*wrap(business['address']),*wrap(business['phone']),'-'*width,*centered(d['title']),*centered(d['code']),*wrap(d['created']),*wrap(f"Atendió: {d['operator']}"),'-'*width]
        if d.get('customer'): out += [f"Cliente: {d['customer']['name']}",f"Documento: {d['customer']['document']}"]
        if d.get('lines'):
            receipt_lines=[{**line,'name':line['name']+(' [SERVICIO DE TERCERO]' if line.get('third_party') else '')+(f" · Tercero: {line['third_party_name']}" if line.get('third_party_name') else '')} for line in d['lines']]
            out += pos_product_receipt_lines(receipt_lines,width)
        if 'total' in d: out += ['-'*width,row('TOTAL VENTA' if kind=='sale' else 'TOTAL',fmt(d['total']))]
        if kind not in ('cash','cash_open'):
            for p in d.get('payments',[]): out.append(row(f"{p.get('kind','')} {p['method']}",fmt(p['amount'])))
        if kind=='collection': out += [row('Abono',fmt(d['amount'])),*wrap(f"Medio: {d['method']}"),row('Saldo cliente',fmt(d['balance']))]
        if kind=='deposit': out += [row('Deposito',fmt(d['original_amount'])),*wrap(f"Medio: {d['received_method']}"),*wrap(d['description']),row('Saldo disponible',fmt(d['balance']))]
        if kind=='deposit_return': out += [row('Devolucion',fmt(d['amount'])),*wrap(f"Medio: {d['method']}"),*wrap(d['reason']),row('Saldo deposito',fmt(d['balance']))]
        if kind=='sale_return':
            out += [row('Dinero devuelto',fmt(d['amount'])),*wrap(f"Medio: {d['method']}"),*wrap('Motivo: '+d['reason'])]
            if d.get('debt_reduction'): out.append(row('Saldo fiado reducido',fmt(d['debt_reduction'])))
            if d.get('note'): out += wrap('Observaciones: '+d['note'])
        if kind=='sale':
            if d.get('quote_id'): out += [row('Cotizacion origen',f'COT-{int(d["quote_id"]):06d}')]
            if d.get('third_party_total'): out += [row('Venta propia',fmt(d['own_total'])),row('Servicios terceros',fmt(d['third_party_total']))]
            if d.get('card_fee') and d['card_fee']['surcharge']:
                fee=d['card_fee']
                out += [row('COMISIÓN',fmt(fee['surcharge'])),
                        row('TOTAL PAGADO',fmt(d['total']-d['original_debt']+fee['surcharge']))]
            if d.get('cash_received'): out += [row('Efectivo recibido',fmt(d['cash_received'])),row('Cambio entregado',fmt(d['change_given']))]
            out += [row('Saldo fiado',fmt(d['debt']))]
        if kind in ('cash','cash_open'):
            cash_fmt=lambda value:f'$ {value/100:,.0f}'
            signed=lambda value:('+ ' if value>=0 else '- ')+cash_fmt(abs(value))
            cash_lines=lambda label,value: [row(line,value if index==len(textwrap.wrap(str(label),label_width) or [''])-1 else '') for index,line in enumerate(textwrap.wrap(str(label),label_width) or [''])]
            out += ['RESUMEN DE VENTAS',*cash_lines('TOTAL VENTAS',cash_fmt(d['collected_sales_total'])),*cash_lines('Total facturado',cash_fmt(d['total_invoiced'])),*cash_lines('Ventas propias',cash_fmt(d['own_sales'])),*cash_lines('Servicios de terceros',cash_fmt(d['third_party_services'])),*cash_lines('Recaudado terceros',cash_fmt(d['third_party_collected'])),*cash_lines('Pagado a terceros','- '+cash_fmt(d['third_party_paid'])),*cash_lines('Pendiente global terceros',cash_fmt(d['third_party_pending'])),*cash_lines('Utilidad real',cash_fmt(d['real_profit'])),*cash_lines('Ventas netas efectivo',cash_fmt(d['cash_sales_net'])),*cash_lines('Ventas netas Nequi',cash_fmt(d['nequi_sales_net'])),*cash_lines('Ventas netas datafono',cash_fmt(d['card_sales_net'])),*cash_lines('Ventas fiadas',cash_fmt(d['credit_sales']))]
            for label,value in card_fees.summary_rows(d.get('card_totals')):
                out += [label] if value is None else cash_lines(label,f'$ {value/100:,.2f}')
            count=((d.get('card_totals') or {}).get('count') or {})
            if count.get('note'): out += wrap('Nota arqueo datáfono: '+count['note'])
            if d['cash_collections'] or d['nequi_collections'] or d['card_collections']:
                out += ['ABONOS RECIBIDOS',*cash_lines('Abonos en efectivo',cash_fmt(d['cash_collections'])),*cash_lines('Abonos por Nequi',cash_fmt(d['nequi_collections'])),*cash_lines('Abonos datafono',cash_fmt(d['card_collections']))]
            if d['cash_deposits_received'] or d['nequi_deposits_received'] or d['cash_deposits_returned'] or d['nequi_deposits_returned']:
                out += ['DEPOSITOS DE CLIENTES',*cash_lines('Recibidos efectivo',cash_fmt(d['cash_deposits_received'])),*cash_lines('Recibidos Nequi',cash_fmt(d['nequi_deposits_received'])),*cash_lines('Devueltos efectivo','- '+cash_fmt(d['cash_deposits_returned'])),*cash_lines('Devueltos Nequi','- '+cash_fmt(d['nequi_deposits_returned']))]
            if d['cash_payment_corrections'] or d['nequi_payment_corrections']:
                out += ['CORRECCIONES MEDIO PAGO',*cash_lines('Ajuste neto efectivo',signed(d['cash_payment_corrections'])),*cash_lines('Ajuste neto Nequi',signed(d['nequi_payment_corrections']))]
            out += ['CUADRE DE EFECTIVO',*cash_lines('Efectivo de ventas','+ '+cash_fmt(d['cash_sales'])),*cash_lines('Abonos en efectivo','+ '+cash_fmt(d['cash_collections'])),*cash_lines('Depositos recibidos','+ '+cash_fmt(d['cash_deposits_received'])),*cash_lines('Depositos devueltos','- '+cash_fmt(d['cash_deposits_returned'])),*cash_lines('Correcciones medio',signed(d['cash_payment_corrections'])),*cash_lines('Devoluciones efectivo','- '+cash_fmt(d['cash_refunds']))]
            for move in d['moves']:
                move_label='Salida / traslado efectivo' if move.get('kind')=='Ajuste efectivo y Nequi' else ('Entrada de efectivo' if move['amount']>=0 else 'Salida de efectivo')
                out += [*cash_lines(move_label,signed(move['amount'])),*wrap(move['reason']),*wrap(f"{move['created']} · {move['operator']}")]
            out += [*cash_lines('EFECTIVO ESPERADO SIN BASE',signed(d['expected_without_opening'])),*cash_lines('Base de apertura','+ '+cash_fmt(d['opening'])),*cash_lines('TOTAL A CONTAR EN CAJA',cash_fmt(d['expected_total']))]
            if d['closed']: out += [row('Efectivo contado',cash_fmt(d['counted'])),row('DIFERENCIA',signed(d['counted']-d['expected_total']))]
        out += ['-'*width,*centered('Gracias por su compra'),'','','']; return '\n'.join(out)
    def smtp_send(self,msg):
        host=os.getenv('POS_SMTP_HOST'); require(host,'Configure el correo SMTP en el servidor')
        port=int(os.getenv('POS_SMTP_PORT','587')); security=os.getenv('POS_SMTP_SECURITY','starttls').lower()
        smtp=(smtplib.SMTP_SSL(host,port,timeout=20,context=ssl.create_default_context()) if security=='ssl' else smtplib.SMTP(host,port,timeout=20))
        with smtp:
            if security=='starttls': smtp.starttls(context=ssl.create_default_context())
            if os.getenv('POS_SMTP_USER'): smtp.login(os.environ['POS_SMTP_USER'],os.environ['POS_SMTP_PASSWORD'])
            smtp.send_message(msg)
    def send_test_email(self,recipient):
        msg=EmailMessage(); msg['Subject']='Prueba de correo — Comercio Local'; msg['From']=f"{os.getenv('POS_SMTP_FROM_NAME','Comercio Local')} <{os.environ.get('POS_SMTP_FROM','')}>"; msg['To']=recipient; msg.set_content('La configuración de correo de Comercio Local funciona correctamente.'); self.smtp_send(msg)
    def send_queue(self,u,b):
        require(os.getenv('POS_SMTP_HOST'),'Configure el correo SMTP en el servidor; los mensajes siguen en cola')
        with self.connect() as db: queue=self.rows(db,"SELECT * FROM document_emails WHERE business_id=? AND status IN ('pending','error') ORDER BY id LIMIT 20",(b,))
        sent=0
        for item in queue:
            try:
                msg=EmailMessage(); msg['From']=f"{os.getenv('POS_SMTP_FROM_NAME','Comercio Local')} <{os.environ['POS_SMTP_FROM']}>"; msg['To']=item['recipient']
                if item['kind']=='quote':
                    msg['Subject']='Cotización solicitada — Comercio Local'; msg.set_content('Hola, adjuntamos la cotización solicitada. Quedamos atentos a cualquier inquietud.'); msg.add_attachment(self.quote_pdf(b,item['document_id']),maintype='application',subtype='pdf',filename=f"cotizacion-{item['document_id']:06d}.pdf")
                elif b==2:
                    msg['Subject']='Factura de venta ? Comercio Local'; msg.set_content('Hola, adjuntamos la factura comercial de su compra. Gracias por preferirnos.'); msg.add_attachment(self.invoice_pdf(b,item['document_id']),maintype='application',subtype='pdf',filename=f"factura-ferreteria-{item['document_id']:06d}.pdf")
                else:
                    msg['Subject']='Recibo de venta — Comercio Local'; msg.set_content('Adjuntamos su comprobante interno de venta.'); msg.add_attachment(self.receipt(b,'sale',item['document_id']).encode(),maintype='text',subtype='html',filename=f"recibo-{item['document_id']}.html")
                self.smtp_send(msg)
                status,error='sent',''; sent+=1
            except Exception as ex:
                print('SMTP',type(ex).__name__,str(ex),flush=True); status,error='error','No fue posible enviar. Verifique la configuración del correo.'
            with self.connect() as db: db.execute('UPDATE document_emails SET status=?,error=? WHERE id=?',(status,error,item['id']))
        return {'sent':sent,'attempted':len(queue)}

class Handler(BaseHTTPRequestHandler):
    store:Store
    attempts={}
    def log_message(self,fmt,*args): print('%s %s' % (self.address_string(),fmt%args),flush=True)
    def respond(self,status,payload,ctype='application/json; charset=utf-8',headers=None):
        body=json.dumps(payload,ensure_ascii=False).encode() if ctype.startswith('application/json') else payload if isinstance(payload,bytes) else str(payload).encode()
        self.send_response(status); self.send_header('Content-Type',ctype); self.send_header('Content-Length',str(len(body))); self.send_header('Cache-Control','no-store'); self.send_header('X-Content-Type-Options','nosniff'); self.send_header('X-Frame-Options','SAMEORIGIN'); self.send_header('Referrer-Policy','same-origin')
        for k,v in (headers or {}).items(): self.send_header(k,v)
        self.end_headers(); self.wfile.write(body)
    def do_GET(self): self.handle_request(False)
    def do_POST(self): self.handle_request(True)
    def handle_request(self,post):
        failure=None
        try:
            parsed=urlparse(self.path); path=parsed.path; q=parse_qs(parsed.query)
            if post:
                require(self.headers.get('X-POS-Request')=='1','Solicitud no autorizada')
                origin=self.headers.get('Origin'); require(not origin or urlparse(origin).netloc==self.headers.get('Host'),'Origen no permitido')
                n=int(self.headers.get('Content-Length','0')); require(0<n<=1048576,'Solicitud demasiado grande o vacía'); d=json.loads(self.rfile.read(n))
            else: d={}
            if path=='/api/status' and not post:
                with self.store.connect() as db: setup=not bool(db.execute('SELECT 1 FROM users WHERE active=1').fetchone())
                return self.respond(200,{'setup':setup,'version':'3.6.0'})
            if path=='/api/setup' and post: return self.respond(200,self.store.setup(d))
            if path=='/api/login' and post:
                key=self.client_address[0]; attempts=[x for x in self.attempts.get(key,[]) if x>time.time()-300]; require(len(attempts)<10,'Espere cinco minutos antes de intentar nuevamente'); attempts.append(time.time()); self.attempts[key]=attempts
                token=self.store.login(d); self.attempts[key]=[]; return self.respond(200,{'ok':True},headers={'Set-Cookie':f'pos_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200'})
            cookie=cookies.SimpleCookie(); cookie.load(self.headers.get('Cookie','')); token=cookie.get('pos_session'); token=token.value if token else ''; u=self.store.user(token)
            if path.startswith('/api/') or path in ('/receipt','/receipt.txt','/quote.pdf','/invoice','/invoice.pdf','/dispatch','/dispatch.txt','/labels-preview','/transport-clearance'):
                if not u: return self.respond(401,{'error':'Inicie sesión para continuar'})
                if path=='/api/logout' and post:
                    with self.store.connect() as db: db.execute('DELETE FROM sessions WHERE token=?',(token,))
                    return self.respond(200,{'ok':True},headers={'Set-Cookie':'pos_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'})
                allowed=json.loads(u['businesses']); b=int(q.get('business',[allowed[0]])[0]); require(b in allowed,'No tiene acceso a este negocio')
                if path=='/api/state' and not post: return self.respond(200,self.store.state(u,b,q.get('catalog',['1'])[0]!='0',q.get('details',['1'])[0]!='0',q.get('customers',['1'])[0]!='0'))
                if path=='/api/inventory-lots' and not post: return self.respond(200,self.store.inventory_lots(u,b))
                if path=='/api/catalog' and not post: return self.respond(200,self.store.catalog(b,q.get('after',[0])[0],q.get('since',[0])[0],q.get('limit',[30])[0]))
                if path=='/api/product-search' and not post: return self.respond(200,self.store.product_search(b,q.get('q',[''])[0],q.get('limit',[90])[0],q.get('exact',['0'])[0]=='1'))
                if path=='/api/logistics' and not post: return self.respond(200,logistics_state(self.store,u,b,q.get('search',[''])[0]))
                if path=='/api/hardware-deliveries' and not post: return self.respond(200,hardware.query(self.store,b,q))
                if path=='/api/dispatch-sale' and not post: return self.respond(200,sale_options(self.store,u,b,int(q['id'][0])))
                if path=='/api/logistics-command' and post: return self.respond(200,logistics_command(self.store,u,b,d['action'],d.get('data',{})))
                if path=='/api/card-fees' and not post: return self.respond(200,card_fees.report(self.store,u,b,q))
                if path=='/api/history' and not post: return self.respond(200,self.store.history(u,b,q.get('start',[today()])[0],q.get('end',[today()])[0]))
                if path=='/api/sales-history' and not post: return self.respond(200,self.store.sales_history(u,b,q.get('start',[today()])[0],q.get('end',[today()])[0],q.get('limit',['80'])[0],q.get('before',['0'])[0]))
                if path=='/api/stock-moves' and not post: return self.respond(200,self.store.stock_history(u,b,q.get('start',[today()])[0],q.get('end',[today()])[0],q.get('q',[''])[0],q.get('type',[''])[0],q.get('limit',['500'])[0]))
                if path=='/api/customer-statement' and not post: return self.respond(200,self.store.customer_statement(u,b,int(q.get('id',['0'])[0])))
                if path=='/api/dairy' and not post: require(b==1,'Módulo disponible en mini market'); return self.respond(200,dairy_state(self.store,u,q.get('start',[today()])[0],q.get('end',[today()])[0]))
                if path=='/api/dairy-command' and post: require(b==1,'Módulo disponible en mini market'); return self.respond(200,dairy_command(self.store,u,d['action'],d.get('data',{})))
                if path=='/api/dairy-report.xlsx' and not post:
                    require(b==1,'Módulo disponible en mini market'); start=q.get('start',[today()])[0]; end=q.get('end',[today()])[0]; dairy=dairy_state(self.store,u,start,end)
                    with self.store.connect() as db: business=self.store.one(db,'SELECT * FROM businesses WHERE id=1')
                    columns=['Fecha','Venta','Producto','Cantidad','Unidad','Precio aplicado','Importe','Medio de pago','Usuario','Estado']; items=[[x['created'],x['sale_number'],x['name'],(x['qty']-x['returned_qty'])/1000,x['unit'],x['price'],x['total']-x['returned_amount'],x['payment_methods'],x['operator'],x['status']] for x in dairy['lines']]
                    output=report_xlsx(business,u,'Control de lácteos caseros',start,end,columns,items,(5,6),(6,)); return self.respond(200,output,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',{'Content-Disposition':f'attachment; filename="Lacteos_{start}_{end}.xlsx"'})
                if path=='/api/finance' and not post: return self.respond(200,finance_state(self.store,u,b,q.get('start',['2000-01-01'])[0],q.get('end',['2999-12-31'])[0]))
                if path=='/api/finance-command' and post: return self.respond(200,finance_command(self.store,u,b,d['action'],d.get('data',{})))
                if path=='/api/transport-services' and not post:
                    from transport import state as transport_state
                    return self.respond(200,transport_state(self.store,u,b,q.get('start',[''])[0],q.get('end',[''])[0]))
                if path=='/api/transport-command' and post:
                    from transport import command as transport_command
                    return self.respond(200,transport_command(self.store,u,b,d['action'],d.get('data',{})))
                if path=='/api/finance-report.xlsx' and not post:
                    start=q.get('start',['2000-01-01'])[0]; end=q.get('end',['2999-12-31'])[0]; kind=q.get('kind',['movements'])[0]; f=finance_state(self.store,u,b,start,end)
                    with self.store.connect() as db:
                        from finance import permission; permission(db,u,b,'report'); business=self.store.one(db,'SELECT * FROM businesses WHERE id=?',(b,))
                    specs={'movements':('Movimientos financieros',['Fecha','Cuenta','Tipo','Concepto','Entrada','Salida','Saldo','Usuario'],[[x['effective_date'],x['account'],x['kind'],x['concept'],x['amount'] if x['direction']>0 else 0,x['amount'] if x['direction']<0 else 0,x['balance_after'],x['operator']] for x in f['movements']],(4,5,6)),'invoices':('Facturas de compra',['Fecha','Factura','Proveedor','Descripción','Total','Pagado','Saldo','Estado'],[[x['invoice_date'],x['number'],x['supplier'],x['description'],x['total'],x['paid'],x['total']-x['paid'],x['status']] for x in f['invoices']],(4,5,6)),'payroll':('Nómina',['Período','Empleado','Neto','Pagado','Saldo','Estado'],[[x['period'],x['employee'],x['net_total'],x['paid'],x['net_total']-x['paid'],x['status']] for x in f['payrolls']],(2,3,4)),'profits':('Utilidades',['Período','Utilidad','Fondo','Reinversión','Disponible','Restante'],[[x['period'],x['profit'],x['distribution_fund'],x['reinvestment'],x['available_distribution'],x['remaining_profit']] for x in f['profits']],(1,2,3,4,5))}
                    require(kind in specs,'Reporte financiero inválido'); title,columns,items,money_columns=specs[kind]; output=report_xlsx(business,u,title,start,end,columns,items,money_columns,money_columns)
                    return self.respond(200,output,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',{'Content-Disposition':f'attachment; filename="Contabilidad_{kind}_{b}.xlsx"'})
                if path=='/api/analytics' and not post: return self.respond(200,self.store.analytics(u,b,q.get('start',[today()])[0],q.get('end',[today()])[0]))
                if path=='/api/quote' and not post:
                    with self.store.connect() as db: result=self.store.scoped(db,'quotes',int(q['id'][0]),b)
                    result['lines']=json.loads(result['lines']); return self.respond(200,result)
                if path=='/api/sale-return-options' and not post:
                    with self.store.connect() as db:
                        result=self.store.scoped(db,'sales',int(q['id'][0]),b)
                        lines=self.store.rows(db,'SELECT l.*,p.track_inventory,COALESCE(q.pending,0) pending_delivery,COALESCE((SELECT SUM(sr.qty) FROM sales_return_lines sr WHERE sr.sale_line_id=l.id),0) returned_qty FROM sale_lines l JOIN products p ON p.id=l.product_id LEFT JOIN hardware_delivery_quantities q ON q.id=l.id WHERE l.sale_id=? ORDER BY l.id',(result['id'],))
                    result['lines']=[line for line in lines if line['returned_qty']<line['qty']]
                    return self.respond(200,result)
                if path=='/api/command' and post:
                    action=d['action']; payload=d.get('data',{})
                    if action in {'sale','initial_stock','receive','waste','void_sale','void_purchase','purchase_return','manual_purchase_return','sale_return','hardware_deliver'}: failure=(u,b,action,payload)
                    result=self.store.command(u,b,action,payload); failure=None
                    return self.respond(200,result)
                if path=='/api/send-emails' and post: return self.respond(200,self.store.send_queue(u,b))
                if path in ('/receipt','/receipt.txt') and not post and q.get('kind')==['hardware_delivery']:
                    as_html=path=='/receipt'
                    return self.respond(200,hardware.receipt(self.store,b,int(q['id'][0]),as_html),
                                        'text/html; charset=utf-8' if as_html else 'text/plain; charset=utf-8')
                if path=='/receipt' and not post: return self.respond(200,self.store.receipt(b,q['kind'][0],int(q['id'][0])),'text/html; charset=utf-8')
                if path=='/receipt.txt' and not post: return self.respond(200,self.store.receipt_text(b,q['kind'][0],int(q['id'][0])),'text/plain; charset=utf-8')
                if path=='/dispatch' and not post: return self.respond(200,dispatch_receipt(self.store,b,int(q['id'][0])),'text/html; charset=utf-8')
                if path=='/dispatch.txt' and not post: return self.respond(200,dispatch_receipt(self.store,b,int(q['id'][0]),True),'text/plain; charset=utf-8')
                if path=='/labels-preview' and post: return self.respond(200,labels_html(self.store,b,d),'text/html; charset=utf-8')
                if path=='/quote.pdf' and not post:
                    data=self.store.quote_pdf(b,int(q['id'][0])); return self.respond(200,data,'application/pdf',{'Content-Disposition':f'attachment; filename="cotizacion-{int(q["id"][0]):06d}.pdf"'})
                if path=='/invoice' and not post:
                    return self.respond(200,self.store.invoice(b,int(q['id'][0])),'text/html; charset=utf-8')
                if path=='/invoice.pdf' and not post:
                    invoice_id=int(q['id'][0]); data=self.store.invoice_pdf(b,invoice_id)
                    return self.respond(200,data,'application/pdf',{'Content-Disposition':f'attachment; filename="factura-ferreteria-{invoice_id:06d}.pdf"'})
                if path=='/transport-clearance' and not post:
                    from transport import clearance
                    return self.respond(200,clearance(self.store,b,int(q['id'][0])),'text/html; charset=utf-8')
                if path=='/api/backup' and not post:
                    self.store.admin(u); target=self.store.path.parent/'backups'; target.mkdir(exist_ok=True); file=target/f'comercio-{datetime.now().strftime("%Y%m%d-%H%M%S")}-{secrets.token_hex(3)}.sqlite3'
                    with self.store.connect() as src,closing(sqlite3.connect(file)) as dest: src.backup(dest)
                    return self.respond(200,file.read_bytes(),'application/octet-stream',{'Content-Disposition':f'attachment; filename="{file.name}"'})
                if path=='/api/inventory.xlsx' and not post:
                    category=clean(q.get('category',[''])[0]); status=clean(q.get('status',[''])[0]); search=clean(q.get('search',[''])[0]); in_stock=q.get('in_stock',['0'])[0]=='1'
                    business,items=self.store.inventory_report(u,b,category,status,search,in_stock); filters='; '.join(x for x in [f'Categoría: {category}' if category else '',f'Estado: {status}' if status else '',f'Producto: {search}' if search else '','Solo con existencia' if in_stock else ''] if x)
                    data=inventory_xlsx(business,u,items,filters); name=re.sub(r'[^A-Za-z0-9]+','_',business['name']).strip('_')
                    return self.respond(200,data,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',{'Content-Disposition':f'attachment; filename="Inventario_Disponible_{name}_{today()}.xlsx"'})
                if path=='/api/report.xlsx' and not post:
                    start=q.get('start',[today()])[0]; end=q.get('end',[today()])[0]; kind=clean(q.get('kind',['ventas'])[0]); business,title,columns,rows,money_cols,totals=self.store.report_rows(u,b,kind,start,end); data=report_xlsx(business,u,title,start,end,columns,rows,money_cols,totals); name=re.sub(r'[^A-Za-z0-9]+','_',business['name']).strip('_')
                    return self.respond(200,data,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',{'Content-Disposition':f'attachment; filename="{kind.title()}_{name}_{start}_{end}.xlsx"'})
                if path=='/api/export' and not post:
                    self.store.admin(u); kind=q.get('kind',['sales'])[0]; require(kind in ('sales','stock_moves','payments','top','debts','cash_moves','audit'),'Reporte inválido'); data=self.store.history(u,b,q.get('start',[today()])[0],q.get('end',[today()])[0])[kind]
                    out=io.StringIO(); writer=csv.writer(out,delimiter=';')
                    if data:
                        labels={'id':'ID','number':'Número','created':'Fecha y hora','customer':'Cliente','operator':'Vendedor','total':'Total','cost':'Costo','debt':'Saldo pendiente','status':'Estado','due':'Vencimiento','name':'Producto','sku':'SKU','barcode':'Código de barras','unit':'Unidad','qty':'Cantidad del movimiento','margin':'Utilidad bruta','method':'Método de pago','kind':'Tipo de movimiento','amount':'Valor','reference':'Documento / referencia','supplier':'Proveedor','action':'Acción','detail':'Detalle','reason':'Motivo','balance_before':'Existencia anterior','balance_after':'Existencia posterior','request_id':'Identificador de operación','note':'Observación','cash_id':'Caja'}
                        writer.writerow([labels.get(k,k.replace('_',' ').capitalize()) for k in data[0].keys()])
                        for row in data:
                            writer.writerow([("'"+v if isinstance(v,str) and v.startswith(('=','+','-','@','\t','\r')) else v) for v in row.values()])
                    return self.respond(200,('\ufeff'+out.getvalue()).encode('utf-8'),'text/csv; charset=utf-8',{'Content-Disposition':f'attachment; filename="{kind}-{b}.csv"'})
                return self.respond(404,{'error':'Ruta no encontrada'})
            require(not post,'Ruta inválida')
            if path.startswith('/images/'):
                image_root=(ROOT/'public'/'images').resolve(); file=(image_root/path.removeprefix('/images/')).resolve()
                require(file.is_relative_to(image_root) and file.suffix.lower() in ('.jpg','.jpeg','.png','.webp','.svg') and file.is_file(),'Imagen no encontrada')
                return self.respond(200,file.read_bytes(),{'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml'}[file.suffix.lower()])
            files={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/style.css':'style.css','/favicon.svg':'favicon.svg','/sw.js':'sw.js','/manifest.webmanifest':'manifest.webmanifest'}
            if path not in files: return self.respond(404,'No encontrado','text/plain')
            file=ROOT/'public'/files[path]; ctype={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.webmanifest':'application/manifest+json'}[file.suffix]
            return self.respond(200,file.read_bytes(),ctype)
        except (ValueError,KeyError,TypeError,sqlite3.IntegrityError) as ex:
            msg='Referencia o código duplicado, o dato que incumple una restricción' if isinstance(ex,sqlite3.IntegrityError) else str(ex)
            if failure: self.store.audit_failure(*failure,msg)
            self.respond(400,{'error':msg})
        except Exception as ex:
            if failure: self.store.audit_failure(*failure,str(ex))
            print(type(ex).__name__,str(ex),flush=True); self.respond(500,{'error':'No fue posible completar la operación. Los cambios no confirmados se revierten.'})

def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--port',type=int,default=8765); parser.add_argument('--host',default='127.0.0.1'); parser.add_argument('--data',default=str(ROOT/'data'/'comercio.sqlite3')); args=parser.parse_args()
    Handler.store=Store(args.data); server=ThreadingHTTPServer((args.host,args.port),Handler)
    print(f'Comercio Local: http://{args.host}:{args.port}',flush=True)
    try: server.serve_forever()
    except KeyboardInterrupt: pass
    finally: server.server_close()
if __name__=='__main__': main()
