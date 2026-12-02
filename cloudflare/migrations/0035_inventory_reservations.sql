CREATE TABLE IF NOT EXISTS inventory_reservation_releases (
  return_line_id INTEGER PRIMARY KEY REFERENCES sales_return_lines(id) ON DELETE CASCADE,
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL CHECK(qty > 0)
);
CREATE INDEX IF NOT EXISTS idx_inventory_reservation_releases_sale_line
  ON inventory_reservation_releases(sale_line_id);

DROP VIEW IF EXISTS inventory_reservations;
DROP VIEW IF EXISTS hardware_delivery_sales;
DROP VIEW IF EXISTS hardware_delivery_quantities;

CREATE VIEW hardware_delivery_quantities AS
SELECT l.id, l.sale_id, l.product_id, l.name, l.sku, l.unit, l.qty, l.price, l.price_basis, l.total,
       COALESCE(SUM(d.qty),0) AS delivered,
       MAX(0, l.qty - COALESCE(SUM(d.qty),0) - COALESCE((
         SELECT SUM(rr.qty) FROM inventory_reservation_releases rr WHERE rr.sale_line_id=l.id
       ),0)) AS pending
FROM sale_lines l
JOIN products p ON p.id=l.product_id
JOIN hardware_deliveries initial ON initial.sale_id=l.sale_id AND initial.number=1
LEFT JOIN hardware_delivery_lines d ON d.sale_line_id=l.id
WHERE p.track_inventory=1
GROUP BY l.id;

CREATE VIEW hardware_delivery_sales AS
SELECT s.id,s.number,s.quote_id,s.created,s.total,s.debt,s.status,
       COALESCE(c.name,'Consumidor final') AS customer,c.document,c.phone,
       initial.id AS initial_delivery_id,latest.number AS version,
       (SELECT COUNT(*) FROM hardware_delivery_quantities q WHERE q.sale_id=s.id AND q.pending>0) AS pending_count,
       CASE WHEN s.status='void' THEN 'Anulada'
            WHEN NOT EXISTS(SELECT 1 FROM hardware_delivery_quantities q WHERE q.sale_id=s.id AND q.pending>0) THEN 'Entregada completamente'
            WHEN latest.has_delivered=1 THEN 'Parcialmente entregada'
            ELSE 'Pendiente de entrega' END AS dispatch_status
FROM hardware_deliveries initial JOIN sales s ON s.id=initial.sale_id
JOIN hardware_deliveries latest ON latest.id=(
  SELECT d.id FROM hardware_deliveries d WHERE d.sale_id=s.id ORDER BY d.number DESC LIMIT 1
)
LEFT JOIN customers c ON c.id=s.customer_id
WHERE initial.number=1 AND s.business_id=2;

CREATE VIEW inventory_reservations AS
SELECT s.business_id,q.product_id,SUM(q.pending) AS reserved
FROM hardware_delivery_quantities q
JOIN sales s ON s.id=q.sale_id
WHERE s.status='active' AND q.pending>0
GROUP BY s.business_id,q.product_id;

CREATE TRIGGER IF NOT EXISTS inventory_reservation_catalog_delivery
AFTER INSERT ON hardware_deliveries BEGIN
  INSERT INTO catalog_changes(business_id,product_id)
  SELECT s.business_id,l.product_id FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE l.sale_id=NEW.sale_id;
END;
CREATE TRIGGER IF NOT EXISTS inventory_reservation_catalog_release
AFTER INSERT ON inventory_reservation_releases BEGIN
  INSERT INTO catalog_changes(business_id,product_id)
  SELECT s.business_id,l.product_id FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE l.id=NEW.sale_line_id;
END;
CREATE TRIGGER IF NOT EXISTS inventory_reservation_catalog_sale_status
AFTER UPDATE OF status ON sales WHEN OLD.status<>NEW.status BEGIN
  INSERT INTO catalog_changes(business_id,product_id)
  SELECT NEW.business_id,l.product_id FROM sale_lines l
  WHERE l.sale_id=NEW.id AND EXISTS(SELECT 1 FROM hardware_deliveries d WHERE d.sale_id=NEW.id AND d.number=1);
END;
