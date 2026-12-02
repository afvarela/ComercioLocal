import { cardFee } from '../cloudflare/card-fees.mjs';
import { cardReport } from '../cloudflare/card-fee-store.mjs';
import { financeState } from '../cloudflare/finance.mjs';
import { catalog as readCatalog, history as salesHistory, salesHistory as pagedSalesHistory, receipt, receiptText, state as readState } from '../cloudflare/read.mjs';
import test from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';
import {deliveryQuery,deliveryReceipt} from '../cloudflare/hardware-deliveries.mjs';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {logisticsCommand} from '../cloudflare/logistics.mjs';
import {command as storeCommand,today} from '../cloudflare/store.mjs';
import {stockHistory,customerStatement} from '../cloudflare/read.mjs';
import {dairyCommand,dairyState} from '../cloudflare/dairy.mjs';
import {transportCommand,transportState,transportClearance} from '../cloudflare/transport.mjs';

class SQLiteD1 {
  constructor(){this.db=new DatabaseSync(':memory:')}
  prepare(sql){
    const database=this.db;let args=[];
    return {bind(...values){args=values;return this},async first(){return database.prepare(sql).get(...args)||null},async all(){return {results:database.prepare(sql).all(...args)}},async run(){return database.prepare(sql).run(...args)}};
  }
  async batch(statements){const results=[];for(const statement of statements)results.push(await statement.run());return results}
}

class LogisticsD1 {
  constructor(){
    this.version=0;
    this.dispatch={id:7,business_id:1,status:'Pendiente',delivered_at:null,received_by:'',delivery_note:'',confirmed_by:null};
    this.lines=[{id:11,dispatch_id:7,qty:3,delivered_qty:0},{id:12,dispatch_id:7,qty:5,delivered_qty:0}];
    this.history=[];
    this.audit=[];
  }
  prepare(sql){
    const db=this;let args=[];
    return {sql,bind(...values){args=values;this.args=args;return this;},async first(){
      if(sql==='SELECT version FROM cloud_revision WHERE id=1')return {version:db.version};
      if(sql.startsWith('SELECT * FROM dispatches WHERE id='))return Number(args[0])===db.dispatch.id&&Number(args[1])===db.dispatch.business_id?{...db.dispatch}:null;
      if(sql.includes('MAX(id)')&&sql.includes('dispatch_history'))return {n:db.history.length};
      if(sql.includes('MAX(id)')&&sql.includes('audit'))return {n:db.audit.length};
      throw Error('SQL first no simulado: '+sql);
    },async all(){
      if(sql.startsWith('SELECT * FROM dispatch_lines WHERE dispatch_id='))return {results:db.lines.filter(line=>line.dispatch_id===Number(args[0])).map(line=>({...line}))};
      throw Error('SQL all no simulado: '+sql);
    },async run(){return db.execute(sql,args);}};
  }
  async batch(statements){for(const statement of statements)await statement.run();return statements.map(()=>({success:true}));}
  execute(sql,args){
    if(sql.startsWith('UPDATE cloud_revision SET')){this.version+=1;return {meta:{changes:1}};}
    if(sql.startsWith('UPDATE dispatch_lines SET delivered_qty=qty')){this.lines.filter(line=>line.dispatch_id===Number(args[0])).forEach(line=>line.delivered_qty=line.qty);return {meta:{changes:2}};}
    if(sql.startsWith('UPDATE dispatch_lines SET delivered_qty=0')){this.lines.filter(line=>line.dispatch_id===Number(args[0])).forEach(line=>line.delivered_qty=0);return {meta:{changes:2}};}
    if(sql.startsWith('UPDATE dispatches SET status=')){const [status,delivered_at,received_by,delivery_note,confirmed_by,id,business]=args;if(id===this.dispatch.id&&business===this.dispatch.business_id)Object.assign(this.dispatch,{status,delivered_at,received_by,delivery_note,confirmed_by});return {meta:{changes:1}};}
    if(sql.startsWith('INSERT INTO dispatch_history')){const keys=sql.match(/\(([^)]+)\)/)[1].split(',');this.history.push(Object.fromEntries(keys.map((key,index)=>[key,args[index]])));return {meta:{changes:1}};}
    if(sql.startsWith('INSERT INTO audit')){const keys=sql.match(/\(([^)]+)\)/)[1].split(',');this.audit.push(Object.fromEntries(keys.map((key,index)=>[key,args[index]])));return {meta:{changes:1}};}
    throw Error('SQL run no simulado: '+sql);
  }
}

