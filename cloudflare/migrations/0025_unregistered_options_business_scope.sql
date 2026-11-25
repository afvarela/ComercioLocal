-- Las opciones de producto no registrado pertenecen a un solo negocio.
-- Los dos conceptos siguientes fueron sembrados antiguamente también en
-- Ferretería; se retiran allí sin alterar la descripción de ventas históricas.
UPDATE unregistered_sale_lines
SET option_id=NULL
WHERE option_id IN (
  SELECT id FROM unregistered_options
  WHERE business_id=2 AND name IN ('DULCES DETAL','PAPELERIA')
);

DELETE FROM unregistered_options
WHERE business_id=2 AND name IN ('DULCES DETAL','PAPELERIA');

CREATE INDEX IF NOT EXISTS idx_unregistered_options_business
ON unregistered_options(business_id,active,name);
