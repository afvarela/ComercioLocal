import React, { useEffect, useState } from "react";
import { cardFee, moneyFields, rateFields, validateCardSettings } from "../../cloudflare/card-fees.mjs";
import { api } from "../lib/api.js";
import { cop, dt } from "../lib/format.js";
import { Button, Field, Modal, Notice, Panel, Table } from "./UI.jsx";

const decimal = new Intl.NumberFormat("es-CO", { style:"currency", currency:"COP", minimumFractionDigits:2 });
const cents = value => decimal.format(value / 100);
const labels = {
  commission_bps:"Comisión porcentual (%)", fixed:"Comisión fija ($)", withholding_bps:"ReteRenta (%)",
  vat_bps:"IVA sobre la comisión (%)", other_bps:"Otros descuentos (%)", other_fixed:"Otros descuentos fijos ($)",
  enabled:"Activar cálculo de comisiones", pass_through:"Trasladar el cargo al cliente",
  cover_withholding:"Incluir ReteRenta en el cargo", cover_vat:"Incluir IVA en el cargo",
};
const flags = ["enabled","cover_withholding","cover_vat","pass_through"];
const costs = fee => [
  ["Comisión financiera",fee.percentage + fee.fixed],["ReteRenta",fee.withholding],
  ["IVA sobre comisión",fee.vat],["Otros descuentos",fee.other],
];

export function CardFeePreview({ fee, suggestedFee, provider, total, paid }) {
  const display=suggestedFee||fee;
  if (!display) return null;
  const applied=Boolean(fee?.surcharge);
  return <section className="card-fee-preview" aria-live="polite">
    {!!display.surcharge && <div className="card-fee-grid">
      <div><span>Valor original por datáfono</span><strong>{cop(display.principal)}</strong></div>
      <div className="card-fee-extra"><span>{applied?"Cobrar adicional al cliente":"Adicional calculado"}</span><strong>+{cop(display.surcharge)}</strong></div>
      <div className="card-fee-gross"><span>{applied?"Total definitivo por datáfono":"Total si se autoriza el traslado"}</span><strong>{cop(display.gross)}</strong></div>
      <div><span>Total de todos los medios</span><strong>{cop(paid + (applied?display.surcharge:0))}</strong></div>
    </div>}
    {suggestedFee&&<p className="card-fee-disabled"><b>El cargo todavía no se suma al cobro.</b> Activa y autoriza “Trasladar el cargo adicional al cliente” en Configuración si corresponde.</p>}
    <details><summary>{provider} · Neto estimado {cents((fee||display).net)}{!applied && " · Información interna"}</summary>
      <div className="card-fee-grid">
        <div><span>Porción de la venta por datáfono</span><strong>{cop((fee||display).principal)}</strong></div>
        {costs(fee||display).map(([label,value])=><div key={label}><span>{label}</span><strong>{cents(value)}</strong></div>)}
      </div>
    </details>
  </section>;
}

