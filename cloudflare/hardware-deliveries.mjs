import { createHash } from 'node:crypto';
import { amount, check, clean, now, one, quantity, rows, today } from './store.mjs';

const stockSql = `SELECT COALESCE(SUM(qty),0) AS qty FROM lots
  WHERE business_id=2 AND product_id=? AND qty>0 AND (expires IS NULL OR expires>=?)`;

function quoteSnapshot(quote) {
  const version = [quote.id, quote.lines, quote.valid_until, quote.customer_id, quote.total];
  return createHash('sha256').update(JSON.stringify(version)).digest('hex');
}

export async function deliveryQuery(db, b, params) {
  check(b === 2, 'Disponible únicamente en ferretería');
  if (params.get('receipt')) {
    const item = await one(db, 'SELECT receipt FROM hardware_deliveries WHERE id=?', [Number(params.get('receipt'))]);
    check(item, 'Comprobante no encontrado');
    return JSON.parse(item.receipt);
  }
  if (params.get('quote') && !params.get('report')) {
    const quote = await one(db, 'SELECT * FROM quotes WHERE business_id=2 AND id=?', [Number(params.get('quote'))]);
    check(quote && !quote.converted_sale && quote.valid_until >= today(), 'Cotización vencida o facturada');
    const lines = JSON.parse(quote.lines).map(({product_id,name,sku,qty,unit,price,price_basis,total,track_inventory,fixed_price,third_party,third_party_name}) =>
      ({product_id,name,sku,qty,unit,price,price_basis,total,track_inventory:track_inventory===0?0:1,fixed_price:fixed_price===0?0:1,third_party:third_party===1?1:0,third_party_name:clean(third_party_name)}));
    const ids = JSON.stringify(lines.filter(line => line.product_id).map(line => line.product_id));
    const stock = await rows(db, `SELECT l.product_id,SUM(l.qty) AS physical,COALESCE(MAX(r.reserved),0) AS reserved FROM lots l
      LEFT JOIN inventory_reservations r ON r.business_id=l.business_id AND r.product_id=l.product_id
      WHERE l.business_id=2 AND l.product_id IN (SELECT value FROM json_each(?))
      AND l.qty>0 AND (l.expires IS NULL OR l.expires>=?) GROUP BY l.product_id`, [ids,today()]);
    const byProduct = new Map(stock.map(l => [l.product_id,l]));
    for (const line of lines) {
      const item=byProduct.get(line.product_id),physical=Number(item?.physical||0),reserved=Number(item?.reserved||0);
      line.stock=line.track_inventory===0?line.qty:physical;
      line.available=line.track_inventory===0?line.qty:Math.max(0,physical-reserved);
      line.reserved=line.track_inventory===0?0:reserved;
    }
    return { id:quote.id, total:quote.total, customer_id:quote.customer_id, snapshot:quoteSnapshot(quote), lines };
  }
  if (params.get('id')) {
    const id = Number(params.get('id'));
    const sale = await one(db, 'SELECT * FROM hardware_delivery_sales WHERE id=?', [id]);
    check(sale, 'Venta no disponible para despacho');
    const lines = await rows(db, `SELECT q.*,(${stockSql.replace('product_id=?', 'product_id=q.product_id')}) AS stock
      FROM hardware_delivery_quantities q WHERE q.sale_id=? ORDER BY q.id`, [today(), id]);
    const extras = await rows(db, 'SELECT description AS name,qty,unit,price,total FROM unregistered_sale_lines WHERE sale_id=? ORDER BY id', [id]);
    const history = await rows(db, `SELECT d.id,d.number,d.created,u.name AS operator
      FROM hardware_deliveries d JOIN users u ON u.id=d.user_id WHERE d.sale_id=? ORDER BY d.number`, [id]);
    return { ...sale, lines, extras, history };
  }
  if (params.get('report')) {
    const filters = [`s.status='active'`, 'q.pending>0'];
    const args = [];
    for (const [key, sql] of Object.entries({
      customer: 'instr(lower(s.customer),lower(?))>0',
      sale: 's.number=?', quote: 's.quote_id=?', start: "date(s.created,'-5 hours')>=?",
      end: "date(s.created,'-5 hours')<=?", status: 's.dispatch_status=?',
    })) {
      if (params.get(key)) { filters.push(sql); args.push(params.get(key)); }
    }
    if (params.get('product')) {
      filters.push("instr(lower(q.sku || ' ' || q.name),lower(?))>0");
      args.push(params.get('product'));
    }
    return rows(db, `SELECT q.*,s.number,s.quote_id,s.created,s.customer,s.dispatch_status
      FROM hardware_delivery_sales s JOIN hardware_delivery_quantities q ON q.sale_id=s.id
      WHERE ${filters.join(' AND ')} ORDER BY s.id DESC,q.id`, args);
  }
  return rows(db, "SELECT * FROM hardware_delivery_sales WHERE status='active' AND pending_count>0 ORDER BY id DESC");
}

