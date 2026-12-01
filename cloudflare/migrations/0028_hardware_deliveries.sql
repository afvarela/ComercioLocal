CREATE TABLE IF NOT EXISTS hardware_deliveries (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK(number > 0),
  request_id TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  receipt TEXT NOT NULL,
  pending_count INTEGER NOT NULL CHECK(pending_count >= 0),
  has_delivered INTEGER NOT NULL CHECK(has_delivered IN (0,1)),
  UNIQUE(sale_id, number)
);
CREATE TABLE IF NOT EXISTS hardware_delivery_lines (
  delivery_id INTEGER NOT NULL REFERENCES hardware_deliveries(id) ON DELETE CASCADE,
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id) ON DELETE CASCADE,
  stock_before INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK(qty > 0),
  stock_after INTEGER NOT NULL CHECK(stock_after >= 0 AND stock_after = stock_before - qty),
  pending_before INTEGER NOT NULL,
  pending_after INTEGER NOT NULL CHECK(pending_after >= 0 AND pending_after = pending_before - qty),
  PRIMARY KEY(delivery_id, sale_line_id)
);
CREATE INDEX IF NOT EXISTS idx_hardware_delivery_sale_line ON hardware_delivery_lines(sale_line_id);
CREATE VIEW IF NOT EXISTS hardware_delivery_quantities AS
SELECT l.id, l.sale_id, l.product_id, l.name, l.sku, l.unit, l.qty, l.price, l.price_basis, l.total,
       COALESCE(SUM(d.qty),0) AS delivered,
       l.qty - COALESCE(SUM(d.qty),0) AS pending
FROM sale_lines l JOIN hardware_deliveries initial ON initial.sale_id=l.sale_id AND initial.number=1
LEFT JOIN hardware_delivery_lines d ON d.sale_line_id=l.id
GROUP BY l.id;
CREATE INDEX IF NOT EXISTS idx_hardware_delivery_initial ON hardware_deliveries(sale_id) WHERE number=1;
CREATE VIEW IF NOT EXISTS hardware_delivery_sales AS
SELECT s.id,s.number,s.quote_id,s.created,s.total,s.debt,s.status,
       COALESCE(c.name,'Consumidor final') AS customer,c.document,c.phone,
       initial.id AS initial_delivery_id,latest.number AS version,latest.pending_count,
       CASE WHEN s.status='void' THEN 'Anulada'
            WHEN latest.pending_count=0 THEN 'Entregada completamente'
            WHEN latest.has_delivered=1 THEN 'Parcialmente entregada'
            ELSE 'Pendiente de entrega' END AS dispatch_status
FROM hardware_deliveries initial JOIN sales s ON s.id=initial.sale_id
JOIN hardware_deliveries latest ON latest.id=(
  SELECT d.id FROM hardware_deliveries d WHERE d.sale_id=s.id ORDER BY d.number DESC LIMIT 1
)
LEFT JOIN customers c ON c.id=s.customer_id
WHERE initial.number=1 AND s.business_id=2;