export function CardFeeSettings({ business, initial, onSaved }) {
  const [values,setValues] = useState(initial);
  const [history,setHistory] = useState(null);
  const [simulated,setSimulated] = useState("");
  const [authorized,setAuthorized] = useState(false);
  const [notice,setNotice] = useState("");
  const [saving,setSaving] = useState(false);
  useEffect(()=>{setValues(initial);setAuthorized(false);},[initial?.id]);
  if (!values) return null;
  const amount = Math.round(Number(simulated || 0)*100);
  let fee, simulationError;
  try { fee = cardFee(amount, values, true); } catch(e) { simulationError=e.message; }
  const update = (key,value) => setValues(v=>({...v,[key]:value}));
  async function save(event) {
    event.preventDefault();
    setSaving(true);
    try {
      await api(business,"/api/command",{action:"card_fee_settings",data:{...validateCardSettings(values),authorized}});
      setNotice("Configuración guardada.");
      setHistory(null);
      onSaved();
    } catch(e) { setNotice(e.message); }
    finally { setSaving(false); }
  }
  return <Panel padded>
    <h2>Comisiones por medios de pago</h2>
    <form onSubmit={save}>
      <fieldset disabled={saving}>
        <Field name="card_provider" label="Proveedor del datáfono" value={values.provider} required onChange={e=>update("provider",e.target.value)} />
        <div className="form-grid">
          {[...rateFields,...moneyFields].map(key=><Field key={key} name={key} label={labels[key]} type="number" min="0" step="0.01"
            value={values[key] / 100} onChange={e=>update(key,Math.round(Number(e.target.value)*100))} />)}
        </div>
        {flags.map(key=><label className="check" key={key}><input type="checkbox" checked={!!values[key]}
          onChange={e=>update(key,Number(e.target.checked))} />{labels[key]}</label>)}
        {!!values.pass_through && <label className="check"><input type="checkbox" required checked={authorized}
          onChange={e=>setAuthorized(e.target.checked)} />Confirmo que verifiqué las condiciones legales y contractuales para trasladar el cargo.</label>}
        <Button primary type="submit">{saving ? "Guardando…" : "Guardar comisiones"}</Button>
      </fieldset>
    </form>
    {notice && <p role="status">{notice}</p>}
    <div className="subsection">
      <h3>Simulador de cobro</h3>
      <Field name="card_simulation" label="Valor de la venta en pesos" type="number" min="0" step="0.01" value={simulated} onChange={e=>setSimulated(e.target.value)} />
      {simulationError && <Notice>{simulationError}</Notice>}
      <CardFeePreview fee={fee} provider={values.provider} total={amount} paid={amount} />
    </div>
    <Button type="button" onClick={async ()=>{
      try { setHistory(history ? null : await api(business,"/api/card-fees?settings=1")); }
      catch(e){ setNotice(e.message); }
    }}>{history ? "Ocultar historial" : "Ver historial de configuración"}</Button>
    {history && <Table headers={["Fecha","Usuario","Proveedor","Comisión","ReteRenta","IVA","Otros","Cálculo / Traslado"]} rows={history.map(h=>[
      dt(h.created),h.operator||"Inicial",h.provider,`${h.commission_bps/100}% + ${cents(h.fixed)}`,
      `${h.withholding_bps/100}% ${h.cover_withholding?"incluida":""}`,`${h.vat_bps/100}% ${h.cover_vat?"incluido":""}`,
      `${h.other_bps/100}% + ${cents(h.other_fixed)}`,[h.enabled,h.pass_through].map(x=>x?"Sí":"No").join(" / "),
    ])} />}
  </Panel>;
}

function CardTotals({ summary }) {
  if (!summary) return null;
  const totals = [
    ["Ventas originales por datáfono",summary.principal],["Cargos adicionales",summary.surcharge],
    ["Total bruto cobrado",summary.gross],["Comisiones financieras",summary.commission],
    ["ReteRenta",summary.withholding],["IVA sobre comisiones",summary.vat],["Otros descuentos",summary.other],
    ["Neto esperado de cobros con cálculo",summary.net],
    ...(summary.other_receipts ? [["Otros cobros por datáfono",summary.other_receipts]] : []),
    ...(summary.terminal_expected !== undefined ? [["Total esperado en el terminal",summary.terminal_expected]] : []),
    ...(summary.untracked ? [["Bruto sin estimación",summary.untracked]] : []),
    ...(summary.refunds ? [["Principal registrado como devuelto",summary.refunds]] : []),
    ...(summary.actual_net !== null ? [["Neto real conciliado",summary.actual_net],["Diferencia de cobros conciliados",summary.difference]] : []),
  ];
  return <div className="card-fee-grid">{totals.map(([label,value])=>{
    const tone=/Cargo|Comisi|Rete|IVA|descuento|devuelto/i.test(label)?"card-total-cost":/bruto|terminal|Neto esperado/i.test(label)?"card-total-highlight":"";
    return <div key={label} className={tone}><span>{label}</span><strong>{cents(value)}</strong></div>;
  })}</div>;
}

