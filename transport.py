from datetime import date,timedelta
from html import escape
from server import clean, money, now, require

METHODS=('Efectivo','Nequi','Daviplata','Bancolombia','Datáfono','Otros')

def recover_historical_services(db):
    db.execute("""INSERT OR IGNORE INTO transport_services(
      business_id,sale_id,sale_line_id,service_date,customer_name,provider_name,
      amount,status,created_by,created_at,updated_at)
      SELECT 2,s.id,sl.id,s.created,COALESCE(c.name,'Consumidor final'),
        COALESCE(NULLIF(TRIM(sl.third_party_name),''),
          NULLIF((SELECT tp.beneficiary FROM third_party_payments tp WHERE tp.sale_id=s.id ORDER BY tp.id LIMIT 1),''),'Por definir'),
        sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl WHERE rl.sale_line_id=sl.id),0),
        'Pendiente de pago',s.user_id,datetime('now'),datetime('now')
      FROM sale_lines sl JOIN sales s ON s.id=sl.sale_id LEFT JOIN customers c ON c.id=s.customer_id
      WHERE s.business_id=2 AND s.status='active' AND sl.third_party=1
        AND sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl WHERE rl.sale_line_id=sl.id),0)>0""")

def state(store,user,business,start='2000-01-01',end='2999-12-31'):
    require(business==2,'Módulo disponible únicamente en ferretería')
    with store.connect() as db:
        recover_historical_services(db)
        start=start or '2000-01-01';end=end or '2999-12-31'
        from_utc=start+'T00:00:00';to_utc=(date.fromisoformat(end)+timedelta(days=1)).isoformat()+'T00:00:00'
        services=store.rows(db,"""SELECT t.*,s.number sale_number,s.created sale_created,s.status sale_status,
          COALESCE(c.name,t.customer_name,'Consumidor final') customer,
          CASE WHEN hp.id IS NOT NULL THEN 'Pagado anteriormente' ELSE p.origin END origin,
          COALESCE(p.method,hp.method) method,p.account_id,p.cash_id,COALESCE(p.paid_at,hp.paid_at) paid_at,
          a.name account,u.name operator,hp.note payment_note,
          CASE WHEN hp.id IS NOT NULL THEN 1 ELSE 0 END historical_payment
          FROM transport_services t JOIN sales s ON s.id=t.sale_id
          LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN transport_service_payments p ON p.service_id=t.id
          LEFT JOIN transport_historical_payments hp ON hp.service_id=t.id
          LEFT JOIN finance_accounts a ON a.id=p.account_id LEFT JOIN users u ON u.id=COALESCE(p.user_id,hp.user_id)
          WHERE t.business_id=2 AND s.created>=? AND s.created<? ORDER BY s.created DESC,t.id DESC""",(from_utc,to_utc))
        accounts=store.rows(db,'SELECT id,name,type FROM finance_accounts WHERE business_id=2 AND active=1 ORDER BY id')
        return {'services':services,'accounts':accounts,'can_manage':user['role']=='admin'}

