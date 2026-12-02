import { admin, amount, check, clean, methods, now, one, quantity, rows } from './store.mjs';

async function registerNequiReturn(tx,u,b,{id,number,saleNumber,created,refund}) {
  if(refund<=0)return;
  const request=`sale-return:${id}:nequi`;
  if(await tx.one('SELECT id FROM finance_movements WHERE business_id=? AND request_id=?',[b,request]))return;
  const account=await tx.one("SELECT * FROM finance_accounts WHERE business_id=? AND name='Nequi' AND active=1",[b]);
  check(account,'La cuenta financiera Nequi no está disponible');
  const total=Number((await tx.one("SELECT COALESCE(SUM(direction*amount),0) n FROM finance_movements WHERE account_id=? AND business_id=? AND status='confirmed'",[account.id,b])).n||0);
  const effectiveDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Bogota',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(created));
  await tx.insert('finance_movements',{business_id:b,account_id:account.id,created,effective_date:effectiveDate,
    kind:'Devolución a cliente',concept:`Nota de devolución ND-${String(number).padStart(6,'0')} · factura #${String(saleNumber).padStart(6,'0')}`,
    source_type:'sale_return',source_id:id,direction:-1,amount:refund,balance_after:account.opening_balance+total-refund,
    user_id:u.id,request_id:request,status:'confirmed',reversal_of:null});
}

const returnLines = `SELECT l.*,p.track_inventory,COALESCE(q.pending,0) pending_delivery,
  COALESCE((SELECT SUM(r.qty) FROM sales_return_lines r WHERE r.sale_line_id=l.id),0) returned_qty
  FROM sale_lines l JOIN products p ON p.id=l.product_id
  LEFT JOIN hardware_delivery_quantities q ON q.id=l.id WHERE l.sale_id=? ORDER BY l.id`;

export async function returnOptions(db,u,b,id) {
  admin(u);
  const sale=await one(db,"SELECT id,number FROM sales WHERE id=? AND business_id=? AND status='active'",[id,b]);
  check(sale,'Venta no disponible');
  return {...sale,lines:await rows(db,returnLines,[id])};
}

