import sqlite3
import tempfile
import unittest
import re
from pathlib import Path

from server import Store


ROOT=Path(__file__).resolve().parents[1]
SQL_FILE=ROOT/'cloudflare'/'delete-hardware-inventory.sql'
PS_FILE=ROOT/'scripts'/'delete-hardware-inventory-cloud.ps1'


class HardwareDeleteTest(unittest.TestCase):
    def test_sql_deletes_only_hardware_products_and_inventory(self):
        sql=SQL_FILE.read_text(encoding='utf-8')
        self.assertNotIn('business_id=1;',sql)
        self.assertNotIn('DELETE FROM sales',sql)
        self.assertNotIn('DELETE FROM sale_lines',sql)
        with tempfile.TemporaryDirectory() as folder:
            database=Path(folder)/'commerce.sqlite3';store=Store(database)
            store.setup({'username':'admin','name':'Administrador','password':'1234'})
            with store.connect() as db:
                minimarket_before=db.execute('SELECT COUNT(*) FROM products WHERE business_id=1').fetchone()[0]
                user_id=db.execute('SELECT id FROM users LIMIT 1').fetchone()[0]
                product=db.execute("INSERT INTO products(business_id,sku,name,unit,price,price_basis,current_cost) VALUES(2,'PRUEBA-FERR','Martillo','und',100000,1,50000)").lastrowid
                lot=db.execute("INSERT INTO lots(business_id,product_id,code,qty,cost,cost_basis,supplier,reference,created,original_qty,status) VALUES(2,?,'FERR-TEST',5,50000,1,'Inicial','Prueba','2026-11-16T12:00:00Z',5,'Activo')",(product,)).lastrowid
                db.execute("INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,balance_before,balance_after,note,request_id) VALUES(2,?,?,?,'2026-11-16T12:00:00Z',5,'Inventario inicial','FERR-TEST',50000,1,0,5,'Prueba','delete-test')",(product,lot,user_id))
            connection=sqlite3.connect(database)
            try: connection.executescript(sql)
            finally: connection.close()
            with store.connect() as db:
                self.assertEqual(db.execute('SELECT COUNT(*) FROM products WHERE business_id=2').fetchone()[0],0)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM lots WHERE business_id=2').fetchone()[0],0)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM stock_moves WHERE business_id=2').fetchone()[0],0)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM products WHERE business_id=1').fetchone()[0],minimarket_before)

    def test_cloud_script_guards_documents_before_deleting(self):
        script=PS_FILE.read_text(encoding='utf-8')
        for table in ('sale_lines','dispatch_lines','sales_return_lines','purchase_lines','purchase_return_lines'):
            self.assertIn(table,script)
        self.assertIn('business_id=2',script)
        self.assertNotRegex(script,re.compile(r'DELETE\s+FROM[^\r\n;]*business_id\s*=\s*1',re.IGNORECASE))


if __name__=='__main__': unittest.main(verbosity=2)
