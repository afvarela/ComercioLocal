import { cardFee, validateCardSettings } from './card-fees.mjs';
import { admin, check, clean, colombiaRange, money, now, one, rows, today } from './store.mjs';

export const feeValues = ['principal','percentage','fixed','withholding','vat','other','surcharge','gross','net'];
export const currentCardSettings = (db,b) => one(db,'SELECT * FROM card_fee_settings WHERE business_id=? ORDER BY id DESC LIMIT 1',[b]);
export const cardCharge = (db,sale) => one(db,'SELECT surcharge,gross FROM card_fee_transactions WHERE sale_id=?',[sale]);

export async function registerCardFee(tx,u,b,sale,parts,data) {
  const principal=parts.filter(p=>p.method==='Datáfono').reduce((sum,p)=>sum+p.amount,0);
  const submitted=data.card_fee;
  if(!principal) { check(!submitted,'El cargo requiere un pago con datáfono.'); return; }
  if(data._card_offline===true&&!submitted)return;
  const setting=data._card_offline===true&&submitted
    ? await tx.one('SELECT * FROM card_fee_settings WHERE id=? AND business_id=?',[submitted.setting_id,b])
    : await tx.one('SELECT * FROM card_fee_settings WHERE business_id=? ORDER BY id DESC LIMIT 1',[b]);
  check(!submitted||setting?.id===submitted.setting_id,'Actualice la configuración de datáfono y confirme el importe.');
  const fee=cardFee(principal,setting);
  if(submitted)check(fee&&feeValues.every(k=>submitted[k]===fee[k]),'El importe confirmado por datáfono no coincide.');
  else if(fee)check(!fee.surcharge,'Actualice el cobro para confirmar el cargo por datáfono.');
  if(fee)await tx.insert('card_fee_transactions',{...sale,business_id:b,user_id:u.id,setting_id:setting.id,...fee});
  return fee;
}

export async function cardCommand(tx,u,b,action,d) {
  admin(u);
  if(action==='card_fee_settings'){
    const config=validateCardSettings(d);
    check(!config.pass_through||d.authorized===true,'Confirme la revisión de las condiciones legales y contractuales.');
    return tx.insert('card_fee_settings',{business_id:b,user_id:u.id,created:now(),...config});
  }
  const id=Number(d.id);
  check(await tx.one('SELECT id FROM card_fee_transactions WHERE id=? AND business_id=?',[id,b]),'Transacción no encontrada.');
  const reference=clean(d.reference,200);
  check(reference&&Number.isSafeInteger(d.actual_net)&&Math.abs(d.actual_net)<=1e13,'Indique el neto real y la referencia de la liquidación.');
  tx.run('UPDATE card_fee_transactions SET actual_net=?,provider_reference=?,settled_by=?,settled_at=? WHERE id=? AND business_id=?',
    [d.actual_net,reference,u.id,now(),id,b]);
  return id;
}

const summaryFields = `COALESCE(SUM(t.principal),0) principal,COALESCE(SUM(t.surcharge),0) surcharge,
  COALESCE(SUM(t.gross),0) gross,COALESCE(SUM(t.percentage+t.fixed),0) commission,
  COALESCE(SUM(t.withholding),0) withholding,COALESCE(SUM(t.vat),0) vat,COALESCE(SUM(t.other),0) other,
  COALESCE(SUM(t.net),0) net,SUM(t.actual_net) actual_net,
  SUM(CASE WHEN t.actual_net IS NOT NULL THEN t.actual_net-t.net END) difference`;

export async function cashCardTotals(db,b,cash) {
  const totals=await one(db,`SELECT ${summaryFields} FROM card_fee_transactions t WHERE t.business_id=? AND t.cash_id=?`,[b,cash]);
  const payments=await one(db,`SELECT COALESCE(SUM(CASE WHEN kind='Venta' THEN amount ELSE 0 END),0) sales_amount,
      COALESCE(-SUM(CASE WHEN kind IN ('Anulación','Devolución') AND amount<0 THEN amount ELSE 0 END),0) refunds,
      COALESCE(SUM(CASE WHEN kind IN ('Abono','Depósito recibido','Corrección abono') THEN amount ELSE 0 END),0) other_receipts
      FROM payments WHERE cash_id=? AND business_id=? AND method='Datáfono'`,[cash,b]);
  const dairy=await one(db,`SELECT COALESCE(SUM(p.amount),0) amount FROM dairy_payments p
      JOIN sales s ON s.id=p.sale_id WHERE s.cash_id=? AND s.business_id=? AND p.method='Datáfono'`,[cash,b]);
  const summary=addUntracked(totals,payments,dairy.amount);
  const count=await one(db,'SELECT expected,counted,note FROM card_cash_counts WHERE cash_id=?',[cash]);
  return {...summary,other_receipts:payments.other_receipts,terminal_expected:summary.gross+payments.other_receipts,count};
}

