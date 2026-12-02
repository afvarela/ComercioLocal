import {admin,check,clean,colombiaRange,date,now,one,rows,today,transaction} from './store.mjs';

const paymentMethods=['Efectivo','Nequi','Daviplata','Bancolombia','Datáfono','Otros'];

async function recoverHistoricalServices(db){
 await db.prepare(`INSERT OR IGNORE INTO transport_services(
  business_id,sale_id,sale_line_id,service_date,customer_name,provider_name,
  amount,status,created_by,created_at,updated_at)
  SELECT 2,s.id,sl.id,s.created,COALESCE(c.name,'Consumidor final'),
   COALESCE(NULLIF(TRIM(sl.third_party_name),''),
    NULLIF((SELECT tp.beneficiary FROM third_party_payments tp WHERE tp.sale_id=s.id ORDER BY tp.id LIMIT 1),''),'Por definir'),
   sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl WHERE rl.sale_line_id=sl.id),0),
   'Pendiente de pago',s.user_id,datetime('now'),datetime('now')
  FROM sale_lines sl JOIN sales s ON s.id=sl.sale_id LEFT JOIN customers c ON c.id=s.customer_id
  WHERE s.business_id=2 AND s.status='active' AND sl.third_party=1
   AND sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl WHERE rl.sale_line_id=sl.id),0)>0`).run();
}

export async function transportState(db,u,b,{start='',end=''}={}){
 check(b===2,'Módulo disponible únicamente en ferretería');
 await recoverHistoricalServices(db);
 const [from,to]=colombiaRange(start||'2000-01-01',end||'2999-12-31');
 const services=await rows(db,`SELECT t.*,s.number sale_number,s.created sale_created,s.status sale_status,
  COALESCE(c.name,t.customer_name,'Consumidor final') customer,
  CASE WHEN hp.id IS NOT NULL THEN 'Pagado anteriormente' ELSE p.origin END origin,
  COALESCE(p.method,hp.method) method,p.account_id,p.cash_id,
  COALESCE(p.paid_at,hp.paid_at) paid_at,COALESCE(p.user_id,hp.user_id) paid_by,
  a.name account,u.name operator,hp.note payment_note,
  CASE WHEN hp.id IS NOT NULL THEN 1 ELSE 0 END historical_payment
  FROM transport_services t JOIN sales s ON s.id=t.sale_id
  LEFT JOIN customers c ON c.id=s.customer_id
  LEFT JOIN transport_service_payments p ON p.service_id=t.id
  LEFT JOIN transport_historical_payments hp ON hp.service_id=t.id
  LEFT JOIN finance_accounts a ON a.id=p.account_id
  LEFT JOIN users u ON u.id=COALESCE(p.user_id,hp.user_id)
  WHERE t.business_id=2 AND s.created>=? AND s.created<? ORDER BY s.created DESC,t.id DESC`,[from,to]);
 const accounts=await rows(db,'SELECT id,name,type FROM finance_accounts WHERE business_id=2 AND active=1 ORDER BY id');
 return {services,accounts,can_manage:u.role==='admin'};
}