export function CardCashTotals({ business, cashId, countEntry = false }) {
  const [result,setResult] = useState(null), [error,setError] = useState(""), [counted,setCounted] = useState("");
  useEffect(()=>{
    let active=true;
    if (cashId) api(business,`/api/card-fees?cash=${encodeURIComponent(cashId)}`)
      .then(value=>active&&setResult(value)).catch(e=>active&&setError(e.message));
    return ()=>{active=false;};
  },[business,cashId]);
  if (!result && !error && !countEntry) return null;
  return <section className="card-fee-preview"><h3>Ventas por datáfono</h3>
    {error ? <p className="muted">{error}</p> : <CardTotals summary={result}/>}
    {countEntry && <>
      <h3>Arqueo de datáfono</h3>
      {result && <p>Bruto esperado en el terminal <b>{cents(result.terminal_expected)}</b></p>}
      <p className="print-note">Ingresa los cobros brutos del reporte del terminal antes de descontar comisiones y devoluciones.</p>
      <div className="form-grid">
        <Field name="card_counted" label="Bruto del reporte del terminal ($)" type="number" min="0" step="0.01"
          value={counted} onChange={e=>setCounted(e.target.value)} />
        <Field name="card_count_note" label="Observación del arqueo de datáfono" maxLength={500} />
      </div>
      {counted!=="" && result && <p aria-live="polite">Diferencia del datáfono <b>{cents(Math.round(Number(counted)*100)-result.terminal_expected)}</b></p>}
    </>}
  </section>;
}

export function CardFeeReport({ business, start, end }) {
  const [result,setResult] = useState(null), [error,setError] = useState(""), [editing,setEditing] = useState(null);
  const path=`/api/card-fees?start=${start}&end=${end}`;
  useEffect(()=>{
    let active=true;
    setError("");
    setResult(null);
    api(business,path).then(value=>active&&setResult(value)).catch(e=>active&&setError(e.message));
    return ()=>{active=false;};
  },[business,path]);
  async function settle(data) {
    await api(business,"/api/command",{action:"card_fee_settle",data:{
      id:editing.id,reference:data.reference,actual_net:Math.round(Number(data.actual_net)*100),
    }});
    setEditing(null);
    try { setResult(await api(business,path)); } catch(e) { setError(e.message); }
  }
  if (error) return <Notice>{error}</Notice>;
  if (!result) return <p className="loading">Consultando ventas por datáfono…</p>;
  return <Panel padded><h2>Ventas por datáfono</h2>
    <p className="muted">Para corregir un medio registrado, confirma la reversión con el proveedor, anula la venta en su caja y registra el cobro correcto. Las comisiones estimadas se conservan para conciliarlas con la liquidación real.</p>
    <CardTotals summary={result.summary} />
    <Table headers={["Venta / fecha","Proveedor","Principal","Cargo","Bruto","Comisión","Retenciones / IVA","Neto esperado","Neto real / diferencia","Estado","Acción"]}
      rows={result.items.map(x=>[
        <>#{x.number}<small>{dt(x.created)}</small></>,x.provider,cop(x.principal),cop(x.surcharge),cop(x.gross),cents(x.percentage+x.fixed),
        <>ReteRenta {cents(x.withholding)}<small>IVA {cents(x.vat)} · Otros {cents(x.other)}</small></>,cents(x.net),
        x.actual_net===null?"Pendiente":<>{cents(x.actual_net)}<small>{cents(x.actual_net-x.net)} · {x.provider_reference}</small></>,
        <>{x.status==="void"?"Anulada":"Registrada"}{!!x.refunded&&<small>Devuelto por datáfono {cents(x.refunded)}</small>}</>,
        <Button type="button" onClick={()=>setEditing(x)}>Conciliar</Button>,
      ])}/>
    {editing&&<Modal title="Liquidación real del proveedor" onClose={()=>setEditing(null)} onSubmit={settle} submit="Registrar liquidación">
      <Field name="actual_net" label="Valor neto real en pesos (puede ser negativo)" type="number" step="0.01" required
        defaultValue={editing.actual_net===null?"":editing.actual_net/100} />
      <Field name="reference" label="Referencia de la liquidación" defaultValue={editing.provider_reference||""} required />
    </Modal>}
  </Panel>;
}
