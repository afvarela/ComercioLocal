"""Integer-cent mirror of the card fee calculation used at the POS."""

RATES = ('commission_bps', 'withholding_bps', 'vat_bps', 'other_bps')
MONEY = ('fixed', 'other_fixed')
FLAGS = ('enabled', 'pass_through', 'cover_withholding', 'cover_vat')
SCALE = 10000
SQUARE = SCALE ** 2
VALUES = ('principal', 'percentage', 'fixed', 'withholding', 'vat', 'other', 'surcharge', 'gross', 'net')


def validate(data):
    provider = str(data.get('provider') or '').strip()[:100]
    if not provider:
        raise ValueError('Indique el proveedor del datáfono.')
    config = {'provider': provider}
    for key in RATES + MONEY + FLAGS:
        value = data.get(key)
        limit = 1 if key in FLAGS else 10000 if key in RATES else 10**11
        if type(value) is not int or not 0 <= value <= limit:
            raise ValueError('Revise las tasas y comisiones del datáfono.')
        config[key] = value
    effective = config['commission_bps'] * (SCALE + config['vat_bps']) + (config['withholding_bps'] + config['other_bps']) * SCALE
    if effective >= SQUARE:
        raise ValueError('El porcentaje efectivo total debe ser inferior al 100 %.')
    return config


