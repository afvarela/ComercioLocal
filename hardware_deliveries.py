"""Physical deliveries for invoiced hardware quotations."""
import hashlib
import json

STOCK = """SELECT COALESCE(SUM(qty),0) AS qty FROM lots
  WHERE business_id=2 AND product_id=? AND qty>0 AND (expires IS NULL OR expires>=?)"""


def quote_snapshot(quote):
    version = [quote['id'], quote['lines'], quote['valid_until'], quote['customer_id'], quote['total']]
    return hashlib.sha256(json.dumps(version).encode('utf-8')).hexdigest()


def query(store, b, params):
    from server import require, today

    require(b == 2, 'Disponible únicamente en ferretería')

    def param(key):
        return params.get(key, [''])[0]

    with store.connect() as db:
        db.execute('BEGIN')
        if param('receipt'):
            row = store.one(db, 'SELECT receipt FROM hardware_deliveries WHERE id=?', (int(param('receipt')),))
            require(row, 'Comprobante no encontrado')
            return json.loads(row['receipt'])
        if param('quote') and not param('report'):
            quote = store.scoped(db, 'quotes', int(param('quote')), b)
            require(not quote['converted_sale'] and quote['valid_until'] >= today(), 'Cotización vencida o facturada')
            fields = ('product_id','name','sku','qty','unit','price','price_basis','total','track_inventory','fixed_price','third_party','third_party_name')
            lines = [{k: (line.get(k, 1) if k in ('track_inventory','fixed_price') else line.get(k,0) if k=='third_party' else line.get(k,'') if k=='third_party_name' else line[k]) for k in fields} for line in json.loads(quote['lines'])]
            for line in lines:
                line['track_inventory'] = 0 if line.get('track_inventory') == 0 else 1
                if line['product_id'] and line['track_inventory']:
                    physical = store.one(db, STOCK, (line['product_id'], today()))['qty']
                    reservation = store.one(db, 'SELECT reserved FROM inventory_reservations WHERE business_id=2 AND product_id=?', (line['product_id'],))
                    reserved = reservation['reserved'] if reservation else 0
                    line['stock'] = physical
                    line['reserved'] = reserved
                    line['available'] = max(0, physical - reserved)
                elif line['product_id']:
                    line['stock'] = line['qty']
                    line['reserved'] = 0
                    line['available'] = line['qty']
            return dict(id=quote['id'], total=quote['total'], customer_id=quote['customer_id'],
                        snapshot=quote_snapshot(quote), lines=lines)
        if param('id'):
            sid = int(param('id'))
            sale = store.one(db, 'SELECT * FROM hardware_delivery_sales WHERE id=?', (sid,))
            require(sale, 'Venta no disponible para despacho')
            stock = STOCK.replace('product_id=?', 'product_id=q.product_id')
            sale['lines'] = store.rows(db, f"""SELECT q.*,({stock}) AS stock
                FROM hardware_delivery_quantities q WHERE q.sale_id=? ORDER BY q.id""", (today(), sid))
            sale['extras'] = store.rows(db, 'SELECT description AS name,qty,unit,price,total FROM unregistered_sale_lines WHERE sale_id=? ORDER BY id', (sid,))
            sale['history'] = store.rows(db, """SELECT d.id,d.number,d.created,u.name AS operator
                FROM hardware_deliveries d JOIN users u ON u.id=d.user_id WHERE d.sale_id=? ORDER BY d.number""", (sid,))
            return sale
        if param('report'):
            filters = ["s.status='active'", 'q.pending>0']
            args = []
            for key, sql in {
                'customer': 'instr(lower(s.customer),lower(?))>0',
                'product': "instr(lower(q.sku || ' ' || q.name),lower(?))>0",
                'sale': 's.number=?', 'quote': 's.quote_id=?',
                'start': "date(s.created,'-5 hours')>=?", 'end': "date(s.created,'-5 hours')<=?",
                'status': 's.dispatch_status=?',
            }.items():
                if param(key):
                    filters.append(sql)
                    args.append(param(key))
            return store.rows(db, f"""SELECT q.*,s.number,s.quote_id,s.created,s.customer,s.dispatch_status
              FROM hardware_delivery_sales s JOIN hardware_delivery_quantities q ON q.sale_id=s.id
              WHERE {' AND '.join(filters)} ORDER BY s.id DESC,q.id""", args)
        return store.rows(db, "SELECT * FROM hardware_delivery_sales WHERE status='active' AND pending_count>0 ORDER BY id DESC")


