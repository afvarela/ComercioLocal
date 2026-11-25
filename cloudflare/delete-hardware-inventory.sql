-- BORRADO EXCLUSIVO DE MAESTRO E INVENTARIO DE FERRETERIA (business_id = 2).
-- No elimina ni modifica productos, lotes o movimientos del mini market.
-- El archivo CMD comprueba antes que los productos no tengan documentos relacionados.

DELETE FROM stock_moves WHERE business_id=2;
DELETE FROM lots WHERE business_id=2;
DELETE FROM products WHERE business_id=2;

-- Obliga a cada navegador a descartar el catalogo local anterior.
UPDATE catalog_epochs
SET epoch=epoch+1,changed_at=CURRENT_TIMESTAMP
WHERE business_id=2;
DELETE FROM catalog_changes WHERE business_id=2;

SELECT
  (SELECT COUNT(*) FROM products WHERE business_id=2) productos_ferreteria,
  (SELECT COUNT(*) FROM lots WHERE business_id=2) lotes_ferreteria,
  (SELECT COUNT(*) FROM stock_moves WHERE business_id=2) movimientos_ferreteria,
  (SELECT COUNT(*) FROM products WHERE business_id=1) productos_minimarket;
