import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { validateInventoryQuantity } from "../src/lib/cartInventory.js";
import { accountStatementHtml } from "../src/lib/printer.js";

const product = { id: 7, name: "Arroz", unit: "und", available: 3 };
const source = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("el indicador de conexión vuelve a consultar D1 aunque no haya operaciones pendientes", () => {
  const source = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const connectionHandler = source.slice(source.indexOf("const connected = async"), source.indexOf("const disconnected"));
  assert.match(connectionHandler, /await refresh\(business, start, end/);
  assert.doesNotMatch(connectionHandler, /if \(result\.synced\)[\s\S]*await refresh/);
  const statusButton = source.slice(source.indexOf('title="Sincronizar operaciones pendientes"'), source.indexOf("</button>", source.indexOf('title="Sincronizar operaciones pendientes"')));
  assert.match(statusButton, /await refresh\(business, start, end/);
  assert.match(statusButton, /D1 conectado · sincronización al día/);
});

test("permite agregar y editar cantidades dentro de la existencia", () => {
  assert.equal(validateInventoryQuantity(product, [], 1).ok, true);
  assert.equal(validateInventoryQuantity(product, [{ id: 7, qty: 2 }], 3, 0).ok, true);
});

test("rechaza inventario cero, negativo y cantidades superiores", () => {
  assert.equal(validateInventoryQuantity({ ...product, available: 0 }, [], 1).reason, "empty");
  assert.equal(validateInventoryQuantity({ ...product, available: -2 }, [], 1).reason, "empty");
  assert.equal(validateInventoryQuantity(product, [], 4).reason, "insufficient");
  assert.equal(validateInventoryQuantity(product, [{ id: 7, qty: 2 }], 2).reason, "insufficient");
  assert.equal(validateInventoryQuantity(product, [{ id: 7, qty: 2 }], 4, 0).reason, "insufficient");
});

test("ferretería cotiza sin stock y permite definir el precio por línea", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const checkout = fs.readFileSync(new URL("../src/components/Checkout.jsx", import.meta.url), "utf8");
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/store.mjs", import.meta.url), "utf8");
  assert.match(app, /const hardware = business === 2/);
  assert.match(app, /allowPrice: editablePrice/);
  assert.match(app, /l\.fixed_price===0/);
  assert.match(checkout, /line\.fixed_price===0/);
  assert.match(form, /La existencia se validará únicamente al confirmar la factura/);
  assert.match(form, /Precio sugerido \(puede ser \$0\)/);
  assert.match(local, /not p\['fixed_price'\]/);
  assert.match(cloud, /!p\.fixed_price/);
  assert.match(local, /if stock and p\['track_inventory'\]:/);
  assert.match(cloud, /if\(stock&&p\.track_inventory\)/);
});

test("una cotización pendiente vuelve al POS y se actualiza con el mismo número", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/store.mjs", import.meta.url), "utf8");
  assert.match(pages, /onAction\("edit_quote", q\.id\)/);
  assert.match(app, /case "edit_quote"/);
  assert.match(app, /quote_id: id \|\| null/);
  assert.match(app, /setQuoteDraft\(\{ id, mode: "edit", valid_until: q\.valid_until, note: q\.note/);
  assert.match(form, /Editar cotización COT-/);
  assert.match(form, /config\.quote\?\.valid_until/);
  assert.match(local, /UPDATE quotes SET customer_id=\?,valid_until=\?,lines=\?,total=\?,note=\?/);
  assert.match(cloud, /UPDATE quotes SET customer_id=\?,valid_until=\?,lines=\?,total=\?,note=\?/);
  assert.match(local, /No se puede editar una cotización convertida en venta/);
  assert.match(cloud, /No se puede editar una cotización convertida en venta/);
  assert.match(app, /const editablePrice = p\.fixed_price === 0/);
  assert.match(app, /manualPrice: p\.fixed_price === 0/);
  assert.match(form, /config\.allowPrice && <MoneyField/);
});

test("ventas y cotizaciones conservan y filtran los documentos relacionados", () => {
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const checkout = fs.readFileSync(new URL("../src/components/Checkout.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/read.mjs", import.meta.url), "utf8");
  assert.match(pages, /Número de factura/);
  assert.match(pages, /Cotización origen/);
  assert.match(pages, /Número de cotización/);
  assert.match(pages, /Factura generada/);
  assert.match(pages, /converted_sale_number/);
  assert.match(checkout, /Esta factura se generará desde la cotización/);
  assert.match(local, /cs\.number converted_sale_number/);
  assert.match(cloud, /cs\.number converted_sale_number/);
});

test("OTROS permite editar descripción cantidad y precio sin duplicar la fila", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const pos = fs.readFileSync(new URL("../src/pages/PointOfSale.jsx", import.meta.url), "utf8");
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/store.mjs", import.meta.url), "utf8");
  assert.match(app, /case "edit_unregistered_product"/);
  assert.match(app, /modal\.index==null\?\[\.\.\.c,line\]:c\.map/);
  assert.match(app, /customDescription=String\(d\.description/);
  assert.match(app, /unregisteredCartLine\(\{id:modal\.line\?\.id/);
  assert.match(pos, /editableOther\(cart\[index\]\)/);
  assert.match(pos, /onAction\("edit_unregistered_product",index\)/);
  assert.match(form, /name="description" label="Descripción del producto"/);
  assert.match(form, /defaultValue=\{Number\(line\.price\|\|0\)\/100\}/);
  assert.match(local, /'name':description,'description':note/);
  assert.match(cloud, /name:description,description:note/);
});

test("clientes se refrescan en el POS y solo se eliminan sin saldo", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const pos = fs.readFileSync(new URL("../src/pages/PointOfSale.jsx", import.meta.url), "utf8");
  const page = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/store.mjs", import.meta.url), "utf8");
  const read = fs.readFileSync(new URL("../cloudflare/read.mjs", import.meta.url), "utf8");
  const migration = fs.readFileSync(new URL("../cloudflare/migrations/0030_customer_active.sql", import.meta.url), "utf8");
  assert.match(app, /refresh\(business, start, end, \{ customers: true, history: view === "customers" \}\)/);
  assert.match(app, /setCustomerId\(result\.id\)/);
  assert.match(pos, /if \(customerId\) setCustomerPicker\(false\)/);
  assert.match(page, /Number\(c\.balance\|\|0\)<=0&&<Button className="danger"/);
  assert.match(form, /case "delete_customer"/);
  assert.match(local, /action=='delete_customer'/);
  assert.match(local, /saldo fiado pendiente/);
  assert.match(cloud, /action==='delete_customer'/);
  assert.match(read, /c\.business_id=\? AND c\.active=1/);
  assert.match(migration, /ALTER TABLE customers ADD COLUMN active/);
});

test("los formularios del POS no dependen del historial completo", () => {
  const source = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  assert.match(source, /history = \{\}/);
  assert.match(source, /const safeHistory = history \|\| \{\}/);
  assert.doesNotMatch(source, /history\.debts\.find/);
});

test("clientes ofrece estado de cuenta y reporte diario de fiados", () => {
  const page = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const preview = fs.readFileSync(new URL("../src/components/AccountStatement.jsx", import.meta.url), "utf8");
  assert.match(page, /Fiados del día/);
  assert.match(page, /Imprimir estado de cuenta/);
  assert.match(app, /\/api\/customer-statement\?id=/);
  assert.match(app, /type: "account_statement"/);
  assert.match(preview, /Imprimir \/ guardar PDF/);
  assert.match(preview, /srcDoc=\{html\}/);
});

test("estado de cuenta muestra facturas y productos sin repetir fiado ni saldo por compra", () => {
  const html = accountStatementHtml("Tienda El Descanso", {
    customer: { name: "Cliente prueba", document: "123" },
    sales: [{
      number: 15,
      created: "2026-11-04T14:30:00.000Z",
      lines: [{ name: "Aguacate", qty: 222, unit: "g", price: 800000, price_basis: 500, total: 355200 }],
      original_debt: 355200,
      debt: 155200,
    }],
    total_credit: 355200,
    payments: 200000,
    returns: 0,
    balance: 155200,
  });
  assert.match(html, /Factura #000015/);
  assert.match(html, /Fecha:/);
  assert.match(html, /Aguacate/);
  assert.match(html, /222 g/);
  assert.match(html, /\$\s3\.552/);
  assert.match(html, /Saldo pendiente/);
  assert.doesNotMatch(html, /Fiado de la compra/);
  assert.doesNotMatch(html, /Saldo de la compra/);
});

test("estado de cuenta muestra el abono parcial y el saldo de la factura pendiente", () => {
  const html = accountStatementHtml("Tienda El Descanso", {
    customer: { name: "Cliente parcial", document: "321" },
    sales: [{ number: 22, created: "2026-11-09T12:00:00Z", paid_amount: 250000, debt: 750000, lines: [] }],
    total_credit: 1000000, payments: 250000, returns: 0, balance: 750000,
  });
  assert.match(html, /Abonos posteriores/);
  assert.match(html, /Saldo pendiente/);
  assert.match(html, /Solo se muestran facturas con saldo pendiente/);
});

test("estado de cuenta separa el abono inicial del saldo fiado", () => {
  const html = accountStatementHtml("Tienda El Descanso", {
    customer: { name: "Fabio Sarmiento", document: "123" },
    sales: [{ number: 1862, created: "2026-11-14T18:22:00Z", total: 2290000, original_debt: 1790000, initial_paid: 500000, paid_amount: 0, debt: 1790000, lines: [{ name: "Productos varios", qty: 1, unit: "und", price: 2290000, price_basis: 1, total: 2290000 }] }],
    total_sales: 2290000, initial_payments: 500000, total_credit: 1790000, payments: 0, returns: 0, balance: 1790000,
  });
  assert.match(html, /Total de venta[\s\S]*\$\s22\.900/);
  assert.match(html, /Abono inicial[\s\S]*\$\s5\.000/);
  assert.match(html, /Saldo pendiente[\s\S]*\$\s17\.900/);
  assert.match(html, /Total de ventas/);
  assert.match(html, /Abonos al comprar/);
});

test("POS permite crear cobrar reducir y eliminar reservas de lácteos", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const pos = fs.readFileSync(new URL("../src/pages/PointOfSale.jsx", import.meta.url), "utf8");
  const checkout = fs.readFileSync(new URL("../src/components/Checkout.jsx", import.meta.url), "utf8");
  const migration = fs.readFileSync(new URL("../cloudflare/migrations/0024_dairy_reservations.sql", import.meta.url), "utf8");
  assert.match(pos, /Reservas de lácteos/);
  assert.match(pos, /Reservas · Leche:/);
  assert.match(pos, /reservationsOpen/);
  assert.match(pos, /Crear nueva reserva/);
  assert.match(pos, /dairy_reservation_pay/);
  assert.match(pos, /dairy_reservation_reduce/);
  assert.match(pos, /dairy_reservation_delete/);
  assert.match(app, /reservation_id/);
  assert.match(checkout, /reservation_id/);
  assert.match(migration, /dairy_reservations/);
});

test("Banco recibe cierres y las facturas permiten edición y pagos divididos", () => {
  const local = fs.readFileSync(new URL("../finance.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/finance.mjs", import.meta.url), "utf8");
  const page = fs.readFileSync(new URL("../src/pages/Accounting.jsx", import.meta.url), "utf8");
  const migration = fs.readFileSync(new URL("../cloudflare/migrations/0022_finance_bank.sql", import.meta.url), "utf8");
  assert.doesNotMatch(local, /new<0/);
  assert.doesNotMatch(cloud, /balance>=0/);
  assert.doesNotMatch(local, /sum\(allocations\.values\(\)\)!=profit/);
  assert.doesNotMatch(cloud, /allocations\.reduce\(\(n,x\)=>n\+x\.amount,0\)===profit/);
  assert.match(local, /sync_bank_closures/);
  assert.match(local, /FROM collections a WHERE a\.business_id=c\.business_id AND a\.cash_id=c\.id/);
  assert.doesNotMatch(local, /p\.sale_id IS NOT NULL AND p\.kind!='Abono'/);
  assert.match(cloud, /FROM collections a WHERE a\.business_id=c\.business_id AND a\.cash_id=c\.id/);
  assert.match(cloud, /syncBankClosures/);
  assert.match(local, /action=='invoice_edit'/);
  assert.match(cloud, /action==='invoice_edit'/);
  assert.match(page, /\[\s*"bank",\s*"Banco"\s*\]/);
  assert.match(page, /Ventas y abonos trasladados después del cierre/);
  assert.match(page, /Gastos \/ salidas/);
  assert.match(page, /Facturas registradas/);
  assert.match(page, /Puedes dividir el valor entre\s+Efectivo, Nequi y Bancolombia/);
  assert.match(page, /type:\s*"invoice_edit"/);
  assert.match(migration, /UNIQUE\(business_id,cash_id\)/);
});

test("cierre separa base efectivo Nequi fiados y salida real", () => {
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const page = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const style = fs.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(form, /Total a contar en caja/);
  assert.match(form, /pago en efectivo al proveedor de quesos/);
  assert.match(page, /Efectivo del turno \(sin base\)/);
  assert.match(page, /Total recibido \(ventas \+ abonos\)/);
  assert.match(page, /c\.collected_sales_total/);
  assert.match(page, /Ajuste de efectivo y Nequi/);
  assert.match(style, /movement-filter-bar/);
});

test("la recepción vuelve a mostrar el costo guardado y refresca el inventario", () => {
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  assert.match(form, /key=\{`cost-\$\{selectedProduct\}`\}/);
  assert.match(form, /defaultValue=\{\(receiving\?\.current_cost \|\| 0\) \/ 100\}/);
  assert.match(app, /\["waste", "product", "receive"\]\.includes\(type\)/);
  assert.match(app, /Mercancía recibida y costo actualizado/);
});

test("cantidad y producto no registrado renderizan con history nulo", async () => {
  const entry = `
    import React from "react";
    import { renderToStaticMarkup } from "react-dom/server";
    import OperationForm from "./src/components/OperationForm.jsx";
    const product={id:1,name:"Arroz",sku:"ARR-1",description:"Arroz",category:"Granos",unit:"und",price:500000,price_basis:1,available:5};
    const state={products:[product],customers:[],lots:[],businesses:[{id:1,name:"Mini market"}]};
    export function render(type){
      const config=type==="quantity"?{type,id:1,product,initial:1}:{type};
      return renderToStaticMarkup(React.createElement(OperationForm,{config,state,history:null,business:1,admin:true,onClose(){},onSubmit(){}}));
    }
  `;
  const output = await build({ stdin: { contents: entry, resolveDir: fileURLToPath(new URL("../", import.meta.url)), sourcefile: "pos-form-test.jsx", loader: "jsx" }, bundle: true, write: false, packages: "external", platform: "node", format: "esm", jsx: "automatic", logLevel: "silent" });
  const temporaryModule = new URL("./.pos-form-render-test.mjs", import.meta.url);
  fs.writeFileSync(temporaryModule, output.outputFiles[0].contents);
  try {
    const module = await import(`${temporaryModule.href}?run=${Date.now()}`);
    assert.match(module.render("quantity"), /Arroz/);
    const unregistered = module.render("unregistered_product");
    assert.match(unregistered, /Producto no registrado/);
    assert.match(unregistered, /OTROS/);
    assert.match(unregistered, /DULCES DETAL/);
    assert.match(unregistered, /PAPELERIA/);
  } finally {
    fs.rmSync(temporaryModule, { force: true });
  }
});

test("el cobro usa teclado físico, foco en efectivo y Enter", () => {
  const source = fs.readFileSync(new URL("../src/components/Checkout.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /keypadOpen|numeric-pad|pressKey|keypadValue/);
  assert.match(source, /autoFocus=\{index === 0\}/);
  assert.match(source, /requestSubmit\(printButton\.current\)/);
});

test("el cobro bloquea todos los botones mientras procesa la venta", () => {
  const modal = fs.readFileSync(new URL("../src/components/UI.jsx", import.meta.url), "utf8");
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  assert.match(modal, /Procesando venta…/);
  assert.match(modal, /lockActions/);
  assert.match(app, /saleCommit\.current/);
  assert.match(app, /requestId: uid\(\)/);
  assert.match(app, /payload\.request_id = modal\.requestId/);
});

test("productos no registrados usan opciones configurables y notas", () => {
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const store = fs.readFileSync(new URL("../cloudflare/store.mjs", import.meta.url), "utf8");
  const migration = fs.readFileSync(new URL("../cloudflare/migrations/0014_unregistered_options.sql", import.meta.url), "utf8");
  const scopedMigration = fs.readFileSync(new URL("../cloudflare/migrations/0025_unregistered_options_business_scope.sql", import.meta.url), "utf8");
  assert.match(form, /state\.unregistered_options/);
  assert.match(form, /Number\(option\.business_id\)===business/);
  assert.match(form, /name="note"/);
  assert.match(pages, /Number\(option\.business_id\)===business/);
  assert.match(store, /optionId,b\]\),'Tipo de producto no registrado inválido'/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS unregistered_options/);
  assert.match(scopedMigration, /DELETE FROM unregistered_options/);
  assert.match(scopedMigration, /business_id=2/);
});

test("el recibo offline conserva centavos COP sin agregar tres ceros", () => {
  const printer = fs.readFileSync(new URL("../src/lib/printer.js", import.meta.url), "utf8");
  assert.match(printer, /cop\(lineTotal\(item\)\)/);
  assert.match(printer, /Math\.round\(Number\(p\.amount\) \* 100\)/);
  assert.doesNotMatch(printer, /item\.price \* item\.qty/);
});

test("ventas y reportes combinan filtros sin nuevas consultas por cada tecla", () => {
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  assert.match(pages, /customerFilter/);
  assert.match(pages, /productFilter/);
  assert.match(pages, /categoryFilter/);
  assert.match(pages, /paymentFilter/);
  assert.match(pages, /filteredSales/);
  assert.match(pages, /label: "Utilidad real"/);
  assert.match(pages, /realNetSales - realNetCost/);
});

test("el POS muestra el error de inventario arriba y sin bloquear", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(app, /inventario insuficiente/);
  assert.match(app, /toast\(text, "error", 4000\)/);
  assert.match(css, /\.react-toast\.error\{top:18px;bottom:auto;background:#b42318/);
});

test("la búsqueda remota tiene debounce y usa el índice FTS", () => {
  const hook = fs.readFileSync(new URL("../src/lib/useProductSearch.js", import.meta.url), "utf8");
  const read = fs.readFileSync(new URL("../cloudflare/read.mjs", import.meta.url), "utf8");
  const migration = fs.readFileSync(new URL("../cloudflare/migrations/0012_product_search_fts.sql", import.meta.url), "utf8");
  const cleanMigration = fs.readFileSync(new URL("../cloudflare/migrations/0013_clean_product_search.sql", import.meta.url), "utf8");
  assert.match(hook, /}, 280\)/);
  assert.match(hook, /mergeStableProductResults\(local, remote\.products, limit\)/);
  assert.match(read, /product_search MATCH \?/);
  assert.match(migration, /tokenize='trigram remove_diacritics 1'/);
  assert.match(cleanMigration, /LIKE 'importado desde excel,%'/);
  assert.match(cleanMigration, /0013_clean_product_search/);
});

test("la búsqueda manual permanece y el escáner limpia el campo", () => {
  const pos = fs.readFileSync(new URL("../src/pages/PointOfSale.jsx", import.meta.url), "utf8");
  assert.match(pos, /if \(scanned\) \{[\s\S]*?setSearch\(""\)/);
  assert.match(pos, /Boolean\(exact\?\.barcode && exact\.barcode === search\.trim\(\)\)/);
  assert.doesNotMatch(pos, /onProduct\(id, index, \(\) => \{\s*setSearch\(""\)/);
});

test("inventario local queda bloqueado y recepción nunca muestra undefined", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const inventory = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  assert.match(app, /inventoryWriteActions/);
  assert.match(app, /state\.degraded \|\| !online/);
  assert.match(inventory, /Inventario bloqueado temporalmente/);
  assert.match(inventory, /Buscar movimiento/);
  assert.match(inventory, /Tipo de movimiento/);
  assert.match(form, /: "unidad"/);
  assert.doesNotMatch(form, /Costo por \$\{base\(receiving\?\.unit/);
});

test("clientes muestra búsqueda, fecha de venta y rango de fechas", () => {
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  assert.match(pages, /name="customer_debt_search"/);
  assert.match(pages, /"Fecha de venta"/);
  assert.match(pages, /saleDate >= debtStart/);
  assert.match(pages, /saleDate <= debtEnd/);
});

test("etiquetas limpian la lista únicamente después de imprimir correctamente", () => {
  const logistics = fs.readFileSync(new URL("../src/pages/Logistics.jsx", import.meta.url), "utf8");
  assert.match(logistics, /await printLabels\(business, html\);\s*setItems\(\[\]\);/);
});

test("las ventas locales conservan detalle para reimprimir sin servidor", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const printer = fs.readFileSync(new URL("../src/lib/printer.js", import.meta.url), "utf8");
  assert.match(app, /items: saleCart\.map/);
  assert.match(app, /cartTotal,\s*lineTotal,/);
  assert.match(app, /case "print_offline_sale"/);
  assert.match(pages, /Reimprimir recibo local/);
  assert.match(printer, /printOfflineSale/);
  assert.doesNotMatch(printer.match(/export async function printOfflineSale[\s\S]*$/)?.[0] || "", /receipt\.txt/);
});

test("movimientos combina filtros y muestra trazabilidad completa", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const ui = fs.readFileSync(new URL("../src/components/UI.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/read.mjs", import.meta.url), "utf8");
  assert.match(pages, /movement\.sku/);
  assert.match(pages, /movement\.barcode/);
  assert.match(pages, /Existencia anterior/);
  assert.match(pages, /Cantidad \(\+\/\-\)/);
  assert.match(pages, /Existencia posterior/);
  assert.match(ui, /a > b/);
  assert.match(local, /p\.sku,p\.barcode/);
  assert.match(cloud, /p\.sku,p\.barcode/);
  assert.match(cloud, /m\.created>=\? AND m\.created<\?/);
  assert.match(app, /view === "inventory"/);
  assert.match(app, /new URLSearchParams\(\{ start: a, end: z, limit: "500" \}\)/);
  assert.match(app, /params\.set\("q", filters\.search\.trim\(\)\)/);
  assert.match(app, /params\.set\("type", filters\.type\)/);
  const dateHandler = app.match(/async function dates\(a, z, filters = \{\}\) \{[\s\S]*?\n  \}/)?.[0] || "";
  assert.doesNotMatch(dateHandler, /refresh\(/);
  assert.match(pages, /loadMovements\(start, end, moveSearch, moveType\)/);
});

test("existencias por lote se actualiza desde una ruta independiente", () => {
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const worker = fs.readFileSync(new URL("../cloudflare/worker.mjs", import.meta.url), "utf8");
  const read = fs.readFileSync(new URL("../cloudflare/read.mjs", import.meta.url), "utf8");
  assert.match(pages, /api\(business, "\/api\/inventory-lots"\)/);
  assert.match(pages, /rows=\{lots/);
  assert.match(pages, /Se conserva la última información disponible/);
  assert.match(worker, /path==='\/api\/inventory-lots'/);
  assert.match(read, /export async function inventoryLots/);
});

test("un artículo puede venderse con precio y cantidad sin controlar inventario", () => {
  const form = fs.readFileSync(new URL("../src/components/OperationForm.jsx", import.meta.url), "utf8");
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const checkout = fs.readFileSync(new URL("../src/components/Checkout.jsx", import.meta.url), "utf8");
  const local = fs.readFileSync(new URL("../server.py", import.meta.url), "utf8");
  const cloud = fs.readFileSync(new URL("../cloudflare/store.mjs", import.meta.url), "utf8");
  assert.match(form, /Artículo no maneja inventario/);
  assert.match(form, /name="no_inventory"/);
  assert.match(app, /track_inventory: !d\.third_party && !d\.no_inventory/);
  assert.match(checkout, /line\.fixed_price===0/);
  assert.match(local, /if stock and p\['track_inventory'\]/);
  assert.match(cloud, /if\(stock&&p\.track_inventory\)/);
});

test("el carrito no imprime el cero numérico de la bandera servicio de tercero", () => {
  const pos = fs.readFileSync(new URL("../src/pages/PointOfSale.jsx", import.meta.url), "utf8");
  assert.match(pos, /Boolean\(line\.third_party\)&&<Badge/);
  assert.match(pos, /Boolean\(l\.third_party\)&&<Badge/);
  assert.doesNotMatch(pos, /\{(?:line|l)\.third_party&&<Badge/);
});

test("confirmar e imprimir una venta creada desde cotización no imprime automáticamente el despacho", () => {
  const app = fs.readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  assert.match(app, /printReceipt\(business, "sale", r\.id\)/);
  assert.doesNotMatch(app, /printReceipt\(business, "hardware_delivery", r\.delivery_id\)/);
});

test("las facturas enlazan sus notas de devolución y Banco muestra la salida Nequi separada", () => {
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const accounting = fs.readFileSync(new URL("../src/pages/Accounting.jsx", import.meta.url), "utf8");
  const localFinance = fs.readFileSync(new URL("../finance.py", import.meta.url), "utf8");
  const cloudFinance = fs.readFileSync(new URL("../cloudflare/finance.mjs", import.meta.url), "utf8");
  assert.match(pages, /return_notes/);
  assert.match(pages, /receipt_sale_return/);
  assert.match(accounting, /Notas de devolución/);
  assert.match(accounting, /"sale_return"/);
  assert.match(localFinance, /sync_nequi_returns/);
  assert.match(cloudFinance, /syncNequiReturns/);
  assert.doesNotMatch(localFinance, /method='Nequi' AND p\.kind IN \('Venta','Devolución','Anulación'\)/);
  assert.doesNotMatch(cloudFinance, /method='Nequi' AND p\.kind IN \('Venta','Devolución','Anulación'\)/);
});

test("Ventas y recibos agrupa acciones por fila y el POS conserva sus botones separados", () => {
  const pos = fs.readFileSync(new URL("../src/pages/PointOfSale.jsx", import.meta.url), "utf8");
  const pages = fs.readFileSync(new URL("../src/pages/AdminPages.jsx", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(pos, /onAction\("deposit_create"\).*Registrar depósito/s);
  assert.match(pos, /onAction\("unregistered_product"\).*Producto no registrado/s);
  assert.doesNotMatch(pos, /pos-more-menu/);
  assert.match(pages, /className="sale-actions-select"/);
  assert.match(pages, /Opciones…/);
  assert.match(pages, /saleActions\(s\)/);
  assert.match(pages, /className="return-note-link"/);
  assert.match(css, /\.sale-actions-select/);
  assert.match(css, /\.return-note-link/);
});

test("Ventas y recibos usa una consulta dedicada rápida y paginada", () => {
  const source = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const app = source("src/App.jsx"), pages = source("src/pages/AdminPages.jsx"), worker = source("cloudflare/worker.mjs"), cloud = source("cloudflare/read.mjs");
  assert.match(app, /\/api\/sales-history\?start=/);
  assert.match(app, /Mostrar 80 ventas anteriores|onLoadMoreSales/);
  assert.match(pages, /history\.sales_summary/);
  assert.match(worker, /path==='\/api\/sales-history'/);
  assert.match(cloud, /export async function salesHistory/);
  assert.match(cloud, /Math\.min\(80,Number\(limit\)/);
});

test("inventario y POS distinguen existencia reserva y disponible", () => {
  const inventory = source("src/pages/AdminPages.jsx");
  const pos = source("src/pages/PointOfSale.jsx");
  const app = source("src/App.jsx");
  const migration = source("cloudflare/migrations/0035_inventory_reservations.sql");
  assert.match(inventory, /"Existencia",\s*"Reserva",\s*"Disponible"/);
  assert.match(inventory, /reservation-stock/);
  assert.match(pos, /product\.reserved/);
  assert.match(app, /quoteEditing/);
  assert.match(migration, /CREATE VIEW inventory_reservations/);
  assert.match(migration, /inventory_reservation_releases/);
});
