import { cachedCatalog, syncCatalog as syncCatalogStore } from "./catalog.js";
const CACHE = "pos-api-cache-v2";
const QUEUE = "pos-offline-sales-v2";
const SYNCED_SALES = "pos-offline-synced-sales-v1";
const AUTH = "pos-offline-auth-v1";
const LOCAL_SESSION = "pos-offline-session-v1";
const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
function persistQueue(queue) {
  try {
    write(QUEUE, queue);
    const saved = read(QUEUE, null);
    if (!Array.isArray(saved) || saved.length !== queue.length || queue.some((item, index) => saved[index]?.requestId !== item.requestId))
      throw Error("La copia local no pudo verificarse");
  } catch (error) {
    throw Error(`No fue posible guardar la operación de forma segura en este equipo: ${error.message}`);
  }
}
const cacheKey = (business, path) => `${business}:${path}`;
const isServerOnlyPath = path => ["/api/hardware-deliveries", "/api/card-fees"].includes(path.split("?")[0]);
const isStatePath = path => path.split("?")[0] === "/api/state";
const isHistoryPath = path => path.startsWith("/api/history?") || path.startsWith("/api/sales-history?");
const isTransientFailure = error => !error?.status || [408, 429, 502, 503, 504].includes(Number(error.status));
const timeoutMessage = path => path.startsWith("/api/history?") || path.startsWith("/api/stock-moves?")
  ? "La consulta tardó más de 15 segundos. Reduce el rango de fechas o escribe un producto para precisar la búsqueda."
  : "Cloudflare está tardando en responder. Se usarán los datos guardados en este equipo mientras se recupera la conexión.";
function compactForCache(path, value) {
  if (!value || typeof value !== "object") return value;
  const copy = structuredClone(value);
  if (path.startsWith("/api/stock-moves?")) copy.stock_moves = (copy.stock_moves || []).slice(0, 500);
  if (isHistoryPath(path)) {
    const limits = { sales: 200, credit_sales: 200, sale_lines: 500, sale_payments: 500, stock_moves: 500, receivable_moves: 300, audit: 200, cash_moves: 200 };
    for (const [key, limit] of Object.entries(limits)) if (Array.isArray(copy[key])) copy[key] = copy[key].slice(0, limit);
  }
  return copy;
}
function rememberResponse(business, path, result) {
  try {
    const cache = read(CACHE, {}), prefixes = ["/api/history?", "/api/sales-history?", "/api/stock-moves?"];
    const isAdditionalSalesPage = path.startsWith("/api/sales-history?") && new URLSearchParams(path.split("?", 2)[1]).has("before");
    for (const prefix of prefixes) if (path.startsWith(prefix) && !isAdditionalSalesPage) for (const key of Object.keys(cache)) if (key.startsWith(`${business}:${prefix}`)) delete cache[key];
    cache[cacheKey(business, path)] = compactForCache(path, result);
    if (isStatePath(path)) cache[cacheKey(business, "/api/state")] = compactForCache(path, result);
    write(CACHE, cache);
  } catch {
    try {
      const cache = read(CACHE, {});
      for (const key of Object.keys(cache)) if (key.includes(":/api/history?") || key.includes(":/api/sales-history?") || key.includes(":/api/stock-moves?")) delete cache[key];
      write(CACHE, cache);
    } catch { /* El caché es auxiliar; nunca debe convertir una consulta exitosa en error. */ }
  }
}
const offlineAction = (path, data) => path === "/api/command" ? data?.action : path === "/api/logistics-command" && data?.action === "status" ? "logistics_status" : "";
const isOfflineSale = (path, data) => offlineAction(path, data) === "sale" && data?.data?.request_id;
const isOfflineCustomer = (path, data) => offlineAction(path, data) === "customer" && !data?.data?.id && data?.data?.request_id;
const isOfflineOperation = (path, data) => (offlineAction(path, data) === "sale" && !data?.data?.quote_id) || ["open_cash", "logistics_status", "deposit_create", "deposit_return", "correct_collection_method"].includes(offlineAction(path, data)) || isOfflineCustomer(path, data);
export const pendingSales = () => read(QUEUE, []);
const recentlySyncedSales = () => read(SYNCED_SALES, []);
export const savedLocalSale = (business, requestId) =>
  [...pendingSales(), ...recentlySyncedSales()].find((item) => item.business === business && item.action === "sale" && item.requestId === requestId);