test('Ventas y recibos pagina 80 registros sin ejecutar el historial general',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO users VALUES(1,'Admin');
    CREATE TABLE customers(id INTEGER PRIMARY KEY,name TEXT,phone TEXT,document TEXT,email TEXT);
    CREATE TABLE sales(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,user_id INTEGER,cash_id INTEGER,customer_id INTEGER,created TEXT,total INTEGER,dairy_total INTEGER DEFAULT 0,third_party_total INTEGER DEFAULT 0,cost INTEGER DEFAULT 0,debt INTEGER DEFAULT 0,original_debt INTEGER DEFAULT 0,status TEXT DEFAULT 'active',request_id TEXT,quote_id INTEGER,cash_received INTEGER DEFAULT 0,change_given INTEGER DEFAULT 0);
    CREATE TABLE hardware_deliveries(id INTEGER PRIMARY KEY,sale_id INTEGER,number INTEGER);
    CREATE TABLE sales_returns(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,sale_id INTEGER,customer_id INTEGER,created TEXT,user_id INTEGER,reason TEXT,refund_method TEXT,total INTEGER);
    CREATE TABLE sales_return_lines(id INTEGER PRIMARY KEY,return_id INTEGER,sale_line_id INTEGER,cost INTEGER,total INTEGER);
    CREATE TABLE sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER,third_party INTEGER DEFAULT 0);
    CREATE TABLE payments(id INTEGER PRIMARY KEY,sale_id INTEGER,method TEXT,amount INTEGER);
    CREATE TABLE dairy_payments(id INTEGER PRIMARY KEY,sale_id INTEGER,method TEXT,amount INTEGER);
    CREATE TABLE collections(id INTEGER PRIMARY KEY,business_id INTEGER,customer_id INTEGER,user_id INTEGER,created TEXT,amount INTEGER,method TEXT);
    CREATE TABLE email_queue(id INTEGER PRIMARY KEY,business_id INTEGER,created TEXT,status TEXT,recipient TEXT,error TEXT);
  `);
  const insert=db.db.prepare("INSERT INTO sales(id,business_id,number,user_id,cash_id,created,total,cost,status,request_id) VALUES(?,1,?,1,1,?,100000,60000,'active',?)");
  for(let id=1;id<=85;id++)insert.run(id,id,`2026-11-30T${String(10+Math.floor(id/60)).padStart(2,'0')}:${String(id%60).padStart(2,'0')}:00.000Z`,`req-${id}`);
  const first=await pagedSalesHistory(db,{id:1,role:'admin'},1,'2026-11-30','2026-11-30',{limit:80});
  assert.equal(first.sales.length,80);assert.equal(first.has_more,true);assert.equal(first.next_before,6);assert.equal(first.sales_summary.transactions,85);
  const second=await pagedSalesHistory(db,{id:1,role:'admin'},1,'2026-11-30','2026-11-30',{limit:80,before:first.next_before});
  assert.equal(second.sales.length,5);assert.equal(second.has_more,false);assert.deepEqual(second.sales.map(s=>s.id),[5,4,3,2,1]);
});

test('D1 conserva el estado activo al editar un producto y solo lo cambia de forma explicita',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE products(id INTEGER PRIMARY KEY,business_id INTEGER,sku TEXT,barcode TEXT,name TEXT,description TEXT,category TEXT,unit TEXT,price INTEGER,min_stock INTEGER,max_stock INTEGER,reorder_point INTEGER,lead_time_days INTEGER,perishable INTEGER,active INTEGER,price_basis INTEGER,current_cost INTEGER,track_inventory INTEGER DEFAULT 1,fixed_price INTEGER DEFAULT 1,third_party INTEGER DEFAULT 0);
    INSERT INTO products VALUES(1,1,'SKU-1',NULL,'Producto','', '', 'und',500000,0,0,0,3,0,1,1000,300000,1,1,0);
    CREATE TABLE lots(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,qty INTEGER,cost INTEGER,cost_basis INTEGER);
    INSERT INTO lots VALUES(1,1,1,10,300000,1000);
    CREATE TABLE stock_moves(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,lot_id INTEGER,user_id INTEGER,created TEXT,qty INTEGER,kind TEXT,reference TEXT,cost INTEGER,cost_basis INTEGER,balance_before INTEGER NOT NULL DEFAULT 0,balance_after INTEGER,note TEXT,request_id TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const user={id:3,role:'admin'},base={id:1,name:'Producto editado',unit:'und',price:6000};
  await storeCommand(db,user,1,'product',base);
  assert.equal(db.db.prepare('SELECT active FROM products WHERE id=1').get().active,1);
  await storeCommand(db,user,1,'product',{...base,active:''});
  assert.equal(db.db.prepare('SELECT active FROM products WHERE id=1').get().active,0);
  await storeCommand(db,user,1,'product',{...base,active:'1'});
  assert.equal(db.db.prepare('SELECT active FROM products WHERE id=1').get().active,1);
  await storeCommand(db,user,1,'product',{...base,current_cost:4500});
  assert.equal(db.db.prepare('SELECT current_cost FROM products WHERE id=1').get().current_cost,450000);
  assert.equal(db.db.prepare('SELECT cost FROM lots WHERE id=1').get().cost,450000);
  assert.equal(db.db.prepare("SELECT COUNT(*) count FROM stock_moves WHERE kind='Ajuste de costo'").get().count,1);
  await storeCommand(db,user,1,'waste',{lot_id:1,qty:2,reason:'Avería'});
  assert.equal(db.db.prepare('SELECT qty FROM lots WHERE id=1').get().qty,8);
  const waste=db.db.prepare("SELECT * FROM stock_moves WHERE kind='Merma / ajuste'").get();
  assert.equal(waste.cost,450000);assert.equal(waste.balance_before,10);assert.equal(waste.balance_after,8);
});

test('D1 guarda el costo de recepción y actualiza el costo promedio del producto',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE products(id INTEGER PRIMARY KEY,business_id INTEGER,sku TEXT,barcode TEXT,name TEXT,description TEXT,category TEXT,unit TEXT,price INTEGER,min_stock INTEGER,max_stock INTEGER,reorder_point INTEGER,lead_time_days INTEGER,perishable INTEGER,active INTEGER,price_basis INTEGER,current_cost INTEGER,track_inventory INTEGER DEFAULT 1);
    INSERT INTO products VALUES(1,1,'ACEITE-1',NULL,'Aceite','', 'Mercado', 'und',500000,0,0,0,3,0,1,1,0,1);
    CREATE TABLE lots(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,code TEXT,expires TEXT,qty INTEGER,cost INTEGER,cost_basis INTEGER,supplier TEXT,reference TEXT,created TEXT,original_qty INTEGER,purchase_id INTEGER,status TEXT);
    CREATE TABLE purchases(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,supplier TEXT,reference TEXT,created TEXT,user_id INTEGER,total INTEGER,status TEXT,note TEXT,request_id TEXT);
    CREATE TABLE purchase_lines(id INTEGER PRIMARY KEY,purchase_id INTEGER,product_id INTEGER,lot_id INTEGER,qty INTEGER,returned_qty INTEGER DEFAULT 0,cost INTEGER,cost_basis INTEGER,total INTEGER);
    CREATE TABLE stock_moves(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,lot_id INTEGER,user_id INTEGER,created TEXT,qty INTEGER,kind TEXT,reference TEXT,cost INTEGER,cost_basis INTEGER,balance_before INTEGER NOT NULL DEFAULT 0,balance_after INTEGER,note TEXT,request_id TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const user={id:3,role:'admin'};
  const receiveRequest='recepcion-cloud-000001';
  const first=await storeCommand(db,user,1,'receive',{product_id:1,qty:10,cost:2500,sale_price:5500,supplier:'Proveedor A',reference:'FAC-1',request_id:receiveRequest});
  const repeated=await storeCommand(db,user,1,'receive',{product_id:1,qty:10,cost:2500,sale_price:5500,supplier:'Proveedor A',reference:'FAC-1',request_id:receiveRequest});
  assert.equal(repeated.purchase_id,first.purchase_id);
  assert.equal(db.db.prepare('SELECT COUNT(*) count FROM purchases').get().count,1);
  assert.equal(db.db.prepare('SELECT COUNT(*) count FROM stock_moves').get().count,1);
  assert.equal(first.current_cost,250000);
  assert.equal(db.db.prepare('SELECT cost FROM lots WHERE id=?').get(first.id).cost,250000);
  assert.equal(db.db.prepare('SELECT current_cost FROM products WHERE id=1').get().current_cost,250000);
  assert.equal(db.db.prepare('SELECT total FROM purchases WHERE id=?').get(first.purchase_id).total,2500000);
  assert.deepEqual(
    {...db.db.prepare('SELECT cost,total FROM purchase_lines WHERE purchase_id=?').get(first.purchase_id)},
    {cost:250000,total:2500000},
  );
  const movement=db.db.prepare("SELECT cost,balance_before,balance_after FROM stock_moves WHERE kind='Compra'").get();
  assert.deepEqual({...movement},{cost:250000,balance_before:0,balance_after:10});

  const second=await storeCommand(db,user,1,'receive',{product_id:1,qty:10,cost:3500,sale_price:5500,supplier:'Proveedor B',reference:'FAC-2',request_id:'recepcion-cloud-000002'});
  assert.equal(second.current_cost,300000);
  assert.equal(db.db.prepare('SELECT current_cost FROM products WHERE id=1').get().current_cost,300000);
  assert.deepEqual(db.db.prepare('SELECT cost FROM lots ORDER BY id').all().map(row=>row.cost),[250000,350000]);
});

test('D1 crea clientes offline de forma idempotente',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE customers(id INTEGER PRIMARY KEY,business_id INTEGER,name TEXT,document TEXT,phone TEXT,email TEXT,credit_limit INTEGER,request_id TEXT);
    CREATE UNIQUE INDEX idx_customers_offline_request ON customers(business_id,request_id) WHERE request_id IS NOT NULL;
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const payload={name:'Cliente offline',document:'123',credit_limit:0,request_id:'cliente-offline-123456'};
  const first=await storeCommand(db,{id:3,role:'admin'},1,'customer',payload);
  const second=await storeCommand(db,{id:3,role:'admin'},1,'customer',payload);
  assert.equal(first.id,second.id);
  assert.equal(db.db.prepare('SELECT COUNT(*) count FROM customers').get().count,1);
});

test('D1 descuenta una venta una sola vez y conserva antes y después',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE cash_sessions(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,opened TEXT,closed TEXT,opening INTEGER);
    INSERT INTO cash_sessions VALUES(1,1,3,'2026-11-06T12:00:00.000Z',NULL,0);
    CREATE TABLE products(id INTEGER PRIMARY KEY,business_id INTEGER,sku TEXT,barcode TEXT,name TEXT,description TEXT,category TEXT,unit TEXT,price INTEGER,min_stock INTEGER,max_stock INTEGER,reorder_point INTEGER,lead_time_days INTEGER,perishable INTEGER,active INTEGER,price_basis INTEGER,current_cost INTEGER,track_inventory INTEGER DEFAULT 1,fixed_price INTEGER DEFAULT 1,third_party INTEGER DEFAULT 0);
    INSERT INTO products VALUES(1,1,'SKU-1','7701','Producto venta','','Mercado','und',500000,0,0,0,3,0,1,1,300000,1,1,0);
    CREATE TABLE lots(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,code TEXT,expires TEXT,qty INTEGER,cost INTEGER,cost_basis INTEGER,supplier TEXT,reference TEXT,created TEXT,original_qty INTEGER,purchase_id INTEGER,status TEXT);
    INSERT INTO lots VALUES(1,1,1,'LOTE-1',NULL,10,300000,1,'Proveedor','','2026-11-06T12:00:00.000Z',10,NULL,'Activo');
    CREATE TABLE sales(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,user_id INTEGER,cash_id INTEGER,customer_id INTEGER,created TEXT,total INTEGER,third_party_total INTEGER DEFAULT 0,dairy_total INTEGER,cost INTEGER,debt INTEGER,original_debt INTEGER,due TEXT,request_id TEXT UNIQUE,quote_id INTEGER,cash_received INTEGER,change_given INTEGER,status TEXT DEFAULT 'active');
    CREATE TABLE sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER,product_id INTEGER,name TEXT,sku TEXT,unit TEXT,qty INTEGER,price INTEGER,total INTEGER,cost INTEGER,allocations TEXT,price_basis INTEGER,third_party INTEGER DEFAULT 0,third_party_name TEXT DEFAULT '');
    CREATE TABLE third_party_collections(id INTEGER PRIMARY KEY,business_id INTEGER,sale_id INTEGER,cash_id INTEGER,method TEXT,amount INTEGER,created TEXT);
    CREATE TABLE stock_moves(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,lot_id INTEGER,user_id INTEGER,created TEXT,qty INTEGER,kind TEXT,reference TEXT,cost INTEGER,cost_basis INTEGER,balance_before INTEGER,balance_after INTEGER,note TEXT,request_id TEXT);
    CREATE UNIQUE INDEX idx_stock_moves_request ON stock_moves(business_id,request_id) WHERE request_id IS NOT NULL;
    CREATE TABLE payments(id INTEGER PRIMARY KEY,business_id INTEGER,sale_id INTEGER,cash_id INTEGER,user_id INTEGER,created TEXT,method TEXT,amount INTEGER,kind TEXT,reference TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const request='venta-cloud-idempotente-0001',payload={request_id:request,lines:[{product_id:1,qty:3}],payments:[{method:'Efectivo',amount:15000}]},user={id:3,role:'admin'};
  const first=await storeCommand(db,user,1,'sale',payload),second=await storeCommand(db,user,1,'sale',payload);
  assert.equal(first.id,second.id);
  assert.equal(db.db.prepare('SELECT qty FROM lots WHERE id=1').get().qty,7);
  assert.deepEqual({...db.db.prepare('SELECT qty,balance_before,balance_after,cost,cost_basis FROM stock_moves').get()},{qty:-3,balance_before:10,balance_after:7,cost:300000,cost_basis:1});
  assert.equal(db.db.prepare('SELECT COUNT(*) count FROM sales').get().count,1);
  assert.equal(db.db.prepare('SELECT COUNT(*) count FROM stock_moves').get().count,1);
});

test('D1 filtra movimientos por coincidencia de producto fecha y tipo',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE products(id INTEGER PRIMARY KEY,business_id INTEGER,sku TEXT,barcode TEXT,name TEXT,unit TEXT);
    INSERT INTO products VALUES(1,1,'SKU-ORIGINAL','770123','SHAMPOO JÓHNSONS ORIGINAL 25ML','und'),(2,1,'SKU-ARROZ','770999','ARROZ BLANQUITA','und');
    CREATE TABLE lots(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,code TEXT,qty INTEGER);
    INSERT INTO lots VALUES(1,1,1,'LOTE-A',3),(2,1,2,'LOTE-B',2);
    CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO users VALUES(3,'Administrador');
    CREATE TABLE stock_moves(id INTEGER PRIMARY KEY,business_id INTEGER,product_id INTEGER,lot_id INTEGER,user_id INTEGER,created TEXT,qty INTEGER,kind TEXT,reference TEXT,cost INTEGER,cost_basis INTEGER,balance_before INTEGER,balance_after INTEGER,note TEXT,request_id TEXT);
    INSERT INTO stock_moves VALUES(1,1,1,1,3,'2026-11-06T15:00:00.000Z',-1,'Venta','VTA-1',100000,1,3,2,'','mov-1'),(2,1,2,2,3,'2026-11-06T16:00:00.000Z',2,'Compra','COMP-1',150000,1,0,2,'','mov-2');
    CREATE VIRTUAL TABLE product_search USING fts5(product_id UNINDEXED,business_id UNINDEXED,name,sku,barcode,description);
    INSERT INTO product_search VALUES(1,1,'shampoo johnsons original 25ml','sku original','770123',''),(2,1,'arroz blanquita','sku arroz','770999','');
  `);
  const result=await stockHistory(db,{role:'admin'},1,'2026-11-06','2026-11-06',{search:'ORIGINAL',kind:'Venta'});
  assert.equal(result.stock_moves.length,1);assert.equal(result.stock_moves[0].product_id,1);assert.equal(result.stock_moves[0].kind,'Venta');
  const none=await stockHistory(db,{role:'admin'},1,'2026-11-05','2026-11-05',{search:'ORIGINAL',kind:'Venta'});
  assert.equal(none.stock_moves.length,0);
});