def requested(data, valid_ids):
    from server import require

    entries = data.get('deliveries', {})
    require(isinstance(entries, dict) and entries.keys() <= {str(i) for i in valid_ids}, 'Referencias de entrega inválidas')
    return entries


def quote_dispatch(data, quote):
    from server import quantity, require

    mode = data.get('delivery_mode', 'complete')
    require(mode in ('complete', 'partial', 'pending'), 'Modo de despacho inválido')
    if 'delivery_mode' in data:
        require(data.get('quote_snapshot') == quote_snapshot(quote), 'La cotización cambió. Vuelva a cargarla antes de facturar')
    quoted = json.loads(quote['lines'])
    entries = requested(data, [x['product_id'] for x in quoted if x['product_id'] and x.get('track_inventory',1)])
    lines, extras = [], []
    for line in quoted:
        if not line['product_id']:
            extras.append(dict(option_id=line.get('option_id'), description=line['name'], note=line.get('note', ''),
                               qty=line['qty'], unit=line['unit'], price=line['price'], discount=0, total=line['total']))
            continue
        tracked = bool(line.get('track_inventory',1))
        deliver = line['qty'] if mode == 'complete' and tracked else 0
        if mode == 'partial' and tracked:
            deliver = quantity(entries.get(str(line['product_id']), 0), line['unit'])
        lines.append({**line, 'cost': 0, 'allocations': [], 'delivered': 0, 'pending': line['qty'] if tracked else 0, 'deliver': deliver})
    physical=[line for line in lines if line.get('track_inventory',1)]
    require(mode != 'partial' or (any(l['deliver'] for l in physical) and any(l['deliver'] < l['qty'] for l in physical)),
            'La entrega parcial debe incluir materiales entregados y pendientes')
    require(mode != 'pending' or physical, 'La cotización no tiene materiales con inventario')
    return lines, extras