function colombiaDay(value = new Date()) {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.valueOf())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(parsed);
}

function requestedHistoryRange(path) {
  const query = new URLSearchParams(String(path).split("?", 2)[1] || "");
  const day = colombiaDay();
  return { start: query.get("start") || day, end: query.get("end") || query.get("start") || day };
}

function belongsToHistory(item, path) {
  const { start, end } = requestedHistoryRange(path);
  const day = item.localDay || colombiaDay(item.created);
  return day >= start && day <= end;
}

function localCustomerId(requestId) {
  let hash = 0;
  for (const character of String(requestId)) hash = (hash * 31 + character.charCodeAt(0)) | 0;
  return -(Math.abs(hash) || 1);
}

async function pinVerifier(username, pin) {
  const bytes = new TextEncoder().encode(`comercio-local:${String(username).trim().toLowerCase()}:${pin}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function saveOfflineLogin(data) {
  write(AUTH, { username: String(data.username || "").trim().toLowerCase(), verifier: await pinVerifier(data.username, data.password) });
  localStorage.setItem(LOCAL_SESSION, "1");
}

async function offlineLogin(data) {
  const saved = read(AUTH, null);
  if (!saved || saved.username !== String(data.username || "").trim().toLowerCase() || saved.verifier !== await pinVerifier(data.username, data.password)) {
    const error = Error("Usuario o PIN incorrecto. Para habilitar el acceso local, inicia sesión una vez con internet.");
    error.status = 401;
    throw error;
  }
  localStorage.setItem(LOCAL_SESSION, "1");
  return { ok: true, offline: true };
}

function latestCached(cache, business, path) {
  const exact = cache[cacheKey(business, path)];
  if (exact !== undefined) return exact;
  if (!isHistoryPath(path)) return undefined;
  const prefix = `${business}:${path.startsWith("/api/sales-history?") ? "/api/sales-history?" : "/api/history?"}`;
  const latest = Object.keys(cache).filter((key) => key.startsWith(prefix)).sort().at(-1);
  if (!latest) return undefined;
  const fallback = structuredClone(cache[latest]);
  for (const key of ["sales", "credit_sales", "sale_lines", "sale_payments", "stock_moves", "payments", "top", "audit", "cash_moves"])
    if (Array.isArray(fallback[key])) fallback[key] = [];
  return fallback;
}

function rememberSavedSale(business, path, data, result, localRecord = {}) {
  if (!isOfflineSale(path, data) || !result?.id) return;
  const requestId = data.data.request_id;
  const recent = recentlySyncedSales().filter((entry) => !(entry.business === business && entry.requestId === requestId));
  const syncedAt = new Date().toISOString();
  const created = localRecord.created || result.created || syncedAt;
  recent.unshift({ business, path, data, action: "sale", requestId, ...localRecord, created, localDay: localRecord.localDay || colombiaDay(created), number: result.number ?? localRecord.number, syncedId: result.id, syncedAt });
  write(SYNCED_SALES, recent.slice(0, 200));
}

export function projectOfflineState(value, business) {
  if (!value?.products) return value;
  const state = structuredClone(value);
  state.customers ||= [];
  state.customer_deposits ||= [];
  for (const item of pendingSales().filter((entry) => entry.business === business && entry.action === "customer")) {
    const localId = Number(item.localId || localCustomerId(item.requestId));
    if (state.customers.some((customer) => Number(customer.id) === localId)) continue;
    const data = item.data.data;
    state.customers.push({
      id: localId,
      name: data.name,
      document: data.document || "",
      phone: data.phone || "",
      email: data.email || "",
      credit_limit: Math.round(Number(data.credit_limit || 0) * 100),
      balance: 0,
      total_purchases: 0,
      purchase_count: 0,
      offline: true,
    });
  }
  for (const item of pendingSales().filter((entry) => entry.business === business && entry.action === "deposit_create")) {
    if (state.customer_deposits.some((deposit) => String(deposit.id) === String(item.requestId))) continue;
    const data=item.data.data,customer=state.customers.find(entry=>Number(entry.id)===Number(data.customer_id)),amount=Math.round(Number(data.amount||0)*100);
    state.customer_deposits.unshift({id:item.requestId,number:"LOCAL",customer_id:Number(data.customer_id),customer:customer?.name||"Cliente local",customer_document:customer?.document||"",created:item.created,original_amount:amount,returned_amount:0,balance:amount,received_method:data.method,product_note:data.product_note||"",description:data.description||"",status:"Pendiente",offline:true});
  }
  for (const item of pendingSales().filter((entry) => entry.business === business && entry.action === "deposit_return")) {
    const deposit=state.customer_deposits.find(entry=>String(entry.id)===String(item.data.data.deposit_id));if(!deposit)continue;const amount=Math.round(Number(item.data.data.amount||0)*100);deposit.returned_amount=Number(deposit.returned_amount||0)+amount;deposit.balance=Math.max(0,Number(deposit.balance||0)-amount);deposit.status=deposit.balance?"Parcial":"Devuelto";deposit.offline=true;
  }
  for (const sale of pendingSales().filter((item) => item.business === business)) {
    for (const line of sale.data?.data?.lines || []) {
      const product = state.products.find((item) => item.id === Number(line.product_id));
      if (!product) continue;
      const amount = Number(line.qty) * (product.unit === "m" ? 1000 : 1);
      product.available = Math.max(0, Number(product.available) - amount);
      product.stock = Math.max(0, Number(product.stock) - amount);
    }
    if (sale.action === "sale" && sale.data?.data?.customer_id) {
      const customer = state.customers?.find((item) => item.id === Number(sale.data.data.customer_id));
      if (customer) {
        const total = Number(sale.data.data._offline?.total || 0);
        const paid = (sale.data.data.payments || []).reduce((sum, payment) => sum + Math.round(Number(payment.amount || 0) * 100), 0);
        customer.total_purchases = Number(customer.total_purchases || 0) + total;
        customer.purchase_count = Number(customer.purchase_count || 0) + 1;
        customer.balance = Number(customer.balance || 0) + Math.max(0, total - paid);
      }
      let depositUse=Math.round(Number((sale.data.data.payments||[]).find(payment=>payment.method==="Saldo a favor")?.amount||0)*100);
      for(const deposit of state.customer_deposits.filter(item=>Number(item.customer_id)===Number(sale.data.data.customer_id)&&Number(item.balance)>0).sort((a,z)=>String(a.created).localeCompare(String(z.created)))){const applied=Math.min(depositUse,Number(deposit.balance));deposit.balance-=applied;deposit.status=deposit.balance?"Parcial":"Aplicado";depositUse-=applied;if(!depositUse)break;}
    }
  }
  return state;
}

function projectedHistory(value, business, path) {
  if (!value?.sales) return value;
  const history = structuredClone(value);
  const cache = read(CACHE, {}), state = cache[cacheKey(business, "/api/state")];
  history.cash_sessions ||= [];
  history.customer_deposits = projectOfflineState({ products: [], customers: state?.customers || [], customer_deposits: value.customer_deposits || [] }, business).customer_deposits || [];
  history.deposit_returns ||= [];
  history.payment_corrections ||= [];
  for(const item of pendingSales().filter(entry=>entry.business===business&&belongsToHistory(entry,path))){
    const data=item.data.data;
    if(item.action==="deposit_return")history.deposit_returns.unshift({id:item.requestId,deposit_id:data.deposit_id,deposit_number:"LOCAL",customer:"Cliente local",created:item.created,amount:Math.round(Number(data.amount||0)*100),method:data.method,reason:data.reason,offline:true});
    if(item.action==="correct_collection_method")history.payment_corrections.unshift({id:item.requestId,collection_id:data.collection_id,created:item.created,old_method:"Pendiente",new_method:data.new_method,reason:data.reason,offline:true});
  }
  const localOpenings = pendingSales().filter((item) => item.business === business && item.action === "open_cash" && belongsToHistory(item, path));
  for (const item of localOpenings) {
    if (history.cash_sessions.some((cash) => String(cash.id) === String(item.requestId))) continue;
    const opening = Math.round(Number(item.data.data.opening || 0) * 100);
    history.cash_sessions.unshift({
      id: item.requestId,
      opened: item.created,
      opening,
      expected: opening,
      counted: null,
      closed: null,
      operator: state?.user?.name || "Usuario local",
      note: item.data.data.note || "Apertura guardada sin conexión",
      offline: true,
    });
  }
  const confirmedRequests = new Set(history.sales.map((sale) => sale.request_id).filter(Boolean));
  const recent = recentlySyncedSales();
  const cutoff = Date.now() - 7 * 86400000;
  const retainedRecent = recent.filter((item) => new Date(item.syncedAt || item.created).valueOf() >= cutoff).slice(0, 200);
  if (retainedRecent.length !== recent.length) write(SYNCED_SALES, retainedRecent);
  const localCopies = new Set(retainedRecent.map((item) => item.requestId));
  for (const sale of history.sales) if (localCopies.has(sale.request_id)) sale.local_copy = true;
  const stillRecent = retainedRecent.filter((item) => !confirmedRequests.has(item.requestId));
  const localSales = [
    ...pendingSales().filter((item) => item.business === business && item.action === "sale"),
    ...stillRecent.filter((item) => item.business === business),
  ].filter((item) => belongsToHistory(item, path));
  history.debts ||= [];
  history.receivable_moves ||= [];
  history.credit_sales ||= [];
  for (const item of localSales) {
    if (history.sales.some((sale) => sale.request_id === item.requestId)) continue;
    const meta = item.data.data._offline || {};
    const paid = (item.data.data.payments || []).reduce((sum, payment) => sum + Math.round(Number(payment.amount || 0) * 100), 0);
    const total = Number(meta.total || 0);
    const debt = Math.max(0, total - paid);
    const customer = state?.customers?.find((entry) => Number(entry.id) === Number(item.data.data.customer_id));
    const synced = Boolean(item.syncedId);
    history.sales.unshift({
      id: synced ? item.syncedId : item.requestId, request_id: item.requestId, number: synced ? item.number ?? null : "LOCAL", created: item.created,
      operator: meta.operator || state?.user?.name || "Usuario local",
      customer: meta.customer || customer?.name || null, customer_id: item.data.data.customer_id || null, total, cost: 0,
      debt, original_debt: debt,
      status: synced ? "active" : "local", offline: !synced, synced_local: synced,
    });
    if (debt && !history.debts.some((entry) => entry.request_id === item.requestId)) {
      history.debts.unshift({
        id: item.requestId,
        request_id: item.requestId,
        number: "LOCAL",
        created: item.created,
        customer_id: item.data.data.customer_id,
        customer: meta.customer || customer?.name || "Cliente local",
        document: customer?.document || "",
        phone: customer?.phone || "",
        due: item.data.data.due,
        debt,
        original_debt: debt,
        status: "local",
        offline: true,
      });
      history.receivable_moves.unshift({
        id: `${item.requestId}:credito`,
        created: item.created,
        customer: meta.customer || customer?.name || "Cliente local",
        kind: "Venta fiada local",
        amount: debt,
        balance_after: debt,
        note: "Pendiente de sincronizar",
        offline: true,
      });
      history.credit_sales.unshift({
        id: item.requestId,
        request_id: item.requestId,
        number: "LOCAL",
        created: item.created,
        customer_id: item.data.data.customer_id,
        customer: meta.customer || customer?.name || "Cliente local",
        original_debt: debt,
        debt,
        status: "local",
        offline: true,
      });
    }
  }
  return history;
}

function validateOfflineStock(business, data) {
  const cache = read(CACHE, {});
  const base = structuredClone(cache[cacheKey(business, "/api/state")] || {});
  if (!base.products?.length) base.products = cachedCatalog(business);
  if (!base?.products) return;
  const state = projectOfflineState(base, business);
  for (const line of data.data.lines || []) {
    const product = state.products.find((item) => item.id === Number(line.product_id));
    if (!product) throw Error("El producto no está disponible en la copia sin conexión");
    const amount = Number(line.qty) * (product.unit === "m" ? 1000 : 1);
    const available=Number(product.available||0),physical=Number(product.stock??available);
    if (amount > (business===2?physical:available))
      throw Error(`Existencias insuficientes sin conexión: ${product.name}`);
    if (business===2&&amount>available&&!String(data.data.reservation_override_reason||"").trim())
      throw Error("Escribe el motivo obligatorio para utilizar inventario reservado");
  }
}

function validateOfflineCredit(business, data) {
  if (!data.data.allow_credit) return;
  const cache = read(CACHE, {}), base = structuredClone(cache[cacheKey(business, "/api/state")] || {});
  if (!base.products?.length) base.products = cachedCatalog(business);
  const state = projectOfflineState(base, business);
  const customer = state.customers?.find((item) => Number(item.id) === Number(data.data.customer_id));
  if (!customer) throw Error("El cliente fiador no está disponible en la copia local");
  const total = Number(data.data._offline?.total || 0);
  const paid = (data.data.payments || []).reduce((sum, payment) => sum + Math.round(Number(payment.amount || 0) * 100), 0);
  const debt = Math.max(0, total - paid);
  if (!debt) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data.data.due || ""))) throw Error("Indica la fecha acordada del fiado");
  if (customer.credit_limit && Number(customer.balance || 0) + debt > Number(customer.credit_limit))
    throw Error("El saldo excede el cupo de crédito del cliente");
}

function enqueueOperation(business, path, data, reason) {
  const queue = pendingSales();
  const action = offlineAction(path, data);
  const requestId = data.data.request_id || `${action}-${crypto.randomUUID()}`;
  const existing = queue.find((item) => item.business === business && item.requestId === requestId);
  if (existing) return { offline: true, id: existing.localId || existing.requestId, change: 0, duplicate: true };
  if (action === "sale") {
    validateOfflineStock(business, data);
    validateOfflineCredit(business, data);
    const depositUse=Math.round(Number((data.data.payments||[]).find(payment=>payment.method==="Saldo a favor")?.amount||0)*100);
    if(depositUse){const cache=read(CACHE,{}),state=projectOfflineState(cache[cacheKey(business,"/api/state")],business),available=(state?.customer_deposits||[]).filter(item=>Number(item.customer_id)===Number(data.data.customer_id)).reduce((sum,item)=>sum+Number(item.balance||0),0);if(!data.data.customer_id||depositUse>available)throw Error("El saldo a favor local del cliente no es suficiente");}
  }
  if (["deposit_create","deposit_return","correct_collection_method"].includes(action)) {
    const cache=read(CACHE,{}),state=cache[cacheKey(business,"/api/state")];
    if(!state?.cash)throw Error("Abra la caja antes de registrar esta operación sin conexión");
    if(["deposit_return","correct_collection_method"].includes(action)&&state.user?.role!=="admin")throw Error("Solo un administrador puede realizar esta operación sin conexión");
    if(action==="deposit_create"){
      if(!state.customers?.some(customer=>Number(customer.id)===Number(data.data.customer_id)))throw Error("El cliente no está disponible en la copia local");
      if(!(Number(data.data.amount)>0)||!data.data.description)throw Error("Indique un valor positivo y la descripción del depósito");
    }
    if(action==="deposit_return"){
      const projected=projectOfflineState(state,business),deposit=projected.customer_deposits?.find(item=>String(item.id)===String(data.data.deposit_id)),amount=Math.round(Number(data.data.amount||0)*100);
      if(!deposit||amount<=0||amount>Number(deposit.balance||0))throw Error("La devolución supera el saldo local disponible");
    }
  }
  let localId = null;
  if (action === "customer") {
    localId = localCustomerId(requestId);
    const cache = read(CACHE, {});
    for (const key of Object.keys(cache).filter((name) => name.startsWith(`${business}:/api/state`))) {
      const state = cache[key];
      state.customers ||= [];
      if (!state.customers.some((customer) => Number(customer.id) === localId)) state.customers.push({
        id: localId,
        name: data.data.name,
        document: data.data.document || "",
        phone: data.data.phone || "",
        email: data.data.email || "",
        credit_limit: Math.round(Number(data.data.credit_limit || 0) * 100),
        balance: 0,
        total_purchases: 0,
        purchase_count: 0,
        offline: true,
      });
    }
    write(CACHE, cache);
  }
  if (action === "open_cash") {
    const cache = read(CACHE, {}), key = cacheKey(business, "/api/state"), state = cache[key];
    if (!state) throw Error("Abre la aplicación con Internet al menos una vez antes de trabajar sin conexión");
    if (state.cash) throw Error("Ya hay una caja abierta en este dispositivo");
    state.cash = {
      id: requestId,
      user_id: state.user?.id,
      opened: new Date().toISOString(),
      opening: Math.round(Number(data.data.opening || 0) * 100),
      expected: Math.round(Number(data.data.opening || 0) * 100),
      operator: state.user?.name || "Usuario local",
      note: data.data.note || "Apertura guardada sin conexión",
      offline: true,
    };
    for (const cacheName of Object.keys(cache).filter(name => name.startsWith(`${business}:/api/state`))) cache[cacheName] = structuredClone(state);
    write(CACHE, cache);
  }
  if (action === "logistics_status") {
    const cache = read(CACHE, {}), key = Object.keys(cache).find(name => name.startsWith(`${business}:/api/logistics`)) || cacheKey(business, "/api/logistics"), logistics = cache[key];
    const dispatch = logistics?.dispatches?.find((item) => item.id === Number(data.data.id));
    if (!dispatch) throw Error("El despacho no está disponible en la copia sin conexión");
    dispatch.status = data.data.status;
    dispatch.offline = true;
    cache[key] = logistics;
    write(CACHE, cache);
  }
  const created = new Date().toISOString();
  queue.push({ business, path, data, action, requestId, localId, created, localDay: colombiaDay(created), error: reason });
  persistQueue(queue);
  window.dispatchEvent(new Event("pos-queue-change"));
  return { offline: true, id: localId || requestId, change: 0, receipt: action === "deposit_create" ? "deposit" : action === "deposit_return" ? "deposit_return" : undefined };
}

async function request(business, path, data) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let response;
  try {
    try {
      response = await fetch(`${path}${path.includes("?") ? "&" : "?"}business=${business}`, {
        method: data === undefined ? "GET" : "POST",
        headers: data === undefined ? {} : { "Content-Type": "application/json", "X-POS-Request": "1" },
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        const timeoutError = Error(timeoutMessage(path));
        timeoutError.status = 408;
        throw timeoutError;
      }
      throw error;
    }
  } finally {
    clearTimeout(timeout);
  }
  let result;
  try { result = await response.json(); } catch { result = { error: "Respuesta inválida del servidor" }; }
  if (!response.ok) {
    const error = Error(result.error || "No se pudo completar la operación");
    error.status = response.status;
    throw error;
  }
  return result;
}

export async function syncProductCatalog(business, options = {}) {
  return syncCatalogStore(business, path => request(business, path), options);
}
export async function searchProducts(business, query, { exact = false, limit = 90 } = {}) {
  const params = new URLSearchParams({ q: String(query || ""), limit: String(limit) });
  if (exact) params.set("exact", "1");
  return request(business, `/api/product-search?${params}`);
}
export async function api(business, path, data) {
  if (path === "/api/login" && data && !navigator.onLine) return offlineLogin(data);
  if (path === "/api/logout" && data && !navigator.onLine) {
    localStorage.removeItem(LOCAL_SESSION);
    return { ok: true, offline: true };
  }
  try {
    const result = await request(business, path, data);
    if (isOfflineSale(path, data) && !data.data.quote_id) {
      try { rememberSavedSale(business, path, data, result); } catch { /* D1 ya confirmó la venta; no se fuerza un reintento duplicado. */ }
    }
    if (path === "/api/login" && data) await saveOfflineLogin(data);
    if (path === "/api/logout") localStorage.removeItem(LOCAL_SESSION);
    if (data === undefined && !isServerOnlyPath(path)) {
      rememberResponse(business, path, result);
      if (isStatePath(path)) localStorage.setItem(LOCAL_SESSION, "1");
    }
    return isHistoryPath(path) ? projectedHistory(result, business, path) : result;
  } catch (error) {
    if (path === "/api/login" && data && !error.status) return offlineLogin(data);
    if (path === "/api/logout" && data && !error.status) {
      localStorage.removeItem(LOCAL_SESSION);
      return { ok: true, offline: true };
    }
    if (isOfflineOperation(path, data) && (!navigator.onLine || isTransientFailure(error))) return enqueueOperation(business, path, data, error.message);
    if (data === undefined && !isServerOnlyPath(path) && (!navigator.onLine || isTransientFailure(error))) {
      const cached = latestCached(read(CACHE, {}), business, path);
      if (cached !== undefined) {
        if (isStatePath(path) && localStorage.getItem(LOCAL_SESSION) !== "1") {
          const denied = Error("Inicia sesión con tu usuario y PIN para trabajar sin internet");
          denied.status = 401;
          throw denied;
        }
        if (isStatePath(path)) return { ...projectOfflineState(cached, business), degraded: true };
        if (isHistoryPath(path)) return projectedHistory(cached, business, path);
        return cached;
      }
    }
    if (!error.status) throw Error("No se puede conectar con el servidor. Los datos ya cargados siguen disponibles.");
    throw error;
  }
}

export async function downloadInvoicePdf(id, number = id) {
  const response = await fetch(`/invoice.pdf?business=2&id=${encodeURIComponent(id)}`);
  const contentType = String(response.headers.get("Content-Type") || "").toLowerCase();
  if (!response.ok || !contentType.includes("application/pdf")) {
    let message = "No fue posible generar la factura PDF";
    try {
      const body = await response.clone().json();
      if (body?.error) message = body.error;
    } catch {
      const body = (await response.text()).trim();
      if (body && body !== "No encontrado") message = body;
    }
    throw Error(message);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `factura-ferreteria-${String(number).padStart(6, "0")}.pdf`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function syncPendingSales() {
  const queue = pendingSales(), remaining = [];
  let synced = 0;
  for (let index = 0; index < queue.length; index += 1) {
    const item = queue[index];
    try {
      const payload = item.action === "sale"
        ? { ...item.data, data: { ...item.data.data, _card_offline: true } }
        : item.data;
      const result = await request(item.business, item.path, payload);
      if (item.action === "sale") {
        rememberSavedSale(item.business, item.path, item.data, result, item);
      }
      if (item.action === "customer" && result?.id) {
        const localId = Number(item.localId || localCustomerId(item.requestId));
        const remoteId = Number(result.id);
        for (const pending of queue.slice(index + 1)) {
          if (pending.business === item.business && ["sale","deposit_create"].includes(pending.action) && Number(pending.data?.data?.customer_id) === localId)
            pending.data.data.customer_id = remoteId;
        }
        const cache = read(CACHE, {});
        for (const key of Object.keys(cache).filter((name) => name.startsWith(`${item.business}:/api/state`))) {
          const customer = cache[key]?.customers?.find((entry) => Number(entry.id) === localId);
          if (customer) Object.assign(customer, { id: remoteId, offline: false });
        }
        write(CACHE, cache);
      }
      synced += 1;
    }
    catch (error) {
      if (item.action === "open_cash" && error.status === 400 && /caja abierta/i.test(error.message)) {
        synced += 1;
        continue;
      }
      remaining.push({ ...item, error: error.message });
      if (!error.status) { remaining.push(...queue.slice(index + 1)); break; }
    }
  }
  persistQueue(remaining);
  window.dispatchEvent(new Event("pos-queue-change"));
  return { synced, pending: remaining.length };
}
