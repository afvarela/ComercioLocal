ALTER TABLE products ADD COLUMN track_inventory INTEGER NOT NULL DEFAULT 1;

-- Keep the legally-sensitive pass-through disabled, but enable the internal
-- commission calculation for untouched initial configurations.
UPDATE card_fee_settings
SET enabled=1
WHERE created='1970-01-01T00:00:00Z'
  AND enabled=0
  AND pass_through=0
  AND NOT EXISTS(
    SELECT 1 FROM card_fee_settings newer
    WHERE newer.business_id=card_fee_settings.business_id
      AND newer.id<>card_fee_settings.id
  );

DROP VIEW IF EXISTS hardware_delivery_quantities;
CREATE VIEW hardware_delivery_quantities AS
SELECT l.id, l.sale_id, l.product_id, l.name, l.sku, l.unit, l.qty, l.price, l.price_basis, l.total,
       COALESCE(SUM(d.qty),0) AS delivered,
       CASE WHEN p.track_inventory=0 THEN 0 ELSE l.qty-COALESCE(SUM(d.qty),0) END AS pending
FROM sale_lines l
JOIN products p ON p.id=l.product_id
JOIN hardware_deliveries initial ON initial.sale_id=l.sale_id AND initial.number=1
LEFT JOIN hardware_delivery_lines d ON d.sale_line_id=l.id
GROUP BY l.id;