function requested(d, validIds) {
  const entries = d.deliveries ?? {};
  check(entries && typeof entries === 'object' && !Array.isArray(entries), 'Cantidades de entrega inválidas');
  check(Object.keys(entries).every(id => validIds.has(id)), 'Referencia de entrega inválida');
  return entries;
}

export function quoteDispatch(d, quote) {
  const mode = d.delivery_mode ?? 'complete';
  check(['complete', 'partial', 'pending'].includes(mode), 'Modo de despacho inválido');
  if (d.delivery_mode !== undefined) check(d.quote_snapshot === quoteSnapshot(quote), 'La cotización cambió. Vuelva a cargarla antes de facturar');
  const quoted = JSON.parse(quote.lines);
  const entries = requested(d, new Set(quoted.filter(l => l.product_id&&l.track_inventory!==0).map(l => String(l.product_id))));
  const lines = quoted.filter(l => l.product_id).map(l => ({
    ...l,
    cost: 0, allocations: [], delivered: 0, pending: l.track_inventory===0?0:l.qty,
    deliver: l.track_inventory===0?0:mode === 'complete' ? l.qty : mode === 'pending' ? 0 : quantity(entries[l.product_id] ?? 0, l.unit),
  }));
  const physical=lines.filter(l=>l.track_inventory!==0);
  check(mode !== 'partial' || (physical.some(l => l.deliver > 0) && physical.some(l => l.deliver < l.qty)),
    'La entrega parcial debe incluir materiales entregados y pendientes');
  check(mode !== 'pending' || physical.length, 'La cotización no tiene materiales con inventario');
  return { lines, extras: quoted.filter(l => !l.product_id).map(l => ({
    option_id: l.option_id ?? null, description: l.name, note: l.note || '', qty: l.qty,
    unit: l.unit, price: l.price, discount: 0, total: l.total,
  })) };
}