def command(store,user,business,action,data):
    store.admin(user);require(business==2,'Módulo disponible únicamente en ferretería')
    with store.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        item=store.one(db,'SELECT * FROM transport_services WHERE id=? AND business_id=2',(int(data.get('id') or 0),));require(item,'Servicio de transporte no encontrado')
        if action=='edit_provider':
            provider=clean(data.get('provider_name'));require(provider,'Escriba el nombre del tercero o conductor')
            db.execute('UPDATE transport_services SET provider_name=?,updated_at=? WHERE id=?',(provider,now(),item['id']))
        elif action=='cancel':
            require(item['status']=='Pendiente de pago','Solo se puede cancelar un servicio pendiente de pago')
            db.execute("UPDATE transport_services SET status='Cancelado',updated_at=? WHERE id=?",(now(),item['id']))
        elif action=='complete':
            request=clean(data.get('request_id'))
            prior=store.one(db,'SELECT id FROM transport_service_payments WHERE request_id=?',(request,))
            if prior:return {'ok':True,'id':prior['id']}
            require(item['status']=='Pendiente de pago','El servicio ya fue pagado o cancelado')
            origin=clean(data.get('origin'));method=clean(data.get('method'));paid_at=clean(data.get('paid_at')) or date.today().isoformat()
            require(origin in ('Caja actual','Banco de dinero'),'Seleccione el origen del dinero');require(method in METHODS,'Seleccione un medio de pago válido')
            account_id=cash_id=finance_id=cash_move_id=None
            if origin=='Caja actual':
                cash=store.cash(db,2);cash_id=cash['id']
                if method=='Efectivo':
                    require(store.expected(db,cash)>=item['amount'],'No hay efectivo suficiente en la caja actual')
                    sale=store.one(db,'SELECT number FROM sales WHERE id=?',(item['sale_id'],))
                    cash_move_id=db.execute('INSERT INTO cash_moves(business_id,cash_id,user_id,created,amount,reason,kind,request_id) VALUES(?,?,?,?,?,?,?,?)',(2,cash_id,user['id'],now(),-item['amount'],f"Pago transporte a {item['provider_name']} · factura FE-{sale['number']:06d}",'Pago transporte tercero',request+':cash')).lastrowid
            else:
                account_id=int(data.get('account_id') or 0);account=store.one(db,'SELECT * FROM finance_accounts WHERE id=? AND business_id=2 AND active=1',(account_id,));require(account,'Seleccione la cuenta de donde salió el dinero')
                current=account['opening_balance']+db.execute("SELECT COALESCE(SUM(direction*amount),0) FROM finance_movements WHERE account_id=? AND status='confirmed'",(account_id,)).fetchone()[0]
                finance_id=db.execute("INSERT INTO finance_movements(business_id,account_id,created,effective_date,kind,concept,source_type,source_id,direction,amount,balance_after,user_id,status,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(2,account_id,now(),paid_at,'Pago servicio de transporte',f"Pago a {item['provider_name']}",'transport_service',item['id'],-1,item['amount'],current-item['amount'],user['id'],'confirmed',request+':bank')).lastrowid
            pid=db.execute('INSERT INTO transport_service_payments(business_id,service_id,amount,origin,method,account_id,cash_id,paid_at,user_id,finance_movement_id,cash_move_id,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',(2,item['id'],item['amount'],origin,method,account_id,cash_id,paid_at,user['id'],finance_id,cash_move_id,request)).lastrowid
            db.execute("UPDATE transport_services SET status='Completado',updated_at=? WHERE id=?",(now(),item['id']));return {'ok':True,'id':pid}
        elif action=='complete_historical':
            request=clean(data.get('request_id'))
            prior=store.one(db,'SELECT id FROM transport_historical_payments WHERE request_id=?',(request,))
            if prior:return {'ok':True,'id':prior['id']}
            require(item['status']=='Pendiente de pago','El servicio ya fue pagado o cancelado')
            method=clean(data.get('method'));paid_at=clean(data.get('paid_at')) or date.today().isoformat();note=clean(data.get('note'),1000)
            require(method in METHODS,'Seleccione el medio de pago original');require(note,'Escriba la observación obligatoria del pago anterior')
            pid=db.execute('INSERT INTO transport_historical_payments(business_id,service_id,amount,method,paid_at,note,user_id,created_at,request_id) VALUES(?,?,?,?,?,?,?,?,?)',(2,item['id'],item['amount'],method,paid_at,note,user['id'],now(),request)).lastrowid
            db.execute("UPDATE transport_services SET status='Completado',updated_at=? WHERE id=?",(now(),item['id']));return {'ok':True,'id':pid}
        else: raise ValueError('Acción de transporte desconocida')
        return {'ok':True,'id':item['id']}

def clearance(store,business,id):
    require(business==2,'Documento disponible únicamente en ferretería')
    with store.connect() as db:
        item=store.one(db,"""SELECT t.*,s.number sale_number,
          CASE WHEN hp.id IS NOT NULL THEN 'Pagado anteriormente (sin egreso)' ELSE p.origin END origin,
          COALESCE(p.method,hp.method) method,COALESCE(p.paid_at,hp.paid_at) paid_at,
          a.name account,u.name operator,hp.note payment_note
          FROM transport_services t JOIN sales s ON s.id=t.sale_id LEFT JOIN transport_service_payments p ON p.service_id=t.id
          LEFT JOIN transport_historical_payments hp ON hp.service_id=t.id
          LEFT JOIN finance_accounts a ON a.id=p.account_id LEFT JOIN users u ON u.id=COALESCE(p.user_id,hp.user_id) WHERE t.id=? AND t.business_id=2""",(id,))
        require(item and item['status']=='Completado','El paz y salvo solo está disponible para servicios completados')
        b=store.one(db,'SELECT * FROM businesses WHERE id=2')
    cop=lambda value:f"$ {value/100:,.0f}".replace(',','.')
    historical_note=f'''<p class="note"><b>Observación del registro histórico:</b><br>{escape(item['payment_note'])}</p>''' if item.get('payment_note') else ''
    return f'''<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Paz y salvo transporte</title><style>@page{{size:letter;margin:18mm}}body{{font:15px Arial;color:#181818;max-width:820px;margin:auto}}.head{{text-align:center;border-bottom:4px solid #f5c400;padding-bottom:14px}}h1{{font-size:25px}}.grid{{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:28px 0}}.box{{border:1px solid #ddd;padding:12px}}.amount{{font-size:25px;font-weight:700;text-align:center;margin:26px}}.note{{background:#fff8d8;padding:12px}}.sign{{display:grid;grid-template-columns:1fr 1fr;gap:60px;margin-top:80px;text-align:center}}.sign div{{border-top:1px solid #222;padding-top:8px}}@media print{{button{{display:none}}}}</style></head><body><button onclick="print()">Imprimir / guardar PDF</button><div class="head"><h2>{escape(b['name'])}</h2><div>NIT: {escape(b.get('nit') or 'No registrado')} · Tel: {escape(b.get('phone') or 'No registrado')}</div><div>{escape(b.get('address') or '')}</div><h1>PAZ Y SALVO · SERVICIO DE TRANSPORTE</h1><b>PS-TR-{item['id']:06d}</b></div><div class="grid"><div class="box"><b>Factura asociada</b><br>FE-{item['sale_number']:06d}</div><div class="box"><b>Conductor / tercero</b><br>{escape(item['provider_name'])}</div><div class="box"><b>Fecha del servicio</b><br>{escape(item['service_date'][:10])}</div><div class="box"><b>Fecha de pago</b><br>{escape(item['paid_at'])}</div><div class="box"><b>Medio de pago</b><br>{escape(item['method'])}</div><div class="box"><b>Origen del dinero</b><br>{escape(item['origin'])}{' · '+escape(item['account']) if item.get('account') else ''}</div></div>{historical_note}<div class="amount">VALOR TOTAL PAGADO: {cop(item['amount'])}</div><p>Se certifica que el servicio de transporte relacionado con la factura indicada fue pagado en su totalidad y no presenta saldo pendiente.</p><div class="sign"><div>Firma del conductor / tercero<br>{escape(item['provider_name'])}</div><div>Firma del responsable<br>{escape(item.get('operator') or '')}</div></div></body></html>'''