test('D1 permite abonar antes del vencimiento y bloquea pagos superiores',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE cash_sessions(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,closed TEXT,opening INTEGER);
    INSERT INTO cash_sessions VALUES(1,1,3,NULL,0);
    CREATE TABLE sales(id INTEGER PRIMARY KEY,business_id INTEGER,status TEXT,debt INTEGER,due TEXT);
    INSERT INTO sales VALUES(8,1,'active',1000000,'2099-12-31');
    CREATE TABLE receivables(id INTEGER PRIMARY KEY,business_id INTEGER,customer_id INTEGER,sale_id INTEGER,paid_amount INTEGER,balance INTEGER,status TEXT);
    INSERT INTO receivables VALUES(5,1,4,8,0,1000000,'Pendiente');
    CREATE TABLE payments(id INTEGER PRIMARY KEY,business_id INTEGER,sale_id INTEGER,cash_id INTEGER,user_id INTEGER,created TEXT,method TEXT,amount INTEGER,kind TEXT,reference TEXT);
    CREATE TABLE cash_moves(id INTEGER PRIMARY KEY,cash_id INTEGER,amount INTEGER);
    CREATE TABLE receivable_moves(id INTEGER PRIMARY KEY,receivable_id INTEGER,business_id INTEGER,customer_id INTEGER,sale_id INTEGER,payment_id INTEGER,created TEXT,kind TEXT,amount INTEGER,balance_after INTEGER,user_id INTEGER,note TEXT,request_id TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const user={id:3,role:'admin'};
  await storeCommand(db,user,1,'repay',{sale_id:8,amount:4000,method:'Nequi',request_id:'abono-futuro-1'});
  assert.equal(db.db.prepare('SELECT debt FROM sales WHERE id=8').get().debt,600000);
  await assert.rejects(storeCommand(db,user,1,'repay',{sale_id:8,amount:6001,method:'Efectivo',request_id:'abono-futuro-2'}),/Abono o medio inválido/);
  await storeCommand(db,user,1,'repay',{sale_id:8,amount:6000,method:'Efectivo',request_id:'abono-futuro-3'});
  assert.deepEqual({...db.db.prepare('SELECT paid_amount,balance,status FROM receivables WHERE id=5').get()},{paid_amount:1000000,balance:0,status:'Pagado'});
});