export async function transportCommand(db,u,b,action,d){
 admin(u);check(b===2,'Módulo disponible únicamente en ferretería');
 return transaction(db,async tx=>{
  const result={ok:true},service=await tx.one('SELECT * FROM transport_services WHERE id=? AND business_id=2',[Number(d.id)]);
  check(service,'Servicio de transporte no encontrado');
  if(action==='edit_provider'){
   const provider=clean(d.provider_name);check(provider,'Escriba el nombre del tercero o conductor');
   tx.run('UPDATE transport_services SET provider_name=?,updated_at=? WHERE id=?',[provider,now(),service.id]);
  }else if(action==='cancel'){
   check(service.status==='Pendiente de pago','Solo se puede cancelar un servicio pendiente de pago');
   tx.run("UPDATE transport_services SET status='Cancelado',updated_at=? WHERE id=?",[now(),service.id]);
  }else if(action==='complete'){
   const request=clean(d.request_id)||crypto.randomUUID(),prior=await tx.one('SELECT id FROM transport_service_payments WHERE request_id=?',[request]);
   if(prior)return {ok:true,id:prior.id};
   check(service.status==='Pendiente de pago','El servicio ya fue pagado o cancelado');
   const origin=clean(d.origin),method=clean(d.method),paidAt=date(d.paid_at||today());
   check(['Caja actual','Banco de dinero'].includes(origin),'Seleccione el origen del dinero');
   check(paymentMethods.includes(method),'Seleccione un medio de pago válido');
   let accountId=null,cashId=null,financeMovementId=null,cashMoveId=null;
   if(origin==='Caja actual'){
    const cash=await tx.cash(2);cashId=cash.id;
    if(method==='Efectivo'){
     check(await tx.expected(cash)>=service.amount,'No hay efectivo suficiente en la caja actual');
     cashMoveId=await tx.insert('cash_moves',{business_id:2,cash_id:cash.id,user_id:u.id,created:now(),amount:-service.amount,reason:`Pago transporte a ${service.provider_name} · factura FE-${String((await tx.one('SELECT number FROM sales WHERE id=?',[service.sale_id])).number).padStart(6,'0')}`,kind:'Pago transporte tercero',request_id:request+':cash'});
    }
   }else{
    accountId=Number(d.account_id);const account=await tx.one('SELECT * FROM finance_accounts WHERE id=? AND business_id=2 AND active=1',[accountId]);
    check(account,'Seleccione la cuenta de donde salió el dinero');
    const current=Number(account.opening_balance||0)+Number((await tx.one("SELECT COALESCE(SUM(direction*amount),0) n FROM finance_movements WHERE account_id=? AND status='confirmed'",[account.id])).n||0),movementId=Number((await tx.one('SELECT COALESCE(MAX(id),0)+1 n FROM finance_movements')).n);
    financeMovementId=movementId;
    tx.run('INSERT INTO finance_movements(id,business_id,account_id,created,effective_date,kind,concept,source_type,source_id,direction,amount,balance_after,user_id,status,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[movementId,2,account.id,now(),paidAt,'Pago servicio de transporte',`Pago a ${service.provider_name}`,'transport_service',service.id,-1,service.amount,current-service.amount,u.id,'confirmed',request+':bank']);
   }
   result.id=await tx.insert('transport_service_payments',{business_id:2,service_id:service.id,amount:service.amount,origin,method,account_id:accountId,cash_id:cashId,paid_at:paidAt,user_id:u.id,finance_movement_id:financeMovementId,cash_move_id:cashMoveId,request_id:request});
   tx.run("UPDATE transport_services SET status='Completado',updated_at=? WHERE id=?",[now(),service.id]);
  }else if(action==='complete_historical'){
   const request=clean(d.request_id)||crypto.randomUUID(),prior=await tx.one('SELECT id FROM transport_historical_payments WHERE request_id=?',[request]);
   if(prior)return {ok:true,id:prior.id};
   check(service.status==='Pendiente de pago','El servicio ya fue pagado o cancelado');
   const method=clean(d.method),paidAt=date(d.paid_at||today()),note=clean(d.note,1000);
   check(paymentMethods.includes(method),'Seleccione el medio de pago original');
   check(note,'Escriba la observación obligatoria del pago anterior');
   result.id=await tx.insert('transport_historical_payments',{business_id:2,service_id:service.id,amount:service.amount,method,paid_at:paidAt,note,user_id:u.id,created_at:now(),request_id:request});
   tx.run("UPDATE transport_services SET status='Completado',updated_at=? WHERE id=?",[now(),service.id]);
  }else throw new Error('Acción de transporte desconocida');
  return result;
 });
}

const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const cop=value=>new Intl.NumberFormat('es-CO',{style:'currency',currency:'COP',minimumFractionDigits:0}).format(Number(value||0)/100);
export async function transportClearance(db,b,id){
 check(b===2,'Documento disponible únicamente en ferretería');
 const item=await one(db,`SELECT t.*,s.number sale_number,
  CASE WHEN hp.id IS NOT NULL THEN 'Pagado anteriormente (sin egreso)' ELSE p.origin END origin,
  COALESCE(p.method,hp.method) method,COALESCE(p.paid_at,hp.paid_at) paid_at,
  a.name account,u.name operator,hp.note payment_note
  FROM transport_services t JOIN sales s ON s.id=t.sale_id
  LEFT JOIN transport_service_payments p ON p.service_id=t.id
  LEFT JOIN transport_historical_payments hp ON hp.service_id=t.id
  LEFT JOIN finance_accounts a ON a.id=p.account_id LEFT JOIN users u ON u.id=COALESCE(p.user_id,hp.user_id)
  WHERE t.id=? AND t.business_id=2`,[id]);
 check(item&&item.status==='Completado','El paz y salvo solo está disponible para servicios completados');
 const business=await one(db,'SELECT * FROM businesses WHERE id=2');
 return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Paz y salvo transporte</title><style>@page{size:letter;margin:18mm}body{font:15px Arial;color:#181818;max-width:820px;margin:auto}.head{text-align:center;border-bottom:4px solid #f5c400;padding-bottom:14px}h1{font-size:25px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:28px 0}.box{border:1px solid #ddd;padding:12px}.amount{font-size:25px;font-weight:700;text-align:center;margin:26px}.note{background:#fff8d8;padding:12px}.sign{display:grid;grid-template-columns:1fr 1fr;gap:60px;margin-top:80px;text-align:center}.sign div{border-top:1px solid #222;padding-top:8px}@media print{button{display:none}}</style></head><body><button onclick="print()">Imprimir / guardar PDF</button><div class="head"><h2>${esc(business.name)}</h2><div>NIT: ${esc(business.nit||'No registrado')} · Tel: ${esc(business.phone||'No registrado')}</div><div>${esc(business.address||'')}</div><h1>PAZ Y SALVO · SERVICIO DE TRANSPORTE</h1><b>PS-TR-${String(item.id).padStart(6,'0')}</b></div><div class="grid"><div class="box"><b>Factura asociada</b><br>FE-${String(item.sale_number).padStart(6,'0')}</div><div class="box"><b>Conductor / tercero</b><br>${esc(item.provider_name)}</div><div class="box"><b>Fecha del servicio</b><br>${esc(item.service_date.slice(0,10))}</div><div class="box"><b>Fecha de pago</b><br>${esc(item.paid_at)}</div><div class="box"><b>Medio de pago</b><br>${esc(item.method)}</div><div class="box"><b>Origen del dinero</b><br>${esc(item.origin)}${item.account?` · ${esc(item.account)}`:''}</div></div>${item.payment_note?`<p class="note"><b>Observación del registro histórico:</b><br>${esc(item.payment_note)}</p>`:''}<div class="amount">VALOR TOTAL PAGADO: ${cop(item.amount)}</div><p>Se certifica que el servicio de transporte relacionado con la factura indicada fue pagado en su totalidad y, a la fecha de este comprobante, no presenta saldo pendiente.</p><div class="sign"><div>Firma del conductor / tercero<br>${esc(item.provider_name)}</div><div>Firma del responsable<br>${esc(item.operator||'')}</div></div></body></html>`;
}