export async function recordDelivery(tx, u, sale, lines, extras, number, request) {
  const created = now();
  if (number === 1) {
    for (const line of lines.filter(item => item.track_inventory !== 0)) {
      const physical = Number((await tx.one(`SELECT COALESCE(SUM(qty),0) qty FROM lots
        WHERE business_id=2 AND product_id=? AND qty>0 AND (expires IS NULL OR expires>=?)`, [line.product_id,today()])).qty || 0);
      const reserved = Number((await tx.one('SELECT COALESCE(reserved,0) reserved FROM inventory_reservations WHERE business_id=2 AND product_id=?', [line.product_id]))?.reserved || 0);
      const available=Math.max(0,physical-reserved);check(line.qty<=physical,`Existencias insuficientes: ${line.name}. Existencia física: ${physical}`);
      if(line.qty>available){check(clean(sale.reservation_override_reason),'Escriba el motivo obligatorio para utilizar inventario reservado');line.reservation_used=line.qty-available;}
    }
  }
  const business = await tx.one('SELECT name,nit,address,phone FROM businesses WHERE id=2');
  const customer = sale.customer_id ? await tx.scoped('customers', sale.customer_id, 2) : null;
  const snapshot = {
    business, customer: customer ? { name: customer.name, document: customer.document, phone: customer.phone } : { name: 'Consumidor final' },
    sale_number: sale.number, quote_id: sale.quote_id, number, created, operator: u.name,
    total: sale.total, debt: sale.debt,
    lines: lines.map(l => ({ name: l.name, sku: l.sku, unit: l.unit, qty: l.qty,
      delivered: l.delivered, current: l.deliver, pending: l.pending - l.deliver })),
    extras: extras.map(x => ({ name: x.name ?? x.description, qty: x.qty, unit: x.unit })),
  };
  const id = await tx.insert('hardware_deliveries', { sale_id: sale.id, number, request_id: request, created,
    user_id: u.id, receipt: JSON.stringify(snapshot), pending_count: lines.filter(l => l.pending > l.deliver).length,
    has_delivered: Number(lines.some(l => l.delivered || l.deliver)) });
  if(number===1)for(const line of lines.filter(item=>item.reservation_used>0))await tx.insert('inventory_reservation_uses',{business_id:2,sale_id:sale.id,sale_line_id:line.id,product_id:line.product_id,qty:line.reservation_used,reason:clean(sale.reservation_override_reason,1000),user_id:u.id,created,request_id:`${request}:reservation:${line.product_id}`});
  const shipping = lines.filter(l => l.deliver > 0);
  const lotsByProduct = new Map(shipping.map(l => [l.product_id, []]));
  const cutoff = today();
  if (shipping.length) {
    const ids = JSON.stringify(shipping.map(l => l.product_id));
    for (const lot of await tx.rows(`SELECT * FROM lots WHERE business_id=2 AND qty>0
      AND product_id IN (SELECT value FROM json_each(?))
      ORDER BY CASE WHEN code LIKE 'INICIAL-%' THEN 0 ELSE 1 END, expires IS NULL, expires,id`, [ids])) {
      lotsByProduct.get(lot.product_id).push(lot);
    }
  }
  let cost = 0;
  for (const line of shipping) {
    check(line.deliver <= line.pending, 'La cantidad supera lo pendiente: ' + line.name);
    const allLots = lotsByProduct.get(line.product_id);
    const lots = allLots.filter(lot => !lot.expires || lot.expires >= cutoff);
    const available = lots.reduce((sum, lot) => sum + lot.qty, 0);
    check(line.deliver <= available, 'Existencias insuficientes: ' + line.name);
    let balance = allLots.reduce((sum, lot) => sum + lot.qty, 0);
    const before = balance;
    let remaining = line.deliver, lineCost = 0;
    const allocations = new Map((Array.isArray(line.allocations) ? line.allocations : JSON.parse(line.allocations)).map(a => [a.lot_id, a.qty]));
    for (const lot of lots) {
      const take = Math.min(remaining, lot.qty);
      lineCost += amount(take, lot.cost, line.unit, lot.cost_basis);
      allocations.set(lot.id, (allocations.get(lot.id) || 0) + take);
      tx.run('UPDATE lots SET qty=qty-? WHERE id=?', [take, lot.id]);
      await tx.insert('stock_moves', { business_id: 2, product_id: line.product_id, lot_id: lot.id,
        user_id: u.id, created, qty: -take, kind: 'Despacho de venta',
        reference: `VTA-${String(sale.number).padStart(6,'0')} / entrega ${number}`,
        cost: lot.cost, cost_basis: lot.cost_basis, balance_before: balance, balance_after: balance - take,
        note: '', request_id: `hardware-delivery:${request}:${line.id}:${lot.id}` });
      balance -= take;
      remaining -= take;
      if (!remaining) break;
    }
    tx.run(`INSERT INTO hardware_delivery_lines
      (delivery_id,sale_line_id,stock_before,qty,stock_after,pending_before,pending_after) VALUES(?,?,?,?,?,?,?)`,
      [id,line.id,before,line.deliver,balance,line.pending,line.pending-line.deliver]);
    tx.run('UPDATE sale_lines SET cost=cost+?,allocations=? WHERE id=?',
      [lineCost, JSON.stringify(Array.from(allocations, ([lot_id, qty]) => ({ lot_id, qty }))), line.id]);
    cost += lineCost;
  }
  if (cost) tx.run('UPDATE sales SET cost=cost+? WHERE id=?', [cost, sale.id]);
  return id;
}

export async function confirmDelivery(tx, u, b, d) {
  check(b === 2, 'Disponible únicamente en ferretería');
  const request = clean(d.request_id), sale = await tx.scoped('sales', Number(d.sale_id), b);
  check(request.length >= 16, 'Identificador de entrega inválido');
  const existing = await tx.one('SELECT id,sale_id FROM hardware_deliveries WHERE request_id=?', [request]);
  if (existing) {
    check(existing.sale_id === sale.id, 'Identificador de entrega ya utilizado');
    return existing.id;
  }
  check(sale.status === 'active', 'La factura está anulada');
  const version = (await tx.one('SELECT MAX(number) AS n FROM hardware_deliveries WHERE sale_id=?', [sale.id])).n;
  check(version && version === Number(d.version), 'El despacho cambió. Actualice la factura antes de continuar');
  const lines = await tx.rows(`SELECT l.*,q.delivered,q.pending FROM sale_lines l
    JOIN hardware_delivery_quantities q ON q.id=l.id WHERE l.sale_id=? ORDER BY l.id`, [sale.id]);
  const entries = requested(d, new Set(lines.map(l => String(l.id))));
  for (const line of lines) line.deliver = quantity(entries[line.id] ?? 0, line.unit);
  check(lines.some(l => l.deliver), 'Indique una cantidad para entregar');
  const extras = await tx.rows('SELECT * FROM unregistered_sale_lines WHERE sale_id=? ORDER BY id', [sale.id]);
  return recordDelivery(tx, u, sale, lines, extras, version + 1, request);
}