test('D1 repara una venta fiada antigua sin receivable antes de cobrar',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL); INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE cash_sessions(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,closed TEXT,opening INTEGER); INSERT INTO cash_sessions VALUES(1,1,3,NULL,0);
    CREATE TABLE customers(id INTEGER PRIMARY KEY,business_id INTEGER,name TEXT); INSERT INTO customers VALUES(4,1,'Cliente legado');
    CREATE TABLE sales(id INTEGER PRIMARY KEY,business_id INTEGER,customer_id INTEGER,debt INTEGER,original_debt INTEGER,status TEXT,created TEXT,user_id INTEGER);
    INSERT INTO sales VALUES(8,1,4,1000000,1000000,'active','2026-11-03T10:00:00Z',3);
    INSERT INTO sales VALUES(9,1,4,250000,250000,'active','2026-11-04T10:00:00Z',3);
    CREATE TABLE receivables(id INTEGER PRIMARY KEY,business_id INTEGER,customer_id INTEGER,sale_id INTEGER,created TEXT,original_amount INTEGER,paid_amount INTEGER,returned_amount INTEGER,balance INTEGER,status TEXT);
    CREATE TABLE collections(id INTEGER PRIMARY KEY,business_id INTEGER,customer_id INTEGER,cash_id INTEGER,user_id INTEGER,created TEXT,amount INTEGER,method TEXT,reference TEXT,request_id TEXT);
    CREATE TABLE collection_allocations(id INTEGER PRIMARY KEY,collection_id INTEGER,receivable_id INTEGER,sale_id INTEGER,amount INTEGER,balance_after INTEGER);
    CREATE TABLE payments(id INTEGER PRIMARY KEY,business_id INTEGER,sale_id INTEGER,cash_id INTEGER,user_id INTEGER,created TEXT,method TEXT,amount INTEGER,kind TEXT,reference TEXT);
    CREATE TABLE receivable_moves(id INTEGER PRIMARY KEY,receivable_id INTEGER,business_id INTEGER,customer_id INTEGER,sale_id INTEGER,payment_id INTEGER,created TEXT,kind TEXT,amount INTEGER,balance_after INTEGER,user_id INTEGER,note TEXT,request_id TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const result=await storeCommand(db,{id:3,role:'admin'},1,'customer_payment',{customer_id:4,amount:4000,method:'Nequi',request_id:'legacy-payment-123456'});
  assert.ok(result.id);
  assert.deepEqual({...db.db.prepare('SELECT original_amount,paid_amount,balance,status FROM receivables WHERE sale_id=8').get()},{original_amount:1000000,paid_amount:400000,balance:600000,status:'Parcialmente pagado'});
  assert.equal(db.db.prepare('SELECT debt FROM sales WHERE id=8').get().debt,600000);
  const paid=await storeCommand(db,{id:3,role:'admin'},1,'customer_payment',{customer_id:4,amount:0,pay_all:true,method:'Efectivo',request_id:'full-payment-123456'});
  assert.deepEqual({amount:paid.amount,balance:paid.balance,allocations:paid.allocations},{amount:850000,balance:0,allocations:2});
  assert.deepEqual(db.db.prepare('SELECT debt FROM sales ORDER BY id').all().map(row=>row.debt),[0,0]);
  assert.deepEqual(db.db.prepare('SELECT balance,status FROM receivables ORDER BY sale_id').all().map(row=>({...row})),[{balance:0,status:'Pagado'},{balance:0,status:'Pagado'}]);
});

test('D1 guarda En reparto, Entregado y la reapertura del despacho',async()=>{
  const db=new LogisticsD1(),user={id:3,role:'admin'};
  await logisticsCommand(db,user,1,'status',{id:7,status:'En reparto'});
  assert.equal(db.dispatch.status,'En reparto');
  assert.deepEqual(db.lines.map(line=>line.delivered_qty),[0,0]);

  await logisticsCommand(db,user,1,'status',{id:7,status:'Entregado'});
  assert.equal(db.dispatch.status,'Entregado');
  assert.deepEqual(db.lines.map(line=>line.delivered_qty),[3,5]);
  assert.equal(db.dispatch.confirmed_by,3);
  assert.ok(db.dispatch.delivered_at);

  await logisticsCommand(db,user,1,'status',{id:7,status:'Pendiente'});
  assert.equal(db.dispatch.status,'Pendiente');
  assert.deepEqual(db.lines.map(line=>line.delivered_qty),[0,0]);
  assert.equal(db.dispatch.confirmed_by,null);
  assert.equal(db.dispatch.delivered_at,null);
  assert.deepEqual(db.history.map(item=>item.to_status),['En reparto','Entregado','Pendiente']);
  assert.equal(db.audit.length,3);
});

test('D1 crea un despacho completo desde una venta',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO users VALUES(3,'Admin');
    CREATE TABLE customers(id INTEGER PRIMARY KEY,name TEXT,phone TEXT);
    INSERT INTO customers VALUES(2,'Cliente prueba','3001234567');
    CREATE TABLE sales(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,created TEXT,status TEXT,customer_id INTEGER);
    INSERT INTO sales VALUES(5,1,15,'2026-10-09T00:30:00Z','active',2);
    CREATE TABLE sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER,product_id INTEGER,name TEXT,sku TEXT,unit TEXT,qty INTEGER,price INTEGER,price_basis INTEGER);
    INSERT INTO sale_lines VALUES(9,5,4,'Aguacate','VER-AGUACATE','g',500,800000,500);
    CREATE TABLE sales_returns(id INTEGER PRIMARY KEY);
    CREATE TABLE sales_return_lines(id INTEGER PRIMARY KEY,return_id INTEGER,sale_line_id INTEGER,qty INTEGER);
    CREATE TABLE dispatches(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,sale_id INTEGER,created TEXT,scheduled_date TEXT,scheduled_time TEXT,contact_phone TEXT,recipient_name TEXT,recipient_phone TEXT,address TEXT,neighborhood TEXT,city TEXT,department TEXT,reference_point TEXT,address_note TEXT,instructions TEXT,responsible TEXT,driver TEXT,vehicle_plate TEXT,note TEXT,status TEXT,delivered_at TEXT,received_by TEXT,delivery_note TEXT,confirmed_by INTEGER,created_by INTEGER,request_id TEXT);
    CREATE TABLE dispatch_lines(id INTEGER PRIMARY KEY,dispatch_id INTEGER,sale_line_id INTEGER,product_id INTEGER,name TEXT,sku TEXT,unit TEXT,qty INTEGER,delivered_qty INTEGER);
    CREATE TABLE dispatch_history(id INTEGER PRIMARY KEY,dispatch_id INTEGER,created TEXT,user_id INTEGER,from_status TEXT,to_status TEXT,note TEXT);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const result=await logisticsCommand(db,{id:3,role:'admin'},1,'create',{sale_id:5,scheduled_date:'2026-10-09',responsible:'Ana',address:'Calle 1',request_id:'12345678-1234-1234-1234-123456789012',lines:[{sale_line_id:9,qty:250}]});
  assert.equal(result.ok,true);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM dispatches').get().n,1);
  assert.deepEqual({...db.db.prepare('SELECT sale_line_id,qty,delivered_qty FROM dispatch_lines').get()},{sale_line_id:9,qty:250,delivered_qty:0});
  assert.equal(db.db.prepare('SELECT to_status FROM dispatch_history').get().to_status,'Pendiente');
});

