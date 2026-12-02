import sys, unittest, uuid, json
import io, zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from server import Store, today, date, timedelta, quantity, money
from excel_report import inventory_xlsx, report_xlsx

class CommerceTests(unittest.TestCase):
    def setUp(self):
        self.path=Path(__file__).parent/f'.test-{uuid.uuid4().hex}.sqlite3'; self.store=Store(self.path,seed_catalog=False)
        self.store.setup({'username':'admin','name':'Pruebas','password':'1234'})
        self.u=self.store.user(self.store.login({'username':'admin','password':'1234'}))
        self.run_cmd('open_cash',{'opening':100000})
    def tearDown(self):
        for suffix in ('','-wal','-shm'):
            try: Path(str(self.path)+suffix).unlink(missing_ok=True)
            except PermissionError: pass
    def run_cmd(self,action,data,b=1,user=None): return self.store.command(user or self.u,b,action,data)
    def product(self,name='Arroz',unit='und',price=5000,b=1):
        return self.run_cmd('product',{'sku':uuid.uuid4().hex,'name':name,'unit':unit,'price':price},b)['id']
    def lot(self,p,qty=10,cost=3000,expiry=None,b=1):
        return self.run_cmd('receive',{'product_id':p,'code':uuid.uuid4().hex,'supplier':'Proveedor','qty':qty,'cost':cost,'expires':expiry},b)['id']
    def sale(self,p,qty=1,pay=5000,**extra):
        return self.run_cmd('sale',{'request_id':uuid.uuid4().hex,'lines':[{'product_id':p,'qty':qty}],'payments':[{'method':'Efectivo','amount':pay}],**extra})
    def test_card_fee_sale_closure_refund_and_settings_history(self):
        from card_fees import calculate, totals

        p = self.product(price=2000)
        self.lot(p, 5)
        setting = dict(self.store.state(self.u,1)['card_fee_settings'],enabled=1,pass_through=1,authorized=True)
        first = self.run_cmd('card_fee_settings',setting)['id']
        self.assertFalse(self.store.state(self.u,2)['card_fee_settings']['pass_through'])
        fee = calculate(200000, setting)
        self.assertEqual((fee['gross'],fee['net']), (240100,200039))
        payload = {'request_id':uuid.uuid4().hex,'lines':[{'product_id':p,'qty':2}],
                   'payments':[{'method':'Datáfono','amount':2000},{'method':'Efectivo','amount':2000}],
                   'card_fee':dict(fee,setting_id=first)}
        sale = self.run_cmd('sale',payload)
        self.assertEqual(self.run_cmd('sale',payload)['id'],sale['id'])
        receipt_html=self.store.receipt(1,'sale',sale['id']); receipt_text=self.store.receipt_text(1,'sale',sale['id'])
        self.assertIn('TOTAL VENTA $ 4,000',receipt_html)
        self.assertIn('COMISIÓN',receipt_html); self.assertNotIn('Total por datáfono',receipt_html)
        self.assertIn('TOTAL VENTA',receipt_text); self.assertIn('COMISIÓN',receipt_text)
        self.assertIn('TOTAL PAGADO',receipt_text)
        self.run_cmd('card_fee_settings',dict(setting,pass_through=0))
        with self.assertRaisesRegex(ValueError,'Actualice'):
            self.run_cmd('sale',dict(payload,request_id=uuid.uuid4().hex))
        synced = self.run_cmd('sale',dict(payload,request_id=uuid.uuid4().hex,_card_offline=True))
        self.run_cmd('void_sale',{'sale_id':synced['id'],'reason':'Anulación de prueba'})
        cash = self.store.state(self.u,1)['cash']
        self.assertEqual(cash['expected'],10200000)
        self.assertEqual(cash['card_sales_net'],200000)
        self.assertEqual(cash['collected_sales_total'],400000)
        with self.store.connect() as db:
            history=self.store.rows(db,'SELECT * FROM card_fee_transactions ORDER BY id')
            self.assertEqual([(x['setting_id'],x['gross']) for x in history],[(first,240100),(first,240100)])
            summary=totals(self.store,db,1,cash=cash['id'])
            self.assertEqual((summary['gross'],summary['refunds'],summary['surcharge']),(480200,200000,80200))
        closed=self.run_cmd('close_cash',{'counted':102000,'card_counted':4803})
        self.assertEqual(closed['card_count'],{'expected':480200,'counted':480300,'difference':100})
        self.assertEqual(closed['difference'],0)
        self.assertIn('ARQUEO DE DATÁFONO',self.store.receipt_text(1,'cash',cash['id']))
        self.assertIn('Comisiones financieras',self.store.receipt(1,'cash',cash['id']))
        self.assertIn('VENTAS POR DATÁFONO',self.store.receipt_text(1,'cash',cash['id']))
        self.assertIn('Ventas netas datafono',self.store.receipt_text(1,'cash',cash['id']))

    def test_product_without_inventory_asks_price_and_never_moves_stock(self):
        product = self.run_cmd('product', {
            'sku': uuid.uuid4().hex, 'name': 'Servicio a medida', 'unit': 'und',
            'price': 0, 'track_inventory': False, 'fixed_price': False,
        })['id']
        saved = next(item for item in self.store.state(self.u, 1)['products'] if item['id'] == product)
        self.assertEqual(saved['track_inventory'], 0)
        sale = self.run_cmd('sale', {
            'request_id': uuid.uuid4().hex,
            'lines': [{'product_id': product, 'qty': 3, 'price': 2500}],
            'payments': [{'method': 'Efectivo', 'amount': 7500}],
        })
        with self.store.connect() as db:
            line = self.store.one(db, 'SELECT qty,price,total,allocations FROM sale_lines WHERE sale_id=?', (sale['id'],))
            self.assertEqual((line['qty'], line['price'], line['total'], line['allocations']), (3, 250000, 750000, '[]'))
            self.assertEqual(db.execute('SELECT COUNT(*) FROM stock_moves WHERE product_id=?', (product,)).fetchone()[0], 0)
        with self.assertRaisesRegex(ValueError, 'no maneja inventario'):
            self.run_cmd('receive', {'product_id': product, 'qty': 1, 'cost': 1000})

    def test_third_party_service_sale_and_payout_are_separate_and_idempotent(self):
        quote_product = self.run_cmd('product', {
            'sku': uuid.uuid4().hex, 'name': 'Flete cotizado', 'unit': 'und',
            'price': 0, 'fixed_price': False, 'third_party': True,
        }, 2)['id']
        quote = self.run_cmd('quote', {
            'valid_until': today(), 'lines': [{'product_id': quote_product, 'qty': 1, 'price': 50000, 'third_party_name': 'Conductor cotización'}],
        }, 2)
        with self.store.connect() as db:
            quoted = json.loads(db.execute('SELECT lines FROM quotes WHERE id=?', (quote['id'],)).fetchone()['lines'])[0]
            self.assertEqual((quoted['third_party'], quoted['track_inventory'], quoted['fixed_price'], quoted['total']), (1, 0, 0, 5000000))

        product = self.run_cmd('product', {
            'sku': uuid.uuid4().hex, 'name': 'Transporte de tercero', 'unit': 'und',
            'price': 0, 'track_inventory': True, 'fixed_price': False,
            'third_party': True,
        })['id']
        saved = next(item for item in self.store.state(self.u, 1)['products'] if item['id'] == product)
        self.assertEqual((saved['track_inventory'], saved['fixed_price'], saved['third_party']), (0, 0, 1))

        sale = self.run_cmd('sale', {
            'request_id': uuid.uuid4().hex,
            'lines': [{'product_id': product, 'qty': 1, 'price': 12000}],
            'payments': [{'method': 'Efectivo', 'amount': 12000}],
        })
        state = self.store.state(self.u, 1)
        self.assertEqual(state['cash']['total_invoiced'], 1200000)
        self.assertEqual(state['cash']['own_sales'], 0)
        self.assertEqual(state['cash']['third_party_services'], 1200000)
        self.assertEqual(state['cash']['third_party_pending'], 1200000)
        self.assertEqual(state['cash']['real_profit'], 0)
        self.assertEqual(state['third_party_pending'][0]['sale_id'], sale['id'])

        request_id = uuid.uuid4().hex
        payment = {
            'request_id': request_id, 'sale_id': sale['id'], 'beneficiary': 'Transportador',
            'amount': 5000, 'method': 'Efectivo', 'note': 'Abono parcial',
        }
        first = self.run_cmd('third_party_payment', payment)
        repeated = self.run_cmd('third_party_payment', payment)
        self.assertEqual(first['id'], repeated['id'])
        self.assertEqual(first['pending'], 700000)
        after = self.store.state(self.u, 1)
        self.assertEqual(after['cash']['third_party_paid'], 500000)
        self.assertEqual(after['cash']['third_party_pending'], 700000)
        self.assertEqual(after['cash']['expected'], 10700000)
        self.assertEqual(after['third_party_pending'][0]['pending'], 700000)

        with self.store.connect() as db:
            line = self.store.one(db, 'SELECT third_party,cost,allocations FROM sale_lines WHERE sale_id=?', (sale['id'],))
            self.assertEqual((line['third_party'], line['cost'], line['allocations']), (1, 0, '[]'))
            self.assertEqual(db.execute('SELECT COUNT(*) FROM stock_moves WHERE product_id=?', (product,)).fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM third_party_payments WHERE request_id=?', (request_id,)).fetchone()[0], 1)
        self.assertIn('SERVICIO DE TERCERO', self.store.receipt_text(1, 'sale', sale['id']))
        with self.assertRaisesRegex(ValueError, 'supera el saldo'):
            self.run_cmd('third_party_payment', {
                **payment, 'request_id': uuid.uuid4().hex, 'amount': 7001,
            })
        with self.assertRaisesRegex(ValueError, 'entregó dinero al tercero'):
            self.run_cmd('void_sale', {'sale_id': sale['id'], 'reason': 'Intento inválido'})

    def test_hardware_transport_service_payment_and_clearance_are_idempotent(self):
        import transport

        self.run_cmd('open_cash', {'opening': 500000}, 2)
        product = self.run_cmd('product', {
            'sku': 'TRANSPORTE-TEST', 'name': 'Servicio de transporte de terceros',
            'unit': 'und', 'price': 0, 'fixed_price': False, 'third_party': True,
        }, 2)['id']
        sale = self.run_cmd('sale', {
            'request_id': uuid.uuid4().hex,
            'lines': [{'product_id': product, 'qty': 1, 'price': 12000, 'third_party_name': 'Carlos Conductor'}],
            'payments': [{'method': 'Efectivo', 'amount': 12000}],
        }, 2)
        service = transport.state(self.store, self.u, 2)['services'][0]
        self.assertEqual((service['sale_id'], service['provider_name'], service['status']), (sale['id'], 'Carlos Conductor', 'Pendiente de pago'))
        request = uuid.uuid4().hex
        payment = {'id': service['id'], 'origin': 'Caja actual', 'method': 'Efectivo', 'paid_at': today(), 'request_id': request}
        first = transport.command(self.store, self.u, 2, 'complete', payment)
        second = transport.command(self.store, self.u, 2, 'complete', payment)
        self.assertEqual(first['id'], second['id'])
        self.assertIn('PAZ Y SALVO · SERVICIO DE TRANSPORTE', transport.clearance(self.store, 2, service['id']))
        self.assertIn('Carlos Conductor', self.store.receipt_text(2, 'sale', sale['id']))
        with self.store.connect() as db:
            line = self.store.one(db, 'SELECT id FROM sale_lines WHERE sale_id=?', (sale['id'],))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM cash_moves WHERE kind='Pago transporte tercero'").fetchone()[0], 1)
        with self.assertRaisesRegex(ValueError, 'entregó dinero al tercero'):
            self.run_cmd('sale_return', {'request_id': uuid.uuid4().hex, 'sale_id': sale['id'], 'lines': [{'sale_line_id': line['id'], 'qty': 1}], 'method': 'Efectivo', 'reason': 'Intento posterior al pago'}, 2)
        with self.assertRaisesRegex(ValueError, 'módulo Servicios de transporte'):
            self.run_cmd('third_party_payment', {'request_id': uuid.uuid4().hex, 'sale_id': sale['id'], 'beneficiary': 'Otro', 'amount': 100, 'method': 'Efectivo'}, 2)

    def test_historical_transport_is_recovered_and_completed_without_outflow(self):
        import transport

        self.run_cmd('open_cash', {'opening': 500000}, 2)
        product = self.run_cmd('product', {
            'sku': 'TRANSPORTE-HIST', 'name': 'Flete histórico', 'unit': 'und',
            'price': 0, 'fixed_price': False, 'third_party': True,
        }, 2)['id']
        sale = self.run_cmd('sale', {
            'request_id': uuid.uuid4().hex,
            'lines': [{'product_id': product, 'qty': 1, 'price': 35000, 'third_party_name': 'Transportes del Norte'}],
            'payments': [{'method': 'Efectivo', 'amount': 35000}],
        }, 2)
        with self.store.connect() as db:
            db.execute('DELETE FROM transport_services WHERE sale_id=?', (sale['id'],))
        state = transport.state(self.store, self.u, 2, today(), today())
        self.assertEqual(len(state['services']), 1)
        service = state['services'][0]
        self.assertEqual((service['sale_id'], service['sale_created']), (sale['id'], service['service_date']))
        self.assertEqual(len(transport.state(self.store, self.u, 2, today(), today())['services']), 1)
        self.assertEqual(transport.state(self.store, self.u, 2, '2000-01-01', '2000-01-01')['services'], [])
        request = uuid.uuid4().hex
        data = {'id': service['id'], 'method': 'Nequi', 'paid_at': today(), 'note': 'Pagado antes de activar el módulo', 'request_id': request}
        first = transport.command(self.store, self.u, 2, 'complete_historical', data)
        second = transport.command(self.store, self.u, 2, 'complete_historical', data)
        self.assertEqual(first['id'], second['id'])
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM cash_moves WHERE business_id=2').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM finance_movements WHERE business_id=2').fetchone()[0], 0)
        updated = transport.state(self.store, self.u, 2, today(), today())['services'][0]
        self.assertEqual((updated['status'], updated['historical_payment'], updated['origin']), ('Completado', 1, 'Pagado anteriormente'))
        clearance = transport.clearance(self.store, 2, service['id'])
        self.assertIn('Pagado anteriormente (sin egreso)', clearance)
        self.assertIn('Pagado antes de activar el módulo', clearance)
        self.assertEqual(self.store.state(self.u, 2)['cash']['third_party_pending'], 0)
        with self.assertRaisesRegex(ValueError, 'registró el pago'):
            self.run_cmd('void_sale', {'sale_id': sale['id'], 'reason': 'No debe anularse'}, 2)

    def test_sales_history_real_profit_uses_historical_cost_and_returns(self):
        product = self.product('Producto rentable', price=5000)
        self.lot(product, qty=4, cost=3000)
        sale = self.sale(product, qty=2, pay=10000)
        with self.store.connect() as db:
            line = self.store.one(db, 'SELECT id FROM sale_lines WHERE sale_id=?', (sale['id'],))
        self.run_cmd('sale_return', {
            'request_id': uuid.uuid4().hex, 'sale_line_id': line['id'], 'qty': 1,
            'method': 'Nequi', 'reason': 'Devolución de prueba', 'restock': True,
        })
        saved = self.store.history(self.u, 1, today(), today())['sales'][0]
        self.assertEqual((saved['total'], saved['cost']), (1000000, 600000))
        self.assertEqual((saved['returned_total'], saved['returned_cost']), (500000, 300000))
        self.assertEqual((saved['total']-saved['returned_total'])-(saved['cost']-saved['returned_cost']), 200000)

    def test_split_payment_change_and_cash(self):
        p=self.product();self.lot(p)
        r=self.sale(p,qty=2,payments=[{'method':'Nequi','amount':4000},{'method':'Efectivo','amount':10000}])
        self.assertEqual(r['change'],400000)
        state=self.store.state(self.u,1); self.assertEqual(state['products'][0]['available'],8);self.assertEqual(state['cash']['expected'],10600000)
        html=self.store.receipt(1,'sale',r['id']); self.assertIn('MM-000001',html);self.assertIn('Nequi',html)
        self.assertIn('Efectivo recibido',html); self.assertIn('Cambio entregado',html)
        with self.store.connect() as db:
            saved=db.execute('SELECT cash_received,change_given FROM sales WHERE id=?',(r['id'],)).fetchone()
            self.assertEqual(saved['cash_received'],1000000); self.assertEqual(saved['change_given'],400000)
        methods=self.store.history(self.u,1,today(),today())['sales'][0]['payment_methods'];self.assertIn('Efectivo: 6000',methods);self.assertIn('Nequi: 4000',methods)
    def test_atomic_insufficient_stock(self):
        p=self.product();self.lot(p,1)
        with self.assertRaises(ValueError):self.sale(p,2,10000)
        self.assertEqual(self.store.state(self.u,1)['products'][0]['available'],1)
        self.assertEqual(self.store.history(self.u,1,today(),today())['sales'],[])

    def test_stock_traceability_and_sale_idempotency(self):
        p=self.product('Producto auditado'); receive_request=uuid.uuid4().hex
        self.run_cmd('receive',{'product_id':p,'qty':10,'cost':3000,'supplier':'Proveedor','request_id':receive_request})
        sale_request=uuid.uuid4().hex
        payload={'request_id':sale_request,'lines':[{'product_id':p,'qty':3}],'payments':[{'method':'Efectivo','amount':15000}]}
        first=self.run_cmd('sale',payload); second=self.run_cmd('sale',payload)
        self.assertEqual(first['id'],second['id'])
        with self.store.connect() as db:
            moves=db.execute('SELECT kind,qty,balance_before,balance_after,request_id FROM stock_moves WHERE product_id=? ORDER BY id',(p,)).fetchall()
            self.assertEqual([(x['kind'],x['qty'],x['balance_before'],x['balance_after']) for x in moves],[('Compra',10,0,10),('Venta',-3,10,7)])
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE product_id=?',(p,)).fetchone()['qty'],7)
            self.assertEqual(db.execute("SELECT COUNT(*) n FROM stock_moves WHERE request_id LIKE ?",(sale_request+':stock:%',)).fetchone()['n'],1)

    def test_failed_sale_rolls_back_inventory_and_movements(self):
        p=self.product('Producto sin saldo'); self.lot(p,1)
        with self.store.connect() as db: before=db.execute('SELECT COUNT(*) n FROM stock_moves').fetchone()['n']
        with self.assertRaises(ValueError): self.sale(p,2,10000)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) n FROM stock_moves').fetchone()['n'],before)
            self.assertEqual(db.execute('SELECT SUM(qty) n FROM lots WHERE product_id=?',(p,)).fetchone()['n'],1)

    def test_failed_inventory_operation_is_audited_without_false_movement(self):
        p=self.product('Producto con fallo'); self.lot(p,1)
        with self.store.connect() as db: before=db.execute('SELECT COUNT(*) n FROM stock_moves').fetchone()['n']
        self.store.audit_failure(self.u,1,'sale',{'product_id':p,'qty':2},'Existencias insuficientes')
        with self.store.connect() as db:
            audit=db.execute("SELECT action,detail FROM audit WHERE action='sale:fallida' ORDER BY id DESC LIMIT 1").fetchone()
            self.assertIsNotNone(audit); self.assertIn('Existencias insuficientes',audit['detail'])
            self.assertEqual(db.execute('SELECT COUNT(*) n FROM stock_moves').fetchone()['n'],before)

    def test_stock_history_includes_entire_final_colombia_day(self):
        p=self.product('Producto por fecha'); self.lot(p,2)
        with self.store.connect() as db:
            move=db.execute('SELECT id FROM stock_moves WHERE product_id=?',(p,)).fetchone()['id']
            db.execute("UPDATE stock_moves SET created='2026-01-02T04:59:59.000Z' WHERE id=?",(move,))
        history=self.store.history(self.u,1,'2026-01-01','2026-01-01')
        self.assertEqual([x['id'] for x in history['stock_moves']],[move])
        focused=self.store.stock_history(self.u,1,'2026-01-01','2026-01-01')
        self.assertEqual([x['id'] for x in focused['stock_moves']],[move])

    def test_stock_history_filters_in_database_by_product_type_and_date(self):
        first=self.run_cmd('product',{'sku':'SKU-ORIGINAL','barcode':'770123','name':'SHAMPOO JOHNSONS ORIGINAL 25ML','unit':'und','price':1800})['id']
        second=self.run_cmd('product',{'sku':'SKU-ARROZ','barcode':'770999','name':'ARROZ BLANQUITA','unit':'und','price':3000})['id']
        self.lot(first,3,1000); self.lot(second,2,1500); self.sale(first,1,1800)
        result=self.store.stock_history(self.u,1,today(),today(),'ORIGINAL','Venta')
        self.assertEqual(len(result['stock_moves']),1); self.assertEqual(result['stock_moves'][0]['product_id'],first); self.assertEqual(result['stock_moves'][0]['kind'],'Venta')
        barcode=self.store.stock_history(self.u,1,today(),today(),'770999','Compra')
        self.assertEqual(len(barcode['stock_moves']),1); self.assertEqual(barcode['stock_moves'][0]['product_id'],second)
        none=self.store.stock_history(self.u,1,'2020-01-01','2020-01-02','ORIGINAL','Venta')
        self.assertEqual(none['stock_moves'],[])
    def test_product_search_finds_partial_words_with_accents_and_stock(self):
        product=self.run_cmd('product',{'sku':'TDESC-00737','barcode':'7701234567890','name':'SHAMPOO JÓHNSONS ORIGINAL 25ML','description':'Línea para niños','category':'Aseo','unit':'und','price':1800})['id']
        self.run_cmd('product',{'sku':'TDESC-00782','name':'JABON DOVE 75 G ORIGINAL','description':'Importado desde Excel, fila 782. UM original: un','category':'Aseo','unit':'und','price':2500})
        self.run_cmd('product',{'sku':'TDESC-01071','name':'AGUILA ORIGINAL LATA 330ML','description':'Importado desde Excel, fila 1071. UM original: un','category':'Bebidas','unit':'und','price':4000})
        decoy=self.run_cmd('product',{'sku':'TDESC-01099','name':'ACEITE BEBE JUNIORS 50ml','description':'Importado desde Excel, fila 1099. UM original: un','category':'Aseo','unit':'und','price':2500})['id']
        self.lot(product,5)
        for query in ('ORIGINAL','ORIG'):
            found=self.store.product_search(1,query)['products']
            self.assertEqual({x['name'] for x in found},{'SHAMPOO JÓHNSONS ORIGINAL 25ML','JABON DOVE 75 G ORIGINAL','AGUILA ORIGINAL LATA 330ML'},query)
            self.assertNotIn(decoy,{x['id'] for x in found})
        for query in ('johnsons','linea ninos','SHA* ORI*'):
            found=self.store.product_search(1,query)['products']
            self.assertEqual(found[0]['id'],product,query)
            self.assertEqual(found[0]['available'],5)
        exact=self.store.product_search(1,'7701234567890',exact=True)['products']
        self.assertEqual(exact[0]['id'],product)
        with self.store.connect() as db:
            plan=' '.join(row['detail'] for row in db.execute("EXPLAIN QUERY PLAN SELECT product_id FROM product_search WHERE product_search MATCH ? AND business_id=?",('orig',1)))
            self.assertIn('VIRTUAL TABLE INDEX',plan)
    def test_vegetable_receipt_does_not_require_lot_supplier_or_expiry(self):
        p=self.run_cmd('product',{'sku':'VER-TEST','name':'Verdura prueba','category':'Verduras','unit':'g','price':4000,'price_basis':500,'perishable':True})['id']
        result=self.run_cmd('receive',{'product_id':p,'qty':1000,'cost':2000,'sale_price':5500})
        self.assertTrue(result['id'])
        with self.store.connect() as db:
            lot=db.execute('SELECT * FROM lots WHERE id=?',(result['id'],)).fetchone()
            self.assertTrue(lot['code'].startswith('AUTO-')); self.assertEqual(lot['supplier'],'Sin proveedor'); self.assertIsNone(lot['expires'])
            self.assertEqual(db.execute('SELECT price FROM products WHERE id=?',(p,)).fetchone()['price'],550000)
    def test_fefo_and_expired_blocked(self):
        p=self.product('Tomate','g',6000)
        late=self.lot(p,1000,2000,(date.today()+timedelta(days=10)).isoformat())
        early=self.lot(p,200,1000,(date.today()+timedelta(days=2)).isoformat())
        expired=self.lot(p,100,1000)
        with self.store.connect() as db: db.execute('UPDATE lots SET expires=? WHERE id=?',((date.today()-timedelta(days=1)).isoformat(),expired))
        r=self.sale(p,350,2100)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE id=?',(early,)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE id=?',(late,)).fetchone()[0],850)
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE id=?',(expired,)).fetchone()[0],100)
            self.assertEqual(db.execute('SELECT total FROM sales WHERE id=?',(r['id'],)).fetchone()[0],210000)
        with self.assertRaises(ValueError): self.sale(p,851,6000)

    def test_initial_stock_is_quick_visible_by_lot_and_sold_first(self):
        p=self.product('Aceite vegetal',price=9000)
        initial=self.run_cmd('initial_stock',{'product_id':p,'qty':7,'cost':6000,'note':'Inventario al abrir'})['id']
        regular=self.lot(p,5,6500)
        state=self.store.state(self.u,1)
        lots={x['id']:x for x in state['lots']}
        self.assertTrue(lots[initial]['code'].startswith('INICIAL-'))
        self.assertEqual(lots[initial]['qty'],7)
        focused={x['id']:x for x in self.store.inventory_lots(self.u,1)['lots']}
        self.assertEqual(focused[initial]['qty'],7); self.assertEqual(focused[regular]['qty'],5)
        self.assertEqual(lots[regular]['qty'],5)
        self.sale(p,8,72000)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE id=?',(initial,)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE id=?',(regular,)).fetchone()[0],4)
        hardware=self.product('Aceite lubricante',price=9000,b=2)
        with self.assertRaises(ValueError):
            self.run_cmd('initial_stock',{'product_id':hardware,'qty':2,'cost':5000},2)
    def test_credit_limit_and_repayments(self):
        p=self.product();self.lot(p)
        c=self.run_cmd('customer',{'name':'Ana','credit_limit':10000})['id']
        s=self.sale(p,2,3000,customer_id=c,allow_credit=True,due=today())
        self.assertEqual(self.store.state(self.u,1)['customers'][0]['balance'],700000)
        with self.assertRaises(ValueError):self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        r=self.run_cmd('repay',{'sale_id':s['id'],'amount':2000,'method':'Nequi'})
        self.assertEqual(self.store.state(self.u,1)['customers'][0]['balance'],500000)
        with self.store.connect() as db:
            account=db.execute('SELECT original_amount,paid_amount,balance,status FROM receivables WHERE sale_id=?',(s['id'],)).fetchone()
            self.assertEqual(tuple(account),(700000,200000,500000,'Parcialmente pagado'))
            self.assertEqual(db.execute('SELECT COUNT(*) FROM receivable_moves WHERE sale_id=?',(s['id'],)).fetchone()[0],2)
        self.assertIn('Recibo de abono',self.store.receipt(1,'payment',r['id']))
        with self.assertRaises(ValueError): self.run_cmd('repay',{'sale_id':s['id'],'amount':6000,'method':'Efectivo'})
        self.assertEqual(self.store.state(self.u,1)['cash']['expected'],10300000)
    def test_repayment_is_allowed_before_future_due_date(self):
        p=self.product();self.lot(p);future=(date.today()+timedelta(days=30)).isoformat()
        c=self.run_cmd('customer',{'name':'Cliente pago anticipado','credit_limit':0})['id']
        sale=self.sale(p,1,0,customer_id=c,allow_credit=True,due=future)
        self.run_cmd('repay',{'sale_id':sale['id'],'amount':2000,'method':'Nequi','request_id':uuid.uuid4().hex})
        with self.assertRaises(ValueError): self.run_cmd('repay',{'sale_id':sale['id'],'amount':3001,'method':'Efectivo','request_id':uuid.uuid4().hex})
        self.run_cmd('customer_payment',{'customer_id':c,'amount':3000,'method':'Efectivo','request_id':uuid.uuid4().hex,'allocations':[{'sale_id':sale['id'],'amount':3000}]})
        with self.store.connect() as db:
            self.assertEqual(tuple(db.execute('SELECT debt,due FROM sales WHERE id=?',(sale['id'],)).fetchone()),(0,future))
            self.assertEqual(tuple(db.execute('SELECT paid_amount,balance,status FROM receivables WHERE sale_id=?',(sale['id'],)).fetchone()),(500000,0,'Pagado'))
    def test_blank_credit_limit_is_unlimited_and_sku_is_generated(self):
        product=self.run_cmd('product',{'sku':'','name':'Producto automático','unit':'und','price':5000})['id']
        self.lot(product,2)
        customer=self.run_cmd('customer',{'name':'Cliente sin límite','credit_limit':''})['id']
        sale=self.sale(product,1,0,customer_id=customer,allow_credit=True,due=today())
        with self.store.connect() as db:
            self.assertTrue(db.execute('SELECT sku FROM products WHERE id=?',(product,)).fetchone()['sku'].startswith('AUTO-1-'))
            self.assertEqual(db.execute('SELECT debt FROM sales WHERE id=?',(sale['id'],)).fetchone()['debt'],500000)

    def test_customer_can_only_be_deleted_without_debt_and_history_is_preserved(self):
        product=self.product('Producto fiado'); self.lot(product,2)
        customer=self.run_cmd('customer',{'name':'Cliente eliminable','document':'12345'})['id']
        sale=self.sale(product,1,0,customer_id=customer,allow_credit=True,due=(date.today()+timedelta(days=10)).isoformat())
        with self.assertRaisesRegex(ValueError,'saldo fiado pendiente'):
            self.run_cmd('delete_customer',{'customer_id':customer})
        self.run_cmd('customer_payment',{'customer_id':customer,'pay_all':True,'amount':0,'method':'Efectivo','request_id':uuid.uuid4().hex})
        deleted=self.run_cmd('delete_customer',{'customer_id':customer})
        self.assertTrue(deleted['deleted'])
        self.assertFalse(any(item['id']==customer for item in self.store.state(self.u,1)['customers']))
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT active FROM customers WHERE id=?',(customer,)).fetchone()['active'],0)
            self.assertEqual(db.execute('SELECT customer_id FROM sales WHERE id=?',(sale['id'],)).fetchone()['customer_id'],customer)
            self.assertEqual(db.execute('SELECT COUNT(*) n FROM collections WHERE customer_id=?',(customer,)).fetchone()['n'],1)

    def test_customer_with_available_deposit_cannot_be_deleted(self):
        customer=self.run_cmd('customer',{'name':'Cliente con depósito'})['id']
        self.run_cmd('deposit_create',{'customer_id':customer,'amount':5000,'method':'Nequi','description':'Compra futura','request_id':uuid.uuid4().hex})
        with self.assertRaisesRegex(ValueError,'saldo a favor pendiente'):
            self.run_cmd('delete_customer',{'customer_id':customer})
    def test_hardware_partial_delivery_is_atomic_and_preserves_cash(self):
        import hardware_deliveries as dispatch

        def get(**params):
            return dispatch.query(self.store, 2, {k: [str(v)] for k, v in params.items()})

        p = self.product('Manguera', unit='m', price=1000, b=2)
        other = self.product('Tornillo', price=300, b=2)
        self.lot(p, 1.5, 400, b=2)
        quote = self.run_cmd('quote', {'valid_until': today(),
            'lines': [{'product_id': p, 'qty': 2.5}, {'product_id': other, 'qty': 2}]}, 2)
        self.run_cmd('open_cash', {'opening': 0}, 2)
        checkout = {'request_id': uuid.uuid4().hex, 'quote_id': quote['id'],
            'quote_snapshot': get(quote=quote['id'])['snapshot'], 'delivery_mode': 'partial',
            'deliveries': {str(p): 1.5, str(other): 1}, 'payments': [{'method': 'Efectivo', 'amount': 3100}]}
        with self.assertRaisesRegex(ValueError, 'Existencias insuficientes'):
            self.run_cmd('sale', checkout, 2)
        self.assertEqual(get(quote=quote['id'])['lines'][0]['stock'], 1500)
        self.assertFalse(get())
        self.lot(p, 1, 400, b=2)
        self.lot(other, 2, 100, b=2)
        checkout['deliveries'].pop(str(other))
        sale = self.run_cmd('sale', checkout, 2)
        self.assertEqual(self.run_cmd('sale', checkout, 2)['delivery_id'], sale['delivery_id'])
        sid = sale['id']
        initial = get(receipt=sale['delivery_id'])
        self.assertEqual((initial['total'], initial['debt'], initial['lines'][0]['current']), (310000, 0, 1500))
        delivery_receipt = dispatch.receipt(self.store, 2, sale['delivery_id'], True)
        self.assertIn('PRODUCTO', delivery_receipt)
        self.assertIn('CANTIDAD', delivery_receipt)
        self.assertIn('Manguera', delivery_receipt)
        self.assertIn('1.5 m', delivery_receipt)
        for unwanted in ('FACTURA PAGADA', 'Facturado:', 'Entregado antes:',
                         'Entregado ahora:', 'Pendiente:', 'Total factura:', '$'):
            self.assertNotIn(unwanted, delivery_receipt)
        self.assertEqual(get()[0]['pending_count'], 2)
        self.assertEqual(len(get(report=1, quote=quote['id'], product='manguera')), 1)
        self.assertEqual(self.store.history(self.u,2,today(),today())['quotes'][0]['dispatch_status'], 'Parcialmente entregada')
        with self.assertRaisesRegex(ValueError, 'devolución física'):
            self.run_cmd('void_sale', {'sale_id': sid, 'reason': 'Prueba'}, 2)
        detail = get(id=sid)
        self.lot(p, 2, 600, b=2)
        self.lot(other, 3, 100, b=2)
        self.run_cmd('close_cash', {'counted': 3100}, 2)
        delivery = {'sale_id': sid, 'version': detail['version'], 'request_id': uuid.uuid4().hex,
            'deliveries': {str(detail['lines'][0]['id']): 1.5}}
        with self.assertRaisesRegex(ValueError, 'supera lo pendiente'):
            self.run_cmd('hardware_deliver', delivery, 2)
        delivery['deliveries'][str(detail['lines'][0]['id'])] = 0.5
        later = self.run_cmd('hardware_deliver', delivery, 2)
        self.assertEqual(self.run_cmd('hardware_deliver', delivery, 2), later)
        with self.assertRaisesRegex(ValueError, 'despacho cambió'):
            self.run_cmd('hardware_deliver', {**delivery, 'request_id': uuid.uuid4().hex}, 2)
        detail = get(id=sid)
        final = self.run_cmd('hardware_deliver', {**delivery, 'version': detail['version'],
            'request_id': uuid.uuid4().hex, 'deliveries': {str(l['id']): (l['pending']/1000 if l['unit']=='m' else l['pending'])
                                                           for l in detail['lines']}}, 2)
        self.assertEqual(get(id=sid)['dispatch_status'], 'Entregada completamente')
        self.assertEqual(get(), [])
        self.assertEqual(get(receipt=sale['delivery_id']), initial)
        self.assertEqual(get(receipt=final['id'])['number'], 3)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*),SUM(amount) FROM payments WHERE sale_id=?',(sid,)).fetchone()[:], (1,310000))
            self.assertEqual(db.execute('SELECT COUNT(*) FROM receivables WHERE sale_id=?',(sid,)).fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT COUNT(*),SUM(qty) FROM hardware_delivery_lines').fetchone()[:], (4,2502))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM stock_moves WHERE kind='Despacho de venta'").fetchone()[0],4)
            self.assertEqual(db.execute('SELECT SUM(qty) FROM lots WHERE product_id=?',(p,)).fetchone()[0],2000)
        with self.assertRaisesRegex(ValueError, 'ferretería'):
            dispatch.query(self.store,1,{})

    def test_hardware_pending_credit_can_be_voided_without_stock_moves(self):
        import hardware_deliveries as dispatch

        p = self.product('Tuerca', price=200, b=2)
        self.lot(p, 3, 100, b=2)
        self.lot(p, 2, 100, b=2)
        self.run_cmd('open_cash', {'opening': 0}, 2)
        customer = self.run_cmd('customer', {'name': 'Cliente de prueba'}, 2)['id']
        quote = self.run_cmd('quote', {'customer_id': customer, 'valid_until': today(),
            'lines': [{'product_id':p,'qty':5}]}, 2)
        prepared = dispatch.query(self.store,2,{'quote':[str(quote['id'])]})
        payload = {'quote_id':quote['id'], 'quote_snapshot':prepared['snapshot'], 'delivery_mode':'pending',
            'request_id':uuid.uuid4().hex,'customer_id':customer,'allow_credit':True,'due':today(),'payments':[]}
        with self.assertRaisesRegex(ValueError, 'cotización cambió'):
            self.run_cmd('sale', {**payload, 'quote_snapshot':'anterior'}, 2)
        sale = self.run_cmd('sale',payload,2)
        self.assertEqual(dispatch.query(self.store,2,{})[0]['dispatch_status'],'Pendiente de entrega')
        self.run_cmd('void_sale', {'sale_id':sale['id'],'reason':'Cliente canceló'}, 2)
        self.assertFalse(dispatch.query(self.store,2,{}))
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT SUM(qty) FROM lots WHERE product_id=?',(p,)).fetchone()[0],5)
            self.assertEqual(db.execute('SELECT status,balance FROM receivables WHERE sale_id=?',(sale['id'],)).fetchone()[:],('Anulado',0))

    def test_business_separation_and_quote(self):
        p=self.product();self.lot(p)
        h=self.product('Tornillo',price=1000,b=2);self.lot(h,10,500,b=2)
        with self.assertRaises(ValueError): self.sale(h,1,1000)
        self.assertEqual(len(self.store.state(self.u,1)['products']),1)
        q=self.run_cmd('quote',{'lines':[{'product_id':h,'qty':2}],'valid_until':today()},2)
        self.assertTrue(self.store.quote_pdf(2,q['id']).startswith(b'%PDF-'))
        self.assertEqual(self.store.state(self.u,2)['products'][0]['available'],10)
        self.run_cmd('open_cash',{'opening':0},2)
        payload={'request_id':uuid.uuid4().hex,'lines':[{'product_id':h,'qty':2}],'payments':[{'method':'Efectivo','amount':2000}],'quote_id':q['id']}
        s=self.run_cmd('sale',payload,2)
        linked=self.store.history(self.u,2,today(),today())
        self.assertEqual(next(item for item in linked['sales'] if item['id']==s['id'])['quote_id'],q['id'])
        linked_quote=next(item for item in linked['quotes'] if item['id']==q['id'])
        self.assertEqual((linked_quote['converted_sale'],linked_quote['converted_sale_number']),(s['id'],s['number']))
        payload['request_id']=uuid.uuid4().hex
        with self.assertRaises(ValueError): self.run_cmd('sale',payload,2)
        with self.assertRaisesRegex(ValueError,'convertida en venta'):
            self.run_cmd('delete_quote',{'quote_id':q['id'],'reason':'Ya no la necesito'},2)
        removable=self.run_cmd('quote',{'lines':[{'product_id':h,'qty':1}],'valid_until':today()},2)
        deleted=self.run_cmd('delete_quote',{'quote_id':removable['id'],'reason':'El cliente no realizó la compra'},2)
        self.assertTrue(deleted['deleted'])
        with self.store.connect() as db:
            self.assertIsNone(db.execute('SELECT id FROM quotes WHERE id=?',(removable['id'],)).fetchone())
            audit=db.execute("SELECT detail FROM audit WHERE action='delete_quote' ORDER BY id DESC LIMIT 1").fetchone()
            self.assertIn('El cliente no realizó la compra',audit['detail'])
        self.assertIn('FE-000001',self.store.receipt(2,'sale',s['id']))
        self.assertIn(f'COT-{q["id"]:06d}',self.store.receipt_text(2,'sale',s['id']))
        invoice=self.store.invoice(2,s['id'])
        self.assertIn('FACTURA DE VENTA',invoice)
        self.assertIn('Tornillo',invoice)
        self.assertIn('NIT:',invoice)
        self.assertIn('/invoice.pdf?business=2',invoice)
        pdf=self.store.invoice_pdf(2,s['id'])
        self.assertTrue(pdf.startswith(b'%PDF-'))
        self.assertIn(b'/MediaBox',pdf)
        with self.assertRaises(ValueError): self.store.invoice(1,s['id'])
        self.assertEqual(self.store.history(self.u,1,today(),today())['sales'],[])

    def test_hardware_quote_uses_line_price_without_stock_and_sale_validates_stock(self):
        product=self.product('Arena y transporte',price=0,b=2)
        quote=self.run_cmd('quote',{
            'lines':[{'product_id':product,'qty':2,'price':3500}],
            'valid_until':today(),
        },2)
        with self.store.connect() as db:
            saved=db.execute('SELECT lines,total FROM quotes WHERE id=?',(quote['id'],)).fetchone()
            quote_lines=json.loads(saved['lines'])
            self.assertEqual(saved['total'],700000)
            self.assertEqual(quote_lines[0]['price'],350000)
            self.assertEqual(db.execute('SELECT price FROM products WHERE id=?',(product,)).fetchone()['price'],0)
        self.run_cmd('open_cash',{'opening':0},2)
        sale_payload={
            'request_id':uuid.uuid4().hex,
            'lines':[{'product_id':product,'qty':2,'price':3500}],
            'payments':[{'method':'Efectivo','amount':7000}],
            'quote_id':quote['id'],
        }
        with self.assertRaisesRegex(ValueError,'Existencias insuficientes'):
            self.run_cmd('sale',sale_payload,2)
        self.lot(product,2,1000,b=2)
        sale_payload['request_id']=uuid.uuid4().hex
        sale=self.run_cmd('sale',sale_payload,2)
        with self.store.connect() as db:
            line=db.execute('SELECT qty,price,total FROM sale_lines WHERE sale_id=?',(sale['id'],)).fetchone()
            self.assertEqual(tuple(line),(2,350000,700000))
            self.assertEqual(db.execute('SELECT SUM(qty) stock FROM lots WHERE product_id=?',(product,)).fetchone()['stock'],0)

    def test_hardware_quote_can_be_edited_without_creating_a_duplicate(self):
        product=self.product('Servicio de transporte',price=0,b=2)
        valid=(date.today()+timedelta(days=5)).isoformat()
        quote=self.run_cmd('quote',{'lines':[{'product_id':product,'qty':1,'price':12000}],'valid_until':valid,'note':'Primera versión'},2)
        updated=self.run_cmd('quote',{'quote_id':quote['id'],'lines':[{'product_id':product,'qty':2,'price':15000}],'valid_until':valid,'note':'Versión corregida'},2)
        self.assertEqual(updated['id'],quote['id']); self.assertTrue(updated['updated'])
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) n FROM quotes WHERE business_id=2').fetchone()['n'],1)
            saved=db.execute('SELECT lines,total,note FROM quotes WHERE id=?',(quote['id'],)).fetchone()
            lines=json.loads(saved['lines'])
            self.assertEqual((lines[0]['qty'],lines[0]['price'],saved['total'],saved['note']),(2,1500000,3000000,'Versión corregida'))
        self.run_cmd('open_cash',{'opening':0},2); self.lot(product,2,1000,b=2)
        self.run_cmd('sale',{'request_id':uuid.uuid4().hex,'lines':[{'product_id':product,'qty':2,'price':15000}],'payments':[{'method':'Efectivo','amount':30000}],'quote_id':quote['id']},2)
        with self.assertRaisesRegex(ValueError,'convertida en venta'):
            self.run_cmd('quote',{'quote_id':quote['id'],'lines':[{'product_id':product,'qty':1,'price':10000}],'valid_until':valid},2)
    def test_sale_retry_is_idempotent(self):
        p=self.product();self.lot(p)
        d={'request_id':uuid.uuid4().hex,'lines':[{'product_id':p,'qty':1}],'payments':[{'method':'Efectivo','amount':5000}]}
        one=self.run_cmd('sale',d); two=self.run_cmd('sale',d)
        self.assertEqual(one['id'],two['id']);self.assertEqual((one['number'],one['created']),(two['number'],two['created']));self.assertEqual(self.store.state(self.u,1)['products'][0]['available'],9)
    def test_void_reverses_stock_cash_and_debt(self):
        p=self.product();self.lot(p)
        c=self.run_cmd('customer',{'name':'Juan','credit_limit':10000})['id']
        s=self.sale(p,1,3000,customer_id=c,allow_credit=True,due=today())
        self.run_cmd('void_sale',{'sale_id':s['id'],'reason':'Error de digitación'})
        state=self.store.state(self.u,1);self.assertEqual(state['customers'][0]['balance'],0);self.assertEqual(state['products'][0]['available'],10);self.assertEqual(state['cash']['expected'],10000000)
    def test_cash_close_difference_and_no_sale_after_close(self):
        p=self.product();self.lot(p)
        self.run_cmd('cash_move',{'amount':1000,'direction':'out','reason':'Gasto'})
        with self.assertRaises(ValueError):self.run_cmd('close_cash',{'counted':98000})
        r=self.run_cmd('close_cash',{'counted':98000,'note':'Faltante contado','difference_reason':'Error de conteo'})
        self.assertIn('Cierre de caja',self.store.receipt(1,'cash',r['id']))
        with self.assertRaises(ValueError):self.sale(p)
    def test_permissions_and_no_overpaid_transfer(self):
        self.run_cmd('user',{'username':'cajero','name':'Caja','password':'5678','role':'cashier','businesses':[1]})
        u=self.store.user(self.store.login({'username':'cajero','password':'5678'}))
        with self.assertRaises(ValueError):self.run_cmd('product',{'sku':'x','name':'x','unit':'und','price':1},user=u)

    def test_admin_can_disable_and_restore_user_without_losing_history(self):
        created=self.run_cmd('user',{'username':'temporal','name':'Temporal','password':'5678','role':'cashier','businesses':[1],'active':True,'finance_1_view':'on'})
        token=self.store.login({'username':'temporal','password':'5678'})
        self.assertIsNotNone(self.store.user(token))
        self.run_cmd('user',{'id':created['id'],'username':'temporal','name':'Temporal','role':'cashier','businesses':[1],'active':False,'finance_1_view':'on'})
        self.assertIsNone(self.store.user(token))
        with self.assertRaises(ValueError): self.store.login({'username':'temporal','password':'5678'})
        self.run_cmd('user',{'id':created['id'],'username':'temporal','name':'Temporal','role':'cashier','businesses':[1],'active':True,'finance_1_view':'on'})
        self.assertTrue(self.store.login({'username':'temporal','password':'5678'}))
        p=self.product();self.lot(p)
        with self.assertRaises(ValueError):self.sale(p,payments=[{'method':'Nequi','amount':6000}])
    def test_duplicate_lines_cannot_oversell(self):
        p=self.product();self.lot(p,1)
        with self.assertRaises(ValueError):self.sale(p,lines=[{'product_id':p,'qty':1},{'product_id':p,'qty':1}],pay=10000)
    def test_quantities_and_money(self):
        self.assertEqual(quantity('1.001','m'),1001)
        self.assertEqual(money('0.105'),11)
        for bad in ['NaN','Infinity','-1']:
            with self.assertRaises(ValueError):money(bad)
        with self.assertRaises(ValueError):quantity('0.5','g')

    def test_libra_price_and_cost_are_converted_by_500_grams(self):
        p=self.run_cmd('product',{'sku':'VER-LB','name':'Cebolla','unit':'g','price':2000,'price_basis':500})['id']
        self.lot(p,1000,1000)
        sale=self.sale(p,250,1000)
        with self.store.connect() as db:
            s=db.execute('SELECT total,cost FROM sales WHERE id=?',(sale['id'],)).fetchone()
            self.assertEqual(s['total'],100000);self.assertEqual(s['cost'],50000)
        self.assertIn('libra (500 g)',self.store.receipt(1,'sale',sale['id']))

    def test_price_base_change_does_not_reprice_old_lot_cost(self):
        p=self.product('Zanahoria','g',4000);self.lot(p,1000,2000)
        with self.store.connect() as db: product=dict(db.execute('SELECT * FROM products WHERE id=?',(p,)).fetchone())
        self.run_cmd('product',{'id':p,'sku':product['sku'],'name':'Zanahoria','unit':'g','price':2000,'price_basis':500})
        sale=self.sale(p,250,1000)
        with self.store.connect() as db: self.assertEqual(db.execute('SELECT cost FROM sales WHERE id=?',(sale['id'],)).fetchone()[0],50000)

    def test_product_edit_preserves_active_state_unless_explicitly_changed(self):
        p=self.product('Producto activo')
        self.run_cmd('product',{'id':p,'name':'Producto editado','unit':'und','price':6000})
        with self.store.connect() as db: self.assertEqual(db.execute('SELECT active FROM products WHERE id=?',(p,)).fetchone()[0],1)
        self.run_cmd('product',{'id':p,'name':'Producto editado','unit':'und','price':6000,'active':''})
        with self.store.connect() as db: self.assertEqual(db.execute('SELECT active FROM products WHERE id=?',(p,)).fetchone()[0],0)
        self.run_cmd('product',{'id':p,'name':'Producto editado','unit':'und','price':6000,'active':'1'})
        with self.store.connect() as db: self.assertEqual(db.execute('SELECT active FROM products WHERE id=?',(p,)).fetchone()[0],1)

    def test_moving_average_cost_keeps_purchase_history(self):
        p=self.product(price=20000)
        self.lot(p,10,10000)
        self.lot(p,5,14000)
        with self.store.connect() as db:
            product=db.execute('SELECT current_cost FROM products WHERE id=?',(p,)).fetchone()
            self.assertEqual(product['current_cost'],1133333)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM purchases WHERE business_id=1').fetchone()[0],2)
            self.assertEqual([r[0] for r in db.execute('SELECT cost FROM purchase_lines ORDER BY id')],[1000000,1400000])

    def test_editing_product_cost_revalues_only_current_stock(self):
        p=self.product(price=9000);self.lot(p,10,3000)
        first=self.sale(p,1,9000)
        with self.store.connect() as db: product=dict(db.execute('SELECT * FROM products WHERE id=?',(p,)).fetchone())
        self.run_cmd('product',{'id':p,'sku':product['sku'],'name':product['name'],'unit':'und','price':9000,'current_cost':4500})
        second=self.sale(p,1,9000)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT current_cost FROM products WHERE id=?',(p,)).fetchone()[0],450000)
            self.assertEqual(db.execute('SELECT cost FROM lots WHERE product_id=? AND qty>0',(p,)).fetchone()[0],450000)
            self.assertEqual(db.execute('SELECT cost FROM sales WHERE id=?',(first['id'],)).fetchone()[0],300000)
            self.assertEqual(db.execute('SELECT cost FROM sales WHERE id=?',(second['id'],)).fetchone()[0],450000)
            self.assertEqual(db.execute('SELECT cost FROM purchase_lines WHERE product_id=?',(p,)).fetchone()[0],300000)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM stock_moves WHERE product_id=? AND kind='Ajuste de costo'",(p,)).fetchone()[0],1)

    def test_waste_updates_lot_kardex_and_remaining_average_cost(self):
        p=self.product(price=10000);first=self.lot(p,2,2000);self.lot(p,3,4000)
        self.run_cmd('waste',{'lot_id':first,'qty':2,'reason':'Producto vencido'})
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT qty FROM lots WHERE id=?',(first,)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT current_cost FROM products WHERE id=?',(p,)).fetchone()[0],400000)
            move=db.execute("SELECT * FROM stock_moves WHERE lot_id=? AND kind='Ajuste negativo' ORDER BY id DESC",(first,)).fetchone()
            self.assertEqual(move['qty'],-2);self.assertEqual(move['cost'],200000);self.assertEqual(move['balance_after'],3)

    def test_cash_uses_exact_cents_with_credit_and_mixed_payments(self):
        p=self.product(price=10.50);self.lot(p,3,5.00)
        c=self.run_cmd('customer',{'name':'Crédito','credit_limit':100})['id']
        self.sale(p,1,5.25,customer_id=c,allow_credit=True,due=today())
        self.sale(p,1,payments=[{'method':'Efectivo','amount':2.25},{'method':'Nequi','amount':8.25}])
        self.assertEqual(self.store.state(self.u,1)['cash']['expected'],10000750)

    def test_sale_return_exposes_invoice_lines_and_restocks(self):
        p=self.product();self.lot(p,3)
        sale=self.sale(p,1,5000)
        history=self.store.history(self.u,1,today(),today())
        lines=[line for line in history['sale_lines'] if line['sale_id']==sale['id']]
        self.assertEqual(len(lines),1)
        self.run_cmd('sale_return',{'sale_line_id':lines[0]['id'],'qty':1,'method':'Efectivo','restock':'1','reason':'Producto cambiado','request_id':uuid.uuid4().hex})
        self.assertEqual(self.store.state(self.u,1)['products'][0]['available'],3)
        self.assertEqual(self.store.state(self.u,1)['cash']['expected'],10000000)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM sales_returns WHERE sale_id=?',(sale['id'],)).fetchone()[0],1)

    def test_hardware_return_note_handles_multiple_lines_stock_cash_and_idempotency(self):
        self.run_cmd('open_cash', {'opening': 200000}, 2)
        stocked=self.product('Taladro con inventario',price=10000,b=2); self.lot(stocked,5,6000,b=2)
        service=self.run_cmd('product',{'sku':uuid.uuid4().hex,'name':'Transporte sin inventario','unit':'und','price':5000,'track_inventory':False},2)['id']
        sale=self.run_cmd('sale',{'request_id':uuid.uuid4().hex,'lines':[{'product_id':stocked,'qty':2},{'product_id':service,'qty':1}],'payments':[{'method':'Efectivo','amount':25000}]},2)
        with self.store.connect() as db:
            lines={line['product_id']:line for line in self.store.rows(db,'SELECT * FROM sale_lines WHERE sale_id=? ORDER BY id',(sale['id'],))}
        request=uuid.uuid4().hex
        payload={'sale_id':sale['id'],'request_id':request,'method':'Efectivo','reason':'Cliente cambió de decisión','note':'Artículos en buen estado','lines':[{'sale_line_id':lines[stocked]['id'],'qty':1},{'sale_line_id':lines[service]['id'],'qty':1}]}
        first=self.run_cmd('sale_return',payload,2); repeated=self.run_cmd('sale_return',payload,2)
        self.assertEqual(first['id'],repeated['id'])
        self.assertEqual((first['total'],first['refund']), (1500000,1500000))
        state=self.store.state(self.u,2)
        stocked_state=next(product for product in state['products'] if product['id']==stocked)
        self.assertEqual(stocked_state['available'],4)
        self.assertEqual(state['cash']['expected'],21000000)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*),SUM(total) FROM sales_return_lines WHERE return_id=?',(first['id'],)).fetchone()[:],(2,1500000))
            self.assertEqual(db.execute("SELECT COUNT(*),SUM(amount) FROM payments WHERE sale_id=? AND kind='Devolución'",(sale['id'],)).fetchone()[:],(1,-1500000))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM stock_moves WHERE kind='Devolución de venta' AND product_id=?",(stocked,)).fetchone()[0],1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM stock_moves WHERE kind='Devolución de venta' AND product_id=?",(service,)).fetchone()[0],0)
        receipt=self.store.receipt_text(2,'sale_return',first['id'])
        self.assertIn('Nota de devolución',receipt); self.assertIn('Taladro con inventario',receipt); self.assertIn('Transporte sin inventario',receipt)
        self.assertIn('Dinero devuelto',receipt); self.assertIn('Cliente cambió de decisión',receipt)

    def test_customer_payment_allocates_oldest_invoices(self):
        p=self.product();self.lot(p,5);c=self.run_cmd('customer',{'name':'Cliente cartera','credit_limit':100000})['id']
        first=self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        second=self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        payment=self.run_cmd('customer_payment',{'customer_id':c,'amount':7500,'method':'Nequi','request_id':uuid.uuid4().hex})
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT debt FROM sales WHERE id=?',(first['id'],)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT debt FROM sales WHERE id=?',(second['id'],)).fetchone()[0],250000)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM collection_allocations WHERE collection_id=?',(payment['id'],)).fetchone()[0],2)
        self.assertIn('Factura #1',self.store.receipt(1,'collection',payment['id']))

    def test_customer_payment_can_target_invoice_and_is_idempotent(self):
        p=self.product();self.lot(p,5);c=self.run_cmd('customer',{'name':'Cliente dirigido','credit_limit':0})['id']
        first=self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        second=self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        request=uuid.uuid4().hex
        payload={'customer_id':c,'amount':5000,'method':'Nequi','request_id':request,'allocations':[{'sale_id':second['id'],'amount':5000}]}
        one=self.run_cmd('customer_payment',payload);two=self.run_cmd('customer_payment',payload)
        self.assertEqual(one['id'],two['id'])
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT debt FROM sales WHERE id=?',(first['id'],)).fetchone()[0],500000)
            self.assertEqual(db.execute('SELECT debt FROM sales WHERE id=?',(second['id'],)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM collections WHERE request_id=?',(request,)).fetchone()[0],1)

    def test_customer_payment_pay_all_uses_live_balance_and_clears_every_invoice(self):
        p=self.product();self.lot(p,5);c=self.run_cmd('customer',{'name':'Cliente pago total','credit_limit':0})['id']
        first=self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        second=self.sale(p,1,0,customer_id=c,allow_credit=True,due=today())
        payment=self.run_cmd('customer_payment',{'customer_id':c,'amount':0,'pay_all':True,'method':'Nequi','request_id':uuid.uuid4().hex})
        self.assertEqual((payment['amount'],payment['balance'],payment['allocations']),(1000000,0,2))
        with self.store.connect() as db:
            debts=[row[0] for row in db.execute('SELECT debt FROM sales WHERE id IN (?,?) ORDER BY id',(first['id'],second['id']))]
            receivables=[tuple(row) for row in db.execute('SELECT balance,status FROM receivables WHERE sale_id IN (?,?) ORDER BY sale_id',(first['id'],second['id']))]
            allocations=[row[0] for row in db.execute('SELECT amount FROM collection_allocations WHERE collection_id=? ORDER BY sale_id',(payment['id'],))]
        self.assertEqual(debts,[0,0])
        self.assertEqual(receivables,[(0,'Pagado'),(0,'Pagado')])
        self.assertEqual(allocations,[500000,500000])
        self.assertEqual(self.store.state(self.u,1)['customers'][0]['balance'],0)
        self.assertEqual(self.store.history(self.u,1,today(),today())['debts'],[])
        self.assertEqual(self.store.customer_statement(self.u,1,c)['balance'],0)

    def test_history_assigns_utc_sale_to_the_colombia_calendar_day(self):
        p=self.product();self.lot(p);sale=self.sale(p)
        with self.store.connect() as db:
            db.execute("UPDATE sales SET created='2026-11-04T02:30:00+00:00' WHERE id=?",(sale['id'],))
        self.assertEqual(len(self.store.history(self.u,1,'2026-11-03','2026-11-03')['sales']),1)
        self.assertEqual(self.store.history(self.u,1,'2026-11-04','2026-11-04')['sales'],[])

    def test_cash_difference_requires_classification(self):
        with self.assertRaises(ValueError): self.run_cmd('close_cash',{'counted':99999})
        closed=self.run_cmd('close_cash',{'counted':99999,'difference_reason':'Error de conteo'})
        self.assertEqual(closed['difference'],-100)
        with self.store.connect() as db:
            row=db.execute('SELECT difference,difference_type,difference_reason FROM cash_sessions WHERE id=?',(closed['id'],)).fetchone()
            self.assertEqual(tuple(row),(-100,'Faltante','Error de conteo'))

    def test_unregistered_line_is_sold_without_stock(self):
        result=self.run_cmd('sale',{'request_id':uuid.uuid4().hex,'lines':[],'unregistered_lines':[{'description':'DULCES DETAL','qty':2,'price':3000,'discount':500}],'payments':[{'method':'Efectivo','amount':5500}]})
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT total FROM sales WHERE id=?',(result['id'],)).fetchone()[0],550000)
            self.assertEqual(db.execute('SELECT total FROM unregistered_sale_lines WHERE sale_id=?',(result['id'],)).fetchone()[0],550000)
        self.assertIn('DULCES DETAL',self.store.receipt(1,'sale',result['id']))

    def test_unregistered_options_and_note_are_saved(self):
        option=self.run_cmd('unregistered_option',{'name':'Empaques'})['id']
        result=self.run_cmd('sale',{'request_id':uuid.uuid4().hex,'unregistered_lines':[{'option_id':option,'description':'EMPAQUES','note':'Caja roja','qty':1,'price':3000}],'payments':[{'method':'Efectivo','amount':3000}]})
        with self.store.connect() as db:
            line=db.execute('SELECT option_id,note FROM unregistered_sale_lines WHERE sale_id=?',(result['id'],)).fetchone()
            self.assertEqual(tuple(line),(option,'Caja roja'))
        self.assertIn('Caja roja',self.store.receipt(1,'sale',result['id']))

    def test_unregistered_options_are_independent_for_each_business(self):
        market_defaults={row['name'] for row in self.store.state(self.u,1)['unregistered_options']}
        hardware_defaults={row['name'] for row in self.store.state(self.u,2)['unregistered_options']}
        self.assertEqual(market_defaults,{'OTROS','DULCES DETAL','PAPELERIA'})
        self.assertEqual(hardware_defaults,{'OTROS'})
        market=self.run_cmd('unregistered_option',{'name':'Detalle mercado'},1)['id']
        hardware=self.run_cmd('unregistered_option',{'name':'Corte de material'},2)['id']
        self.assertIn('DETALLE MERCADO',{row['name'] for row in self.store.state(self.u,1)['unregistered_options']})
        self.assertNotIn('DETALLE MERCADO',{row['name'] for row in self.store.state(self.u,2)['unregistered_options']})
        self.assertIn('CORTE DE MATERIAL',{row['name'] for row in self.store.state(self.u,2)['unregistered_options']})
        self.assertNotIn('CORTE DE MATERIAL',{row['name'] for row in self.store.state(self.u,1)['unregistered_options']})
        with self.assertRaisesRegex(ValueError,'Opción no encontrada'):
            self.run_cmd('unregistered_option',{'id':market,'name':'No permitido','active':True},2)
        with self.assertRaisesRegex(ValueError,'Tipo de producto no registrado inválido'):
            self.run_cmd('quote',{'valid_until':today(),'unregistered_lines':[{'option_id':market,'description':'DETALLE MERCADO','qty':1,'price':1000}]},2)
        quote=self.run_cmd('quote',{'valid_until':today(),'unregistered_lines':[{'option_id':hardware,'description':'CORTE DE MATERIAL','qty':1,'price':1000}]},2)
        self.assertTrue(quote['id'])

    def test_analytics_returns_business_indicators(self):
        p=self.product();self.lot(p);self.sale(p)
        report=self.store.analytics(self.u,1,today(),today())
        self.assertEqual(report['summary']['transactions'],1)
        self.assertEqual(report['summary']['sales'],500000)
        self.assertTrue(report['rotation'])

    def test_inventory_available_xlsx_is_valid_and_scoped(self):
        p=self.product();self.lot(p,4,3000)
        business,items=self.store.inventory_report(self.u,1)
        data=inventory_xlsx(business,self.u,items,'Todos')
        self.assertTrue(data.startswith(b'PK'))
        with zipfile.ZipFile(io.BytesIO(data)) as book:
            self.assertIn('xl/worksheets/sheet2.xml',book.namelist())
            for name in [x for x in book.namelist() if x.endswith('.xml')]: ET.fromstring(book.read(name))
            detail=book.read('xl/worksheets/sheet2.xml').decode('utf-8')
            self.assertIn('Arroz',detail);self.assertIn('Valor potencial de venta',detail)
        _,hardware=self.store.inventory_report(self.u,2)
        self.assertFalse(any(x['name']=='Arroz' for x in hardware))

    def test_every_management_report_can_generate_real_xlsx(self):
        p=self.product();self.lot(p);self.sale(p)
        for kind in ('ventas','recaudos','cartera','kardex','caja','auditoria'):
            business,title,headers,rows,money_cols,totals=self.store.report_rows(self.u,1,kind,today(),today())
            data=report_xlsx(business,self.u,title,today(),today(),headers,rows,money_cols,totals)
            with zipfile.ZipFile(io.BytesIO(data)) as book:
                ET.fromstring(book.read('xl/worksheets/sheet1.xml'))

    def test_quote_accepts_fixed_unregistered_product(self):
        option=self.store.state(self.u,2)['unregistered_options'][0]['id']
        q=self.run_cmd('quote',{'lines':[],'unregistered_lines':[{'option_id':option,'description':'Arena y transporte','note':'Entrega en obra','qty':2,'price':1250}],'valid_until':today()},2)
        with self.store.connect() as db:
            saved=db.execute('SELECT lines,total FROM quotes WHERE id=?',(q['id'],)).fetchone()
            line=json.loads(saved['lines'])[0]
            self.assertEqual((line['name'],line['note'],line['price'],saved['total']),('Arena y transporte','Entrega en obra',125000,250000))

    def test_legacy_credit_without_receivable_is_repaired_before_payment(self):
        p=self.product(price=10000);self.lot(p,2);customer=self.run_cmd('customer',{'name':'Cliente legado','credit_limit':50000})['id']
        sale=self.sale(p,1,0,customer_id=customer,allow_credit=True,due=(date.today()+timedelta(days=30)).isoformat())
        with self.store.connect() as db:
            db.execute('DELETE FROM receivable_moves WHERE sale_id=?',(sale['id'],));db.execute('DELETE FROM receivables WHERE sale_id=?',(sale['id'],))
        payment=self.run_cmd('customer_payment',{'customer_id':customer,'amount':4000,'method':'Nequi','request_id':uuid.uuid4().hex})
        self.assertTrue(payment['id'])
        with self.store.connect() as db:
            account=db.execute('SELECT original_amount,paid_amount,balance,status FROM receivables WHERE sale_id=?',(sale['id'],)).fetchone()
            self.assertEqual(tuple(account),(1000000,400000,600000,'Parcialmente pagado'))
            self.assertEqual(db.execute('SELECT debt FROM sales WHERE id=?',(sale['id'],)).fetchone()[0],600000)

    def test_cash_summary_separates_base_nequi_credit_and_supplier_withdrawal(self):
        p=self.product(price=230000);self.lot(p,1);customer=self.run_cmd('customer',{'name':'Cliente caja','credit_limit':500000})['id']
        self.sale(p,1,payments=[{'method':'Efectivo','amount':50000},{'method':'Nequi','amount':100000}],customer_id=customer,allow_credit=True,due=today())
        cash=self.store.state(self.u,1)['cash']
        self.assertEqual((cash['sales_total'],cash['collected_sales_total'],cash['cash_sales'],cash['nequi_sales'],cash['credit_sales']),(23000000,15000000,5000000,10000000,8000000))
        self.assertEqual((cash['opening'],cash['expected_without_opening'],cash['expected_total']),(10000000,5000000,15000000))
        with self.store.connect() as db:
            plan=' '.join(row['detail'] for row in db.execute("EXPLAIN QUERY PLAN SELECT SUM(total) FROM sales WHERE cash_id=? AND status='active'",(cash['id'],)))
        self.assertIn('idx_sales_cash_status',plan)
        self.assertTrue(cash['nequi_review_required'])
        with self.assertRaisesRegex(ValueError,'Revise primero'): self.run_cmd('close_cash',{'counted':150000})
        request=uuid.uuid4().hex
        first=self.run_cmd('cash_nequi_review',{'decision':'adjust','amount':80000,'reason':'Pago en efectivo al proveedor de quesos','request_id':request})
        second=self.run_cmd('cash_nequi_review',{'decision':'adjust','amount':80000,'reason':'Pago en efectivo al proveedor de quesos','request_id':request})
        self.assertEqual(first['id'],second['id'])
        cash=self.store.state(self.u,1)['cash']
        self.assertEqual((cash['adjustments_total'],cash['expected_without_opening'],cash['expected_total']),(8000000,-3000000,7000000))
        closed=self.run_cmd('close_cash',{'counted':70000})
        self.assertEqual(closed['difference'],0)
        text=self.store.receipt_text(1,'cash',closed['id'])
        self.assertIn('TOTAL VENTAS',text);self.assertIn('EFECTIVO ESPERADO SIN',text);self.assertIn('TOTAL A CONTAR EN CAJA',text);self.assertIn('DIFERENCIA',text)
        self.assertIn('Salida / traslado',text);self.assertIn('Pago en efectivo al proveedor de',text)
        self.assertNotIn('(control)',text);self.assertNotIn('(no es efectivo)',text);self.assertNotIn('Lácteo tercero',text)
        receipt=self.store.receipt(1,'cash',closed['id'])
        self.assertNotIn('El total de ventas incluye únicamente efectivo y Nequi',receipt)
        self.assertEqual(receipt.count('Cierre:'),1)

    def test_nequi_return_uses_accumulated_bank_without_changing_daily_close(self):
        from finance import finance_state
        cash_product=self.product('Venta efectivo',price=10000);self.lot(cash_product,1)
        nequi_product=self.product('Venta Nequi',price=20000);self.lot(nequi_product,1)
        cash_sale=self.sale(cash_product,1,payments=[{'method':'Efectivo','amount':10000}])
        nequi_sale=self.sale(nequi_product,1,payments=[{'method':'Nequi','amount':20000}])
        history=self.store.history(self.u,1,today(),today())
        cash_line=next(line for line in history['sale_lines'] if line['sale_id']==cash_sale['id'])
        nequi_line=next(line for line in history['sale_lines'] if line['sale_id']==nequi_sale['id'])
        self.run_cmd('sale_return',{'sale_line_id':cash_line['id'],'qty':1,'method':'Efectivo','restock':'1','reason':'Devolución total','request_id':uuid.uuid4().hex})
        request=uuid.uuid4().hex
        returned=self.run_cmd('sale_return',{'sale_line_id':nequi_line['id'],'qty':1,'method':'Nequi','restock':'1','reason':'Devolución total','request_id':request})
        self.assertEqual(self.run_cmd('sale_return',{'sale_line_id':nequi_line['id'],'qty':1,'method':'Nequi','restock':'1','reason':'Devolución total','request_id':request})['id'],returned['id'])
        cash=self.store.state(self.u,1)['cash']
        self.assertEqual((cash['cash_sales'],cash['cash_refunds'],cash['cash_sales_net']),(1000000,1000000,0))
        self.assertEqual((cash['nequi_sales'],cash['nequi_refunds'],cash['nequi_sales_net'],cash['nequi_total']),(2000000,0,2000000,2000000))
        self.assertEqual(cash['collected_sales_total'],2000000)
        self.assertEqual(cash['expected_without_opening'],0)
        finance=finance_state(self.store,self.u,1)
        self.assertEqual((finance['bank']['Nequi']['refunds'],finance['bank']['Nequi']['balance']),(2000000,-2000000))
        movements=[item for item in finance['movements'] if item['source_type']=='sale_return']
        self.assertEqual(len(movements),1)
        self.assertEqual((movements[0]['account'],movements[0]['direction'],movements[0]['amount']),('Nequi',-1,2000000))
        sale_in_history=next(item for item in self.store.history(self.u,1,today(),today())['sales'] if item['id']==nequi_sale['id'])
        self.assertEqual(sale_in_history['return_notes'],f"{returned['id']}:2")
        # Simula una nota histórica creada antes de esta corrección: al abrir Banco
        # se reconstruye el movimiento una sola vez.
        with self.store.connect() as db:
            db.execute("DELETE FROM finance_movements WHERE source_type='sale_return' AND source_id=?",(returned['id'],))
        repaired=finance_state(self.store,self.u,1)
        self.assertEqual(len([item for item in repaired['movements'] if item['source_type']=='sale_return']),1)
        self.assertEqual(finance_state(self.store,self.u,1)['bank']['Nequi']['balance'],-2000000)

    def test_customer_statement_groups_products_and_totals(self):
        p=self.product('Avena de fresa',price=6000);self.lot(p,3);customer=self.run_cmd('customer',{'name':'María Fiadora','document':'123','credit_limit':50000})['id']
        self.sale(p,2,0,customer_id=customer,allow_credit=True,due=today())
        self.run_cmd('customer_payment',{'customer_id':customer,'amount':5000,'method':'Efectivo','request_id':uuid.uuid4().hex})
        statement=self.store.customer_statement(self.u,1,customer)
        self.assertEqual((statement['total_credit'],statement['payments'],statement['balance']),(1200000,500000,700000))
        self.assertEqual(statement['sales'][0]['lines'][0]['name'],'Avena de fresa')
        self.assertEqual(statement['sales'][0]['lines'][0]['qty'],2)

    def test_customer_statement_separates_initial_payment_from_credit_balance(self):
        product=self.product('Compra real parcial',price=22900);self.lot(product,1)
        customer=self.run_cmd('customer',{'name':'Fabio Sarmiento','credit_limit':0})['id']
        self.sale(product,1,5000,customer_id=customer,allow_credit=True,due=today())
        statement=self.store.customer_statement(self.u,1,customer);sale=statement['sales'][0]
        self.assertEqual((sale['total'],sale['initial_paid'],sale['paid_amount'],sale['debt']),(2290000,500000,0,1790000))
        self.assertEqual((statement['total_sales'],statement['initial_payments'],statement['payments'],statement['balance']),(2290000,500000,0,1790000))

    def test_paid_credit_disappears_and_new_credit_starts_clean_statement(self):
        p=self.product('Producto fiado',price=6000);self.lot(p,3);customer=self.run_cmd('customer',{'name':'Cliente cuenta nueva','credit_limit':0})['id']
        first=self.sale(p,1,0,customer_id=customer,allow_credit=True,due=today())
        payment=self.run_cmd('customer_payment',{'customer_id':customer,'amount':6000,'method':'Nequi','request_id':uuid.uuid4().hex})
        self.assertEqual(self.store.customer_statement(self.u,1,customer)['sales'],[])
        second=self.sale(p,1,0,customer_id=customer,allow_credit=True,due=today())
        statement=self.store.customer_statement(self.u,1,customer)
        self.assertEqual([sale['id'] for sale in statement['sales']],[second['id']])
        self.assertEqual((statement['total_credit'],statement['payments'],statement['balance']),(600000,0,600000))
        history=self.store.history(self.u,1,today(),today())
        collection=next(item for item in history['collections'] if item['id']==payment['id'])
        self.assertEqual((collection['amount'],collection['method']),(600000,'Nequi'))
        cash=self.store.state(self.u,1)['cash']
        self.assertEqual((cash['nequi_collections'],cash['received_total'],cash['nequi_income_total']),(600000,600000,600000))

    def test_partial_credit_payment_reports_amount_and_remaining_balance(self):
        p=self.product('Compra parcial',price=10000);self.lot(p,1);customer=self.run_cmd('customer',{'name':'Cliente parcial','credit_limit':0})['id']
        self.sale(p,1,0,customer_id=customer,allow_credit=True,due=today())
        self.run_cmd('customer_payment',{'customer_id':customer,'amount':3500,'method':'Efectivo','request_id':uuid.uuid4().hex})
        statement=self.store.customer_statement(self.u,1,customer);sale=statement['sales'][0]
        self.assertEqual((sale['paid_amount'],sale['debt'],statement['payments'],statement['balance']),(350000,650000,350000,650000))

    def test_customer_deposit_can_be_partially_returned_and_used_in_sale(self):
        customer=self.run_cmd('customer',{'name':'Cliente con saldo','document':'900'})['id']
        request=uuid.uuid4().hex
        deposit=self.run_cmd('deposit_create',{'customer_id':customer,'amount':20000,'method':'Nequi','description':'Compra futura','request_id':request})
        duplicate=self.run_cmd('deposit_create',{'customer_id':customer,'amount':20000,'method':'Nequi','description':'Compra futura','request_id':request})
        self.assertEqual(deposit['id'],duplicate['id'])
        returned=self.run_cmd('deposit_return',{'deposit_id':deposit['id'],'amount':5000,'method':'Efectivo','reason':'Cliente solicitó una parte','request_id':uuid.uuid4().hex})
        product=self.product('Producto reservado',price=12000);self.lot(product,1)
        sale=self.run_cmd('sale',{'request_id':uuid.uuid4().hex,'customer_id':customer,'lines':[{'product_id':product,'qty':1}],'payments':[{'method':'Saldo a favor','amount':12000}]})
        with self.store.connect() as db:
            saved=db.execute('SELECT original_amount,returned_amount,balance,status FROM customer_deposits WHERE id=?',(deposit['id'],)).fetchone()
            self.assertEqual(tuple(saved),(2000000,500000,300000,'Parcial'))
            self.assertEqual(db.execute('SELECT amount FROM deposit_applications WHERE sale_id=?',(sale['id'],)).fetchone()['amount'],1200000)
            self.assertEqual(db.execute("SELECT amount FROM payments WHERE sale_id=? AND method='Saldo a favor'",(sale['id'],)).fetchone()['amount'],1200000)
        cash=self.store.state(self.u,1)['cash']
        self.assertEqual(cash['nequi_deposits_received'],2000000)
        self.assertEqual(cash['cash_deposits_returned'],500000)
        self.assertEqual(returned['receipt'],'deposit_return')

    def test_collection_payment_method_correction_preserves_debt_and_value(self):
        product=self.product('Cuenta corregida',price=10000);self.lot(product,1)
        customer=self.run_cmd('customer',{'name':'Cliente corrección'})['id']
        self.sale(product,1,0,customer_id=customer,allow_credit=True,due=today())
        collection=self.run_cmd('customer_payment',{'customer_id':customer,'amount':4000,'method':'Efectivo','request_id':uuid.uuid4().hex})
        with self.store.connect() as db:
            db.execute("UPDATE collections SET payment_id=NULL,created=datetime(created,'+2 seconds') WHERE id=?",(collection['id'],))
        correction_request=uuid.uuid4().hex
        first=self.run_cmd('correct_collection_method',{'collection_id':collection['id'],'new_method':'Nequi','reason':'El comprobante era Nequi','request_id':correction_request})
        second=self.run_cmd('correct_collection_method',{'collection_id':collection['id'],'new_method':'Nequi','reason':'El comprobante era Nequi','request_id':correction_request})
        self.assertEqual(first['id'],second['id'])
        with self.store.connect() as db:
            corrected=db.execute('SELECT method,amount FROM collections WHERE id=?',(collection['id'],)).fetchone()
            self.assertEqual((corrected['method'],corrected['amount']),('Nequi',400000))
            self.assertEqual(db.execute('SELECT COUNT(*) n FROM payment_corrections WHERE collection_id=?',(collection['id'],)).fetchone()['n'],1)
            self.assertEqual(db.execute("SELECT COALESCE(SUM(amount),0) n FROM payments WHERE kind='Corrección abono' AND method='Efectivo'").fetchone()['n'],-400000)
            self.assertEqual(db.execute("SELECT COALESCE(SUM(amount),0) n FROM payments WHERE kind='Corrección abono' AND method='Nequi'").fetchone()['n'],400000)
            current_cash=db.execute('SELECT * FROM cash_sessions WHERE closed IS NULL AND business_id=1').fetchone()
            summary=self.store.cash_summary(db,current_cash)
            self.assertEqual(summary['cash_collections_net'],0)
            self.assertEqual(summary['nequi_collections_net'],400000)
            self.assertEqual(summary['cash_income_total'],0)
            self.assertEqual(summary['nequi_income_total'],400000)
        self.assertEqual(self.store.customer_statement(self.u,1,customer)['balance'],600000)

if __name__=='__main__': unittest.main(verbosity=2)
