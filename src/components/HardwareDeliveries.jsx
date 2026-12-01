import React, { useEffect, useRef, useState } from "react";
import { Button, Field, Head, Modal, Notice, Panel, Select, Table } from "./UI.jsx";
import { api } from "../lib/api.js";
import { cop, dt, qty, uid } from "../lib/format.js";

const url = "/api/hardware-deliveries";
const showQty = (value, unit) => qty(value, unit) + " " + unit;
const invoice = number => "FE-" + String(number).padStart(6, "0");
const quoteCode = number => "COT-" + String(number).padStart(6, "0");
const remainder = (line, current) => Math.max(0, line.pending - Math.round(Number(current || 0) * (line.unit === "m" ? 1000 : 1)));
const receiptUrl = id => "/receipt?business=2&kind=hardware_delivery&id=" + id;
const printLink = (id, label = "Imprimir comprobante") => <a href={receiptUrl(id)} target="_blank" rel="noreferrer">{label}</a>;

function quantityInput(line, value, change) {
  return <input aria-label={`Cantidad a entregar de ${line.name}`} type="number"
    min="0" max={qty(Math.min(line.pending, line.stock), line.unit)} step={line.unit === "m" ? "0.001" : "1"}
    value={value ?? ""} placeholder="0" disabled={line.pending <= 0 || line.stock <= 0}
    onChange={event => change(event.target.value)} />;
}

export function QuoteDeliveryFields({ quote, mode, setMode, deliveries, setDeliveries }) {
  const lines = quote.lines.filter(l => l.product_id && l.track_inventory !== 0).map(l => ({ ...l, pending: l.qty }));
  return <section className="delivery-fields">
    <Select label="Modo de despacho" name="delivery_mode" value={mode} onChange={e => setMode(e.target.value)}>
      <option value="complete">Entrega completa</option>
      {!!lines.length && <option value="partial">Entrega parcial</option>}
      {!!lines.length && <option value="pending">Entrega totalmente pendiente</option>}
    </Select>
    {mode === "complete" && lines.some(l => l.qty > l.stock) &&
      <Notice>Las existencias son insuficientes para una entrega completa.</Notice>}
    {mode === "partial" && <Table headers={["Código", "Producto", "Cotizado", "Disponible", "A entregar", "Pendiente", "Precio unitario", "Valor total"]}
      rows={lines.map(l => [
        l.sku, l.name, showQty(l.qty,l.unit), showQty(l.stock,l.unit),
        quantityInput(l, deliveries[l.product_id], value => setDeliveries(current => ({ ...current, [l.product_id]: value }))),
        showQty(remainder(l, deliveries[l.product_id]),l.unit), cop(l.price), cop(l.total),
      ])} />}
    {!!quote.lines.some(l=>!l.product_id||l.track_inventory===0) && <p className="print-note">Los conceptos no catalogados y los artículos sin control de inventario conservan su valor, pero no generan cantidades pendientes de despacho.</p>}
  </section>;
}

export function PendingDeliveryBar({ revision, onOpen }) {
  const [sales, setSales] = useState([]);
  const strip = useRef(null);
  useEffect(() => {
    let active = true;
    const load = () => {
      if (document.hidden) return;
      api(2, url).then(items => { if (active) setSales(items); }).catch(() => {});
    };
    load();
    window.addEventListener("online", load);
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("online", load);
      window.removeEventListener("focus", load);
    };
  }, [revision]);
  useEffect(() => {
    if (!sales.length || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = setInterval(() => {
      const el = strip.current;
      if (!el || el.parentElement.matches(":hover, :focus-within") || el.scrollWidth <= el.clientWidth) return;
      el.scrollLeft = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 ? 0 : el.scrollLeft + 1;
    }, 45);
    return () => clearInterval(timer);
  }, [sales.length]);
  if (!sales.length) return null;
  const scroll = dir => strip.current.scrollBy({ left: dir * 240, behavior: "smooth" });
  return <section className="pending-delivery-bar" aria-label="Ventas con materiales pendientes">
    <Button aria-label="Desplazar a la izquierda" onClick={() => scroll(-1)}>‹</Button>
    <div ref={strip} className="pending-delivery-strip">
      {sales.map(s => <Button key={s.id} onClick={() => onOpen(s.id)}>
        {invoice(s.number)} · {s.customer} · {s.pending_count} ref.
      </Button>)}
    </div>
    <Button aria-label="Desplazar a la derecha" onClick={() => scroll(1)}>›</Button>
  </section>;
}

