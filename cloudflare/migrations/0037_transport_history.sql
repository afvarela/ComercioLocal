CREATE TABLE IF NOT EXISTS transport_historical_payments(
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL REFERENCES businesses(id),
  service_id INTEGER NOT NULL UNIQUE REFERENCES transport_services(id),
  amount INTEGER NOT NULL CHECK(amount>0),
  method TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  note TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_transport_historical_payments_business
  ON transport_historical_payments(business_id,paid_at,id);

-- Recupera de forma idempotente los transportes de terceros facturados antes
-- de la creación del módulo. La fecha del servicio siempre es la de la venta.
INSERT OR IGNORE INTO transport_services(
  business_id,sale_id,sale_line_id,service_date,customer_name,provider_name,
  amount,status,created_by,created_at,updated_at
)
SELECT 2,s.id,sl.id,s.created,COALESCE(c.name,'Consumidor final'),
       COALESCE(NULLIF(TRIM(sl.third_party_name),''),
         NULLIF((SELECT tp.beneficiary FROM third_party_payments tp
                 WHERE tp.sale_id=s.id ORDER BY tp.id LIMIT 1),''),'Por definir'),
       sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl
                          WHERE rl.sale_line_id=sl.id),0),
       'Pendiente de pago',s.user_id,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
FROM sale_lines sl
JOIN sales s ON s.id=sl.sale_id
LEFT JOIN customers c ON c.id=s.customer_id
WHERE s.business_id=2 AND s.status='active' AND sl.third_party=1
  AND sl.total-COALESCE((SELECT SUM(rl.total) FROM sales_return_lines rl
                         WHERE rl.sale_line_id=sl.id),0)>0;