def record(store, db, user, sale, lines, extras, number, request):
    from server import amount, now, require, today

    created = now()
    if number == 1:
        for line in (item for item in lines if item.get('track_inventory', 1)):
            physical = store.one(db, STOCK, (line['product_id'], today()))['qty']
            row = store.one(db, 'SELECT reserved FROM inventory_reservations WHERE business_id=2 AND product_id=?', (line['product_id'],))
            reserved = row['reserved'] if row else 0
            available = max(0, physical - reserved)
            require(line['qty'] <= physical, f"Existencias insuficientes: {line['name']}. Existencia física: {physical}")
            if line['qty'] > available:
                require(sale.get('reservation_override_reason'), 'Escriba el motivo obligatorio para utilizar inventario reservado')
                line['reservation_used'] = line['qty'] - available
    business = store.one(db, 'SELECT name,nit,address,phone FROM businesses WHERE id=2')
    customer = store.scoped(db, 'customers', sale['customer_id'], 2) if sale['customer_id'] else None
    snapshot = dict(business=business, customer={k: customer[k] for k in ('name', 'document', 'phone')}
                    if customer else {'name': 'Consumidor final'}, sale_number=sale['number'], quote_id=sale['quote_id'],
                    number=number, created=created, operator=user['name'], total=sale['total'], debt=sale['debt'],
                    lines=[dict(name=l['name'], sku=l['sku'], unit=l['unit'], qty=l['qty'], delivered=l['delivered'],
                                current=l['deliver'], pending=l['pending']-l['deliver']) for l in lines],
                    extras=[dict(name=x['description'], qty=x['qty'], unit=x['unit']) for x in extras])
    pending_count = sum(line['pending'] > line['deliver'] for line in lines)
    has_delivered = any(line['delivered'] or line['deliver'] for line in lines)
    did = db.execute("""INSERT INTO hardware_deliveries(sale_id,number,request_id,created,user_id,receipt,pending_count,has_delivered)
                         VALUES(?,?,?,?,?,?,?,?)""",
                     (sale['id'], number, request, created, user['id'], json.dumps(snapshot), pending_count, has_delivered)).lastrowid
    if number == 1:
        for line in (item for item in lines if item.get('reservation_used', 0) > 0):
            db.execute('INSERT INTO inventory_reservation_uses(business_id,sale_id,sale_line_id,product_id,qty,reason,user_id,created,request_id) VALUES(2,?,?,?,?,?,?,?,?)',
                       (sale['id'],line['id'],line['product_id'],line['reservation_used'],sale['reservation_override_reason'],user['id'],created,f'{request}:reservation:{line["product_id"]}'))
    cost = 0
    for line in lines:
        delivered = line['deliver']
        if not delivered:
            continue
        require(delivered <= line['pending'], 'La cantidad supera lo pendiente: ' + line['name'])
        lots = store.rows(db, """SELECT * FROM lots WHERE business_id=2 AND product_id=? AND qty>0
            AND (expires IS NULL OR expires>=?)
            ORDER BY CASE WHEN code LIKE 'INICIAL-%' THEN 0 ELSE 1 END, expires IS NULL, expires,id""", (line['product_id'], today()))
        require(delivered <= sum(lot['qty'] for lot in lots), 'Existencias insuficientes: ' + line['name'])
        before = balance = store.one(db, 'SELECT COALESCE(SUM(qty),0) AS qty FROM lots WHERE business_id=2 AND product_id=?',
                                     (line['product_id'],))['qty']
        remaining, line_cost = delivered, 0
        allocations = {a['lot_id']: a['qty'] for a in line['allocations']}
        for lot in lots:
            take = min(remaining, lot['qty'])
            line_cost += amount(take, lot['cost'], line['unit'], lot['cost_basis'])
            allocations[lot['id']] = allocations.get(lot['id'], 0) + take
            db.execute('UPDATE lots SET qty=qty-? WHERE id=?', (take, lot['id']))
            db.execute("""INSERT INTO stock_moves(business_id,product_id,lot_id,user_id,created,qty,kind,reference,cost,cost_basis,
                       balance_before,balance_after,note,request_id) VALUES(2,?,?,?,?,?,'Despacho de venta',?,?,?,?,?,'',?)""",
                       (line['product_id'], lot['id'], user['id'], created, -take,
                        f"VTA-{sale['number']:06d} / entrega {number}", lot['cost'], lot['cost_basis'], balance, balance-take,
                        f"hardware-delivery:{request}:{line['id']}:{lot['id']}"))
            balance -= take
            remaining -= take
            if not remaining:
                break
        db.execute("""INSERT INTO hardware_delivery_lines(delivery_id,sale_line_id,stock_before,qty,stock_after,pending_before,pending_after)
                    VALUES(?,?,?,?,?,?,?)""", (did, line['id'], before, delivered, balance, line['pending'], line['pending']-delivered))
        serialized = json.dumps([dict(lot_id=lid, qty=q) for lid, q in allocations.items()])
        db.execute('UPDATE sale_lines SET cost=cost+?,allocations=? WHERE id=?', (line_cost, serialized, line['id']))
        cost += line_cost
    if cost:
        db.execute('UPDATE sales SET cost=cost+? WHERE id=?', (cost, sale['id']))
    return did


def confirm(store, db, user, b, data):
    from server import clean, quantity, require

    require(b == 2, 'Disponible únicamente en ferretería')
    request = clean(data.get('request_id'))
    require(len(request) >= 16, 'Identificador de entrega inválido')
    sale = store.scoped(db, 'sales', int(data.get('sale_id') or 0), b)
    old = store.one(db, 'SELECT id,sale_id FROM hardware_deliveries WHERE request_id=?', (request,))
    if old:
        require(old['sale_id'] == sale['id'], 'Identificador de entrega ya utilizado')
        return old['id']
    require(sale['status'] == 'active', 'La factura está anulada')
    version = store.one(db, 'SELECT MAX(number) AS n FROM hardware_deliveries WHERE sale_id=?', (sale['id'],))['n']
    require(version and version == data.get('version'), 'El despacho cambió. Actualice la factura antes de continuar')
    lines = store.rows(db, """SELECT l.*,q.delivered,q.pending FROM sale_lines l
        JOIN hardware_delivery_quantities q ON q.id=l.id WHERE l.sale_id=? ORDER BY l.id""", (sale['id'],))
    entries = requested(data, [line['id'] for line in lines])
    for line in lines:
        line['deliver'] = quantity(entries.get(str(line['id']), 0), line['unit'])
        line['allocations'] = json.loads(line['allocations'])
    require(any(l['deliver'] for l in lines), 'Indique una cantidad para entregar')
    extras = store.rows(db, 'SELECT * FROM unregistered_sale_lines WHERE sale_id=? ORDER BY id', (sale['id'],))
    return record(store, db, user, sale, lines, extras, version+1, request)