export function DeliveryDialog({ initial, onClose, onChanged, online }) {
  const [sale, setSale] = useState(initial);
  const [values, setValues] = useState({});
  const [history, setHistory] = useState(false);
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(null);
  const request = useRef(uid());
  const active = online && sale.status === "active" && sale.pending_count > 0 && !saved;
  async function submit() {
    if (!active) throw Error("Se requiere conexión y una factura con materiales pendientes.");
    const result = await api(2, "/api/command", { action: "hardware_deliver", data: {
      sale_id: sale.id, version: sale.version, request_id: request.current,
      deliveries: Object.fromEntries(Object.entries(values).map(([id,value]) => [id,Number(value || 0)])),
    } });
    setSaved(result.id);
    setValues({});
    setNotice("Entrega registrada.");
    onChanged();
    await reload();
  }
  async function reload() {
    try {
      setSale(await api(2, url + "?id=" + sale.id));
      request.current = uid();
      setSaved(null);
      setValues({});
    } catch (error) {
      setNotice(error.message);
    }
  }
  const latest = saved || sale.history.at(-1)?.id;
  return <Modal title={`Despacho ${invoice(sale.number)}`} className="delivery-dialog" onClose={onClose} onSubmit={submit}
    actions={<div className="dialog-actions delivery-actions">
      <Button type="button" onClick={onClose}>Cancelar</Button>
      <Button type="button" onClick={reload}>Actualizar existencias</Button>
      <Button type="button" onClick={() => setHistory(current => !current)}>Consultar historial</Button>
      {latest && printLink(latest)}
      <Button type="button" disabled={!active} onClick={() => setValues(Object.fromEntries(sale.lines.map(l => [l.id,qty(Math.min(l.pending,l.stock),l.unit)])))}>Entregar todo lo disponible</Button>
      <Button primary type="submit" disabled={!active || !Object.values(values).some(v=>Number(v)>0)}>Confirmar entrega</Button>
    </div>}>
    <p>{quoteCode(sale.quote_id)} · {sale.customer} · {dt(sale.created)}</p>
    <p>{sale.dispatch_status} · Total pagado <b>{cop(sale.status === "void" ? 0 : sale.total-sale.debt)}</b> de {cop(sale.total)}
      {sale.status === "active" && <span> · {sale.debt ? "Pendiente de pago" : "Pagada"}</span>}</p>
    {!online && <Notice>Conéctese al servidor para confirmar entregas.</Notice>}
    {notice && <p role="status">{notice}</p>}
    <Table headers={["Código / Producto", "Facturado", "Entregado", "Pendiente", "Disponible", "A entregar", "Pendiente después"]}
      rows={sale.lines.map(l => [
        <>{l.name}<small>{l.sku}</small></>, showQty(l.qty,l.unit), showQty(l.delivered,l.unit),
        showQty(l.pending,l.unit), showQty(l.stock,l.unit),
        active ? quantityInput(l, values[l.id], value => setValues(current => ({ ...current, [l.id]: value }))) : "—",
        showQty(remainder(l, values[l.id]),l.unit),
      ])} />
    {!!sale.extras.length && <p className="print-note">Conceptos facturados sin control de inventario · {sale.extras.map(l => l.name + " (" + showQty(l.qty,l.unit) + ")").join(", ")}</p>}
    {history && <Table headers={["Entrega", "Fecha", "Responsable", "Comprobante"]}
      rows={sale.history.map(h => [h.number, dt(h.created), h.operator, printLink(h.id, "Reimprimir")])} />}
  </Modal>;
}

export function PendingDeliveryReport({ onAction, deliveryRevision }) {
  const [filters, setFilters] = useState({});
  const [rows, setRows] = useState([]);
  const [error, setError] = useState("");
  const [query, setQuery] = useState({ report: "1" });
  useEffect(() => {
    let active = true;
    setError("");
    api(2, url + "?" + new URLSearchParams(query))
      .then(result => { if (active) setRows(result); })
      .catch(e => { if (active) { setRows([]); setError(e.message); } });
    return () => { active = false; };
  }, [query, deliveryRevision]);
  const fields = [["customer","Cliente"],["product","Producto o código"],["sale","Factura","number"],
    ["quote","Cotización","number"],["start","Desde","date"],["end","Hasta","date"]];
  const change = name => event => setFilters(current => ({ ...current, [name]: event.target.value }));
  return <>
    <Head title="Materiales pendientes por entregar" />
    <Panel>
      <form className="panel-pad delivery-report-filters" onSubmit={event => {
        event.preventDefault();
        if (filters.start && filters.end && filters.start > filters.end) { setError("Seleccione un rango de fechas válido."); return; }
        setQuery({ report: "1", ...filters });
      }}>
        {fields.map(([name,label,type]) => <Field key={name} name={name} label={label} type={type} value={filters[name] || ""} onChange={change(name)} />)}
        <Select name="status" label="Estado de despacho" value={filters.status || ""} onChange={change("status")}>
          <option value="">Todos</option><option>Pendiente de entrega</option><option>Parcialmente entregada</option>
        </Select>
        <Button type="submit" primary>Consultar</Button>
      </form>
      {error && <Notice>{error}</Notice>}
      <Table headers={["Factura / Cotización","Fecha","Cliente","Producto","Facturado","Entregado","Pendiente","Valor pendiente","Estado"]}
        rows={rows.map(l => [
          <><button type="button" className="inline-link" onClick={() => onAction("hardware_delivery",l.sale_id)}>{invoice(l.number)}</button><small>{quoteCode(l.quote_id)}</small></>,
          dt(l.created), l.customer, <>{l.name}<small>{l.sku}</small></>,
          showQty(l.qty,l.unit), showQty(l.delivered,l.unit), showQty(l.pending,l.unit),
          cop(Math.round(l.pending * l.price / (l.unit === "m" ? 1000 : l.unit === "g" ? l.price_basis : 1))), l.dispatch_status,
        ])} />
    </Panel>
  </>;
}
