import React, { useMemo, useRef, useState } from "react";
import { Modal, Field, Notice, Button } from "./UI.jsx";
import { cop, methods, localDate, qty, unregisteredLinePayload } from "../lib/format.js";
import { filterCustomers } from "../lib/customers.js";
import { initialPayments, updatePayment, paymentState } from "../lib/payments.js";

const saleMethods=[...methods,"Saldo a favor"];
const icons = ["$", "N", "D", "B", "▣", "A"];

export default function Checkout({ total, business, cart, customers, customerDeposits = [], customerId, requestId, quoteId, onClose, onSave }) {
  const [values, setValues] = useState(() => initialPayments(total,saleMethods));
  const [credit, setCredit] = useState(false);
  const [client, setClient] = useState(customerId || "");
  const [customerSearch, setCustomerSearch] = useState("");
  const [activeMethod, setActiveMethod] = useState("Efectivo");
  const printButton = useRef(null);
  const payment = paymentState(total, values,saleMethods);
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
    if (method !== "Efectivo" && !values[method]) setPayment(method, String(Math.min(total,method==="Saldo a favor"?availableDeposit:total) / 100));
  }
  async function submit(data) {
    if (payment.excessElectronic) throw Error("Los medios electrónicos superan el total. Corrige sus valores antes de cobrar.");
    if (payment.remaining && !credit) throw Error(`Efectivo insuficiente. Faltan ${cop(payment.remaining)} para completar la venta.`);
    if (credit && !client) throw Error("Busca y selecciona el cliente responsable del fiado.");
    if (Number(values["Saldo a favor"]||0)>0&&!client) throw Error("Selecciona el cliente dueño del saldo a favor.");
    if (Math.round(Number(values["Saldo a favor"]||0)*100)>availableDeposit) throw Error("El valor supera el saldo a favor disponible del cliente.");
    await onSave({
      lines: cart.filter((line) => !line.unregistered&&!line.dairy).map((line) => ({ product_id: line.id, qty: qty(line.qty, line.unit), ...(business===2?{price:line.price/100}:{}) })),
      dairy_lines: cart.filter((line) => line.dairy).map((line) => ({ product_id: line.dairy_product_id, qty: qty(line.qty, line.unit), reservation_id: line.reservation_id || null })),
      unregistered_lines: cart.filter((line) => line.unregistered).map(unregisteredLinePayload),
      payments: saleMethods.map((method) => ({ method, amount: values[method] || 0 })),
      customer_id: Number(client) || null,
      allow_credit: credit,
      due: data.due,
      request_id: requestId,
      quote_id: quoteId,
      cash_received: payment.cash,
      change_given: payment.change,
      _print_receipt: data.print_receipt !== "0",
    });
  }

  return (
    <Modal title="Cobrar venta" className="checkout-dialog" onClose={onClose} onSubmit={submit} wide actions={<div className="dialog-actions"><Button type="button" onClick={onClose}>Cancelar</Button><Button type="submit" name="print_receipt" value="0">Confirmar sin imprimir</Button><Button ref={printButton} primary type="submit" name="print_receipt" value="1">Confirmar e imprimir</Button></div>}>
      <div className="checkout-total"><span>Total de la venta</span><strong>{cop(total)}</strong></div>
      <p className="payment-help">Todo inicia en efectivo. Al escribir en otro medio, el efectivo se ajusta solo.</p>
      <div className="payment-list">
        {saleMethods.map((method, index) => (
          <div className={`payment-method method-${index} ${activeMethod === method ? "active" : ""}`} key={method} onClick={() => activate(method)}>
            <span className="payment-icon" aria-hidden="true">{icons[index]}</span>
            <label htmlFor={`payment-${index}`}>{index === 0 ? "Efectivo recibido" : method}{index === 0 && <small>Saldo automático</small>}{method==="Saldo a favor"&&<small>Disponible: {cop(availableDeposit)}</small>}</label>
            <div className="payment-value"><span>$</span><input id={`payment-${index}`} aria-label={`Valor en ${method}`} inputMode="numeric" enterKeyHint="done" autoFocus={index === 0} type="number" min="0" step="1" placeholder="0" value={values[method]} onFocus={(event) => { activate(method); event.target.select(); }} onClick={(event) => { event.stopPropagation(); activate(method); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.form?.requestSubmit(printButton.current); } }} onChange={(event) => setPayment(method, event.target.value)} /></div>
          </div>
        ))}
      </div>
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