def validate_void(store, db, sale, data):
    from server import require

    if not store.one(db, 'SELECT id FROM hardware_deliveries WHERE sale_id=? AND number=1', (sale['id'],)):
        return
    lines = store.rows(db, """SELECT q.*,l.allocations FROM hardware_delivery_quantities q
        JOIN sale_lines l ON l.id=q.id WHERE q.sale_id=?""", (sale['id'],))
    require(not store.one(db, 'SELECT id FROM sales_returns WHERE sale_id=?', (sale['id'],)),
            'La venta tiene devoluciones. Requiere conciliación antes de anular')
    require(not any(l['delivered'] for l in lines) or data.get('materials_returned') is True,
            'Confirme la devolución física de todos los materiales entregados')
    for line in lines:
        allocations = json.loads(line['allocations'])
        require(line['pending'] >= 0 and sum(a['qty'] for a in allocations) == line['delivered'],
                'Las entregas requieren conciliación de inventario')
        for a in allocations:
            require(store.one(db, 'SELECT id FROM lots WHERE id=? AND product_id=? AND business_id=2',
                              (a['lot_id'], line['product_id'])), 'El lote original ya no está disponible')


def receipt(store, b, did, as_html):
    import html
    import textwrap
    from datetime import datetime, timezone, timedelta

    d = query(store, b, {'receipt': [str(did)]})
    business, customer = d['business'], d['customer']
    date = datetime.fromisoformat(d['created']).astimezone(timezone(timedelta(hours=-5))).strftime('%d/%m/%Y %H:%M:%S')

    def qty(value, unit):
        amount = value / 1000 if unit in ('m', 'litro', 'libra') else value
        return f"{amount:g} {unit}"

    width, value_width = 38, 11
    label_width = width - value_width - 1

    def row(label, value=''):
        return f"{str(label)[:label_width]:<{label_width}} {str(value)[:value_width]:>{value_width}}"

    def product_rows(name, value):
        parts = textwrap.wrap(str(name or ''), width=label_width, break_long_words=True,
                              break_on_hyphens=False) or ['']
        return [row(part, value if index == len(parts) - 1 else '')
                for index, part in enumerate(parts)]

    lines = [business['name'], f"NIT {business['nit'] or ''}", business['address'], business['phone'], '',
             f"Factura FE-{d['sale_number']:06d}", f"Cotización COT-{d['quote_id']:06d}",
             f"Comprobante de entrega #{d['number']}", date, f"Responsable: {d['operator']}",
             f"Cliente: {customer['name']}", customer.get('document'), customer.get('phone'), '']
    lines.extend(['-' * width, row('PRODUCTO', 'CANTIDAD'), '-' * width])
    item_count = 0
    for line in d['lines']:
        if line['current'] > 0:
            lines.extend(product_rows(line['name'], qty(line['current'], line['unit'])))
            item_count += 1
    for line in d['extras']:
        if line['qty'] > 0:
            lines.extend(product_rows(line['name'], qty(line['qty'], line['unit'])))
            item_count += 1
    if not item_count:
        lines.append('Sin artículos entregados')
    lines.extend(['-' * width, '', '____________________________', 'Firma de recibido', ''])
    text = '\n'.join(line or '' for line in lines)
    if not as_html:
        return text
    return f"""<!doctype html><html lang="es"><meta charset="utf-8"><title>Comprobante de entrega</title>
      <style>@page{{margin:4mm}}body{{max-width:76mm;margin:auto}}pre{{font:11px/1.4 monospace;white-space:pre-wrap;
      overflow-wrap:anywhere}}@media print{{button{{display:none}}}}</style>
      <button onclick="window.print()">Imprimir</button><pre>{html.escape(text)}</pre></html>"""
