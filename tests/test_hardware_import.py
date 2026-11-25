import tempfile
import unittest
import importlib.util
from pathlib import Path

from server import Store

HAS_OPENPYXL=importlib.util.find_spec('openpyxl') is not None
if HAS_OPENPYXL:
    from openpyxl import Workbook
    from scripts.import_hardware_inventory import load_products, sql_statements, import_local


@unittest.skipUnless(HAS_OPENPYXL,'openpyxl no esta instalado en este interprete')
class HardwareInventoryImportTest(unittest.TestCase):
    def create_excel(self, path, cable_qty=2.5):
        workbook=Workbook();sheet=workbook.active;sheet.title='Productos'
        sheet.append(['Nombre del Producto','UM','Precio de venta','Costo','inventario'])
        sheet.append(['Martillo de una','UND',25000,14000,5])
        sheet.append(['Cable encauchetado','Metro',3500,2100,cable_qty])
        sheet.append(['Producto sin valores','UN','','',''])
        workbook.save(path);workbook.close()

    def test_loads_hardware_units_and_generates_additive_d1_sql(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'INVENTARIO FERRETERIA.xlsx';self.create_excel(path)
            products=load_products(path)
            self.assertEqual([(item.unit,item.qty,item.price_basis) for item in products],[('und',5,1),('m',2500,1000),('und',0,1)])
            self.assertEqual((products[2].price,products[2].cost),(0,0))
            sql=sql_statements(products)
            self.assertIn('business_id=2',sql);self.assertIn('FERR-IMPORT-',sql)
            self.assertIn('balance_before',sql);self.assertIn('balance_after',sql)
            self.assertNotIn('DELETE FROM',sql)

    def test_duplicate_names_are_consolidated_and_quantities_are_added(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'INVENTARIO FERRETERIA.xlsx'
            workbook=Workbook();sheet=workbook.active;sheet.title='Productos'
            sheet.append(['Nombre del Producto','UM','Precio de venta','Costo','inventario'])
            sheet.append(['GRATA TALADRO','UND',12000,7000,2])
            sheet.append(['GRATA   TALADRO','UN',12500,7500,3])
            workbook.save(path);workbook.close()
            products=load_products(path)
            self.assertEqual(len(products),1)
            self.assertEqual((products[0].qty,products[0].price,products[0].cost),(5,1250000,750000))
            self.assertEqual(products[0].source_rows,(2,3))

    def test_local_import_creates_master_stock_and_does_not_duplicate_same_rows(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);path=root/'INVENTARIO FERRETERIA.xlsx';database=root/'commerce.sqlite3';self.create_excel(path)
            store=Store(database);store.setup({'username':'admin','name':'Administrador','password':'1234'})
            products=load_products(path);first=import_local(products,database);second=import_local(products,database)
            self.assertEqual((first[1],first[2]),(3,2));self.assertEqual((second[1],second[2]),(3,0))
            with store.connect() as db:
                self.assertEqual(db.execute('SELECT COUNT(*) FROM products WHERE business_id=2').fetchone()[0],3)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM lots WHERE business_id=2').fetchone()[0],2)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM stock_moves WHERE business_id=2').fetchone()[0],2)
                quantities={row['name']:row['qty'] for row in db.execute('SELECT p.name,SUM(l.qty) qty FROM products p LEFT JOIN lots l ON l.product_id=p.id WHERE p.business_id=2 GROUP BY p.id')}
                self.assertEqual(quantities['Martillo de una'],5);self.assertEqual(quantities['Cable encauchetado'],2500)

    def test_generated_d1_sql_is_valid_and_keeps_businesses_separate(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);path=root/'INVENTARIO FERRETERIA.xlsx';database=root/'commerce.sqlite3';self.create_excel(path)
            store=Store(database);store.setup({'username':'admin','name':'Administrador','password':'1234'})
            with store.connect() as db: supermarket_before=db.execute('SELECT COUNT(*) FROM products WHERE business_id=1').fetchone()[0]
            sql=sql_statements(load_products(path))
            with store.connect() as db:
                db.executescript(sql);db.executescript(sql)
            with store.connect() as db:
                self.assertEqual(db.execute('SELECT COUNT(*) FROM products WHERE business_id=1').fetchone()[0],supermarket_before)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM products WHERE business_id=2').fetchone()[0],3)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM lots WHERE business_id=2').fetchone()[0],2)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM stock_moves WHERE business_id=2').fetchone()[0],2)

    def test_changed_inventory_row_adds_a_new_traceable_entry(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);path=root/'INVENTARIO FERRETERIA.xlsx';database=root/'commerce.sqlite3';self.create_excel(path,2)
            store=Store(database);store.setup({'username':'admin','name':'Administrador','password':'1234'})
            import_local(load_products(path),database);self.create_excel(path,3);result=import_local(load_products(path),database)
            self.assertEqual(result[2],1)
            with store.connect() as db:
                cable=db.execute("SELECT id FROM products WHERE business_id=2 AND name='Cable encauchetado'").fetchone()['id']
                self.assertEqual(db.execute('SELECT SUM(qty) FROM lots WHERE product_id=?',(cable,)).fetchone()[0],5000)
                moves=[tuple(row) for row in db.execute('SELECT balance_before,balance_after FROM stock_moves WHERE product_id=? ORDER BY id',(cable,))]
                self.assertEqual(moves,[(0,2000),(2000,5000)])


if __name__=='__main__': unittest.main(verbosity=2)