export async function returnSaleLine(tx,u,b,d) {
  admin(u);
  const request=clean(d.request_id)||crypto.randomUUID();
  const old=await tx.one('SELECT id FROM sales_returns WHERE business_id=? AND request_id=?',[b,request]);
  if(old)return old.id;
  const cash=await tx.cash(b);
  const requested=Array.isArray(d.lines)?d.lines:[{sale_line_id:d.sale_line_id,qty:d.qty,restock:d.restock}];
  check(requested.length&&requested.length<=100,'Seleccione al menos un producto para devolver');
  const prepared=[], seen=new Set();
  let sale=null, saleId=null, thirdTotal=0;
  for(const item of requested){
    const lineId=Number(item.sale_line_id);
    check(lineId&&!seen.has(lineId),'Hay productos repetidos en la nota de devolución');
    seen.add(lineId);
    const line=await tx.one(`SELECT l.*,s.number sale_number,s.customer_id,s.debt,s.third_party_total,p.track_inventory FROM sale_lines l
      JOIN sales s ON s.id=l.sale_id JOIN products p ON p.id=l.product_id WHERE l.id=? AND s.business_id=? AND s.status='active'`,[lineId,b]);
    check(line,'Línea de venta no disponible');
    saleId=saleId||line.sale_id;
    check(line.sale_id===saleId&&(!d.sale_id||Number(d.sale_id)===saleId),'Todos los productos deben pertenecer a la misma factura');
    const qty=quantity(item.qty,line.unit);
    const returned=Number((await tx.one('SELECT COALESCE(SUM(qty),0) n FROM sales_return_lines WHERE sale_line_id=?',[line.id])).n||0);
    check(qty>0&&qty<=line.qty-returned,'La devolución supera la cantidad vendida');
    const delivery=b===2?await tx.one('SELECT delivered,pending FROM hardware_delivery_quantities WHERE id=?',[line.id]):null;
    const pendingRelease=Math.min(qty,Number(delivery?.pending||0)),physicalQty=qty-pendingRelease;
    const releasedBefore=b===2?Number((await tx.one('SELECT COALESCE(SUM(qty),0) n FROM inventory_reservation_releases WHERE sale_line_id=?',[line.id])).n||0):0;
    const physicalReturned=Math.max(0,returned-releasedBefore),cost=b===2&&delivery
      ? (physicalQty&&Number(delivery?.delivered)>0?Number((BigInt(physicalQty)*BigInt(line.cost)*2n+BigInt(delivery.delivered))/(2n*BigInt(delivery.delivered))):0)
      : Number((BigInt(qty)*BigInt(line.cost)*2n+BigInt(line.qty))/(2n*BigInt(line.qty)));
    const total=amount(qty,line.price,line.unit,line.price_basis);
    const restock=Number(Boolean(line.track_inventory)&&physicalQty>0&&(b===2||item.restock===true||item.restock==='1'||item.restock===1));
    prepared.push({line,qty,returned,total,cost,restock,pendingRelease,physicalQty,physicalReturned});
    if(line.third_party)thirdTotal+=total;
    sale=sale||line;
  }
  const method=d.method, reason=clean(d.reason);
  check(methods.includes(method)&&reason,'Indique el medio y motivo de devolución');
  if(thirdTotal){
    const prior=Number((await tx.one('SELECT COALESCE(SUM(rl.total),0) n FROM sales_return_lines rl JOIN sale_lines sl ON sl.id=rl.sale_line_id WHERE sl.sale_id=? AND sl.third_party=1',[saleId])).n||0);
    const paid=Number((await tx.one("SELECT COALESCE((SELECT SUM(amount) FROM third_party_payments WHERE sale_id=? AND status='confirmed'),0)+COALESCE((SELECT SUM(tsp.amount) FROM transport_service_payments tsp JOIN transport_services ts ON ts.id=tsp.service_id WHERE ts.sale_id=?),0)+COALESCE((SELECT SUM(thp.amount) FROM transport_historical_payments thp JOIN transport_services ts ON ts.id=thp.service_id WHERE ts.sale_id=?),0) n",[saleId,saleId,saleId])).n||0);
    check(sale.third_party_total-prior-thirdTotal>=paid,'Ya se entregó dinero al tercero; concilie ese pago antes de devolver el servicio');
  }
  const total=prepared.reduce((sum,item)=>sum+item.total,0);
  const ownTotal=prepared.reduce((sum,item)=>sum+(item.line.third_party?0:item.total),0);
  const debt_reduction=Math.min(ownTotal,sale.debt), refund=total-debt_reduction;
  if(method==='Efectivo')check(await tx.expected(cash)>=refund,'Efectivo insuficiente para la devolución');
  const number=(await tx.one('SELECT COALESCE(MAX(number),0)+1 n FROM sales_returns WHERE business_id=?',[b])).n;
  const created=now(), reference=`DVT-${String(number).padStart(6,'0')}`;
  const id=await tx.insert('sales_returns',{business_id:b,number,sale_id:saleId,customer_id:sale.customer_id,
    cash_id:cash.id,created,user_id:u.id,reason,note:clean(d.note,1000),refund_method:method,total,debt_reduction,
    stock_return:Number(prepared.some(item=>item.restock)),request_id:request});
  for(const item of prepared){const returnLineId=await tx.insert('sales_return_lines',{return_id:id,sale_line_id:item.line.id,
    product_id:item.line.product_id,qty:item.qty,price:item.line.price,price_basis:item.line.price_basis,
    total:item.total,cost:item.cost,restock:item.restock});if(item.pendingRelease)tx.run('INSERT INTO inventory_reservation_releases(return_line_id,sale_line_id,qty) VALUES(?,?,?)',[returnLineId,item.line.id,item.pendingRelease]);
    if(item.line.third_party){
      const remaining=Math.max(0,item.line.total-(item.returned+item.qty)*item.line.total/item.line.qty);
      tx.run("UPDATE transport_services SET amount=?,status=CASE WHEN ?=0 THEN 'Cancelado' ELSE status END,updated_at=? WHERE sale_line_id=? AND status='Pendiente de pago'",[Math.round(remaining),Math.round(remaining),created,item.line.id]);
    }
  }
  if(debt_reduction){
    const receivable=await tx.one('SELECT * FROM receivables WHERE sale_id=?',[saleId]);
    check(receivable&&receivable.balance>=debt_reduction,'Cuenta por cobrar no disponible');
    const balance=receivable.balance-debt_reduction;
    tx.run('UPDATE sales SET debt=debt-? WHERE id=?',[debt_reduction,saleId]);
    tx.run('UPDATE receivables SET returned_amount=returned_amount+?,balance=?,status=? WHERE id=?',
      [debt_reduction,balance,balance?'Parcialmente pagado':'Pagado',receivable.id]);
    await tx.insert('receivable_moves',{receivable_id:receivable.id,business_id:b,customer_id:sale.customer_id,
      sale_id:saleId,created,kind:'Devolución',amount:-debt_reduction,balance_after:balance,
      user_id:u.id,note:reason,request_id:request+':cartera'});
  }
  if(refund)await tx.insert('payments',{business_id:b,sale_id:saleId,cash_id:cash.id,user_id:u.id,created,
    method,amount:-refund,kind:'Devolución',reference});
  if(refund&&method==='Nequi')await registerNequiReturn(tx,u,b,{id,number,saleNumber:sale.sale_number,created,refund});
  for(const item of prepared){
    if(!item.restock)continue;
    const line=item.line;
    let remaining=item.physicalQty, skip=item.physicalReturned;
    let balance=Number((await tx.one('SELECT COALESCE(SUM(qty),0) n FROM lots WHERE business_id=? AND product_id=?',[b,line.product_id])).n||0);
    for(const allocation of JSON.parse(line.allocations)){
      const ignored=Math.min(skip,allocation.qty);
      skip-=ignored;
      const take=Math.min(remaining,allocation.qty-ignored);
      if(!take)continue;
      const lot=await tx.scoped('lots',allocation.lot_id,b);
      check(lot.product_id===line.product_id,'Lote original no disponible');
      tx.run('UPDATE lots SET qty=qty+? WHERE id=?',[take,lot.id]);
      await tx.insert('stock_moves',{business_id:b,product_id:line.product_id,lot_id:lot.id,user_id:u.id,
        created,qty:take,kind:'Devolución de venta',reference,cost:lot.cost,cost_basis:lot.cost_basis,
        balance_before:balance,balance_after:balance+take,note:reason,request_id:`${request}:stock:${line.id}:${lot.id}`});
      remaining-=take;
      balance+=take;
      if(!remaining)break;
    }
    check(!remaining,'No hay suficientes unidades registradas en los lotes originales');
  }
  return id;
}
