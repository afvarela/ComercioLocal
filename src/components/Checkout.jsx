import { CardFeePreview } from "./CardFees.jsx";
import { cardFee } from "../../cloudflare/card-fees.mjs";
import { QuoteDeliveryFields } from "./HardwareDeliveries.jsx";
import React, { useMemo, useRef, useState } from "react";
import { Modal, Field, Notice, Button } from "./UI.jsx";
import { cop, methods, localDate, qty, unregisteredLinePayload } from "../lib/format.js";
import { filterCustomers } from "../lib/customers.js";
import { cents, initialPayments, selectSaleMethod, updatePayment, paymentState } from "../lib/payments.js";

const saleMethods=[...methods,"Saldo a favor"];
const icons = ["$", "N", "D", "B", "▣", "A"];

export default function Checkout({ total, business, cart, customers, customerDeposits = [], customerId, requestId, quoteId, quote, cardSettings, onClose, onSave }) {
  const [deliveryMode,setDeliveryMode] = useState("complete");
  const [deliveries,setDeliveries] = useState({});
  const completeUnavailable = deliveryMode === "complete" && quote?.lines.some(line => line.product_id && line.track_inventory !== 0 && line.qty > line.stock);
  const [values, setValues] = useState(() => initialPayments(total,saleMethods));
  const [credit, setCredit] = useState(false);
  const [client, setClient] = useState(customerId || "");
  const [customerSearch, setCustomerSearch] = useState("");
  const [activeMethod, setActiveMethod] = useState("Efectivo");
  const printButton = useRef(null);
  const payment = paymentState(total, values,saleMethods);
  const saleLines=quote?.lines?.length?quote.lines:cart;
  const thirdPartyTotal=saleLines.filter(line=>line.third_party).reduce((sum,line)=>sum+Math.round(Number(line.total??(Number(line.qty)*Number(line.price)/(line.unit==="g"?Number(line.price_basis||1000):line.unit==="m"?1000:1)))),0);
  const reservedUse=business===2?saleLines.filter(line=>!line.unregistered&&!line.dairy&&line.track_inventory!==0&&Number(line.qty)>Number(line.available||0)).map(line=>({...line,reservedQty:Number(line.qty)-Number(line.available||0)})):[];
  const ownTotal=total-thirdPartyTotal;
  let fee, suggestedFee, feeError;
  try {
    const principal=cents(values.Datáfono);
    fee=cardFee(principal,cardSettings);
    if(principal&&cardSettings&&(!fee||!cardSettings.pass_through)) suggestedFee=cardFee(principal,cardSettings,true);
  }
  catch(e){ feeError=e.message; }
  const displayedCardFee=suggestedFee||fee;
  const availableDeposit=customerDeposits.filter(item=>Number(item.customer_id)===Number(client)&&Number(item.balance)>0).reduce((sum,item)=>sum+Number(item.balance),0);
  const matchingCustomers = useMemo(() => {
    return filterCustomers(customers, customerSearch, 8);
  }, [customers, customerSearch]);

  function setPayment(method, value) {
    if(method==="Saldo a favor"&&Number(value||0)*100>availableDeposit)return;
    setValues((current) => updatePayment(total, current, method, value,saleMethods));
  }
  function activate(method) {
    setActiveMethod(method);
    setValues(selectSaleMethod(total,method,saleMethods,availableDeposit));
  }
  async function submit(data) {
    if (feeError) throw Error(feeError);
    if (completeUnavailable) throw Error("Selecciona entrega parcial o totalmente pendiente.");
    if (quote && deliveryMode === "partial") {
      const lines = quote.lines.filter(line => line.product_id);
      if (!lines.some(line => Number(deliveries[line.product_id]) > 0) ||
          !lines.some(line => Number(deliveries[line.product_id] || 0) < qty(line.qty,line.unit)))
        throw Error("Indica cantidades entregadas y deja materiales pendientes para una entrega parcial.");
    }
    if (payment.excessElectronic) throw Error("Los medios electrónicos superan el total. Corrige sus valores antes de cobrar.");
    if (payment.remaining && !credit) throw Error(`Efectivo insuficiente. Faltan ${cop(payment.remaining)} para completar la venta.`);
    if (credit && payment.paid < thirdPartyTotal) throw Error(`Los servicios de terceros deben pagarse completos. Debes recibir al menos ${cop(thirdPartyTotal)}.`);
    if (credit && !client) throw Error("Busca y selecciona el cliente responsable del fiado.");
    if (Number(values["Saldo a favor"]||0)>0&&!client) throw Error("Selecciona el cliente dueño del saldo a favor.");
    if (Math.round(Number(values["Saldo a favor"]||0)*100)>availableDeposit) throw Error("El valor supera el saldo a favor disponible del cliente.");
    await onSave({
      lines: cart.filter((line) => !line.unregistered&&!line.dairy).map((line) => ({ product_id: line.id, qty: qty(line.qty, line.unit), third_party_name: line.third_party_name || "", ...((line.fixed_price===0||(line.fixed_price==null&&Number(line.price||0)<=0)||line.manualPrice)?{price:line.price/100}:{}) })),
      dairy_lines: cart.filter((line) => line.dairy).map((line) => ({ product_id: line.dairy_product_id, qty: qty(line.qty, line.unit), reservation_id: line.reservation_id || null })),
      unregistered_lines: cart.filter((line) => line.unregistered).map(unregisteredLinePayload),
      payments: saleMethods.map((method) => ({ method, amount: values[method] || 0 })),
      customer_id: Number(client) || null,
      allow_credit: credit,
      due: data.due,
      request_id: requestId,
      quote_id: quoteId,
      ...(fee ? {card_fee:{setting_id:cardSettings.id,settings:cardSettings,...fee}} : {}),
      ...(quote ? {
        delivery_mode: deliveryMode, quote_snapshot: quote.snapshot,
        deliveries: deliveryMode === "partial" ? Object.fromEntries(Object.entries(deliveries).map(([id,value]) => [id, Number(value || 0)])) : {},
      } : {}),
      cash_received: payment.cash,
      change_given: payment.change,
      reservation_override_reason: reservedUse.length ? data.reservation_override_reason : "",
      _print_receipt: data.print_receipt !== "0",
    });
  }

  return (
    <Modal title={quote ? "Facturar cotización" : "Cobrar venta"} className="checkout-dialog" onClose={onClose} onSubmit={submit} wide actions={<div className="dialog-actions"><Button type="button" onClick={onClose}>Cancelar</Button><Button type="submit" name="print_receipt" value="0" disabled={completeUnavailable}>Confirmar sin imprimir</Button><Button ref={printButton} primary type="submit" name="print_receipt" value="1" disabled={completeUnavailable}>Confirmar e imprimir</Button></div>}>
      {quote && <Notice info>Esta factura se generará desde la cotización <b>COT-{String(quoteId).padStart(6,"0")}</b>. La relación quedará visible en Ventas y Cotizaciones.</Notice>}
      <div className="checkout-total"><span>Total de la venta</span><strong>{cop(total)}</strong></div>
      {!!thirdPartyTotal&&<div className="cash-summary"><span>Venta propia <b>{cop(ownTotal)}</b></span><span>Servicios de terceros <b>{cop(thirdPartyTotal)}</b></span></div>}
      {!!reservedUse.length&&<Notice><b>Advertencia: usarás inventario reservado para otros despachos.</b>{reservedUse.map(line=><div key={line.id}>{line.name}: {qty(line.reservedQty,line.unit)} {line.unit} de la reserva</div>)}<Field name="reservation_override_reason" label="Motivo obligatorio para utilizar la reserva" required placeholder="Explica por qué se autoriza esta venta" /></Notice>}
      {quote && <QuoteDeliveryFields quote={quote} mode={deliveryMode} setMode={setDeliveryMode}
        deliveries={deliveries} setDeliveries={setDeliveries} />}
      <p className="payment-help">Selecciona el nombre de un medio para usarlo solo. Para un pago mixto, escribe los importes de la venta en los campos.</p>
      <div className="payment-list">
        {saleMethods.map((method, index) => (
          <div className={`payment-method method-${index} ${activeMethod === method ? "active" : ""} ${method==="Datáfono"&&displayedCardFee?.surcharge?"card-charge-active":""}`} key={method} onClick={() => activate(method)}>
            <span className="payment-icon" aria-hidden="true">{icons[index]}</span>
            <label htmlFor={`payment-${index}`}>{index === 0 ? "Efectivo recibido" : method}{index === 0 && <small>Saldo automático</small>}{method==="Datáfono"&&displayedCardFee?.surcharge&&<small className="card-method-charge">Adicional {cop(displayedCardFee.surcharge)} · cobrar {cop(displayedCardFee.gross)}</small>}{method==="Saldo a favor"&&<small>Disponible: {cop(availableDeposit)}</small>}</label>
            <div className="payment-value"><span>$</span><input id={`payment-${index}`} aria-label={`Valor en ${method}`} inputMode="numeric" enterKeyHint="done" autoFocus={index === 0} type="number" min="0" step="1" placeholder="0" value={values[method]} onFocus={(event) => { setActiveMethod(method); event.target.select(); }} onClick={(event) => { event.stopPropagation(); setActiveMethod(method); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.form?.requestSubmit(printButton.current); } }} onChange={(event) => setPayment(method, event.target.value)} /></div>
          </div>
        ))}
      </div>
      {feeError && <Notice>{feeError}</Notice>}
      {!payment.excessElectronic && <CardFeePreview fee={fee} suggestedFee={suggestedFee} provider={cardSettings?.provider} total={total} paid={Math.min(total,payment.paid)} />}
      {payment.excessElectronic && <Notice>El pago electrónico supera la venta en {cop(payment.electronic - total)}. Corrige el valor.</Notice>}
      <div className={`pay-balance ${payment.remaining ? "pending" : ""}`}><span>{payment.change ? "Cambio a entregar" : payment.remaining ? "Saldo pendiente" : "Pago completo"}</span><b>{cop(payment.change || payment.remaining || payment.paid)}</b></div>
      {!!payment.cash && <div className="cash-summary"><span>Recibido en efectivo <b>{cop(payment.cash)}</b></span><span>Cambio <b>{cop(payment.change)}</b></span></div>}
      <div className="check"><input id="allow-credit" type="checkbox" checked={credit} onChange={(event) => { setCredit(event.target.checked); setValues(event.target.checked ? Object.fromEntries(saleMethods.map((method) => [method, 0])) : initialPayments(total,saleMethods)); }} /><label htmlFor="allow-credit" className="no-margin">Dejar saldo fiado al cliente</label></div>
      {credit && (
        <div className="credit-customer-search">
          <Field name="customer_search" label="Buscar cliente por nombre o cédula" value={customerSearch} onChange={(event) => setCustomerSearch(event.target.value)} autoComplete="off" placeholder="Escribe nombre o número de documento" />
          <div className="customer-results">
            {matchingCustomers.map((customer) => <button type="button" key={customer.id} className={Number(client) === customer.id ? "selected" : ""} onClick={() => setClient(String(customer.id))}><b>{customer.name}</b><small>CC {customer.document || "Sin documento"} · saldo {cop(customer.balance)}</small></button>)}
          </div>
          {client && <div className="selected-customer">Cliente seleccionado: <b>{customers.find((customer) => customer.id === Number(client))?.name}</b></div>}
          <Field name="due" label="Fecha acordada de pago" type="date" defaultValue={localDate(15)} required />
          <p className="print-note">Para fiar una parte, registra el valor recibido. El faltante quedará a cargo del cliente seleccionado.</p>
        </div>
      )}
      {!credit&&activeMethod==="Saldo a favor"&&<div className="credit-customer-search"><Field name="deposit_customer_search" label="Buscar dueño del saldo a favor" value={customerSearch} onChange={(event)=>setCustomerSearch(event.target.value)} placeholder="Nombre o documento"/><div className="customer-results">{matchingCustomers.map(customer=><button type="button" key={customer.id} className={Number(client)===customer.id?"selected":""} onClick={()=>setClient(String(customer.id))}><b>{customer.name}</b><small>Saldo a favor {cop(customerDeposits.filter(item=>Number(item.customer_id)===customer.id).reduce((sum,item)=>sum+Number(item.balance||0),0))}</small></button>)}</div></div>}
      <p className="print-note" style={{ marginTop: 17 }}>Si entregan más efectivo, escribe el dinero recibido y se calculará el cambio.</p>
    </Modal>
  );
}


