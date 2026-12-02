import { CardCashTotals } from "./CardFees.jsx";
import React, { useState } from "react";
import { Modal, Field, Select, MoneyField, Notice } from "./UI.jsx";
import photoCredits from "../lib/photo-credits.json";
import {
  cop,
  qty,
  stockLabel,
  base,
  methods,
  localDate,
  saleNumber,
  normalize,
  unregisteredTypesForBusiness,
} from "../lib/format.js";
export default function OperationForm({
  config,
  state,
  history = {},
  business,
  admin,
  onClose,
  onSubmit,
}) {
  const { type, id } = config;
  const safeHistory = history || {},
    products = state.products || [],
    allProducts = [...products, ...(state.inactive_products || [])],
    customers = state.customers || [],
    lots = state.lots || [],
    businesses = state.businesses || [],
    product = allProducts.find((p) => p.id === id) || {},
    customer = customers.find((c) => c.id === id) || {},
    collection = (safeHistory.collections || []).find((item) => Number(item.id) === Number(id)) || {},
    deposit = (state.customer_deposits || safeHistory.customer_deposits || []).find((item) => Number(item.id) === Number(id)) || {},
    unregisteredOption = (state.unregistered_options || []).find((option) => option.id === id && Number(option.business_id) === business) || {},
    lot = lots.find((l) => l.id === id) || {},
    sale = (safeHistory.debts || []).find((s) => s.id === id) || {},
    editedUser = (safeHistory.users || []).find((x) => x.id === id) || {},
    b = businesses.find((item) => item.id === business);
  const [unit, setUnit] = useState(product.unit || "und");
  const [basis, setBasis] = useState(product.price_basis || 500);
  const [trackInventory, setTrackInventory] = useState(product.track_inventory !== 0);
  const [fixedPrice, setFixedPrice] = useState(product.fixed_price == null ? Number(product.price || 0) > 0 : product.fixed_price !== 0);
  const [thirdParty, setThirdParty] = useState(product.third_party === 1);
  const [selectedProduct, setSelectedProduct] = useState(
    type === "receive" ? "" : type === "initial_stock" ? products.find((item)=>item.track_inventory !== 0)?.id || "" : products[0]?.id || "",
  );
  const [receiveSearch, setReceiveSearch] = useState("");
  const [cashDecision, setCashDecision] = useState(config.forceAdjustment ? "adjust" : "");
  const [customerPaymentScope, setCustomerPaymentScope] = useState("all");
  const activeUnregisteredOptions = (state.unregistered_options || []).filter(option=>option.active&&Number(option.business_id)===business);
  const fallbackUnregisteredTypes = unregisteredTypesForBusiness(business);
  const [selectedUnregisteredOption, setSelectedUnregisteredOption] = useState(String(config.line?.option_id || config.line?.unregisteredType || activeUnregisteredOptions[0]?.id || fallbackUnregisteredTypes[0] || ""));
  const selectedUnregisteredType = activeUnregisteredOptions.length
    ? activeUnregisteredOptions.find(option=>String(option.id)===selectedUnregisteredOption)?.name || ""
    : selectedUnregisteredOption;
  const returnLines = (config.sale?.lines ||
    (safeHistory.sale_lines || []).filter((line) => Number(line.sale_id) === Number(id)))
    .filter((line) => Number(line.qty || 0) > Number(line.returned_qty || 0));
  const [selectedSaleLine, setSelectedSaleLine] = useState(returnLines[0]?.id || "");
  const returnLine = returnLines.find((line) => Number(line.id) === Number(selectedSaleLine));
  const [returnSelection, setReturnSelection] = useState({});
  const returnAmount = (line, value) => {
    const shown = Number(value || 0);
    const scaled = ["m", "litro", "libra"].includes(line.unit) ? Math.round(shown * 1000) : shown;
    const divisor = line.unit === "g" ? Number(line.price_basis || 1000) : ["m", "litro", "libra"].includes(line.unit) ? 1000 : 1;
    return Math.round((scaled * Number(line.price || 0)) / divisor);
  };
  const returnNoteTotal = returnLines.reduce((sum, line) => sum + returnAmount(line, returnSelection[line.id]), 0);
  const receiving = products.find(
    (p) => p.id === Number(selectedProduct),
  );
  const receivingBase = receiving
    ? base(receiving.unit, receiving.price_basis)
    : "unidad";
  const receivingVegetable = business === 1 && receiving?.category === "Verduras";
  let title = "",
    body = null,
    submit = "Guardar";
  switch (type) {
    case "photo_credits":
      return (
        <Modal title="Créditos de las fotografías" onClose={onClose} wide>
          <p className="muted">
            Fotografías ilustrativas de Wikimedia Commons, disponibles también
            sin internet. Algunas variedades pueden diferir de la mercancía
            real.
          </p>
          <div className="photo-credits">
            {photoCredits.map((p) => (
              <div key={p.file}>
                <img
                  src={"/images/" + p.file}
                  alt={p.file.replace(".jpg", "")}
                />
                <div>
                  <b>{p.file.replace(".jpg", "").replaceAll("-", " ")}</b>
                  <p>
                    {p.author}
                    <br />
                    <a href={p.source} target="_blank" rel="noreferrer">
                      Fuente original
                    </a>{" "}
                    ·{" "}
                    {p.licenseUrl ? (
                      <a href={p.licenseUrl} target="_blank" rel="noreferrer">
                        {p.license}
                      </a>
                    ) : (
                      p.license
                    )}
                    <br />
                    <small>{p.changes}</small>
                  </p>
                </div>
              </div>
            ))}
          </div>
        </Modal>
      );
    case "quantity": {
      const p = config.product;
      title = p.name;
      submit = "Agregar · Enter";
      body = (
        <>
          <p className="muted">
            {p.description || p.sku} · {cop(p.price)} por{" "}
            {base(p.unit, p.price_basis)}
          </p>
          {config.allowPrice && <MoneyField name="price" label={`Precio para esta cotización o factura por ${base(p.unit,p.price_basis)}`} defaultValue={p.price>0?p.price/100:""} autoFocus />}
          <Field
            name="qty"
            label={
              p.unit === "g"
                ? "Peso en gramos"
                : ["m","litro","libra"].includes(p.unit)
                  ? `Cantidad en ${p.unit}${p.unit==="litro"?"s":"s"}`
                  : "Cantidad"
            }
            type="number"
            defaultValue={config.initial}
            min={p.unit === "m" ? 0.001 : 1}
            step={p.unit === "m" ? 0.001 : 1}
            required
            autoFocus={!config.allowPrice}
          />
          {business===2&&p.third_party===1&&<Field name="third_party_name" label="Nombre del tercero o conductor" defaultValue={p.third_party_name||config.line?.third_party_name||""} required />}
          {p.unit === "g" && (
            <div className="gram-rate">
              {cop(p.price)} por {base(p.unit, p.price_basis)} (
              {p.price_basis || 1000} g) ·{" "}
              {cop(p.price / (p.price_basis || 1000))} por gramo
            </div>
          )}
          <small>
            {config.allowPrice ? "La existencia se validará únicamente al confirmar la factura." : `Disponible: ${stockLabel(p.available, p.unit)}`}
            {p.unit === "g"
              ? " · Ingresa el peso obtenido en una báscula externa."
              : ""}
          </small>
        </>
      );
      break;
    }
    case "product":
      title = id ? "Editar producto" : "Nuevo producto";
      body = (
        <div className="form-grid">
          <Field
            name="name"
            label="Nombre del producto"
            defaultValue={product.name || ""}
            required
          />
          <Field
            name="sku"
            label="Referencia / SKU (opcional)"
            defaultValue={product.sku || ""}
          />
          <Field
            name="barcode"
            label="Código de barras (opcional)"
            defaultValue={product.barcode || ""}
          />
          <Field
            name="category"
            label="Categoría"
            defaultValue={product.category || ""}
          />
          <Select
            name="unit"
            label="Unidad de venta"
            value={unit}
            disabled={!!id}
            onChange={(e) => setUnit(e.target.value)}
          >
            <option value="und">Unidad</option>
            <option value="g">Gramos (precio por kilogramo)</option>
            <option value="m">Metros</option>
          </Select>
          {id && <input type="hidden" name="unit" value={unit} />}
          {unit === "g" && (
            <Select
              name="price_basis"
              label="Base del precio por peso"
              value={basis}
              onChange={(e) => setBasis(Number(e.target.value))}
            >
              <option value="500">Libra (500 gramos)</option>
              <option value="1000">Kilogramo (1.000 gramos)</option>
            </Select>
          )}
          <MoneyField
            name="price"
            label={`${fixedPrice ? "Precio fijo" : "Precio sugerido (puede ser $0)"} por ${base(unit, basis)}`}
            defaultValue={(product.price || 0) / 100}
          />
          <div className="field wide">
            <label>Configuración comercial</label>
            <label className="check"><input type="checkbox" name="fixed_price" checked={fixedPrice} onChange={(event)=>setFixedPrice(event.target.checked)} /> Precio de venta fijo</label>
            <label className="check"><input type="checkbox" name="third_party" checked={thirdParty} onChange={(event)=>{setThirdParty(event.target.checked);if(event.target.checked)setTrackInventory(false);}} /> Servicio de transporte de terceros</label>
            {!fixedPrice&&<small className="muted">El cajero deberá indicar el precio al cotizar o facturar.</small>}
            {thirdParty&&<small className="muted">Se cobrará al cliente y entrará al medio de pago, pero no será ingreso ni utilidad propia.</small>}
          </div>
          <div className="field wide">
            <label>Control de existencias</label>
            <label className="check">
              <input type="checkbox" name="no_inventory" checked={!trackInventory} disabled={thirdParty} onChange={(event)=>setTrackInventory(!event.target.checked)} />
              Artículo no maneja inventario
            </label>
            {!trackInventory && <small className="muted">En el punto de venta se solicitarán el precio y la cantidad. Las ventas no exigirán ni descontarán existencias.</small>}
          </div>
          {id && (
            <MoneyField
              name="current_cost"
              label={`Costo actual por ${base(unit, basis)}`}
              defaultValue={(product.current_cost || 0) / 100}
            />
          )}
          {trackInventory && <Field
            name="min_stock"
            label={`Stock mínimo en ${unit}`}
            type="number"
            min="0"
            step={unit === "m" ? 0.001 : 1}
            defaultValue={qty(product.min_stock || 0, unit)}
          />}
          {trackInventory && <Field name="reorder_point" label={`Punto de pedido en ${unit}`} type="number" min="0" step={unit === "m" ? 0.001 : 1} defaultValue={qty(product.reorder_point || 0, unit)} />}
          {trackInventory && <Field name="max_stock" label={`Existencia objetivo en ${unit}`} type="number" min="0" step={unit === "m" ? 0.001 : 1} defaultValue={qty(product.max_stock || 0, unit)} />}
          {trackInventory && <Field name="lead_time_days" label="Tiempo de entrega del proveedor (días)" type="number" min="0" max="365" step="1" defaultValue={product.lead_time_days ?? 3} />}
          {trackInventory && <div className="field">
            <label>Control de vencimiento</label>
            <label className="check">
              <input
                type="checkbox"
                name="perishable"
                defaultChecked={!!product.perishable}
              />
              Producto perecedero
            </label>
          </div>}
          {id && (
            <div className="field">
              <label>Estado del producto</label>
              <label className="check">
                <input type="hidden" name="active" value="" />
                <input type="checkbox" name="active" value="1" defaultChecked={!!product.active} />
                Producto activo y visible en el punto de venta
              </label>
            </div>
          )}
          <div className="wide">
            <Field
              name="description"
              label="Descripción / marca / medida"
              defaultValue={product.description || ""}
            />
          </div>
          {id && <p className="print-note wide">Si cambias el costo, se actualizará la valoración de los lotes que todavía tienen existencia. Las compras y ventas anteriores conservarán su costo histórico.</p>}
        </div>
      );
      break;
    case "receive":
      title = "Recibir mercancía";
      submit = "Registrar entrada";
      body = (
        <>
          <div className="field product-receive-search">
            <label htmlFor="receive-product-search">Buscar producto</label>
            <input id="receive-product-search" autoFocus value={receiveSearch} onChange={(event) => setReceiveSearch(event.target.value)} placeholder="Escribe nombre, referencia o codigo de barras" autoComplete="off" />
            <input type="hidden" name="product_id" value={selectedProduct} />
            <div className="customer-results">
              {state.products.filter((item) => item.track_inventory !== 0 && normalize(`${item.name} ${item.sku} ${item.barcode || ""}`).includes(normalize(receiveSearch))).slice(0, 8).map((item) => <button type="button" key={item.id} className={Number(selectedProduct) === item.id ? "selected" : ""} onClick={() => { setSelectedProduct(String(item.id)); setReceiveSearch(item.name); }}><b>{item.name}</b><small>{item.sku} / existencia {stockLabel(item.available, item.unit)}</small></button>)}
            </div>
            {receiving && <div className="selected-customer">Seleccionado: <b>{receiving.name}</b></div>}
          </div>
          <div className="form-grid">
            <Field name="code" label="Numero de lote (opcional)" placeholder="Se genera automaticamente si se deja vacio" />
            <Field name="expires" label="Fecha de vencimiento (opcional)" type="date" />
            <Field name="qty" label={`Cantidad en ${receiving?.unit || "unidades"}`} type="number" min={receiving?.unit === "m" ? 0.001 : 1} step={receiving?.unit === "m" ? 0.001 : 1} required />
            <MoneyField
              key={`cost-${selectedProduct}`}
              name="cost"
              label={`Costo por ${receivingBase}`}
              defaultValue={(receiving?.current_cost || 0) / 100}
            />
            <MoneyField key={`sale-price-${selectedProduct}`} name="sale_price" label={`Nuevo precio de venta por ${receivingBase}`} defaultValue={(receiving?.price || 0) / 100} />
            <Field name="supplier" label="Proveedor (opcional)" />
            <Field name="reference" label="Factura de compra / remision (opcional)" />
          </div>
          <p className="print-note">El inventario y el costo promedio se actualizan al guardar. El nuevo precio se refleja en el punto de venta.</p>
        </>
      );
      break;
    case "initial_stock":
      title = "Cargar existencia inicial";
      submit = "Agregar al inventario";
      body = (
        <>
          <Notice info>
            Para mercancía que ya tenías y cuyo lote no conoces. El sistema la
            agrupará como lote INICIAL y quedará disponible para vender de inmediato.
          </Notice>
          <Select
            name="product_id"
            label="Producto"
            value={selectedProduct}
            onChange={(e) => setSelectedProduct(e.target.value)}
          >
            {state.products.filter((p)=>p.track_inventory !== 0).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · existencia actual: {stockLabel(p.available, p.unit)}
              </option>
            ))}
          </Select>
          <div className="form-grid">
            <Field
              name="qty"
              label={`Cantidad inicial en ${receiving?.unit || "unidades"}`}
              type="number"
              min={receiving?.unit === "m" ? 0.001 : 1}
              step={receiving?.unit === "m" ? 0.001 : 1}
              required
            />
            <MoneyField
              name="cost"
              label={`Costo aproximado por ${base(receiving?.unit, receiving?.price_basis)}`}
              defaultValue="0"
            />
          </div>
          <Field name="note" label="Observación opcional" placeholder="Ejemplo: mercancía existente al iniciar el sistema" />
        </>
      );
      break;
    case "waste":
      title = "Merma o ajuste de salida";
      body = (
        <>
          <p>
            {lot.name} · lote {lot.code} · {stockLabel(lot.qty, lot.unit)}
          </p>
          <Field
            name="qty"
            label={`Cantidad en ${lot.unit}`}
            type="number"
            min={lot.unit === "m" ? 0.001 : 1}
            step={lot.unit === "m" ? 0.001 : 1}
            required
          />
          <Field
            name="reason"
            label="Motivo (vencido, avería, diferencia de conteo…)"
            required
          />
        </>
      );
      break;
    case "void_purchase": {
      const purchase = (safeHistory.purchases || []).find((p) => p.id === id);
      title = `Anular compra COMP-${String(purchase?.number || 0).padStart(6, "0")}`;
      submit = "Confirmar anulación";
      body = <><Notice>Solo se anulará si toda la mercancía pendiente de esa compra continúa disponible.</Notice><Field name="reason" label="Motivo de la anulación" required /></>;
      break;
    }
    case "purchase_return": {
      const line = (safeHistory.purchase_lines || []).find((l) => l.id === id);
      title = "Devolución de compra";
      submit = "Registrar devolución";
      body = <><p>{line?.name} · COMP-{String(line?.purchase_number || 0).padStart(6, "0")}</p><Field name="qty" label={`Cantidad en ${line?.unit || "unidades"}`} type="number" min="1" max={(line?.qty || 0)-(line?.returned_qty || 0)} required /><Field name="reason" label="Motivo" required /><Field name="note" label="Observaciones" /></>;
      break;
    }
    case "manual_purchase_return":
      title = "Devolución manual a proveedor";
      submit = "Registrar devolución";
      body = <><Select name="lot_id" label="Producto / lote">{state.lots.map((l)=><option key={l.id} value={l.id}>{l.name} · {l.code} · {stockLabel(l.qty,l.unit)}</option>)}</Select><Field name="supplier" label="Proveedor" /><Field name="qty" label="Cantidad" type="number" min="1" required /><MoneyField name="cost" label="Costo de referencia" defaultValue="0" /><Field name="reason" label="Motivo" required /><Field name="note" label="Observaciones" /></>;
      break;
    case "sale_return": {
      title = business === 2 ? "Nota de devolución" : "Devolución de cliente";
      submit = business === 2 ? "Guardar nota de devolución" : "Registrar devolución";
      if (business === 2) {
        body = returnLines.length ? <>
          <Notice>Factura {saleNumber(config.sale || { number: 0 }, business)}. Marca los artículos e indica la cantidad. La parte pendiente de despacho libera su reserva sin aumentar la existencia; solo lo ya entregado regresa a sus lotes.</Notice>
          <div className="return-note-lines">
            <div className="return-note-head"><span>Devolver</span><span>Producto</span><span>Cantidad</span><span>Valor</span></div>
            {returnLines.map((line) => {
              const available = Number(line.qty || 0) - Number(line.returned_qty || 0);
              const checked = Object.prototype.hasOwnProperty.call(returnSelection, line.id);
              const displayedAvailable = qty(available, line.unit);
              const step = ["m", "litro", "libra"].includes(line.unit) ? "0.001" : "1";
              return <div className="return-note-row" key={line.id}>
                <label className="check return-check"><input type="checkbox" checked={checked} onChange={(event) => setReturnSelection((current) => {
                  const next = { ...current };
                  if (event.target.checked) next[line.id] = displayedAvailable;
                  else delete next[line.id];
                  return next;
                })} /><span className="sr-only">Devolver {line.name}</span></label>
                <div><strong>{line.name}</strong><small>{line.track_inventory !== 0 ? Number(line.pending_delivery || 0) > 0 ? `${qty(line.pending_delivery,line.unit)} ${line.unit} pendientes liberan reserva` : "Reingresa al inventario" : "No maneja inventario"} · máximo {displayedAvailable} {line.unit}</small></div>
                <input aria-label={`Cantidad a devolver de ${line.name}`} name={`return_qty_${line.id}`} type="number" min={step} step={step} max={displayedAvailable} disabled={!checked} value={checked ? returnSelection[line.id] : ""} onChange={(event) => setReturnSelection((current) => ({ ...current, [line.id]: event.target.value }))} required={checked} />
                <strong className="return-note-value">{cop(returnAmount(line, returnSelection[line.id]))}</strong>
              </div>;
            })}
          </div>
          <div className="return-note-total"><span>Total a devolver</span><strong>{cop(returnNoteTotal)}</strong></div>
          <Select name="method" label="Medio utilizado para devolver el dinero">{methods.map((m)=><option key={m}>{m}</option>)}</Select>
          <p className="print-note">Este valor se registrará como salida del medio elegido y se descontará de las ventas de la caja actual.</p>
          <Field name="reason" label="Razón de la devolución" required />
          <Field name="note" label="Estado de los productos / observaciones" />
        </> : <Notice>Esta factura ya no tiene productos disponibles para devolver.</Notice>;
      } else {
        body = returnLines.length ? <><Notice>Factura {saleNumber(config.sale || { number: 0 }, business)}. Selecciona el producto y la cantidad que regresó el cliente.</Notice><Select name="sale_line_id" label="Producto de la factura" value={selectedSaleLine} onChange={(e)=>setSelectedSaleLine(e.target.value)}>{returnLines.map((l)=>{const available=l.qty-(l.returned_qty||0);return <option key={l.id} value={l.id}>{l.name} · disponible para devolver: {qty(available,l.unit)} {l.unit}</option>;})}</Select><Field key={selectedSaleLine} name="qty" label={`Cantidad a devolver${returnLine ? ` (máximo ${qty(returnLine.qty-(returnLine.returned_qty||0),returnLine.unit)} ${returnLine.unit})` : ""}`} type="number" min={returnLine?.unit === "m" ? "0.001" : "1"} step={returnLine?.unit === "m" ? "0.001" : "1"} max={returnLine ? qty(returnLine.qty-(returnLine.returned_qty||0),returnLine.unit) : undefined} required /><Select name="method" label="Método de devolución">{methods.map((m)=><option key={m}>{m}</option>)}</Select><p className="print-note">Si usas datáfono, confirma la devolución en el proveedor. La devolución registra el valor comercial del producto. Las comisiones se concilian con la liquidación real.</p>{returnLine?.track_inventory!==0&&<label className="check"><input type="checkbox" name="restock" value="1" defaultChecked /> Reingresar producto al inventario</label>}<Field name="reason" label="Motivo" required /><Field name="note" label="Estado del producto / observaciones" /></> : <Notice>Esta factura ya no tiene productos disponibles para devolver.</Notice>;
      }
      break;
    }
    case "customer":
      title = id ? "Editar cliente" : "Nuevo cliente";
      body = (
        <>
          <div className="form-grid">
            <Field
              name="name"
              label="Nombre completo / razón social"
              defaultValue={customer.name || ""}
              required
            />
            <Field
              name="document"
              label="Documento / NIT"
              defaultValue={customer.document || ""}
            />
            <Field
              name="phone"
              label="Teléfono"
              type="tel"
              defaultValue={customer.phone || ""}
            />
            <Field
              name="email"
              label="Correo electrónico"
              type="email"
              defaultValue={customer.email || ""}
            />
            {admin && (
              <MoneyField
                name="credit_limit"
                label="Cupo máximo para fiados (opcional)"
                defaultValue={customer.credit_limit ? customer.credit_limit / 100 : ""}
                required={false}
              />
            )}
          </div>
          <p className="print-note">
            Si deja el cupo vacío o en cero, el cliente no tendrá un límite definido.
            Solo el administrador puede modificarlo.
          </p>
        </>
      );
      break;
    case "delete_customer":
      title = "Eliminar cliente";
      submit = "Eliminar cliente";
      body = <Notice>Se retirará a <b>{customer.name}</b> del directorio y del punto de venta. Sus ventas y abonos históricos se conservarán. Esta acción solo se permite cuando no tiene saldo fiado ni depósitos pendientes.</Notice>;
      break;
    case "dairy_reservation":
      title = "Nueva reserva de leche o queso";
      submit = "Guardar reserva";
      body = <>
        <Notice info>La reserva no genera una venta hasta que se cobre desde el punto de venta.</Notice>
        <Select name="product_id" label="Tipo de reserva" required>{(state.dairy_products || []).map((item) => <option key={item.id} value={item.id}>{item.name} · por {item.unit}</option>)}</Select>
        <Field name="qty" label="Cantidad de unidades reservadas" type="number" min="1" step="1" defaultValue="1" required />
        <Field name="customer_name" label="Nombre (opcional)" />
        <Field name="phone" label="Teléfono (opcional)" type="tel" />
        <Field name="note" label="Observación (opcional)" />
      </>;
      break;
    case "dairy_reservation_reduce":
      title = "Reducir reserva";
      submit = "Actualizar cantidad";
      body = <>
        <Notice info>{config.reservation?.product_name} · cantidad actual: {config.reservation?.qty} unidad(es).</Notice>
        <Field name="qty" label="Nueva cantidad" type="number" min="1" max={Math.max(1, Number(config.reservation?.qty || 1) - 1)} step="1" required />
      </>;
      break;
    case "dairy_reservation_delete":
      title = "Eliminar reserva";
      submit = "Sí, eliminar reserva";
      body = <Notice>Se eliminará la reserva de {config.reservation?.qty} unidad(es) de {config.reservation?.product_name}. Esta acción no crea una venta.</Notice>;
      break;
    case "repay":
      title = "Registrar abono";
      submit = "Guardar abono";
      body = (
        <>
          <p>
            {sale.customer} · {saleNumber(sale, business)}
          </p>
          <div className="pay-total">{cop(sale.debt)}</div>
          <MoneyField
            name="amount"
            label="Valor del abono"
            defaultValue={sale.debt / 100}
          />
          <Select name="method" label="Medio de pago">
            {methods.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </Select>
          <Field name="reference" label="Referencia / comprobante" />
        </>
      );
      break;
    case "open_cash":
      title = "Abrir caja";
      submit = "Abrir caja e imprimir";
      body = (
        <>
          <MoneyField
            name="opening"
            label="Dinero base en efectivo"
            defaultValue="0"
          />
          <Field name="note" label="Detalle de apertura / denominaciones" />
        </>
      );
      break;
    case "unregistered_product":
      title = config.line ? "Editar producto no registrado · OTROS" : "Producto no registrado";
      submit = config.line ? "Guardar cambios" : "Agregar a la venta";
      {const line=config.line||{},isOther=String(selectedUnregisteredType).trim().toUpperCase()==="OTROS";body = <><Notice info>Este ítem no descontará inventario. Los productos OTROS permiten definir y editar su descripción y precio.</Notice><Select name="option_id" label="Tipo de producto" value={selectedUnregisteredOption} onChange={(event)=>setSelectedUnregisteredOption(event.target.value)}>{activeUnregisteredOptions.length?activeUnregisteredOptions.map((option)=><option key={option.id} value={option.id}>{option.name}</option>):fallbackUnregisteredTypes.map((type)=><option key={type} value={type}>{type}</option>)}</Select>{isOther&&<Field name="description" label="Descripción del producto" defaultValue={line.customDescription||line.name||""} maxLength="200" required autoFocus/>}<Field name="qty" label="Cantidad" type="number" min="1" step="1" defaultValue={line.qty||1} required/><MoneyField name="price" label="Precio a facturar por unidad" defaultValue={Number(line.price||0)/100}/><Field name="note" label="Nota / detalle (opcional)" defaultValue={line.note||""} maxLength="500" placeholder="Ejemplo: color, presentación o referencia indicada por el cliente"/></>;}
      break;
    case "unregistered_option":
      title = id ? "Editar opción de producto no registrado" : "Nueva opción de producto no registrado";
      body = <><Field name="name" label="Nombre de la opción" defaultValue={unregisteredOption.name || ""} required />{id&&<label className="check"><input type="checkbox" name="active" value="1" defaultChecked={!!unregisteredOption.active}/> Opción activa y visible al vender</label>}</>;
      break;
    case "third_party_payment": {
      const pending = state.third_party_pending || [];
      const selected = pending.find(item=>Number(item.sale_id)===Number(id)) || pending[0] || {};
      title = "Entregar dinero a tercero";
      submit = "Registrar entrega";
      body = <>
        <Notice info>Este movimiento reduce el medio de pago seleccionado y el saldo por entregar. No se registra como gasto operativo ni afecta la utilidad.</Notice>
        <Select name="sale_id" label="Factura relacionada" defaultValue={selected.sale_id || ""} required>{pending.map(item=><option key={item.sale_id} value={item.sale_id}>#{String(item.number).padStart(6,"0")} · {item.customer} · pendiente {cop(item.pending)}</option>)}</Select>
        <Field name="beneficiary" label="Proveedor o beneficiario" required autoFocus />
        <MoneyField name="amount" label="Valor entregado" defaultValue={Number(selected.pending || 0)/100} />
        <Select name="method" label="Medio de pago">{methods.map(method=><option key={method}>{method}</option>)}</Select>
        <Field name="note" label="Observaciones / soporte" />
      </>;
      break;
    }
    case "cash_move":
      title = "Entrada o retiro de efectivo";
      body = (
        <>
          <Select name="direction" label="Tipo de movimiento">
            <option value="in">Entrada de efectivo</option>
            <option value="out">Retiro / gasto en efectivo</option>
          </Select>
          <MoneyField name="amount" label="Valor" defaultValue="0" />
          <Field name="reason" label="Motivo / soporte" required />
        </>
      );
      break;
    case "cash_nequi_review":
      title = "Revisar efectivo y pagos por Nequi";
      submit = cashDecision === "adjust" ? "Registrar salida" : "Confirmar revisión";
      body = (
        <>
          <Notice info>
            Pagos recibidos por Nequi en esta caja: <b>{cop(state.cash?.nequi_total || 0)}</b>.
            Una salida solo debe registrarse si realmente retiraste efectivo, por ejemplo para pagar a un proveedor.
          </Notice>
          <Select name="decision" label="¿Qué deseas hacer?" value={cashDecision} onChange={(event) => setCashDecision(event.target.value)} required>
            <option value="">Selecciona una opción</option>
            <option value="adjust">Registrar una salida real de efectivo</option>
            <option value="continue">Continuar sin salida de efectivo</option>
          </Select>
          {cashDecision === "adjust" && <>
            <MoneyField name="amount" label="Efectivo retirado" defaultValue="0" />
            <Field name="reason" label="Motivo real / proveedor / soporte" placeholder="Ejemplo: pago en efectivo al proveedor de quesos" required />
            <label className="check"><input type="checkbox" required /> Confirmo que este dinero salió físicamente de la caja</label>
          </>}
        </>
      );
      break;
    case "close_cash":
      title = "Arqueo y cierre de caja";
      submit = "Confirmar cierre";
      body = (
        <>
          <Notice info>
            Efectivo esperado sin base: <b>{cop(state.cash?.expected_without_opening || 0)}</b>.<br />
            Base de apertura: <b>{cop(state.cash?.opening || 0)}</b>.<br />
            Total a contar en caja: <b>{cop(state.cash?.expected_total ?? state.cash?.expected)}</b>.
            Cuenta billetes y monedas; Nequi, datáfono y fiados no se suman al efectivo.
          </Notice>
          <CardCashTotals business={business} cashId={state.cash?.id} countEntry />
          <MoneyField
            name="counted"
            label="Efectivo contado físicamente"
            defaultValue="0"
          />
          <Select name="difference_reason" label="Motivo si existe diferencia">
            <option value="">Sin diferencia</option>
            <option>Error de conteo</option>
            <option>Gasto no registrado</option>
            <option>Ingreso no registrado</option>
            <option>Dinero entregado o retirado</option>
            <option>Otro</option>
          </Select>
          <Field name="difference_note" label="Descripción de la diferencia" />
          <Field
            name="note"
            label="Observaciones / explicación de diferencia"
          />
        </>
      );
      break;
    case "customer_payment":
      title = "Pagar saldo del cliente";
      submit = "Registrar pago";
      {
        const invoices = (safeHistory.debts || []).filter(
          (debt) => Number(debt.customer_id) === Number(config.id),
        );
        body = (
          <>
            <Notice info>
              Saldo pendiente actual: <b>{cop(customer.balance || 0)}</b>. Al pagar
              todo, el servidor vuelve a calcular las facturas pendientes y deja la
              cuenta en cero.
            </Notice>
            <input type="hidden" name="customer_id" value={config.id} />
            <Select
              name="payment_scope"
              label="Tipo de pago"
              value={customerPaymentScope}
              onChange={(event) => setCustomerPaymentScope(event.target.value)}
            >
              <option value="all">Pagar todo el saldo</option>
              <option value="partial">Realizar un abono parcial</option>
            </Select>
            {customerPaymentScope === "partial" && (
              <>
                <MoneyField
                  name="amount"
                  label="Valor total recibido"
                  defaultValue=""
                  max={(customer.balance || 0) / 100}
                />
                <div className="invoice-allocation-list">
                  <b>Aplicar a facturas específicas (opcional)</b>
                  <p className="muted">
                    Si no distribuye valores, el abono se aplica primero a las
                    facturas más antiguas.
                  </p>
                  {invoices.map((invoice) => (
                    <MoneyField
                      key={invoice.id}
                      name={`invoice_${invoice.id}`}
                      label={`${saleNumber(invoice, business)} · saldo ${cop(invoice.debt)}`}
                      defaultValue=""
                      max={invoice.debt / 100}
                      required={false}
                    />
                  ))}
                </div>
              </>
            )}
            <Select name="method" label="Medio de pago">
              {methods.map((method) => (
                <option key={method}>{method}</option>
              ))}
            </Select>
            <Field name="reference" label="Referencia u observación" />
          </>
        );
      }
      break;
    case "correct_collection_method":
      title = "Corregir medio de pago";
      submit = "Guardar corrección";
      body = <>
        <Notice info>Cliente: <b>{collection.customer}</b><br/>Abono RC-{String(collection.id||0).padStart(6,"0")} · {cop(collection.amount||0)}<br/>Fecha original: {collection.created||"—"}<br/>Medio original: <b>{collection.method||"—"}</b>. La deuda y el valor del abono no cambiarán.</Notice>
        <Select name="new_method" label="Nuevo medio de pago" required defaultValue=""> <option value="">Selecciona</option>{methods.filter(method=>method!==collection.method).map(method=><option key={method}>{method}</option>)}</Select>
        <Field name="reason" label="Motivo de la corrección" required maxLength="1000" />
      </>;
      break;
    case "deposit_create":
      title = "Registrar depósito de cliente";
      submit = "Guardar depósito";
      body = <>
        <Notice info>El depósito entra a caja por el medio seleccionado, pero no genera venta, ingreso ni movimiento de inventario.</Notice>
        <Select name="customer_id" label="Cliente" required defaultValue=""><option value="">Selecciona un cliente</option>{customers.map(item=><option key={item.id} value={item.id}>{item.name} · {item.document||"Sin documento"}</option>)}</Select>
        <MoneyField name="amount" label="Valor recibido" defaultValue="0" />
        <Select name="method" label="Medio de pago">{methods.map(method=><option key={method}>{method}</option>)}</Select>
        <Field name="product_note" label="Producto relacionado (opcional)" maxLength="500" />
        <Field name="description" label="Descripción / compromiso" required maxLength="1000" />
      </>;
      break;
    case "deposit_return":
      title = "Devolver depósito";
      submit = "Confirmar devolución";
      body = <>
        <Notice>Depósito DEP-{String(deposit.number||0).padStart(6,"0")} · {deposit.customer}<br/>Saldo disponible: <b>{cop(deposit.balance||0)}</b>. Esta operación no puede superar el saldo.</Notice>
        <MoneyField name="amount" label="Valor a devolver" defaultValue={(deposit.balance||0)/100} max={(deposit.balance||0)/100}/>
        <Select name="method" label="Medio de devolución">{methods.map(method=><option key={method}>{method}</option>)}</Select>
        <Field name="reason" label="Motivo de la devolución" required maxLength="1000" />
      </>;
      break;
    case "quote":
      title = id ? `Editar cotización COT-${String(id).padStart(6, "0")}` : "Guardar cotización";
      submit = id ? "Guardar cambios" : "Guardar cotización";
      body = (
        <>
          <p>
            Total actual: <b>{cop(config.total)}</b>
          </p>
          <Field
            name="valid_until"
            label="Válida hasta"
            type="date"
            defaultValue={config.quote?.valid_until || localDate(15)}
            required
          />
          <Field name="note" label="Condiciones / observaciones" defaultValue={config.quote?.note || ""} />
        </>
      );
      break;
    case "settings":
      title = "Datos del negocio";
      body = (
        <>
          <Field
            name="name"
            label="Nombre comercial"
            defaultValue={b.name}
            required
          />
          <Field name="nit" label="NIT / identificación" defaultValue={b.nit} />
          <Field name="address" label="Dirección" defaultValue={b.address} />
          <Field name="phone" label="Teléfono" defaultValue={b.phone} />
          <Field
            name="email"
            label="Correo del negocio"
            type="email"
            defaultValue={b.email || ""}
          />
          <Select
            name="receipt_width"
            label="Ancho de papel POS"
            defaultValue={b.receipt_width}
          >
            <option value="80">80 mm</option>
            <option value="58">58 mm</option>
          </Select>
        </>
      );
      break;
    case "user":
      title = id ? "Editar usuario y permisos" : "Crear usuario";
      body = (
        <>
          <Field name="name" label="Nombre" defaultValue={editedUser.name||""} required />
          <Field name="username" label="Usuario" defaultValue={editedUser.username||""} required autoComplete="off" />
          <Field name="password" label={id?"Nuevo PIN (opcional)":"PIN de acceso (4 números)"} type="password" required={!id} inputMode="numeric" pattern="[0-9]{4}" minLength="4" maxLength="4" autoComplete="new-password" />
          <Select name="role" label="Rol" defaultValue={editedUser.role||"cashier"}><option value="cashier">Cajero</option><option value="admin">Administrador</option></Select>
          <Select name="access" label="Negocios autorizados" defaultValue={editedUser.businesses?(JSON.parse(editedUser.businesses).length===2?"both":String(JSON.parse(editedUser.businesses)[0])):"both"}><option value="both">Ambos negocios</option><option value="1">Solo mini market</option><option value="2">Solo ferreter?a</option></Select>
          <h3>Permisos de Contabilidad por negocio</h3>
          {[1,2].map((businessId)=><fieldset className="finance-permissions" key={businessId}><legend>{businessId===1?"Mini market":"Ferretería"}</legend>{[["view","Ver"],["create","Crear"],["edit","Editar"],["void","Anular"],["authorize","Aprobar pagos y retiros"],["export","Exportar informaci?n"]].map(([key,label])=><label className="check" key={key}><input type="checkbox" name={`finance_${businessId}_${key}`} defaultChecked={Boolean((safeHistory.finance_permissions||[]).find(x=>x.user_id===id&&x.business_id===businessId)?.[`can_${key}`])}/>{label}</label>)}</fieldset>)}
          <h3>Permisos de Lácteos caseros</h3>
          <fieldset className="finance-permissions"><legend>Recaudo de terceros</legend>{[["view","Consultar módulo"],["price","Modificar precios"],["void","Anular o devolver"],["close","Realizar cuadre diario"],["reopen","Reabrir días cerrados"]].map(([key,label])=><label className="check" key={key}><input type="checkbox" name={`dairy_${key}`} defaultChecked={Boolean((safeHistory.dairy_permissions||[]).find(x=>x.user_id===id)?.[`can_${key}`])}/>{label}</label>)}</fieldset>
          {id&&<label className="check"><input type="checkbox" name="active" defaultChecked={Boolean(editedUser.active)}/>Usuario activo</label>}
        </>
      );
      break;
    case "change_password":
      title = "Cambiar PIN";
      body = (
        <>
          <Field
            name="current"
            label="PIN actual"
            type="password"
            inputMode="numeric"
            pattern="[0-9]{4}"
            minLength="4"
            maxLength="4"
            autoComplete="current-password"
            required
          />
          <Field
            name="password"
            label="Nuevo PIN"
            type="password"
            inputMode="numeric"
            pattern="[0-9]{4}"
            minLength="4"
            maxLength="4"
            autoComplete="new-password"
            required
          />
        </>
      );
      break;
    case "email": {
      title = "Enviar recibo por correo";
      submit = "Agregar a la cola";
      const sale = (safeHistory.sales || []).find((s) => s.id === id),
        client = state.customers.find((c) => c.id === sale?.customer_id);
      body = (
        <>
          <Field
            name="recipient"
            label="Correo del destinatario"
            type="email"
            defaultValue={client?.email || ""}
            required
          />
          <p className="print-note">
            Se agregará a la cola de envíos. Pulsa Enviar pendientes cuando haya
            conexión y el correo esté configurado.
          </p>
        </>
      );
      break;
    }
    case "quote_email": {
      title = "Enviar cotización por correo";
      submit = "Agregar a la cola";
      const quote = (safeHistory.quotes || []).find((q) => q.id === id);
      body = (
        <>
          <Field
            name="recipient"
            label="Correo del cliente"
            type="email"
            defaultValue={quote?.customer_email || ""}
            required
          />
          <p className="print-note">
            Se generará y adjuntará la cotización profesional en PDF.
          </p>
        </>
      );
      break;
    }
    case "delete_quote": {
      const quote = (safeHistory.quotes || []).find((q) => q.id === id);
      title = `Eliminar cotización COT-${String(id).padStart(6, "0")}`;
      submit = "Eliminar definitivamente";
      body = (
        <>
          <Notice>
            Se eliminará esta cotización{quote?.customer ? ` de ${quote.customer}` : ""}.
            Esta acción no se puede deshacer y solo está disponible mientras no
            se haya convertido en venta.
          </Notice>
          <Field
            name="reason"
            label="Motivo de eliminación"
            placeholder="Ejemplo: el cliente no realizó la compra"
            required
            autoFocus
          />
        </>
      );
      break;
    }
    case "test_email":
      title = "Probar correo saliente";
      submit = "Enviar prueba";
      body = (
        <Field name="recipient" label="Enviar prueba a" type="email" required />
      );
      break;
    case "void_sale":
      title = "Anular venta y devolver existencias";
      submit = "Confirmar anulación";
      body = (
        <>
          <Notice>
            Se devolverán las cantidades entregadas a sus lotes originales y se
            registrarán los reversos. Realiza también la devolución del dinero.
            Solo aplica a ventas sin abonos de la caja abierta. Si hubo cobro por datáfono, verifica su reversión con el proveedor y concilia el valor real en Reportes.
          </Notice>
          {business === 2 && <label className="check"><input name="materials_returned" type="checkbox" />
            Confirmo que recibí de vuelta todo el material ya entregado de esta cotización facturada</label>}
          <Field name="reason" label="Motivo de la anulación" required />
        </>
      );
      break;
    case "clear_cart":
      title = "Vaciar venta actual";
      submit = "Vaciar";
      body = (
        <p>
          Se quitarán los productos de esta venta sin registrar movimientos.
        </p>
      );
      break;
    default:
      return null;
  }
  return (
    <Modal title={title} onClose={onClose} onSubmit={onSubmit} submit={submit}>
      {body}
    </Modal>
  );
}