def calculate(principal, config, simulate=False):
    if not config or (not config['enabled'] and not simulate) or not principal:
        return None
    if type(principal) is not int or principal < 0 or principal >= 2**53:
        raise ValueError('Importe de datáfono inválido.')
    c = validate(config)
    commission, withholding, vat, other = (c[k] for k in RATES)
    fixed, other_fixed = (c[k] for k in MONEY)
    covered_vat = vat if c['cover_vat'] else 0
    covered_withholding = withholding if c['cover_withholding'] else 0
    denominator = SQUARE - commission*(SCALE+covered_vat) - (covered_withholding+other)*SCALE

    def rounded(value):
        return (value + SCALE//2)//SCALE

    def breakdown(gross):
        percent = rounded(gross*commission)
        return dict(percentage=percent, fixed=fixed, withholding=rounded(gross*withholding),
                    vat=rounded((percent+fixed)*vat), other=rounded(gross*other)+other_fixed)

    gross = principal
    if c['pass_through'] or simulate:
        numerator = (principal+fixed+other_fixed)*SQUARE + fixed*covered_vat*SCALE
        divisor = denominator * 100
        gross = ((numerator + divisor - 1)//divisor)*100
        fees = breakdown(gross)
        covered = fees['percentage']+fees['fixed']+fees['other']
        covered += fees['withholding'] if c['cover_withholding'] else 0
        covered += fees['vat'] if c['cover_vat'] else 0
        if gross-covered < principal:
            gross = ((numerator+3*SQUARE+divisor-1)//divisor)*100
    if gross >= 2**53:
        raise ValueError('El total por datáfono supera el límite permitido.')
    fees = breakdown(gross)
    return dict(principal=principal, **fees, surcharge=gross-principal, gross=gross, net=gross-sum(fees.values()))


def current(store, db, b):
    return store.one(db, 'SELECT * FROM card_fee_settings WHERE business_id=? ORDER BY id DESC LIMIT 1', (b,))


def record(store, db, u, b, sale_id, cash_id, created, total, parts, data):
    from server import require
    principal = sum(x[1] for x in parts if x[0]=='Datáfono')
    if not principal:
        require(not data.get('card_fee'), 'El cargo requiere un pago con datáfono.')
        return
    submitted = data.get('card_fee')
    if data.get('_card_offline') is True and not submitted:
        return  # A sale queued without a fee snapshot keeps the original amount.
    setting = (store.one(db, 'SELECT * FROM card_fee_settings WHERE id=? AND business_id=?', (submitted.get('setting_id'),b))
               if submitted and data.get('_card_offline') is True else current(store,db,b))
    require(not submitted or (setting and setting['id']==submitted.get('setting_id')),
            'Actualice la configuración de datáfono y confirme el importe.')
    fee = calculate(principal, setting)
    if submitted:
        require(fee and all(submitted.get(k)==fee[k] for k in VALUES),'El importe confirmado por datáfono no coincide.')
    elif fee:
        require(not fee['surcharge'],'Actualice el cobro para confirmar el cargo por datáfono.')
    if fee:
        keys = ('sale_id','business_id','cash_id','user_id','created','setting_id','sale_total')+VALUES
        db.execute(f"INSERT INTO card_fee_transactions({','.join(keys)}) VALUES({','.join('?' for _ in keys)})",
                   (sale_id,b,cash_id,u['id'],created,setting['id'],total,*(fee[k] for k in VALUES)))
    return fee


def command(store, db, u, b, action, data):
    from server import clean, now, require

    store.admin(u)
    if action == 'card_fee_settings':
        config = validate(data)
        require(not config['pass_through'] or data.get('authorized') is True,
                'Confirme la revisión de las condiciones legales y contractuales.')
        values = dict(business_id=b, user_id=u['id'], created=now(), **config)
        return db.execute(f"INSERT INTO card_fee_settings({','.join(values)}) VALUES({','.join('?' for _ in values)})",
                          tuple(values.values())).lastrowid
    id = int(data.get('id') or 0)
    require(store.one(db,'SELECT id FROM card_fee_transactions WHERE id=? AND business_id=?',(id,b)), 'Transacción no encontrada.')
    actual, reference = data.get('actual_net'), clean(data.get('reference'))
    require(reference and type(actual) is int and abs(actual)<=10**13, 'Indique el neto real y la referencia de la liquidación.')
    db.execute('UPDATE card_fee_transactions SET actual_net=?,provider_reference=?,settled_by=?,settled_at=? WHERE id=? AND business_id=?',
               (actual,reference,u['id'],now(),id,b))
    return id


SUMMARY = """COALESCE(SUM(t.principal),0) principal,COALESCE(SUM(t.surcharge),0) surcharge,
  COALESCE(SUM(t.gross),0) gross,COALESCE(SUM(t.percentage+t.fixed),0) commission,
  COALESCE(SUM(t.withholding),0) withholding,COALESCE(SUM(t.vat),0) vat,COALESCE(SUM(t.other),0) other,
  COALESCE(SUM(t.net),0) net,SUM(t.actual_net) actual_net,
  SUM(CASE WHEN t.actual_net IS NOT NULL THEN t.actual_net-t.net END) difference"""
PAYMENT_SUMMARY = """COALESCE(SUM(CASE WHEN kind='Venta' THEN amount ELSE 0 END),0) sales_amount,
  COALESCE(-SUM(CASE WHEN kind IN ('Anulación','Devolución') AND amount<0 THEN amount ELSE 0 END),0) refunds"""


def totals(store, db, b, cash=None, start=None, end=None):
    if cash is not None:
        scope, args = 'business_id=? AND cash_id=?', (b,cash)
        sale_scope = 's.business_id=? AND s.cash_id=?'
    else:
        scope, args = "business_id=? AND date(created,'-5 hours') BETWEEN ? AND ?", (b,start,end)
        sale_scope = "s.business_id=? AND date(s.created,'-5 hours') BETWEEN ? AND ?"
    summary = store.one(db,f'SELECT {SUMMARY} FROM card_fee_transactions t WHERE {scope}',args)
    payment = store.one(db,f"SELECT {PAYMENT_SUMMARY} FROM payments WHERE {scope} AND method='Datáfono'",args)
    dairy = store.one(db,f"""SELECT COALESCE(SUM(p.amount),0) amount FROM dairy_payments p JOIN sales s ON s.id=p.sale_id
        WHERE {sale_scope} AND p.method='Datáfono'""",args)['amount']
    original = payment['sales_amount'] + dairy
    untracked = max(0,original-summary['principal'])
    result = dict(summary,principal=original,gross=summary['gross']+untracked,untracked=untracked,refunds=payment['refunds'])
    if cash is not None:
        other = store.one(db,"""SELECT COALESCE(SUM(amount),0) amount FROM payments
            WHERE business_id=? AND cash_id=? AND method='Datáfono'
            AND kind IN ('Abono','Depósito recibido','Corrección abono')""", (b,cash))['amount']
        count = store.one(db,'SELECT expected,counted,note FROM card_cash_counts WHERE cash_id=?',(cash,))
        result.update(other_receipts=other,terminal_expected=result['gross']+other,count=count)
    return result


def save_cash_count(store, db, b, cash, data):
    from server import clean, money

    value = data.get('card_counted')
    if value is None or value=='':
        return None
    counted = money(value)
    expected = totals(store,db,b,cash=cash)['terminal_expected']
    db.execute('INSERT INTO card_cash_counts(cash_id,expected,counted,note) VALUES(?,?,?,?)',
               (cash,expected,counted,clean(data.get('card_count_note'),500)))
    return dict(expected=expected,counted=counted,difference=counted-expected)


def report(store, u, b, query):
    from server import today, iso, require

    with store.connect() as db:
        if query.get('cash'):
            id = int(query['cash'][0])
            store.scoped(db,'cash_sessions',id,b)
            return totals(store,db,b,cash=id)
        store.admin(u)
        if 'settings' in query:
            return store.rows(db,"""SELECT f.*,u.name operator FROM card_fee_settings f LEFT JOIN users u ON u.id=f.user_id
                WHERE f.business_id=? ORDER BY f.id DESC LIMIT 50""",(b,))
        start = iso(query.get('start',[today()])[0])
        end = iso(query.get('end',[start])[0])
        require(start<=end,'Rango de fechas inválido')
        items = store.rows(db,"""SELECT t.*,s.number,s.status,f.provider,
            COALESCE((SELECT -SUM(p.amount) FROM payments p WHERE p.sale_id=s.id AND p.method='Datáfono'
                AND p.kind IN ('Anulación','Devolución') AND p.amount<0),0) refunded
            FROM card_fee_transactions t JOIN sales s ON s.id=t.sale_id JOIN card_fee_settings f ON f.id=t.setting_id
            WHERE t.business_id=? AND date(t.created,'-5 hours') BETWEEN ? AND ? ORDER BY t.id DESC LIMIT 300""",(b,start,end))
        return dict(summary=totals(store,db,b,start=start,end=end),items=items)


def summary_rows(fee):
    if not fee or not (fee['gross'] or fee['refunds'] or fee.get('count') or fee.get('other_receipts')):
        return []
    result = [('VENTAS POR DATÁFONO',None),('Ventas originales',fee['principal']),('Cargos adicionales',fee['surcharge']),
              ('Total bruto',fee['gross']),('Comisiones financieras',-fee['commission']),('ReteRenta',-fee['withholding']),
              ('IVA sobre comisiones',-fee['vat']),('Otros descuentos',-fee['other']),('Neto esperado estimado',fee['net'])]
    if fee['refunds']:
        result.append(('Principal devuelto por datáfono',-fee['refunds']))
    if fee['untracked']:
        result.append(('Bruto sin estimación',fee['untracked']))
    if fee.get('other_receipts'):
        result.append(('Otros cobros por datáfono',fee['other_receipts']))
    if fee.get('terminal_expected') is not None:
        result.append(('TOTAL ESPERADO EN DATÁFONO',fee['terminal_expected']))
    if count := fee.get('count'):
        result.extend([('ARQUEO DE DATÁFONO',None),('Bruto esperado terminal',count['expected']),
                       ('Bruto reportado terminal',count['counted']),('Diferencia datáfono',count['counted']-count['expected'])])
    return result
