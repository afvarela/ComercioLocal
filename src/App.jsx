import React, { useEffect, useRef, useState } from "react";
import { api, downloadInvoicePdf, pendingSales, savedLocalSale, syncPendingSales, syncProductCatalog, projectOfflineState } from "./lib/api.js";
import { printReceipt, printOfflineSale, printOfflineFinancialReceipt } from "./lib/printer.js";
import AccountStatement from "./components/AccountStatement.jsx";
import {
  cop,
  cartTotal,
  lineTotal,
  qty,
  stockLabel,
  localDate,
  uid,
  productNeedsWeight,
  automaticProductQuantity,
  unregisteredLinePayload,
  unregisteredCartLine,
  unregisteredTypesForBusiness,
} from "./lib/format.js";
import { validateInventoryQuantity } from "./lib/cartInventory.js";
import { Button, Field, Badge } from "./components/UI.jsx";
import PointOfSale from "./pages/PointOfSale.jsx";
import Accounting from "./pages/Accounting.jsx";
import Dairy from "./pages/Dairy.jsx";
import {
  Inventory,
  Customers,
  Deposits,
  Guarantors,
  Cash,
  Sales,
  Quotes,
  Reports,
  Settings,
} from "./pages/AdminPages.jsx";
import { DeliveryDialog, PendingDeliveryBar, PendingDeliveryReport } from "./components/HardwareDeliveries.jsx";
import Checkout from "./components/Checkout.jsx";
import OperationForm from "./components/OperationForm.jsx";
import Receipt from "./components/Receipt.jsx";
import LetterInvoice from "./components/LetterInvoice.jsx";
import { Dispatches, Labels } from "./pages/Logistics.jsx";
import TransportServices from "./pages/TransportServices.jsx";
const navigation = [
  ["pos", "▦", "Punto de venta"],
  ["vegetables", "❧", "Verduras"],
  ["sales", "▤", "Ventas y recibos"],
  ["dispatches", "D", "Despachos"],
  ["labels", "E", "Impresión de etiquetas"],
  ["inventory", "▥", "Inventario"],
  ["customers", "♧", "Clientes y fiados"],
  ["deposits", "◇", "Depósitos de clientes"],
  ["cash", "▣", "Caja y arqueo"],
  ["transport", "T", "Servicios de transporte"],
  ["dairy", "L", "Control de lácteos"],
  ["accounting", "$", "Contabilidad y Finanzas"],
  ["quotes", "▧", "Cotizaciones"],
  ["reports", "◷", "Reportes"],
  ["settings", "⚙", "Configuración"],
];
const inventoryWriteActions = new Set([
  "new_product",
  "edit_product",
  "receive",
  "initial_stock",
  "waste",
  "manual_purchase_return",
  "purchase_return",
  "void_purchase",
]);
const inventoryWriteForms = new Set([
  "product",
  "receive",
  "initial_stock",
  "waste",
  "manual_purchase_return",
  "purchase_return",
  "void_purchase",
]);
function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">▦</span>
      <span>
        Comercio Local<small>Portal negocios.</small>
      </span>
    </div>
  );
}
function Auth({ setup, onLogin }) {
  const [error, setError] = useState(""),
    [loading, setLoading] = useState(false);
  return (
    <div className="auth">
      <section className="auth-story">
        <Brand />
        <div className="pill">Mini market + Ferretería</div>
        <h1>
          All in one
          <br />
          business.
        </h1>
        <p>
          Una caja sencilla. Inventarios que cuentan la historia completa. Cada
          negocio con sus propias cuentas.
        </p>
        <div className="status" style={{ color: "#d2e8d3", marginTop: 35 }}>
          Funciona en tu computador, sin internet.
        </div>
      </section>
      <section className="auth-form">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (loading) return;
            const d = Object.fromEntries(new FormData(e.currentTarget));
            setLoading(true);
            setError("");
            try {
              await onLogin(d, setup);
            } catch (e) {
              setError(e.message);
            } finally {
              setLoading(false);
            }
          }}
        >
          <h2>{setup ? "Prepara tu punto de venta" : "Bienvenido de nuevo"}</h2>
          <p>
            {setup
              ? "Crea la cuenta administradora y prepara tus negocios para empezar a vender."
              : "Ingresa con tu usuario para abrir caja y empezar a vender."}
          </p>
          {error && (
            <div
              className="form-error"
              style={{ display: "block" }}
              role="alert"
            >
              {error}
            </div>
          )}
          {setup && (
            <Field name="name" label="Tu nombre" required autoComplete="name" />
          )}
          <Field
            name="username"
            label="Usuario"
            required
            autoComplete="username"
          />
          <Field
            name="password"
            label={setup ? "PIN de acceso · 4 números" : "PIN de acceso"}
            type="password"
            required
            inputMode="numeric"
            pattern="[0-9]{4}"
            minLength="4"
            maxLength="4"
            autoComplete={setup ? "new-password" : "current-password"}
          />
          <Button primary disabled={loading}>
            {loading
              ? "Entrando…"
              : setup
                ? "Crear administrador"
                : "Entrar al negocio"}
          </Button>
          <p style={{ marginTop: 22, fontSize: 12 }}>
            Los datos se guardan en la base de datos local de este computador.
          </p>
        </form>
      </section>
    </div>
  );
}
export default function App() {
  const [business, setBusiness] = useState(() =>
      Number(sessionStorage.getItem("business") || 1),
    ),
    [state, setState] = useState(null),
    [history, setHistory] = useState(null),
    [setup, setSetup] = useState(null),
    [failure, setFailure] = useState(""),
    [view, setView] = useState("pos"),
    [cart, setCart] = useState([]),
    [deliveryRevision, setDeliveryRevision] = useState(0),
    [quoteId, setQuoteId] = useState(null),
    [quoteDraft, setQuoteDraft] = useState(null),
    [customerId, setCustomerId] = useState(""),
    [modal, setModal] = useState(null),
    [message, setMessage] = useState(null),
    [start, setStart] = useState(localDate()),
    [end, setEnd] = useState(localDate()),
    [focusKey, setFocusKey] = useState(0),
    [switching, setSwitching] = useState(false),
    [online, setOnline] = useState(navigator.onLine),
    [pending, setPending] = useState(() => pendingSales().length),
    [dispatchSaleId, setDispatchSaleId] = useState(null),
    [parkedSales,setParkedSales]=useState(()=>{try{return JSON.parse(localStorage.getItem("pos-parked-sales-v1")||"[]")}catch{return []}});
  const requestId = useRef(uid()),
    toastTimer = useRef(null),
    switchLock = useRef(false),
    saleCommit = useRef(null);
  const admin = state?.user.role === "admin";
  useEffect(()=>localStorage.setItem("pos-parked-sales-v1",JSON.stringify(parkedSales)),[parkedSales]);
  function newSale() {
    if(cart.length){const draft={id:uid(),business,cart,customerId,quoteId,quoteDraft,requestId:requestId.current,created:new Date().toISOString()};setParkedSales(x=>[...x,draft]);toast(`Venta guardada en espera con ${cart.length} producto(s)`)}
    setCart([]);setCustomerId("");setQuoteId(null);requestId.current=uid();setView("pos");setFocusKey(x=>x+1);
    setQuoteDraft(null);
  }
  function resumeSale(id){
    const selected=parkedSales.find(x=>x.id===id&&x.business===business);if(!selected)return;
    let next=parkedSales.filter(x=>x.id!==id);
    if(cart.length)next.push({id:uid(),business,cart,customerId,quoteId,quoteDraft,requestId:requestId.current,created:new Date().toISOString()});
    setParkedSales(next);setCart(selected.cart);setCustomerId(selected.customerId||"");setQuoteId(selected.quoteId||null);setQuoteDraft(selected.quoteDraft||null);requestId.current=selected.requestId||uid();setView("pos");setFocusKey(x=>x+1);toast("Venta en espera recuperada");
  }
  function toast(text, tone = "info", duration = 6500) {
    setMessage({ text: String(text), tone });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setMessage(null), duration);
  }
  function inventoryMessage(product, validation) {
    const available = Number.isFinite(validation.available)
      ? stockLabel(Math.max(0, validation.available), product.unit)
      : "sin información";
    return `No se puede agregar ${product.name}: inventario insuficiente. Disponible: ${available}.`;
  }
  function rejectInventory(product, validation) {
    const text = inventoryMessage(product, validation);
    toast(text, "error", 4000);
    setFocusKey((value) => value + 1);
    return text;
  }
  async function refresh(b = business, a = start, z = end, options = {}) {
    const targetView = options.view ?? view;
    const loadHistory = options.history ?? !["pos", "vegetables", "dispatches", "labels", "accounting", "dairy"].includes(targetView);
    const details = options.details ?? targetView === "inventory";
    const customers = options.customers ?? (!state || b !== business || ["customers", "guarantors"].includes(targetView));
    const [base, catalog] = await Promise.all([
      api(b, `/api/state?catalog=0&details=${details ? 1 : 0}&customers=${customers ? 1 : 0}`),
      syncProductCatalog(b, { full: details }),
    ]);
    const merged = projectOfflineState({ ...base, products: catalog.products, customers: customers ? base.customers : (b === business ? state?.customers || [] : []), degraded: base.degraded || catalog.offline }, b);
    setState(merged);
    if (loadHistory) setHistory(await api(b, targetView === "sales" ? `/api/sales-history?start=${a}&end=${z}&limit=80` : `/api/history?start=${a}&end=${z}`));
    return merged;
  }
  async function navigate(id) {
    setView(id);
    if (["dispatches", "labels", "accounting", "dairy"].includes(id)) return;
    if (id === "pos" || id === "vegetables") setFocusKey((value) => value + 1);
    setSwitching(true);
    try {
      if (id === "sales" && state) setHistory(await api(business, `/api/sales-history?start=${start}&end=${end}&limit=80`));
      else await refresh(business, start, end, { view: id, history: !["pos", "vegetables"].includes(id), details: id === "inventory", customers: ["customers", "guarantors"].includes(id) });
      if (id === "pos") toast("Punto de venta actualizado con las existencias más recientes");
    } catch (error) {
      toast(error.message);
    } finally {
      setSwitching(false);
    }
  }
  useEffect(() => {
    (async () => {
      try {
        const status = await api(business, "/api/status");
        if (status.setup) {
          setSetup(true);
          return;
        }
        try {
          await refresh();
          setSetup(null);
        } catch (e) {
          if (e.status === 400) {
            const other = business === 1 ? 2 : 1;
            try {
              await refresh(other);
              setBusiness(other);
              return;
            } catch {}
          }
          if (e.status === 401 || e.status === 400) setSetup(status.setup);
          else throw e;
        }
      } catch (e) {
        if ([408, 429, 502, 503, 504].includes(Number(e.status)) || !navigator.onLine) {
          try {
            await refresh(business, start, end, { history: false, customers: true });
            setSetup(null);
            return;
          } catch {}
        }
        setFailure(e.message);
      }
    })();
    return () => clearTimeout(toastTimer.current);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.business =
      business === 1 ? "market" : "hardware";
  }, [business]);
  useEffect(() => {
    const queueChanged = () => setPending(pendingSales().length);
    const connected = async () => {
      setOnline(true);
      const result = await syncPendingSales();
      queueChanged();
      try {
        const current = await refresh(business, start, end, { customers: true });
        if (current.degraded) {
          toast("Cloudflare está disponible, pero D1 todavía no confirmó los datos. Continuamos en modo local.", "error", 5000);
          return;
        }
        if (result.synced) toast(`${result.synced} operación(es) pendientes sincronizadas`);
      } catch (error) {
        toast(`No se pudo confirmar la conexión con D1: ${error.message}`, "error", 5000);
      }
    };
    const disconnected = () => setOnline(false);
    addEventListener("online", connected);
    addEventListener("offline", disconnected);
    addEventListener("pos-queue-change", queueChanged);
    if (navigator.onLine && pendingSales().length) connected();
    return () => {
      removeEventListener("online", connected);
      removeEventListener("offline", disconnected);
      removeEventListener("pos-queue-change", queueChanged);
    };
  }, [business]);
  useEffect(() => {
    function key(e) {
      if (!state || modal) return;
      if(e.key==="F1"){e.preventDefault();newSale();return;}
      if(e.key==="F5"){e.preventDefault();navigate("guarantors");return;}
      if (e.key === "F2") {
        e.preventDefault();
        setView("pos");
        setFocusKey((x) => x + 1);
      }
      if (e.code === "Space" && (view === "pos" || view === "vegetables")) {
        const t = e.target,
          field = ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(
            t.tagName,
          );
        if (!field || (t.id === "search" && !t.value)) {
          e.preventDefault();
          action("checkout");
        }
      }
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [state, modal, view, cart,customerId,quoteId,parkedSales,business]);
  async function login(d, first) {
    if (first) await api(business, "/api/setup", d);
    await api(business, "/api/login", d);
    let b = business;
    try {
      await refresh(b);
    } catch (e) {
      if (e.status !== 400) throw e;
      b = b === 1 ? 2 : 1;
      await refresh(b);
    }
    setBusiness(b);
    sessionStorage.setItem("business", String(b));
    setSetup(null);
  }
  const command = (action, data) =>
    api(business, "/api/command", { action, data });
  function close() {
    setModal(null);
    setFocusKey((x) => x + 1);
  }
  function showReceipt(kind, id, message = "", auto = false) {
    setModal({ type: "receipt", kind, id, message, auto, key: uid() });
  }
  function form(type, id, extra = {}) {
    setModal({ type, id, ...extra, key: uid(), requestId: uid() });
  }
  async function switchBusiness(b) {
    if (b === business || switchLock.current) return;
    if (cart.length) {
      toast(
        "Finaliza, guarda como cotización o vacía la venta actual antes de cambiar de negocio",
      );
      return;
    }
    switchLock.current = true;
    setSwitching(true);
    try {
      await refresh(b);
      setBusiness(b);
      sessionStorage.setItem("business", String(b));
      setCustomerId("");
      setQuoteId(null);
      setQuoteDraft(null);
      setView("pos");
      setModal(null);
    } catch (e) {
      toast(e.message);
    } finally {
      switchLock.current = false;
      setSwitching(false);
    }
  }
  function addProduct(id, index, after, options = {}) {
    const dairyId=String(id).startsWith("dairy-")?Number(String(id).slice(6)):null;
    const source=dairyId?state.dairy_products.find(x=>x.id===dairyId):null;
    const p=source?{...source,id:`dairy-${source.id}`,dairy:true,dairy_product_id:source.id,sku:source.code,description:"Recaudo por cuenta de terceros",price_basis:1000,available:Infinity}:options.product || state.products.find((x) => x.id === id);
    if (!p) return;
    const hardware = business === 2 && !p.dairy;
    const quoteEditing = hardware && Boolean(quoteDraft);
    const editablePrice = p.fixed_price === 0 || (p.fixed_price == null && Number(p.price || 0) <= 0) || (hardware && Boolean(p.manualPrice));
    if (p.price <= 0 && !editablePrice) {
      toast(p.dairy?"Un usuario autorizado debe configurar el precio en Control de lácteos":"Asigna un precio a este producto en Inventario antes de venderlo");
      return;
    }
    if (index == null && p.track_inventory !== 0 && !productNeedsWeight(p) && p.price > 0) {
      const amount = automaticProductQuantity(p);
      if (!quoteEditing) {
        const validation = validateInventoryQuantity(hardware ? {...p,available:p.stock} : p, cart, amount);
        if (!validation.ok) {
          rejectInventory(p, validation);
          after?.();
          return;
        }
      }
      setCart((current) => {
        const next = current.map((x) => ({ ...x }));
        const line = next.find((x) => x.id === p.id);
        if (line) line.qty += amount;
        else next.push({ ...p, qty: amount });
        return next;
      });
      requestId.current = uid();
      after?.();
      return;
    }
    if (index != null && !cart[index]) {
      toast("El producto ya no está disponible en la venta. Vuelve a seleccionarlo.", "error", 4000);
      return;
    }
    if (p.track_inventory !== 0 && !quoteEditing && !p.dairy && Number((hardware ? p.stock : p.available) ?? 0) <= 0) {
      rejectInventory(p, { available: Number((hardware ? p.stock : p.available) ?? 0) });
      after?.();
      return;
    }
    form("quantity", id, {
      product: p,
      index,
      after,
      initial:
        index == null
          ? p.unit === "g"
            ? ""
            : 1
          : qty(cart[index]?.qty || 0, p.unit),
      allowPrice: editablePrice,
    });
  }
  async function saveForm(d) {
    const { type, id } = modal;
    if ((state.degraded || !online) && inventoryWriteForms.has(type))
      throw Error("Inventario bloqueado mientras la aplicación trabaja en modo local. Espera a recuperar la conexión y la sincronización con D1.");
    if (type === "quantity") {
      const p = modal.product,
        raw = Number(d.qty) * (["m","litro","libra"].includes(p.unit) ? 1000 : 1),
        q = Math.round(raw);
      if (q <= 0 || Math.abs(raw - q) > 0.000001)
        throw Error("Cantidad inválida");
      const linePrice = modal.allowPrice ? Math.round(Number(d.price) * 100) : Number(p.price || 0);
      if (modal.allowPrice && (!Number.isFinite(linePrice) || linePrice <= 0)) throw Error("Indica el precio para la cotización o factura");
      if (p.track_inventory !== 0 && !(business === 2 && quoteDraft)) {
        const validation = validateInventoryQuantity(business===2 ? {...p,available:p.stock} : p, cart, q, modal.index);
        if (!validation.ok) throw Error(rejectInventory(p, validation));
      }
      setCart((current) => {
        const next = current.map((x) => ({ ...x }));
        if (modal.index != null) Object.assign(next[modal.index], { qty: q, price: linePrice, manualPrice: modal.allowPrice, third_party_name: p.third_party ? String(d.third_party_name||"").trim() : "" });
        else {
          const l = next.find((l) => l.id === p.id);
          if (l) Object.assign(l, { qty: l.qty + q, price: linePrice, manualPrice: modal.allowPrice });
          else next.push({ ...p, qty: q, price: linePrice, manualPrice: modal.allowPrice, third_party_name: p.third_party ? String(d.third_party_name||"").trim() : "" });
        }
        return next;
      });
      requestId.current = uid();
      modal.after?.();
      close();
      return;
    }
    if (type === "clear_cart") {
      setCart([]);
      setQuoteId(null);
      setQuoteDraft(null);
      requestId.current = uid();
      close();
      return;
    }
    if (type === "unregistered_product") {
      const options=(state.unregistered_options || []).filter(option=>option.active&&Number(option.business_id)===business), selected=options.find(option=>option.id===Number(d.option_id));
      const q=Number(d.qty), price=Math.round(Number(d.price)*100), typeName=selected?.name || String(d.option_id||"OTROS").trim().toUpperCase(), isOther=typeName.trim().toUpperCase()==="OTROS", customDescription=String(d.description||"").trim(), note=String(d.note||"").trim();
      if(!Number.isInteger(q)||q<1||price<1) throw Error("Revise la cantidad y el precio");
      if(options.length&&!selected) throw Error("Seleccione un tipo de producto válido");
      if(!options.length&&!unregisteredTypesForBusiness(business).includes(typeName)) throw Error("Seleccione un tipo de producto válido");
      if(isOther&&!customDescription) throw Error("Escribe la descripción del producto OTROS");
      const line=unregisteredCartLine({id:modal.line?.id||`extra-${uid()}`,typeName,customDescription:isOther?customDescription:"",optionId:selected?.id||null,note,qty:q,price});
      setCart(c=>modal.index==null?[...c,line]:c.map((item,index)=>index===modal.index?line:item));
      requestId.current=uid(); close(); return;
    }
    let payload = { ...d };
    if (type === "product") payload = { ...d, id, perishable: !!d.perishable, active: id ? !!d.active : true, fixed_price: !!d.fixed_price, third_party: !!d.third_party, track_inventory: !d.third_party && !d.no_inventory };
    if (type === "customer") payload = { ...d, id, request_id: id ? undefined : modal.requestId };
    if (type === "unregistered_option") payload = { ...d, id, active: id ? !!d.active : true };
    if (["dairy_reservation", "dairy_reservation_reduce", "dairy_reservation_delete"].includes(type)) {
      const dairyAction = type === "dairy_reservation" ? "reservation" : type === "dairy_reservation_reduce" ? "reservation_reduce" : "reservation_delete";
      const reservationId = modal.reservation?.id || id;
      await api(business, "/api/dairy-command", { action: dairyAction, data: { ...d, id: reservationId, request_id: modal.requestId } });
      close();
      await refresh(business, start, end, { history: false });
      toast(type === "dairy_reservation" ? "Reserva guardada. Ya aparece en el punto de venta." : type === "dairy_reservation_reduce" ? "Cantidad de la reserva actualizada." : "Reserva eliminada.");
      return;
    }
    if (type === "customer_payment") {
      const payAll = d.payment_scope === "all";
      const allocations = payAll
        ? []
        : Object.entries(d)
            .filter(([key, value]) => key.startsWith("invoice_") && Number(value) > 0)
            .map(([key, value]) => ({ sale_id: Number(key.slice(8)), amount: Number(value) }));
      payload = {
        customer_id: Number(d.customer_id),
        pay_all: payAll,
        amount: payAll
          ? 0
          : allocations.length
            ? allocations.reduce((sum, item) => sum + item.amount, 0)
            : Number(d.amount),
        method: d.method,
        reference: d.reference,
        allocations,
        request_id: modal.requestId,
      };
    }
    if (type === "correct_collection_method") payload = { collection_id: id, new_method: d.new_method, reason: d.reason, request_id: modal.requestId };
    if (type === "deposit_create") payload = { ...d, customer_id: Number(d.customer_id), amount: Number(d.amount), request_id: modal.requestId };
    if (type === "deposit_return") payload = { ...d, deposit_id: id, amount: Number(d.amount), request_id: modal.requestId };
    if (type === "cash_nequi_review") payload = { ...d, amount: d.decision === "adjust" ? Number(d.amount || 0) : 0, reason: d.decision === "adjust" ? d.reason : "", request_id: modal.requestId };
    if (type === "third_party_payment") payload = { ...d, sale_id: Number(d.sale_id), amount: Number(d.amount), request_id: modal.requestId };
    if (type === "waste") payload.lot_id = id;
    if (type === "repay" || type === "email" || type === "void_sale")
      payload.sale_id = id;
    if (type === "void_sale" && business === 2) payload.materials_returned = d.materials_returned === "on";
    if (type === "quote_email") payload.quote_id = id;
    if (type === "delete_quote") payload.quote_id = id;
    if (type === "delete_customer") payload.customer_id = id;
    if (type === "void_purchase") payload.purchase_id = id;
    if (type === "purchase_return") payload.purchase_line_id = id;
    if (type === "sale_return") {
      payload.sale_id = id;
      if (business === 2) {
        payload.lines = (modal.sale?.lines || [])
          .map((line) => ({ sale_line_id: Number(line.id), qty: Number(d[`return_qty_${line.id}`] || 0) }))
          .filter((line) => line.qty > 0);
        if (!payload.lines.length) throw Error("Marca al menos un artículo y escribe la cantidad a devolver");
        payload = { sale_id: id, lines: payload.lines, method: d.method, reason: d.reason, note: d.note };
      }
    }
    if (["repay", "customer_payment", "correct_collection_method", "deposit_create", "deposit_return", "cash_nequi_review", "third_party_payment", "initial_stock", "receive", "waste", "void_purchase", "purchase_return", "manual_purchase_return", "sale_return"].includes(type))
      payload.request_id = modal.requestId;
    if (type === "quote")
      payload = {
        ...d,
        quote_id: id || null,
        customer_id: Number(customerId) || null,
        lines: cart.filter(l=>!l.unregistered).map((l) => ({ product_id: l.id, qty: qty(l.qty, l.unit), ...((l.fixed_price===0||(l.fixed_price==null&&Number(l.price||0)<=0)||l.manualPrice)?{price:l.price/100}:{}) })),
        unregistered_lines: cart.filter(l=>l.unregistered).map(unregisteredLinePayload),
      };
    if (type === "user") {
      payload.businesses = d.access === "both" ? [1, 2] : [Number(d.access)];
      payload.id = id || null;
      payload.active = id ? Boolean(d.active) : true;
    }
    const result = await command(type, payload);
    if (type === "void_sale" && business === 2) setDeliveryRevision(value => value + 1);
    if (result.offline && ["deposit_create","deposit_return"].includes(type)) {
      const deposit=(state.customer_deposits||[]).find(item=>String(item.id)===String(id));
      const customer=state.customers.find(item=>Number(item.id)===Number(payload.customer_id))?.name||deposit?.customer;
      close();await refresh().catch(()=>{});
      try { await printOfflineFinancialReceipt({businessName:state.businesses.find(item=>item.id===business)?.name||"COMERCIO LOCAL",kind:type,requestId:modal.requestId,customer,amount:payload.amount,method:payload.method,description:payload.description||payload.reason});toast("Operación local guardada y recibo enviado a la impresora"); }
      catch(error){toast(`Operación local guardada. No se pudo imprimir: ${error.message}`,"error",5000);}return;
    }
    if (type === "cash_nequi_review") {
      close();
      await refresh();
      toast(d.decision === "adjust" ? "Salida de efectivo registrada. Ya puedes revisar y cerrar la caja." : "Revisión de Nequi confirmada. Ya puedes cerrar la caja.");
      return;
    }
    if (type === "customer" || type === "delete_customer") {
      close();
      try {
        await refresh(business, start, end, { customers: true, history: view === "customers" });
        if (type === "customer" && !id && ["pos", "vegetables"].includes(view)) setCustomerId(result.id);
        toast(type === "delete_customer" ? "Cliente eliminado del directorio" : id ? "Cliente actualizado" : "Cliente creado y disponible en el punto de venta");
      } catch {
        toast("El cliente se guardó, pero no fue posible refrescar la lista. Intenta sincronizar nuevamente.", "error", 5000);
      }
      return;
    }
    if (["waste", "product", "receive"].includes(type)) {
      close();
      try {
        await refresh(business, start, end, { details: true, history: type !== "product" });
        toast(
          type === "waste"
            ? "Merma registrada e inventario actualizado"
            : type === "receive"
              ? "Mercancía recibida y costo actualizado"
              : "Producto actualizado correctamente",
        );
      } catch {
        toast("Los datos se guardaron. Recarga la pantalla para actualizar el inventario.");
      }
      return;
    }
    if (type === "change_password") {
      setState(null);
      setSetup(false);
      close();
      toast("PIN actualizado. Inicia sesión nuevamente.");
      return;
    }
    if (type === "quote") {
      setCart([]);
      setQuoteId(null);
      setQuoteDraft(null);
      setCustomerId("");
      requestId.current = uid();
    }
    try {
      await refresh();
    } catch (e) {
      toast(
        "La operación se guardó, pero no se pudo actualizar la pantalla. Recarga antes de continuar.",
      );
    }
    if (result.receipt)
      showReceipt(
        type === "open_cash" ? "cash_open" : result.receipt,
        result.id,
        "Operación guardada",
        type !== "quote",
      );
    else {
      close();
      toast(
        result.offline && type === "open_cash"
          ? "Caja abierta sin internet. Ya puedes facturar; se sincronizará al recuperar la conexión."
          : type === "email"
          ? "Recibo agregado a la cola de correo"
          : type === "delete_quote"
          ? "Cotización eliminada"
          : "Datos guardados",
      );
    }
  }
  async function saveSale(payload) {
    if (saleCommit.current) return saleCommit.current;
    const operation = (async () => {
    const shouldPrint = payload._print_receipt !== false;
    delete payload._print_receipt;
    const saleCart = cart.map((item) => ({ ...item }));
    if (!payload.quote_id) payload._offline = {
      total: cartTotal(saleCart),
      operator: state.user.name,
      customer: state.customers.find((customer) => customer.id === Number(payload.customer_id))?.name || null,
      items: saleCart.map((item) => ({
        name: item.name,
        note: item.note || "",
        unregistered: Boolean(item.unregistered),
        qty: item.qty,
        unit: item.unit,
        price: item.price,
        price_basis: item.price_basis,
        total: lineTotal(item),
        third_party: Boolean(item.third_party),
        third_party_name: item.third_party_name || "",
      })),
    };
    // Solo la escritura de la venta bloquea el diálogo. Impresión y refresco continúan en segundo plano.
    const r = await command("sale", payload);
    if (r.delivery_id) setDeliveryRevision(value => value + 1);
    setCart([]);
    setQuoteId(null);
    setQuoteDraft(null);
    setCustomerId("");
    requestId.current = uid();
    close();
    refresh().catch(() => {
      if (!r.offline) toast("Venta guardada. Recarga para actualizar inventario.");
    });
    if (!shouldPrint) {
      toast((r.offline ? "Venta local pendiente de sincronizar" : "Venta guardada correctamente") + " sin imprimir recibo." + (r.change ? " Cambio: " + cop(r.change) : ""));
      return;
    }
    const printing = r.offline
      ? printOfflineSale({
          businessName: business === 1 ? "MINI MARKET" : "FERRETERIA",
          requestId: payload.request_id,
          cart: saleCart,
          payments: payload.payments,
          cardFee: payload.card_fee,
          total: cartTotal(saleCart),
          cashReceived: payload.cash_received,
          change: payload.change_given,
        })
      : printReceipt(business, "sale", r.id);
    printing.then(() => toast(
      (r.offline ? "Venta local guardada e impresa. Se sincronizará automáticamente." : "Venta guardada e impresa.") +
      (r.change ? " Cambio: " + cop(r.change) : ""),
    )).catch((error) => toast(
      (r.offline ? "Venta local guardada" : "Venta guardada") +
      ". No se imprimió: " + error.message + ". Puedes reimprimirla desde Ventas.",
    ));
    })();
    saleCommit.current = operation;
    try {
      return await operation;
    } finally {
      saleCommit.current = null;
    }
  }
  async function dates(a, z, filters = {}) {
    try {
      if (!a || !z || a > z) throw Error("Seleccione un rango de fechas válido");
      if (view === "inventory") {
        const params = new URLSearchParams({ start: a, end: z, limit: "500" });
        if (filters.search?.trim()) params.set("q", filters.search.trim());
        if (filters.type) params.set("type", filters.type);
        const result = await api(business, `/api/stock-moves?${params}`);
        setHistory((current) => ({ ...(current || {}), stock_moves: result.stock_moves || [] }));
        setStart(a);
        setEnd(z);
        return { ok: true, ...result };
      } else if (view === "sales") {
        setHistory(await api(business, `/api/sales-history?start=${a}&end=${z}&limit=80`));
      } else {
        setHistory(await api(business, `/api/history?start=${a}&end=${z}`));
      }
      setStart(a);
      setEnd(z);
      return { ok: true };
    } catch (e) {
      toast(e.message);
      return { ok: false, error: e.message };
    }
  }
  async function loadMoreSales() {
    const before = Number(history?.next_before || 0);
    if (!before) return;
    try {
      const page = await api(business, `/api/sales-history?start=${start}&end=${end}&limit=80&before=${before}`);
      setHistory((current) => {
        const existing = current?.sales || [], ids = new Set(existing.map((sale) => String(sale.id)));
        return { ...(current || {}), ...page, sales: [...existing, ...(page.sales || []).filter((sale) => !ids.has(String(sale.id)))] };
      });
    } catch (error) {
      toast(error.message, "error");
    }
  }
  async function action(a, id) {
    try {
      if ((state.degraded || !online) && inventoryWriteActions.has(a)) {
        toast("Inventario bloqueado en modo local. Puedes seguir vendiendo; realiza este cambio cuando D1 vuelva a estar sincronizado.", "error", 5000);
        return;
      }
      switch (a) {
        case "price_required":
          toast("El administrador debe asignar el precio en Inventario");
          break;
        case "dairy_price":
          if (state.dairy_access?.can_price) setView("dairy");
          else toast("No tiene permiso para configurar precios de lácteos");
          break;
        case "dairy_reservation":
          form("dairy_reservation");
          break;
        case "dairy_reservation_reduce": {
          const reservation = (state.dairy_reservations || []).find((item) => Number(item.id) === Number(id));
          if (!reservation) throw Error("La reserva ya no está pendiente");
          form("dairy_reservation_reduce", id, { reservation });
          break;
        }
        case "dairy_reservation_delete": {
          const reservation = (state.dairy_reservations || []).find((item) => Number(item.id) === Number(id));
          if (!reservation) throw Error("La reserva ya no está pendiente");
          form("dairy_reservation_delete", id, { reservation });
          break;
        }
        case "dairy_reservation_pay": {
          const reservation = (state.dairy_reservations || []).find((item) => Number(item.id) === Number(id));
          if (!reservation) throw Error("La reserva ya no está pendiente");
          if (cart.some((item) => Number(item.reservation_id) === Number(reservation.id))) throw Error("Esta reserva ya está agregada a la venta actual");
          const product = (state.dairy_products || []).find((item) => Number(item.id) === Number(reservation.product_id));
          if (!product || Number(product.price || 0) <= 0) throw Error("Configure primero el precio vigente de este lácteo");
          setCart((current) => [...current, { ...product, id: `dairy-${product.id}`, dairy: true, dairy_product_id: product.id, reservation_id: reservation.id, reservation_name: reservation.customer_name, sku: product.code, description: `Reserva #${reservation.id}${reservation.customer_name ? ` · ${reservation.customer_name}` : ""}`, price_basis: 1000, available: Infinity, qty: Number(reservation.qty) * 1000 }]);
          requestId.current = uid();
          setView("pos");
          toast(`Reserva #${reservation.id} agregada. Cobra la venta para marcarla como vendida.`);
          break;
        }
        case "photo_credits":
          form("photo_credits");
          break;
        case "new_product":
          form("product");
          break;
        case "unregistered_product":
          form("unregistered_product");
          break;
        case "edit_unregistered_product": {
          const line=cart[Number(id)],option=(state.unregistered_options||[]).find(item=>Number(item.id)===Number(line?.option_id)),typeName=String(line?.unregisteredType||option?.name||"").trim().toUpperCase();
          if(!line?.unregistered||typeName!=="OTROS") throw Error("Solo los productos no registrados de tipo OTROS permiten editar descripción y precio");
          form("unregistered_product",null,{line,index:Number(id)});
          break;
        }
        case "edit_product":
          form("product", id);
          break;
        case "receive":
          form(state.products.length ? "receive" : "product");
          break;
        case "initial_stock":
          form(state.products.length ? "initial_stock" : "product");
          break;
        case "new_customer":
          form("customer");
          break;
        case "deposit_create":
          form("deposit_create");
          break;
        case "deposit_return":
          form("deposit_return", id);
          break;
        case "correct_collection_method":
          form("correct_collection_method", id);
          break;
        case "edit_customer":
          form("customer", id);
          break;
        case "delete_customer":
          form("delete_customer", id);
          break;
        case "business_settings":
          form("settings");
          break;
        case "new_unregistered_option":
          form("unregistered_option");
          break;
        case "edit_unregistered_option":
          form("unregistered_option", id);
          break;
        case "new_user":
          form("user");
          break;
        case "edit_user":
          form("user", id);
          break;
        case "password":
          form("change_password");
          break;
        case "checkout":
          if (!cart.length) return;
          if (quoteDraft?.mode === "convert" && quoteId) return action("convert_quote", quoteId);
          if (quoteDraft) return action("save_quote");
          form(state.cash ? "checkout" : "open_cash");
          break;
        case "close_cash":
          form(state.cash?.nequi_review_required ? "cash_nequi_review" : "close_cash");
          break;
        case "card_fee_refresh":
          await refresh();
          break;
        case "cash_nequi_adjustment":
          form("cash_nequi_review", null, { forceAdjustment: true });
          break;
        case "third_party_payment":
          form("third_party_payment", id);
          break;
        case "customer_statement": {
          const customer = state.customers.find((item) => Number(item.id) === Number(id));
          let statement;
          try { statement = await api(business, `/api/customer-statement?id=${id}`); }
          catch { statement = { customer, sales: [], total_sales: 0, initial_payments: 0, total_credit: 0, payments: 0, returns: 0, balance: 0 }; }
          for (const pending of pendingSales().filter((item) => item.business === business && item.action === "sale" && Number(item.data?.data?.customer_id) === Number(id))) {
            if (statement.sales?.some((sale) => sale.request_id === pending.requestId || String(sale.id) === String(pending.requestId))) continue;
            const data=pending.data.data,meta=data._offline||{},total=Number(meta.total||0),paid=(data.payments||[]).reduce((sum,payment)=>sum+Math.round(Number(payment.amount||0)*100),0),debt=Math.max(0,total-paid);
            if (!debt) continue;
            statement.sales.push({id:pending.requestId,request_id:pending.requestId,number:"LOCAL",created:pending.created,total,original_debt:debt,initial_paid:Math.max(0,total-debt),debt,paid_amount:0,returned_amount:0,lines:meta.items||[]});
            statement.total_sales=(statement.total_sales||0)+total;statement.initial_payments=(statement.initial_payments||0)+Math.max(0,total-debt);statement.total_credit+=debt;statement.balance+=debt;
          }
          const businessName = state.businesses.find((item) => item.id === business)?.name || "Comercio Local";
          setModal({ type: "account_statement", businessName, statement, key: uid() });
          break;
        }
        case "save_quote":
          if (!cart.length) {
            toast("Agrega productos antes de guardar la cotización");
            return;
          }
          form("quote", quoteId, { total: cartTotal(cart), quote: quoteDraft });
          break;
        case "new_quote":
          setQuoteId(null);
          setQuoteDraft({ mode: "new", valid_until: localDate(15), note: "" });
          setCustomerId("");
          setView("pos");
          break;
        case "clear_cart":
          if (cart.length) form("clear_cart");
          break;
        case "hardware_delivery": {
          if (business !== 2) return;
          const delivery = await api(2, "/api/hardware-deliveries?id=" + id);
          form("hardware_delivery", id, { delivery });
          break;
        }
        case "delivery_report":
          if (business === 2) setView("delivery_report");
          break;
        case "convert_quote": {
          const resumed = quoteDraft?.mode === "convert" && Number(quoteId) === Number(id);
          if (cart.length && !resumed) throw Error("Guarda o vacía la venta actual antes de facturar la cotización.");
          if (!online || state.degraded) throw Error("Conéctate al servidor para facturar la cotización.");
          if (!state.cash) { form("open_cash"); break; }
          const quote = await api(2, "/api/hardware-deliveries?quote=" + id);
          form("checkout", id, { quote });
          break;
        }
        case "edit_quote": {
          if (cart.length) {
            toast(
              "Guarda o vacía la venta actual antes de cargar la cotización",
            );
            return;
          }
          const q = await api(business, "/api/quote?id=" + id);
          const lines = q.lines.map((l) => {
            if(l.unregistered){const option=(state.unregistered_options||[]).find(item=>Number(item.id)===Number(l.option_id)),typeName=option?.name||l.unregisteredType||"OTROS",rawName=l.name||l.description||"OTROS",cleanName=l.note&&rawName.endsWith(` · ${l.note}`)?rawName.slice(0,-(` · ${l.note}`).length):rawName;return {id:`extra-${uid()}`,unregistered:true,unregisteredType:typeName,customDescription:String(typeName).toUpperCase()==="OTROS"?cleanName:"",option_id:l.option_id||null,name:cleanName,note:l.note||"",qty:l.qty,unit:"und",price:l.price,originalPrice:l.price,discount:0,total:l.total,price_basis:1,description:l.note||"Producto no registrado · no afecta inventario"};}
            const p = state.products.find((p) => p.id === l.product_id);
            if (!p)
              throw Error("La cotización contiene un producto no disponible");
            return { ...p, qty: l.qty, price: l.price, manualPrice: p.fixed_price === 0, third_party_name: l.third_party_name || "" };
          });
          setCart(lines);
          setQuoteId(id);
          setQuoteDraft({ id, mode: "edit", valid_until: q.valid_until, note: q.note || "" });
          setCustomerId(q.customer_id || "");
          requestId.current = uid();
          setView("pos");
          toast("Cotización cargada para editar. Guarda los cambios desde el punto de venta.");
          break;
        }
        case "delete_quote":
          form("delete_quote", id);
          break;
        case "send_emails": {
          toast("Procesando cola de correo…");
          const r = await api(business, "/api/send-emails", {});
          await refresh();
          toast(`${r.sent} de ${r.attempted} recibos enviados`);
          break;
        }
        case "quote_whatsapp": {
          const q = history.quotes.find((x) => x.id === id);
          const phone = String(q?.customer_phone || "").replace(/\D/g, "");
          if (!phone)
            throw Error("El cliente de la cotización no tiene teléfono registrado");
          window.open(
            `/quote.pdf?business=${business}&id=${id}`,
            "_blank",
            "noopener",
          );
          window.open(
            `https://wa.me/${phone}?text=${encodeURIComponent(
              "Hola, adjuntamos la cotización solicitada. Quedamos atentos a cualquier inquietud. El PDF se descargó en tu computador para que puedas adjuntarlo en este chat.",
            )}`,
            "_blank",
            "noopener",
          );
          toast(
            "Se descargó la cotización y se abrió WhatsApp Web. Adjunta el PDF en el chat.",
          );
          break;
        }
        case "invoice_sale":
          if (business !== 2) throw Error("La factura tamaño carta está disponible únicamente en ferretería");
          form("invoice", id);
          break;
        case "invoice_download": {
          if (business !== 2) throw Error("La factura tamaño carta está disponible únicamente en ferretería");
          const sale = history.sales.find((item) => item.id === id);
          if (!sale) throw Error("No se encontró la venta seleccionada");
          await downloadInvoicePdf(id, sale.number);
          toast("Factura PDF descargada correctamente");
          break;
        }
        case "invoice_whatsapp": {
          if (business !== 2) throw Error("La factura tamaño carta está disponible únicamente en ferretería");
          const sale = history.sales.find((item) => item.id === id);
          if (!sale) throw Error("No se encontró la venta seleccionada");
          const rawPhone = String(sale.customer_phone || "").replace(/\D/g, "");
          const phone = rawPhone.length === 10 && rawPhone.startsWith("3") ? `57${rawPhone}` : rawPhone;
          await downloadInvoicePdf(id, sale.number);
          const businessName = state.businesses.find((item) => item.id === 2)?.name || "nuestra ferretería";
          const message = `Hola${sale.customer ? ` ${sale.customer}` : ""}, adjuntamos la factura ${saleNumber(sale, 2)} de ${businessName} por ${cop(sale.total)}. Gracias por su compra.`;
          const whatsappUrl = phone
            ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
            : `https://web.whatsapp.com/send?text=${encodeURIComponent(message)}`;
          window.open(whatsappUrl, "_blank", "noopener");
          toast("Se descargó la factura y se abrió WhatsApp Web. Adjunta el PDF descargado en el chat.");
          break;
        }
        case "create_dispatch":
          setDispatchSaleId(id);
          setView("dispatches");
          break;
        case "print_offline_sale": {
          const pendingSale = savedLocalSale(business, id);
          if (!pendingSale) throw Error("La copia local de esta venta ya no está disponible");
          const data = pendingSale.data.data;
          const meta = data._offline || {};
          await printOfflineSale({
            businessName: business === 1 ? "MINI MARKET" : "FERRETERIA",
            requestId: pendingSale.requestId,
            cart: meta.items || [],
            payments: data.payments || [],
            cardFee: data.card_fee,
            total: Number(meta.total || 0),
            cashReceived: data.cash_received,
            change: data.change_given,
          });
          toast("Recibo local enviado a la impresora");
          break;
        }
        case "logout":
          if (cart.length) {
            toast("Termina o vacía la venta actual antes de cerrar sesión");
            return;
          }
          await api(business, "/api/logout", {});
          setState(null);
          setSetup(false);
          break;
        default:
          if (a === "reprint_sale") {
            await printReceipt(business, "sale", id);
            toast("Recibo enviado a la impresora");
          } else if (a === "sale_return") {
            const sale = await api(business, `/api/sale-return-options?id=${id}`);
            form(a, id, { sale });
          } else if (a.startsWith("receipt_")) showReceipt(a.slice(8), id);
          else form(a, id);
      }
    } catch (e) {
      toast(e.message);
    }
  }
  if (failure)
    return (
      <div className="empty">
        <strong>No se pudo abrir el portal</strong>
        {failure}
        <p>
          <Button onClick={() => location.reload()}>Reintentar</Button>
        </p>
      </div>
    );
  if (!state)
    return setup === null ? (
      <div className="loading">Conectando con tu negocio…</div>
    ) : (
      <Auth setup={setup} onLogin={login} />
    );
  const common = {
    state,
    history,
    business,
    admin,
    onAction: action,
    start,
    end,
    onDates: dates,
    onLoadMoreSales: loadMoreSales,
    inventoryLocked: state.degraded || !online,
    deliveryRevision,
  };
  const pages = {
    inventory: Inventory,
    customers: Customers,
    deposits: Deposits,
    guarantors: Guarantors,
    cash: Cash,
    sales: Sales,
    quotes: Quotes,
    delivery_report: PendingDeliveryReport,
    reports: Reports,
    settings: Settings,
    accounting: Accounting,
    dairy: Dairy,
    dispatches: Dispatches,
    labels: Labels,
    transport: TransportServices,
  };
  const Page = pages[view];
  return (
    <>
      <div className="shell">
        <aside className="sidebar">
          <Brand />
          <div className="business-label">
            {business === 1 ? "MINI MARKET" : "FERRETERÍA"}
          </div>
          <div className="nav-label">OPERACIÓN DIARIA</div>
          <nav className="nav">
            {navigation
              .filter(
                (x) =>
                  (x[0] !== "quotes" || business === 2) &&
                  (x[0] !== "transport" || business === 2) &&
                  (x[0] !== "vegetables" || business === 1) &&
                  (x[0] !== "dairy" || (business === 1 && state.dairy_access?.can_view)) &&
                  (x[0] !== "accounting" || state.finance_access?.can_view) &&
                  (!["reports", "settings"].includes(x[0]) || admin),
              )
              .map(([id, icon, label]) => (
                <button
                  key={id}
                  className={view === id ? "active" : ""}
                  onClick={() => navigate(id)}
                >
                  <span className="nav-icon">{icon}</span>
                  {label}
                </button>
              ))}
          </nav>
          <div className="side-bottom">
            <b>{state.user.name}</b>
            <br />
            <small>{admin ? "Administrador" : "Cajero"}</small>
            <br />
            <Button onClick={() => action("password")}>
              Cambiar PIN
            </Button>
            <Button onClick={() => action("logout")}>Cerrar sesión</Button>
          </div>
        </aside>
        <main>
          <header className="topbar">
            <div className="business-switch" aria-label="Cambiar negocio">
              {state.businesses.map((b) => (
                <button
                  key={b.id}
                  disabled={switching}
                  className={business === b.id ? "selected" : ""}
                  onClick={() => switchBusiness(b.id)}
                >
                  {b.name}
                </button>
              ))}
            </div>
            <button
              className={`status sync-status ${!online || pending || state.degraded ? "local-mode" : ""}`}
              title="Sincronizar operaciones pendientes"
              onClick={async () => {
                if (!navigator.onLine) return toast("Sin conexión. Las operaciones siguen guardadas en este equipo.");
                const result = await syncPendingSales();
                setPending(result.pending);
                try {
                  const current = await refresh(business, start, end, { customers: true });
                  if (current.degraded) {
                    toast("D1 todavía no responde correctamente. Los datos locales permanecen protegidos.", "error", 5000);
                    return;
                  }
                  toast(result.pending ? `${result.pending} operación(es) aún pendientes` : "D1 conectado · sincronización al día");
                } catch (error) {
                  toast(`No se pudo confirmar la conexión con D1: ${error.message}`, "error", 5000);
                }
              }}
            >
              {state.degraded ? "Modo local · D1 en pausa" : online ? "En línea" : "Sin internet"}{pending ? ` · ${pending} pendiente(s)` : state.degraded ? "" : " · sincronizado"}
            </button>
            <Badge tone={state.cash?.offline || !state.cash ? "warn" : ""}>
              {state.cash ? (state.cash.offline ? "Caja local · pendiente" : "Caja abierta #" + state.cash.id) : "Caja cerrada"}
            </Badge>
          </header>
          <div className="workspace">
            {switching ? (
              <div className="loading">Cambiando de negocio…</div>
            ) : view === "pos" || view === "vegetables" ? (
              <>
              {business === 2 && view === "pos" && <PendingDeliveryBar revision={deliveryRevision}
                onOpen={id => action("hardware_delivery",id)} />}
              <PointOfSale
                key={`${business}-${view}`}
                vegetables={view === "vegetables"}
                {...common}
                cart={cart}
                quoteId={quoteId}
                quoteMode={quoteDraft?.mode === "new" || quoteDraft?.mode === "edit"}
                customerId={customerId}
                setCustomerId={setCustomerId}
                focusKey={focusKey}
                parkedSales={parkedSales.filter(x=>x.business===business)}
                onNewSale={newSale}
                onResumeSale={resumeSale}
                onProduct={addProduct}
                onRemove={(i) => {
                  setCart((c) => c.filter((_, j) => i !== j));
                  requestId.current = uid();
                }}
              />
              </>
            ) : (
              <Page {...common} initialSaleId={view === "dispatches" ? dispatchSaleId : null} onInitialSaleHandled={() => setDispatchSaleId(null)} onBack={() => setView("pos")} />
            )}
          </div>
        </main>
      </div>
      {modal?.type === "checkout" ? (
        <Checkout
          key={modal.key}
          total={modal.quote?.total ?? cartTotal(cart)}
          business={business}
          cart={cart}
          customers={state.customers}
          customerDeposits={state.customer_deposits || []}
          customerId={modal.quote ? modal.quote.customer_id : customerId}
          requestId={modal.quote ? modal.requestId : requestId.current}
          quoteId={modal.quote?.id ?? quoteId}
          quote={modal.quote}
          cardSettings={state.card_fee_settings}
          onClose={close}
          onSave={saveSale}
        />
      ) : modal?.type === "hardware_delivery" ? (
        <DeliveryDialog key={modal.key} initial={modal.delivery} onClose={close}
          online={online && !state.degraded} onChanged={() => {
            setDeliveryRevision(value => value + 1);
            refresh().catch(() => {});
          }} />
      ) : modal?.type === "receipt" ? (
        <Receipt
          key={modal.key}
          {...modal}
          business={business}
          onClose={close}
          onEmail={(id) => form("email", id)}
        />
      ) : modal?.type === "invoice" ? (
        <LetterInvoice
          key={modal.key}
          id={modal.id}
          onClose={close}
          onWhatsApp={(id) => action("invoice_whatsapp", id)}
        />
      ) : modal?.type === "account_statement" ? (
        <AccountStatement key={modal.key} businessName={modal.businessName} statement={modal.statement} onClose={close} />
      ) : (
        modal && (
          <OperationForm
            key={modal.key}
            config={modal}
            {...common}
            onClose={close}
            onSubmit={saveForm}
          />
        )
      )}
      {message && (
        <div className={`react-toast ${message.tone === "error" ? "error" : ""}`} role={message.tone === "error" ? "alert" : "status"} aria-live={message.tone === "error" ? "assertive" : "polite"}>
          {message.text}
        </div>
      )}
    </>
  );
}