export async function saveCardCashCount(tx,b,cash,data) {
  if(data.card_counted==null||data.card_counted==='')return;
  const counted=money(data.card_counted);
  const totals=await cashCardTotals(tx.db,b,cash);
  const expected=totals.terminal_expected;
  tx.run('INSERT INTO card_cash_counts(cash_id,expected,counted,note) VALUES(?,?,?,?)',
    [cash,expected,counted,clean(data.card_count_note,500)]);
  return {expected,counted,difference:counted-expected};
}

function addUntracked(totals,payments,dairy) {
  const original=payments.sales_amount+dairy;
  const untracked=Math.max(0,original-totals.principal);
  return {...totals,principal:original,gross:totals.gross+untracked,untracked,refunds:payments.refunds};
}

export async function cardReport(db,u,b,q) {
  if(q.get('cash')){
    const id=Number(q.get('cash'));
    check(await one(db,'SELECT id FROM cash_sessions WHERE id=? AND business_id=?',[id,b]),'Caja no encontrada.');
    return cashCardTotals(db,b,id);
  }
  admin(u);
  if(q.has('settings')){
    return rows(db,`SELECT f.*,u.name operator FROM card_fee_settings f LEFT JOIN users u ON u.id=f.user_id
      WHERE f.business_id=? ORDER BY f.id DESC LIMIT 50`,[b]);
  }
  const start=q.get('start')||today(),end=q.get('end')||start;
  const range=[b,...colombiaRange(start,end)];
  const summary=await one(db,`SELECT ${summaryFields} FROM card_fee_transactions t
    WHERE t.business_id=? AND t.created>=? AND t.created<?`,range);
  const payments=await one(db,`SELECT COALESCE(SUM(CASE WHEN kind='Venta' THEN amount ELSE 0 END),0) sales_amount,
    COALESCE(-SUM(CASE WHEN kind IN ('Anulación','Devolución') AND amount<0 THEN amount ELSE 0 END),0) refunds
    FROM payments WHERE business_id=? AND created>=? AND created<? AND method='Datáfono'`,range);
  const dairy=await one(db,`SELECT COALESCE(SUM(p.amount),0) amount FROM dairy_payments p JOIN sales s ON s.id=p.sale_id
    WHERE s.business_id=? AND s.created>=? AND s.created<? AND p.method='Datáfono'`,range);
  const items=await rows(db,`SELECT t.*,s.number,s.status,f.provider,
    COALESCE((SELECT -SUM(p.amount) FROM payments p WHERE p.sale_id=s.id AND p.method='Datáfono'
      AND p.kind IN ('Anulación','Devolución') AND p.amount<0),0) refunded
    FROM card_fee_transactions t JOIN sales s ON s.id=t.sale_id JOIN card_fee_settings f ON f.id=t.setting_id
    WHERE t.business_id=? AND t.created>=? AND t.created<? ORDER BY t.id DESC LIMIT 300`,range);
  return {summary:addUntracked(summary,payments,dairy.amount),items};
}

export const cardSummaryRows = fee => !fee?.gross&&!fee?.refunds&&!fee?.count&&!fee?.other_receipts ? [] : [
  ['VENTAS POR DATÁFONO',null], ['Ventas originales',fee.principal], ['Cargos adicionales',fee.surcharge],
  ['Total bruto',fee.gross], ['Comisiones financieras',-fee.commission], ['ReteRenta',-fee.withholding],
  ['IVA sobre comisiones',-fee.vat], ['Otros descuentos',-fee.other], ['Neto esperado estimado',fee.net],
  ...(fee.refunds ? [['Principal devuelto por datáfono',-fee.refunds]] : []),
  ...(fee.untracked ? [['Bruto sin estimación',fee.untracked]] : []),
  ...(fee.other_receipts ? [['Otros cobros por datáfono',fee.other_receipts]] : []),
  ...(fee.terminal_expected !== undefined ? [['TOTAL ESPERADO EN DATÁFONO',fee.terminal_expected]] : []),
  ...(fee.count ? [['ARQUEO DE DATÁFONO',null],['Bruto esperado terminal',fee.count.expected],
    ['Bruto reportado terminal',fee.count.counted],['Diferencia datáfono',fee.count.counted-fee.count.expected]] : []),
];