export async function validateVoid(tx, sale, data) {
  if (!await tx.one('SELECT id FROM hardware_deliveries WHERE sale_id=? AND number=1', [sale.id])) return;
  const lines = await tx.rows(`SELECT q.*,l.allocations FROM hardware_delivery_quantities q
    JOIN sale_lines l ON l.id=q.id WHERE q.sale_id=?`, [sale.id]);
  check(!await tx.one('SELECT id FROM sales_returns WHERE sale_id=?', [sale.id]), 'La venta tiene devoluciones. Requiere conciliación antes de anular');
  check(!lines.some(l => l.delivered) || data.materials_returned === true, 'Confirme la devolución física de todos los materiales entregados');
  for (const l of lines) {
    const allocations = JSON.parse(l.allocations);
    check(l.pending >= 0 && allocations.reduce((n,a)=>n+a.qty,0) === l.delivered, 'Las entregas requieren conciliación de inventario');
    for (const a of allocations) {
      const lot = await tx.one('SELECT id FROM lots WHERE id=? AND product_id=? AND business_id=2', [a.lot_id,l.product_id]);
      check(lot, 'El lote original ya no está disponible');
    }
  }
}

export async function deliveryReceipt(db, b, id, asHtml) {
  const d = await deliveryQuery(db, b, new URLSearchParams({ receipt: String(id) }));
  const { business, customer } = d;
  const date = new Date(d.created).toLocaleString('es-CO', { timeZone: 'America/Bogota' });
  const code = value => String(value).padStart(6,'0');
  const qty = (q, unit) => (['m','litro','libra'].includes(unit) ? q/1000 : q) + ' ' + unit;
  const width = 38, valueWidth = 11, labelWidth = width - valueWidth - 1;
  const row = (label, value='') =>
    String(label).slice(0,labelWidth).padEnd(labelWidth) + ' ' + String(value).slice(0,valueWidth).padStart(valueWidth);
  const wrapName = name => {
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    const parts = [];
    for (const word of words) {
      if (word.length > labelWidth) {
        if (parts.length && parts.at(-1).length < labelWidth) parts.push('');
        for (let offset=0; offset<word.length; offset+=labelWidth) parts.push(word.slice(offset,offset+labelWidth));
      } else if (!parts.length || (parts.at(-1) + ' ' + word).trim().length > labelWidth) {
        parts.push(word);
      } else {
        parts[parts.length-1] += ' ' + word;
      }
    }
    return parts.length ? parts : [''];
  };
  const productRows = (name, value) => {
    const parts = wrapName(name);
    return parts.map((part,index)=>row(part,index === parts.length-1 ? value : ''));
  };
  const lines = [
    business.name, `NIT ${business.nit || ''}`, business.address, business.phone, '',
    `Factura FE-${code(d.sale_number)}`, `Cotización COT-${code(d.quote_id)}`,
    `Comprobante de entrega #${d.number}`, date, `Responsable: ${d.operator}`,
    `Cliente: ${customer.name}`, customer.document, customer.phone, '',
  ];
  lines.push('-'.repeat(width), row('PRODUCTO','CANTIDAD'), '-'.repeat(width));
  let itemCount = 0;
  for (const l of d.lines) {
    if (l.current > 0) {
      lines.push(...productRows(l.name,qty(l.current,l.unit)));
      itemCount++;
    }
  }
  for (const l of d.extras) {
    if (l.qty > 0) {
      lines.push(...productRows(l.name,qty(l.qty,l.unit)));
      itemCount++;
    }
  }
  if (!itemCount) lines.push('Sin artículos entregados');
  lines.push('-'.repeat(width), '', '____________________________', 'Firma de recibido', '');
  const text = lines.map(line=>line ?? '').join('\n');
  const escaped = text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  return asHtml ? `<!doctype html><html lang="es"><meta charset="utf-8"><title>Comprobante de entrega</title>
    <style>@page{margin:4mm}body{max-width:76mm;margin:auto}pre{font:11px/1.4 monospace;white-space:pre-wrap;overflow-wrap:anywhere}@media print{button{display:none}}</style>
    <button onclick="window.print()">Imprimir</button><pre>${escaped}</pre></html>` : text;
}