test('D1 excluye del estado de cuenta las facturas completamente pagadas',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE customers(id INTEGER PRIMARY KEY,business_id INTEGER,name TEXT,document TEXT);
    INSERT INTO customers VALUES(1,1,'Cliente','123');
    CREATE TABLE sales(id INTEGER PRIMARY KEY,business_id INTEGER,number INTEGER,created TEXT,total INTEGER,dairy_total INTEGER,original_debt INTEGER,debt INTEGER,due TEXT,status TEXT,customer_id INTEGER);
    INSERT INTO sales VALUES(10,1,10,'2026-11-01T12:00:00Z',500000,0,500000,0,'2026-11-15','active',1),(11,1,11,'2026-11-09T12:00:00Z',1000000,0,800000,300000,'2026-11-20','active',1);
    CREATE TABLE receivables(id INTEGER PRIMARY KEY,sale_id INTEGER,balance INTEGER,paid_amount INTEGER,returned_amount INTEGER,status TEXT);
    INSERT INTO receivables VALUES(1,10,0,500000,0,'Pagado'),(2,11,300000,500000,0,'Parcialmente pagado');
    CREATE TABLE sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER,name TEXT,unit TEXT,qty INTEGER,price INTEGER,total INTEGER,price_basis INTEGER);
    INSERT INTO sale_lines VALUES(1,10,'Producto viejo','und',1,500000,500000,1),(2,11,'Producto actual','und',1,800000,800000,1);
    CREATE TABLE unregistered_sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER,description TEXT,unit TEXT,qty INTEGER,price INTEGER,total INTEGER);
    CREATE TABLE dairy_products(id INTEGER PRIMARY KEY,name TEXT,unit TEXT);
    CREATE TABLE dairy_sale_lines(id INTEGER PRIMARY KEY,sale_id INTEGER,product_id INTEGER,qty INTEGER,price INTEGER,total INTEGER,status TEXT);
  `);
  const statement=await customerStatement(db,{id:1,role:'admin'},1,1);
  assert.deepEqual(statement.sales.map(sale=>sale.id),[11]);
  assert.equal(statement.total_sales,1000000);assert.equal(statement.initial_payments,200000);
  assert.equal(statement.payments,500000);assert.equal(statement.balance,300000);
});

test('D1 crea reduce y elimina reservas de lácteos',async()=>{
  const db=new SQLiteD1();
  db.db.exec(`
    CREATE TABLE cloud_revision(id INTEGER PRIMARY KEY,version INTEGER NOT NULL);INSERT INTO cloud_revision VALUES(1,0);
    CREATE TABLE dairy_permissions(user_id INTEGER PRIMARY KEY,can_view INTEGER,can_price INTEGER,can_void INTEGER,can_close INTEGER,can_reopen INTEGER);INSERT INTO dairy_permissions VALUES(3,1,1,1,1,1);
    CREATE TABLE dairy_products(id INTEGER PRIMARY KEY,code TEXT,name TEXT,unit TEXT,price INTEGER,active INTEGER);INSERT INTO dairy_products VALUES(1,'LECHE','Leche','litro',300000,1),(2,'QUESO','Queso','libra',1200000,1);
    CREATE TABLE dairy_reservations(id INTEGER PRIMARY KEY,product_id INTEGER,qty INTEGER,customer_name TEXT,phone TEXT,note TEXT,created TEXT,user_id INTEGER,status TEXT,sale_id INTEGER,updated TEXT,request_id TEXT UNIQUE);
    CREATE TABLE audit(id INTEGER PRIMARY KEY,business_id INTEGER,user_id INTEGER,created TEXT,action TEXT,detail TEXT);
  `);
  const user={id:3,role:'admin'},created=await dairyCommand(db,user,'reservation',{product_id:1,qty:3,customer_name:'Ana',request_id:'reservation-unique-1'});
  await dairyCommand(db,user,'reservation_reduce',{id:created.id,qty:2});
  assert.deepEqual({...db.db.prepare('SELECT qty,status FROM dairy_reservations WHERE id=?').get(created.id)},{qty:2,status:'Pendiente'});
  await dairyCommand(db,user,'reservation_delete',{id:created.id});
  assert.equal(db.db.prepare('SELECT status FROM dairy_reservations WHERE id=?').get(created.id).status,'Eliminada');
});

test('D1 registra entregas concurrentes de una factura una sola vez y conserva su pago',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role) VALUES(1,'admin','Operador','test','admin')");
  const user={id:1,name:'Operador',role:'admin',businesses:'[2]'};
  const run=(action,data)=>storeCommand(db,user,2,action,data);
  const get=(args={})=>deliveryQuery(db,2,new URLSearchParams(args));
  // A D1 batch commits atomically, including the revision check.
  let queue=Promise.resolve();
  db.batch=statements=>{
    const commit=queue.then(async()=>{
      db.db.exec('BEGIN IMMEDIATE');
      try{
        const result=[];
        for(const statement of statements)result.push(await statement.run());
        db.db.exec('COMMIT');
        return result;
      }catch(error){db.db.exec('ROLLBACK');throw error;}
    });
    queue=commit.catch(()=>{});
    return commit;
  };
  const p=await run('product',{sku:'MART',name:'Martillo',unit:'und',price:5000});
  const q=await run('quote',{valid_until:today(),lines:[{product_id:p.id,qty:5}]});
  await run('open_cash',{opening:0});
  await run('receive',{product_id:p.id,qty:2,cost:3000});
  const prepared=await get({quote:q.id});
  const payload={quote_id:q.id,quote_snapshot:prepared.snapshot,delivery_mode:'partial',
    deliveries:{[p.id]:2},request_id:crypto.randomUUID(),payments:[{method:'Efectivo',amount:25000}]};
  await assert.rejects(run('sale',{...payload,deliveries:{[p.id]:3}}),/Existencias.*insuficientes/);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM sales').get().n,0);
  await run('receive',{product_id:p.id,qty:3,cost:3000});
  const sale=await run('sale',payload);
  assert.equal((await run('sale',payload)).delivery_id,sale.delivery_id);
  const linked=await salesHistory(db,user,2,today(),today());
  assert.equal(linked.sales.find(item=>item.id===sale.id).quote_id,q.id);
  const linkedQuote=linked.quotes.find(item=>item.id===q.id);
  assert.equal(linkedQuote.converted_sale,sale.id);
  assert.equal(linkedQuote.converted_sale_number,sale.number);
  assert.match(await receiptText(db,2,'sale',sale.id),new RegExp(`COT-${String(q.id).padStart(6,'0')}`));
  assert.equal((await get())[0].pending_count,1);
  assert.deepEqual((await get({report:1,quote:q.id,product:'mart'})).map(l=>l.pending),[3]);
  const reserved=(await readState(db,user,2)).products.find(item=>item.id===p.id);
  assert.deepEqual({stock:reserved.stock,reserved:reserved.reserved,available:reserved.available},{stock:3,reserved:3,available:0});
  await assert.rejects(run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:p.id,qty:1}],payments:[{method:'Efectivo',amount:5000}]}),/motivo obligatorio/);
  const dispatchReceipt=await deliveryReceipt(db,2,sale.delivery_id,false);
  assert.match(dispatchReceipt,/PRODUCTO\s+CANTIDAD/);
  assert.match(dispatchReceipt,/Martillo\s+2 und/);
  assert.doesNotMatch(dispatchReceipt,/FACTURA PAGADA|Facturado:|Entregado antes:|Entregado ahora:|Pendiente:|Total factura:|\$/);
  await run('receive',{product_id:p.id,qty:4,cost:3000});
  const detail=await get({id:sale.id});
  const delivery={sale_id:sale.id,version:detail.version,request_id:crypto.randomUUID(),
    deliveries:{[detail.lines[0].id]:3}};
  const results=await Promise.allSettled([run('hardware_deliver',delivery),run('hardware_deliver',delivery),
    run('hardware_deliver',{...delivery,request_id:crypto.randomUUID()})]);
  assert.equal(results.filter(r=>r.status==='rejected').length,1);
  assert.match(String(results.find(r=>r.status==='rejected').reason),/despacho cambió/);
  const committed=results.filter(r=>r.status==='fulfilled');
  assert.equal(committed[0].value.id,committed[1].value.id);
  assert.equal((await get({id:sale.id})).dispatch_status,'Entregada completamente');
  assert.deepEqual(await get(),[]);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM sales').get().n,1);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM payments').get().n,1);
  assert.equal(db.db.prepare('SELECT SUM(amount) n FROM payments').get().n,2500000);
  const released=(await readState(db,user,2)).products.find(item=>item.id===p.id);
  assert.deepEqual({stock:released.stock,reserved:released.reserved,available:released.available},{stock:4,reserved:0,available:4});
  assert.equal(db.db.prepare('SELECT SUM(qty) n FROM lots').get().n,4);
  assert.equal((await get({receipt:sale.delivery_id})).lines[0].pending,3);
  assert.equal((await get({receipt:committed[0].value.id})).lines[0].pending,0);
});

test('D1 libera una reserva devuelta sin aumentar la existencia física',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role) VALUES(1,'admin','Operador','test','admin')");
  const user={id:1,name:'Operador',role:'admin',businesses:'[2]'},run=(action,data)=>storeCommand(db,user,2,action,data);
  await run('open_cash',{opening:100000});
  const product=(await run('product',{sku:'RESERVA',name:'Material reservado',unit:'und',price:10000})).id;
  await run('receive',{product_id:product,qty:5,cost:6000});
  const quote=await run('quote',{valid_until:today(),lines:[{product_id:product,qty:4}]});
  const prepared=await deliveryQuery(db,2,new URLSearchParams({quote:String(quote.id)}));
  const sale=await run('sale',{quote_id:quote.id,quote_snapshot:prepared.snapshot,delivery_mode:'partial',deliveries:{[product]:1},request_id:crypto.randomUUID(),payments:[{method:'Efectivo',amount:40000}]});
  const line=db.db.prepare('SELECT id FROM sale_lines WHERE sale_id=?').get(sale.id);
  let state=(await readState(db,user,2)).products.find(item=>item.id===product);
  assert.deepEqual({stock:state.stock,reserved:state.reserved,available:state.available},{stock:4,reserved:3,available:1});
  await run('sale_return',{sale_id:sale.id,request_id:crypto.randomUUID(),method:'Efectivo',reason:'Ya no requiere dos unidades',lines:[{sale_line_id:line.id,qty:2}]});
  state=(await readState(db,user,2)).products.find(item=>item.id===product);
  assert.deepEqual({stock:state.stock,reserved:state.reserved,available:state.available},{stock:4,reserved:1,available:3});
  assert.equal(db.db.prepare("SELECT COUNT(*) n FROM stock_moves WHERE kind='Devolución de venta'").get().n,0);
  assert.equal(db.db.prepare('SELECT SUM(qty) n FROM inventory_reservation_releases').get().n,2);
});


test('D1 conserva el cargo por datáfono y su configuración en ventas mixtas, reintentos y devoluciones',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role) VALUES(1,'admin','Operador','test','admin')");
  const user={id:1,name:'Operador',role:'admin'};
  const run=(action,data,b=2)=>storeCommand(db,user,b,action,data);
  const config=db.db.prepare('SELECT * FROM card_fee_settings WHERE business_id=2').get();
  assert.equal(config.pass_through,0);
  await assert.rejects(run('card_fee_settings',{...config,enabled:1,pass_through:1}),/condiciones/);
  const first=(await run('card_fee_settings',{...config,enabled:1,pass_through:1,authorized:true})).id;
  const p=await run('product',{sku:'CARD',name:'Producto tarjeta',unit:'und',price:2000});
  const cash=await run('open_cash',{opening:10000});
  await run('receive',{product_id:p.id,qty:6,cost:1000});
  const fee=cardFee(200000,{...config,enabled:1,pass_through:1});
  assert.equal(fee.gross,240100);assert.equal(fee.net,200039);
  const payload={request_id:crypto.randomUUID(),lines:[{product_id:p.id,qty:2}],
    payments:[{method:'Datáfono',amount:2000},{method:'Efectivo',amount:2000}],
    card_fee:{setting_id:first,...fee}};
  const sale=await run('sale',payload);
  assert.equal((await run('sale',payload)).id,sale.id);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM card_fee_transactions').get().n,1);
  assert.equal(db.db.prepare('SELECT total FROM sales WHERE id=?').get(sale.id).total,400000);
  const saleHtml=await receipt(db,2,'sale',sale.id),saleText=await receiptText(db,2,'sale',sale.id);
  assert.match(saleHtml,/TOTAL VENTA\s+\$\s*4[.,]000/);
  assert.match(saleHtml,/COMISIÓN<strong>\$\s*401/);
  assert.doesNotMatch(saleHtml,/Total por datáfono/);
  assert.match(saleText,/TOTAL VENTA\s+\$\s*4[.,]000/);
  assert.match(saleText,/COMISIÓN\s+\$\s*401/);
  assert.match(saleText,/TOTAL PAGADO\s+\$\s*4[.,]401/);
  const refund={request_id:crypto.randomUUID(),sale_line_id:db.db.prepare('SELECT id FROM sale_lines WHERE sale_id=?').get(sale.id).id,
    qty:1,method:'Datáfono',reason:'Devolución',restock:true};
  const returned=await run('sale_return',refund);
  assert.equal((await run('sale_return',refund)).id,returned.id);
  assert.equal(db.db.prepare('SELECT gross FROM card_fee_transactions WHERE sale_id=?').get(sale.id).gross,240100);
  const savedSale=(await salesHistory(db,user,2,today(),today())).sales.find(item=>item.id===sale.id);
  assert.deepEqual({total:savedSale.total,cost:savedSale.cost,returned_total:savedSale.returned_total,returned_cost:savedSale.returned_cost},{total:400000,cost:200000,returned_total:200000,returned_cost:100000});
  assert.equal((savedSale.total-savedSale.returned_total)-(savedSale.cost-savedSale.returned_cost),100000);
  await assert.rejects(run('void_sale',{sale_id:sale.id,reason:'Duplicaría la devolución'}),/tiene devoluciones/);
  await run('card_fee_settings',{...config,enabled:1,commission_bps:400,pass_through:0});
  const pending={...payload,request_id:crypto.randomUUID(),_card_offline:true};
  const synced=await run('sale',pending);
  assert.equal((await run('sale',pending)).id,synced.id);
  assert.equal(db.db.prepare('SELECT setting_id,gross FROM card_fee_transactions WHERE sale_id=?').get(synced.id).setting_id,first);
  const a=db.db.prepare('SELECT id FROM card_fee_transactions WHERE sale_id=?').get(sale.id);
  await run('card_fee_settle',{id:a.id,actual_net:195537,reference:'Liquidación de prueba'});
  await assert.rejects(run('card_fee_settle',{id:a.id,actual_net:0,reference:'Otra empresa'},1),/no encontrada/);
  const report=await cardReport(db,user,2,new URLSearchParams({start:today(),end:today()}));
  assert.equal(report.summary.gross,480200);
  assert.equal(report.summary.difference,195537-200039);
  assert.equal(report.summary.refunds,200000);
  const totals=await cardReport(db,user,2,new URLSearchParams({cash:cash.id}));
  assert.equal(totals.surcharge,80200);
  const closed=await run('close_cash',{counted:14000,card_counted:4800});
  assert.equal(closed.difference,0);
  assert.deepEqual(closed.card_count,{expected:480200,counted:480000,difference:-200});
  assert.match(await receiptText(db,2,'cash',cash.id),/ARQUEO DE DATÁFONO/);
  assert.match(await receiptText(db,2,'cash',cash.id),/VENTAS POR DATÁFONO/);
  assert.match(await receiptText(db,2,'cash',cash.id),/Ventas netas por\s+datáfono/);
});

test('D1 registra una nota de devolución de ferretería con varias líneas',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role) VALUES(1,'admin','Operador','test','admin')");
  const user={id:1,name:'Operador',role:'admin'},run=(action,data)=>storeCommand(db,user,2,action,data);
  await run('open_cash',{opening:200000});
  const stocked=(await run('product',{sku:'DEV-STOCK',name:'Taladro',unit:'und',price:10000})).id;
  const service=(await run('product',{sku:'DEV-SERVICE',name:'Transporte',unit:'und',price:5000,track_inventory:false})).id;
  await run('receive',{product_id:stocked,qty:5,cost:6000});
  const sale=await run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:stocked,qty:2},{product_id:service,qty:1}],payments:[{method:'Efectivo',amount:25000}]});
  const lines=db.db.prepare('SELECT id,product_id FROM sale_lines WHERE sale_id=? ORDER BY id').all(sale.id);
  const request=crypto.randomUUID(),payload={sale_id:sale.id,request_id:request,method:'Efectivo',reason:'Cambio del cliente',lines:lines.map(line=>({sale_line_id:line.id,qty:1}))};
  const note=await run('sale_return',payload);
  assert.equal((await run('sale_return',payload)).id,note.id);
  assert.deepEqual({...db.db.prepare('SELECT total,debt_reduction,refund_method FROM sales_returns WHERE id=?').get(note.id)},{total:1500000,debt_reduction:0,refund_method:'Efectivo'});
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM sales_return_lines WHERE return_id=?').get(note.id).n,2);
  assert.equal(db.db.prepare("SELECT SUM(amount) n FROM payments WHERE sale_id=? AND kind='Devolución'").get(sale.id).n,-1500000);
  assert.equal(db.db.prepare('SELECT SUM(qty) n FROM lots WHERE product_id=?').get(stocked).n,4);
  assert.equal(db.db.prepare("SELECT COUNT(*) n FROM stock_moves WHERE product_id=? AND kind='Devolución de venta'").get(service).n,0);
  const noteText=await receiptText(db,2,'sale_return',note.id);
  assert.match(noteText,/Nota de devolución/);assert.match(noteText,/Taladro/);assert.match(noteText,/Transporte/);assert.match(noteText,/Dinero devuelto/);
});

test('D1 descuenta la devolución Nequi del banco acumulado sin alterar la caja diaria',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role) VALUES(1,'admin','Operador','test','admin')");
  db.db.exec('INSERT INTO finance_permissions(user_id,business_id,can_view) VALUES(1,1,1)');
  const user={id:1,name:'Operador',role:'admin',businesses:'[1,2]'},run=(action,data)=>storeCommand(db,user,1,action,data);
  await run('open_cash',{opening:0});
  const product=(await run('product',{sku:'DEV-NEQUI',name:'Producto Nequi',unit:'und',price:20000})).id;
  await run('receive',{product_id:product,qty:2,cost:10000});
  const sale=await run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:product,qty:1}],payments:[{method:'Nequi',amount:20000}]});
  const line=db.db.prepare('SELECT id FROM sale_lines WHERE sale_id=?').get(sale.id);
  const request=crypto.randomUUID(),payload={sale_id:sale.id,sale_line_id:line.id,qty:1,method:'Nequi',reason:'Devolución desde ahorros',restock:true,request_id:request};
  const note=await run('sale_return',payload);
  assert.equal((await run('sale_return',payload)).id,note.id);
  const cash=(await readState(db,user,1)).cash;
  assert.deepEqual({sales:cash.nequi_sales,refunds:cash.nequi_refunds,net:cash.nequi_sales_net,total:cash.nequi_total},
    {sales:2000000,refunds:0,net:2000000,total:2000000});
  let movement=db.db.prepare("SELECT direction,amount,source_type,source_id FROM finance_movements WHERE request_id=?").get(`sale-return:${note.id}:nequi`);
  assert.deepEqual({...movement},{direction:-1,amount:2000000,source_type:'sale_return',source_id:note.id});
  const saved=(await salesHistory(db,user,1,today(),today())).sales.find(item=>item.id===sale.id);
  assert.equal(saved.return_notes,`${note.id}:1`);
  db.db.prepare("DELETE FROM finance_movements WHERE request_id=?").run(`sale-return:${note.id}:nequi`);
  const repaired=await financeState(db,user,1);
  assert.equal(repaired.bank.Nequi.refunds,2000000);
  assert.equal(repaired.bank.Nequi.balance,-2000000);
  assert.equal(repaired.movements.filter(item=>item.source_type==='sale_return').length,1);
  assert.equal((await financeState(db,user,1)).movements.filter(item=>item.source_type==='sale_return').length,1);
});

test('D1 vende artículos sin control de inventario con precio y cantidad digitados',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role) VALUES(1,'admin','Operador','test','admin')");
  const user={id:1,name:'Operador',role:'admin'},run=(action,data,b=1)=>storeCommand(db,user,b,action,data);
  const product=await run('product',{sku:'SERVICIO',name:'Servicio a medida',unit:'und',price:0,track_inventory:false});
  await run('open_cash',{opening:0});
  const sale=await run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:product.id,qty:3,price:2500}],payments:[{method:'Efectivo',amount:7500}]});
  assert.deepEqual({...db.db.prepare('SELECT qty,price,total,allocations FROM sale_lines WHERE sale_id=?').get(sale.id)},
    {qty:3,price:250000,total:750000,allocations:'[]'});
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM stock_moves WHERE product_id=?').get(product.id).n,0);
  await assert.rejects(run('receive',{product_id:product.id,qty:1,cost:1000}),/no maneja inventario/);
});

test('D1 separa servicios de terceros, recaudos y pagos sin inventario ni utilidad propia',async()=>{
  const db=new SQLiteD1();
  const migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role,businesses) VALUES(1,'admin','Operador','test','admin','[1,2]')");
  const user={id:1,name:'Operador',role:'admin',businesses:'[1,2]'},run=(action,data)=>storeCommand(db,user,1,action,data);
  const quoteProduct=await storeCommand(db,user,2,'product',{sku:'FLETE-COT',name:'Flete cotizado',unit:'und',price:0,fixed_price:false,third_party:true});
  const quote=await storeCommand(db,user,2,'quote',{valid_until:today(),lines:[{product_id:quoteProduct.id,qty:1,price:50000,third_party_name:'Conductor cotización'}]});
  const quoted=JSON.parse(db.db.prepare('SELECT lines FROM quotes WHERE id=?').get(quote.id).lines)[0];
  assert.deepEqual({third_party:quoted.third_party,track_inventory:quoted.track_inventory,fixed_price:quoted.fixed_price,total:quoted.total},{third_party:1,track_inventory:0,fixed_price:0,total:5000000});
  const product=await run('product',{sku:'TERCERO',name:'Transporte de tercero',unit:'und',price:0,fixed_price:false,track_inventory:true,third_party:true});
  const saved=db.db.prepare('SELECT track_inventory,fixed_price,third_party FROM products WHERE id=?').get(product.id);
  assert.deepEqual({...saved},{track_inventory:0,fixed_price:0,third_party:1});
  await run('open_cash',{opening:100000});
  const sale=await run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:product.id,qty:1,price:12000}],payments:[{method:'Efectivo',amount:12000}]});
  const before=await readState(db,user,1,{details:true});
  assert.equal(before.cash.total_invoiced,1200000);
  assert.equal(before.cash.own_sales,0);
  assert.equal(before.cash.third_party_services,1200000);
  assert.equal(before.cash.real_profit,0);
  assert.equal(before.third_party_pending[0].pending,1200000);
  const request_id=crypto.randomUUID(),payload={request_id,sale_id:sale.id,beneficiary:'Transportador',amount:5000,method:'Efectivo',note:'Abono'};
  const paid=await run('third_party_payment',payload),repeated=await run('third_party_payment',payload);
  assert.equal(repeated.id,paid.id);
  const after=await readState(db,user,1,{details:true});
  assert.equal(after.cash.third_party_paid,500000);
  assert.equal(after.cash.third_party_pending,700000);
  assert.equal(after.cash.expected,10700000);
  assert.equal(after.third_party_pending[0].pending,700000);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM stock_moves WHERE product_id=?').get(product.id).n,0);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM third_party_payments WHERE request_id=?').get(request_id).n,1);
  assert.match(await receiptText(db,1,'sale',sale.id),/SERVICIO DE TERCERO/);
  await assert.rejects(run('third_party_payment',{...payload,request_id:crypto.randomUUID(),amount:7001}),/supera el saldo/);
  await assert.rejects(run('void_sale',{sale_id:sale.id,reason:'Intento inválido'}),/entregó dinero al tercero/);
});

test('Ferretería audita el uso autorizado de reservas sin liberar el despacho original',async()=>{
  const db=new SQLiteD1(),migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role,businesses) VALUES(1,'admin','Operador','test','admin','[2]')");
  const user={id:1,name:'Operador',role:'admin',businesses:'[2]'},run=(action,data)=>storeCommand(db,user,2,action,data);
  await run('open_cash',{opening:500000});
  const product=(await run('product',{sku:'RES-AUD',name:'Material reservado',unit:'und',price:10000})).id;
  await run('receive',{product_id:product,qty:5,cost:6000});
  const quote=await run('quote',{valid_until:today(),lines:[{product_id:product,qty:4}]});
  const prepared=await deliveryQuery(db,2,new URLSearchParams({quote:String(quote.id)}));
  await run('sale',{quote_id:quote.id,quote_snapshot:prepared.snapshot,delivery_mode:'pending',request_id:crypto.randomUUID(),payments:[{method:'Efectivo',amount:40000}]});
  const laterQuote=await run('quote',{valid_until:today(),lines:[{product_id:product,qty:2}]});
  const laterPrepared=await deliveryQuery(db,2,new URLSearchParams({quote:String(laterQuote.id)}));
  assert.deepEqual({physical:laterPrepared.lines[0].stock,reserved:laterPrepared.lines[0].reserved,available:laterPrepared.lines[0].available},{physical:5,reserved:4,available:1});
  const payload={request_id:crypto.randomUUID(),lines:[{product_id:product,qty:2}],payments:[{method:'Efectivo',amount:20000}]};
  await assert.rejects(run('sale',payload),/motivo obligatorio/);
  const sold=await run('sale',{...payload,request_id:crypto.randomUUID(),reservation_override_reason:'Cliente en obra requiere entrega inmediata'});
  const audit=db.db.prepare('SELECT sale_id,product_id,qty,reason,user_id FROM inventory_reservation_uses WHERE sale_id=?').get(sold.id);
  assert.deepEqual({...audit},{sale_id:sold.id,product_id:product,qty:1,reason:'Cliente en obra requiere entrega inmediata',user_id:1});
  assert.equal(db.db.prepare('SELECT reserved FROM inventory_reservations WHERE product_id=?').get(product).reserved,4);
  assert.equal(db.db.prepare('SELECT SUM(qty) stock FROM lots WHERE product_id=?').get(product).stock,3);
  const catalog=(await readCatalog(db,2,{after:0,limit:90})).products.find(item=>item.id===product);
  assert.deepEqual({stock:catalog.stock,reserved:catalog.reserved,available:catalog.available},{stock:3,reserved:4,available:0});
});

test('Ferretería registra paga e imprime un transporte sin duplicar egresos',async()=>{
  const db=new SQLiteD1(),migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role,businesses) VALUES(1,'admin','Operador','test','admin','[2]')");
  const user={id:1,name:'Operador',role:'admin',businesses:'[2]'},run=(action,data)=>storeCommand(db,user,2,action,data);
  await run('open_cash',{opening:500000});
  const product=(await run('product',{sku:'TRANSPORTE',name:'Servicio de transporte de terceros',unit:'und',price:0,fixed_price:false,third_party:true})).id;
  const sale=await run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:product,qty:1,price:12000,third_party_name:'Carlos Conductor'}],payments:[{method:'Efectivo',amount:12000}]});
  let state=await transportState(db,user,2),service=state.services[0];
  assert.deepEqual({sale_id:service.sale_id,provider:service.provider_name,amount:service.amount,status:service.status},{sale_id:sale.id,provider:'Carlos Conductor',amount:1200000,status:'Pendiente de pago'});
  const request=crypto.randomUUID(),payment={id:service.id,origin:'Caja actual',method:'Efectivo',paid_at:today(),request_id:request};
  const first=await transportCommand(db,user,2,'complete',payment),again=await transportCommand(db,user,2,'complete',payment);
  assert.equal(first.id,again.id);
  assert.equal(db.db.prepare("SELECT COUNT(*) n FROM cash_moves WHERE kind='Pago transporte tercero'").get().n,1);
  state=await transportState(db,user,2);service=state.services[0];assert.equal(service.status,'Completado');
  assert.match(await transportClearance(db,2,service.id),/PAZ Y SALVO · SERVICIO DE TRANSPORTE/);
  assert.match(await receiptText(db,2,'sale',sale.id),/Carlos\s+Conductor/);
  const line=db.db.prepare('SELECT id FROM sale_lines WHERE sale_id=?').get(sale.id);
  await assert.rejects(run('sale_return',{request_id:crypto.randomUUID(),sale_id:sale.id,lines:[{sale_line_id:line.id,qty:1}],method:'Efectivo',reason:'Intento posterior al pago'}),/entregó dinero al tercero/);
  await assert.rejects(run('third_party_payment',{request_id:crypto.randomUUID(),sale_id:sale.id,beneficiary:'Otro',amount:100,method:'Efectivo'}),/módulo Servicios de transporte/);
});

test('Ferretería recupera fletes históricos y permite conciliarlos sin crear egresos',async()=>{
  const db=new SQLiteD1(),migrations=new URL('../cloudflare/migrations/',import.meta.url);
  for(const file of readdirSync(migrations).sort())db.db.exec(readFileSync(new URL(file,migrations),'utf8'));
  db.db.exec("INSERT INTO users(id,username,name,password,role,businesses) VALUES(1,'admin','Operador','test','admin','[2]')");
  const user={id:1,name:'Operador',role:'admin',businesses:'[2]'},run=(action,data)=>storeCommand(db,user,2,action,data);
  await run('open_cash',{opening:500000});
  const product=(await run('product',{sku:'TRANSPORTE-HIST',name:'Flete histórico',unit:'und',price:0,fixed_price:false,third_party:true})).id;
  const sale=await run('sale',{request_id:crypto.randomUUID(),lines:[{product_id:product,qty:1,price:35000,third_party_name:'Transportes del Norte'}],payments:[{method:'Efectivo',amount:35000}]});
  db.db.prepare('DELETE FROM transport_services WHERE sale_id=?').run(sale.id);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM transport_services WHERE sale_id=?').get(sale.id).n,0);
  let state=await transportState(db,user,2,{start:today(),end:today()});
  assert.equal(state.services.length,1);
  assert.equal(state.services[0].sale_id,sale.id);
  assert.equal(state.services[0].sale_created,state.services[0].service_date);
  await transportState(db,user,2,{start:today(),end:today()});
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM transport_services WHERE sale_id=?').get(sale.id).n,1);
  assert.equal((await transportState(db,user,2,{start:'2000-01-01',end:'2000-01-01'})).services.length,0);
  const service=state.services[0],request=crypto.randomUUID(),payload={id:service.id,method:'Nequi',paid_at:today(),note:'Pagado antes de activar el módulo',request_id:request};
  const first=await transportCommand(db,user,2,'complete_historical',payload),again=await transportCommand(db,user,2,'complete_historical',payload);
  assert.equal(first.id,again.id);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM cash_moves').get().n,0);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM finance_movements').get().n,0);
  state=await transportState(db,user,2,{start:today(),end:today()});
  assert.equal(state.services[0].historical_payment,1);
  assert.equal(state.services[0].origin,'Pagado anteriormente');
  const clearance=await transportClearance(db,2,service.id);
  assert.match(clearance,/Pagado anteriormente \(sin egreso\)/);
  assert.match(clearance,/Pagado antes de activar el módulo/);
  const current=await readState(db,user,2,{details:true});
  assert.equal(current.cash.third_party_pending,0);
  await assert.rejects(run('void_sale',{sale_id:sale.id,reason:'No debe anularse'}),/registró el pago/);
});
