import React, { useEffect, useState } from "react";
import { api } from "../lib/api.js";
import { cop, localDate, uid } from "../lib/format.js";
import {
  Head,
  Button,
  Panel,
  Table,
  Metrics,
  Badge,
  Modal,
  Field,
  Select,
  Notice,
} from "../components/UI.jsx";
const money = (name, label, props = {}) => (
  <Field
    name={name}
    label={label}
    type="number"
    min="0"
    step="0.01"
    {...props}
  />
);
const AccountSelect = ({ accounts, name = "account_id", label = "Cuenta" }) => (
  <Select name={name} label={label} required>
    {accounts.map((a) => (
      <option key={a.id} value={a.id}>
        {a.name}
      </option>
    ))}
  </Select>
);

export default function Accounting({ business }) {
  const [data, setData] = useState(null),
    [tab, setTab] = useState("bank"),
    [form, setForm] = useState(null),
    [error, setError] = useState("");
  const [filters, setFilters] = useState({
    start: "",
    end: "",
    account: "",
    kind: "",
  });
  const load = async () => {
    try {
      setData(await api(business, "/api/finance"));
      setError("");
    } catch (e) {
      setError(e.message);
    }
  };
  useEffect(() => {
    setData(null);
    setForm(null);
    setTab("bank");
    load();
  }, [business]);
  async function save(values) {
    const payload = { ...values, request_id: uid() };
    if (["invoice_create", "invoice_edit", "invoice_pay"].includes(form.type))
      payload.payments = data.accounts.map((a) => ({
        account_id: a.id,
        amount: values[`pay_${a.id}`] || 0,
      }));
    if (["profit_create", "profit_fund"].includes(form.type))
      payload.allocations = data.accounts.map((a) => ({
        account_id: a.id,
        amount: values[`fund_${a.id}`] || 0,
      }));
    await api(business, "/api/finance-command", {
      action: form.type,
      data: payload,
    });
    setForm(null);
    await load();
  }
  if (error) return <Notice>{error}</Notice>;
  if (!data) return <div className="loading">Cargando contabilidad…</div>;
  const s = data.summary,
    p = data.permission || {},
    canCreate = p.can_create ?? p.can_write,
    canExport = p.can_export ?? p.can_report,
    account = (name) =>
      data.accounts.find((a) => a.name === name)?.balance || 0;
  const movements = data.movements.filter(
    (x) =>
      (!filters.start || x.effective_date >= filters.start) &&
      (!filters.end || x.effective_date <= filters.end) &&
      (!filters.account || String(x.account_id) === filters.account) &&
      (!filters.kind || x.kind === filters.kind),
  );
  const kinds = [...new Set(data.movements.map((x) => x.kind))].sort(),
    tabs = [
      ["bank", "Banco"],
      ["movements", "Extracto"],
      ["invoices", "Facturas"],
      ["payroll", "Nómina"],
      ["profits", "Utilidades"],
      ["accounts", "Saldos y transferencias"],
      ["reports", "Configuración"],
    ];
  return (
    <>
      <Head
        title="Contabilidad y Finanzas"
        subtitle="Banco consolidado desde los cierres de caja, facturas y movimientos financieros."
      />
      <div className="tabs finance-tabs">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            className={tab === id ? "active" : ""}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "movements" && (
        <>
          <Metrics
            items={[
              {
                label: "Saldo contable",
                value: cop(s.total),
                note: "Cierres de caja y movimientos registrados",
              },
              { label: "Efectivo", value: cop(account("Efectivo")) },
              { label: "Nequi", value: cop(account("Nequi")) },
              { label: "Bancolombia", value: cop(account("Bancolombia")) },
              {
                label: "Fondo de reinversión",
                value: cop(s.reinvestment_available),
              },
              {
                label: "Utilidad pendiente de repartir",
                value: cop(s.distribution_pending),
              },
            ]}
          />
          <Panel padded className="statement-filters">
            <div className="form-grid">
              <Field
                label="Desde"
                type="date"
                value={filters.start}
                onChange={(e) =>
                  setFilters({ ...filters, start: e.target.value })
                }
              />
              <Field
                label="Hasta"
                type="date"
                value={filters.end}
                onChange={(e) =>
                  setFilters({ ...filters, end: e.target.value })
                }
              />
              <Select
                label="Cuenta"
                value={filters.account}
                onChange={(e) =>
                  setFilters({ ...filters, account: e.target.value })
                }
              >
                <option value="">Todas</option>
                {data.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
              <Select
                label="Tipo"
                value={filters.kind}
                onChange={(e) =>
                  setFilters({ ...filters, kind: e.target.value })
                }
              >
                <option value="">Todos</option>
                {kinds.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </Select>
            </div>
            {canExport && (
              <a
                className="export-button"
                href={`/api/finance-report.xlsx?business=${business}&kind=movements&start=${filters.start || "2000-01-01"}&end=${filters.end || "2999-12-31"}`}
              >
                Exportar extracto a Excel
              </a>
            )}
          </Panel>
          <Panel title="Movimientos financieros">
            <div className="bank-statement">
              {movements.length ? (
                movements.map((x) => (
                  <button
                    className="statement-row"
                    key={x.id}
                    onClick={() =>
                      setForm({ type: "movement_detail", item: x })
                    }
                  >
                    <span
                      className={`statement-icon ${x.direction > 0 ? "income" : "expense"}`}
                    >
                      {x.direction > 0 ? "↓" : "↑"}
                    </span>
                    <span>
                      <b>{x.concept}</b>
                      <small>
                        {x.effective_date} · {x.kind} · {x.account}
                      </small>
                    </span>
                    <span
                      className={x.direction > 0 ? "money-in" : "money-out"}
                    >
                      {x.direction > 0 ? "+" : "−"}
                      {cop(x.amount)}
                      <small>Saldo contable: {cop(x.balance_after)}</small>
                    </span>
                  </button>
                ))
              ) : (
                <p className="empty">No hay movimientos con estos filtros.</p>
              )}
            </div>
          </Panel>
        </>
      )}
      {tab === "bank" && (
        <>
          <Metrics
            items={[
              {
                label: "Banco total",
                value: cop(data.bank?.total || 0),
                note: "Ventas y abonos cerrados menos facturas, terceros y devoluciones",
              },
              {
                label: "Efectivo",
                value: cop(data.bank?.Efectivo?.balance || 0),
                note: `Ingresos ${cop(data.bank?.Efectivo?.sales || 0)} · Facturas ${cop(data.bank?.Efectivo?.spent || 0)} · Devoluciones ${cop(data.bank?.Efectivo?.refunds || 0)}`,
              },
              {
                label: "Nequi",
                value: cop(data.bank?.Nequi?.balance || 0),
                note: `Ingresos ${cop(data.bank?.Nequi?.sales || 0)} · Facturas ${cop(data.bank?.Nequi?.spent || 0)} · Devoluciones ${cop(data.bank?.Nequi?.refunds || 0)}`,
              },
              {
                label: "Bancolombia",
                value: cop(data.bank?.Bancolombia?.balance || 0),
                note: `Ingresos ${cop(data.bank?.Bancolombia?.sales || 0)} · Facturas ${cop(data.bank?.Bancolombia?.spent || 0)} · Devoluciones ${cop(data.bank?.Bancolombia?.refunds || 0)}`,
              },
              {
                label: "Notas de devolución",
                value: cop(data.bank?.refunds || 0),
                note: "Salidas devueltas al cliente desde el saldo acumulado; no alteran el cierre diario",
              },
              {
                label: "Entregado a terceros",
                value: cop(data.bank?.third_party_paid || 0),
                note: "Salida de dinero recaudado para otras personas; no es gasto operativo",
              },
              {
                label: "Gastos / salidas",
                value: cop(data.bank?.expenses || 0),
                note: `Facturas registradas ${cop(data.bank?.invoice_expenses || 0)} · Otras salidas ${cop(data.bank?.other_outflows || 0)}`,
              },
            ]}
          />
          <Notice info>
            Las ventas y los abonos se trasladan al Banco al cerrar la caja. Las
            devoluciones por Nequi se descuentan directamente del ahorro
            acumulado y se muestran como movimientos separados, sin reducir las
            ventas del cierre diario.
          </Notice>
          <Panel title="Ventas y abonos trasladados después del cierre">
            <Table
              headers={[
                "Caja / cierre",
                "Efectivo",
                "Nequi",
                "Bancolombia",
                "Total",
              ]}
              rows={(data.bank_closures || []).map((x) => [
                <>
                  Caja #{x.cash_id}
                  <small>{x.closed_at}</small>
                </>,
                cop(x.efectivo),
                cop(x.nequi),
                cop(x.bancolombia),
                <b>{cop(x.total)}</b>,
              ])}
            />
          </Panel>
          <Panel title="Movimientos del Banco">
            <div className="bank-statement">
              {data.movements.filter((x) =>
                ["cash_close", "invoice", "sale_return", "transport_service"].includes(
                  x.source_type,
                ),
              ).length ? (
                data.movements
                  .filter((x) =>
                    ["cash_close", "invoice", "sale_return", "transport_service"].includes(
                      x.source_type,
                    ),
                  )
                  .map((x) => (
                    <button
                      className="statement-row"
                      key={x.id}
                      onClick={() =>
                        setForm({ type: "movement_detail", item: x })
                      }
                    >
                      <span
                        className={`statement-icon ${x.direction > 0 ? "income" : "expense"}`}
                      >
                        {x.direction > 0 ? "↓" : "↑"}
                      </span>
                      <span>
                        <b>{x.concept}</b>
                        <small>
                          {x.effective_date} · {x.account}
                        </small>
                      </span>
                      <span
                        className={x.direction > 0 ? "money-in" : "money-out"}
                      >
                        {x.direction > 0 ? "+" : "−"}
                        {cop(x.amount)}
                      </span>
                    </button>
                  ))
              ) : (
                <p className="empty">Todavía no hay movimientos bancarios.</p>
              )}
            </div>
          </Panel>
        </>
      )}
      {tab === "invoices" && (
        <>
          <div className="actions finance-actions">
            {canCreate && (
              <Button
                primary
                onClick={() => setForm({ type: "invoice_create" })}
              >
                + Registrar factura
              </Button>
            )}
          </div>
          <Panel title="Facturas de compra">
            <Table
              headers={[
                "Factura / fecha",
                "Proveedor",
                "Descripción",
                "Total",
                "Pagado con",
                "Pagado",
                "Saldo",
                "Estado",
                "Acciones",
              ]}
              rows={data.invoices.map((x) => [
                <>
                  {x.number}
                  <small>{x.invoice_date}</small>
                </>,
                x.supplier || "—",
                x.description,
                cop(x.total),
                x.payments?.length
                  ? x.payments.map((item) => (
                      <small key={`${x.id}-${item.account_id}`}>
                        {item.account}: {cop(item.amount)}
                      </small>
                    ))
                  : "—",
                cop(x.paid),
                cop(x.total - x.paid),
                <Badge tone={x.status === "paid" ? "" : "warn"}>
                  {x.status === "paid"
                    ? "Pagada"
                    : x.status === "partial"
                      ? "Parcial"
                      : "Pendiente"}
                </Badge>,
                <div className="actions">
                  {p.can_edit && (
                    <Button
                      onClick={() => setForm({ type: "invoice_edit", item: x })}
                    >
                      Editar
                    </Button>
                  )}
                  {x.total > x.paid && p.can_authorize && (
                    <Button
                      onClick={() => setForm({ type: "invoice_pay", item: x })}
                    >
                      Abonar
                    </Button>
                  )}
                </div>,
              ])}
            />
          </Panel>
        </>
      )}
      {tab === "payroll" && (
        <>
          <div className="actions finance-actions">
            {canCreate && (
              <>
                <Button onClick={() => setForm({ type: "employee_create" })}>
                  + Empleado
                </Button>
                <Button
                  primary
                  onClick={() => setForm({ type: "payroll_create" })}
                >
                  + Nómina
                </Button>
              </>
            )}
          </div>
          <div className="grid2">
            <Panel title="Empleados">
              <Table
                headers={["Empleado", "Cargo", "Salario", "Estado"]}
                rows={data.employees.map((x) => [
                  <>
                    {x.name}
                    <small>{x.document}</small>
                  </>,
                  x.position,
                  cop(x.salary),
                  x.active ? "Activo" : "Inactivo",
                ])}
              />
            </Panel>
            <Panel title="Nómina">
              <Table
                headers={[
                  "Empleado / período",
                  "Neto",
                  "Pagado",
                  "Saldo",
                  "Acción",
                ]}
                rows={data.payrolls.map((x) => [
                  <>
                    {x.employee}
                    <small>{x.period}</small>
                  </>,
                  cop(x.net_total),
                  cop(x.paid),
                  cop(x.net_total - x.paid),
                  x.net_total > x.paid && p.can_authorize ? (
                    <Button
                      onClick={() => setForm({ type: "payroll_pay", item: x })}
                    >
                      Pagar
                    </Button>
                  ) : (
                    "—"
                  ),
                ])}
              />
            </Panel>
          </div>
        </>
      )}
      {tab === "profits" && (
        <>
          <div className="actions finance-actions">
            {canCreate && (
              <>
                <Button
                  primary
                  onClick={() => setForm({ type: "profit_create" })}
                >
                  + Registrar utilidad y valores
                </Button>
                <Button onClick={() => setForm({ type: "beneficiary_create" })}>
                  + Beneficiario
                </Button>
              </>
            )}
            {p.can_authorize && (
              <>
                <Button onClick={() => setForm({ type: "profit_payout" })}>
                  Registrar pago de utilidad
                </Button>
                <Button onClick={() => setForm({ type: "reinvestment_use" })}>
                  Pagar con reinversión
                </Button>
              </>
            )}
          </div>
          <Notice info>
            La utilidad y los valores por cuenta son registros manuales
            independientes de las ventas.
          </Notice>
          <Panel title="Distribución de utilidades">
            <Table
              headers={[
                "Período",
                "Utilidad",
                "Fondo",
                "Reinversión reservada",
                "Disponible",
                "Ya repartido",
                "Pendiente",
                "No distribuida",
                "Valores registrados",
              ]}
              rows={data.profits.map((x) => [
                x.period,
                cop(x.profit),
                cop(x.distribution_fund),
                cop(x.reinvestment),
                cop(x.available_distribution),
                cop(x.distributed),
                cop(Math.max(0, x.available_distribution - x.distributed)),
                cop(x.remaining_profit),
                <div className="actions">
                  <b>{cop(x.funded)}</b>
                  {canCreate && (
                    <Button
                      onClick={() => setForm({ type: "profit_fund", item: x })}
                    >
                      Agregar valores
                    </Button>
                  )}
                </div>,
              ])}
            />
          </Panel>
        </>
      )}
      {tab === "accounts" && (
        <>
          <Metrics
            items={[
              { label: "Total contable", value: cop(s.total) },
              { label: "Efectivo", value: cop(account("Efectivo")) },
              { label: "Nequi", value: cop(account("Nequi")) },
              { label: "Bancolombia", value: cop(account("Bancolombia")) },
            ]}
          />
          <div className="actions finance-actions">
            {p.can_authorize && (
              <Button primary onClick={() => setForm({ type: "transfer" })}>
                Transferir entre cuentas
              </Button>
            )}
            {p.can_configure && (
              <Button onClick={() => setForm({ type: "reconcile" })}>
                Registrar saldo observado
              </Button>
            )}
          </div>
          <Notice info>
            Estos saldos incluyen las ventas trasladadas desde cajas cerradas y
            los movimientos registrados en Contabilidad.
          </Notice>
        </>
      )}
      {tab === "reports" && (
        <div className="grid2">
          <Panel padded>
            <h2>Porcentajes por negocio</h2>
            <p>
              Fondo de distribución:{" "}
              <b>{data.settings.distribution_pct / 100}%</b>
            </p>
            <p>
              Reinversión sobre ese fondo:{" "}
              <b>{data.settings.reinvestment_pct / 100}%</b>
            </p>
            {p.can_configure && (
              <Button onClick={() => setForm({ type: "settings" })}>
                Cambiar porcentajes
              </Button>
            )}
          </Panel>
          <Panel padded>
            <h2>Exportaciones</h2>
            {canExport &&
              [
                ["movements", "Extracto"],
                ["invoices", "Facturas"],
                ["payroll", "Nómina"],
                ["profits", "Utilidades"],
              ].map(([kind, label]) => (
                <a
                  className="export-button finance-export"
                  key={kind}
                  href={`/api/finance-report.xlsx?business=${business}&kind=${kind}`}
                >
                  {label} (.xlsx)
                </a>
              ))}
          </Panel>
        </div>
      )}
      {form && (
        <FinanceForm
          form={form}
          data={data}
          onClose={() => setForm(null)}
          onSave={save}
        />
      )}
    </>
  );
}

function FinanceForm({ form, data, onClose, onSave }) {
  let title = "",
    body = null;
  const today = localDate(),
    accounts = data.accounts;
  if (form.type === "movement_detail") {
    const x = form.item;
    return (
      <Modal title="Detalle del movimiento" onClose={onClose} wide>
        <div className="movement-detail">
          <p>
            <b>Fecha:</b> {x.effective_date}
          </p>
          <p>
            <b>Descripción:</b> {x.concept}
          </p>
          <p>
            <b>Tipo:</b> {x.kind}
          </p>
          <p>
            <b>Cuenta:</b> {x.account}
          </p>
          <p>
            <b>Importe:</b>{" "}
            <span className={x.direction > 0 ? "money-in" : "money-out"}>
              {x.direction > 0 ? "+" : "−"}
              {cop(x.amount)}
            </span>
          </p>
          <p>
            <b>Saldo de la cuenta:</b> {cop(x.balance_after)}
          </p>
          <p>
            <b>Responsable:</b> {x.operator}
          </p>
          <p>
            <b>Documento:</b>{" "}
            {x.source_type
              ? `${x.source_type} #${x.source_id || "—"}`
              : "Sin documento"}
          </p>
        </div>
      </Modal>
    );
  }
  if (["invoice_create", "invoice_edit"].includes(form.type)) {
    const item = form.item || {},
      payments = new Map();
    for (const payment of item.payments || [])
      payments.set(
        Number(payment.account_id),
        (payments.get(Number(payment.account_id)) || 0) + payment.amount,
      );
    title =
      form.type === "invoice_edit" ? "Editar factura" : "Registrar factura";
    body = (
      <>
        <Notice info>
          Selecciona cómo se pagó la factura. Puedes dividir el valor entre
          Efectivo, Nequi y Bancolombia; esos pagos se cruzan contra el Banco.
        </Notice>
        {form.type === "invoice_edit" && (
          <input type="hidden" name="invoice_id" value={item.id} />
        )}
        <div className="form-grid">
          <Field
            name="invoice_date"
            label="Fecha"
            type="date"
            defaultValue={item.invoice_date || today}
            required
          />
          <Field
            name="number"
            label="Número"
            defaultValue={item.number || ""}
          />
          <Field
            name="description"
            label="Descripción"
            defaultValue={item.description || ""}
            required
          />
          {money("total", "Valor total", {
            required: true,
            defaultValue: item.total / 100 || "",
          })}
          {money("tax", "Impuestos", { defaultValue: item.tax / 100 || "0" })}
          <Field
            name="supplier"
            label="Proveedor"
            defaultValue={item.supplier || ""}
          />
          <Field
            name="supplier_document"
            label="Documento proveedor"
            defaultValue={item.supplier_document || ""}
          />
          <Field
            name="category"
            label="Categoría"
            defaultValue={item.category || ""}
          />
          <Field
            name="due_date"
            label="Vencimiento"
            type="date"
            defaultValue={item.due_date || ""}
          />
        </div>
        <Field
          name="note"
          label="Observaciones"
          defaultValue={item.note || ""}
        />
        <h3>Distribución del pago</h3>
        {accounts
          .filter((a) => ["Efectivo", "Nequi", "Bancolombia"].includes(a.name))
          .map((a) => (
            <React.Fragment key={a.id}>
              {money(`pay_${a.id}`, a.name, {
                defaultValue: (payments.get(a.id) || 0) / 100,
              })}
            </React.Fragment>
          ))}
      </>
    );
  } else if (form.type === "invoice_pay") {
    title = "Abonar factura";
    body = (
      <>
        <Notice info>
          Saldo pendiente: {cop(form.item.total - form.item.paid)}. Puedes
          dividir este abono entre varios medios.
        </Notice>
        <input type="hidden" name="invoice_id" value={form.item.id} />
        <Field name="date" label="Fecha" type="date" defaultValue={today} />
        {accounts
          .filter((a) => ["Efectivo", "Nequi", "Bancolombia"].includes(a.name))
          .map((a) => (
            <React.Fragment key={a.id}>
              {money(`pay_${a.id}`, a.name, { defaultValue: "0" })}
            </React.Fragment>
          ))}
      </>
    );
  } else if (form.type === "employee_create") {
    title = "Registrar empleado";
    body = (
      <>
        <Field name="name" label="Nombre" required />
        <Field name="document" label="Identificación" />
        <Field name="position" label="Cargo" />
        {money("salary", "Salario", { required: true })}
        <Field
          name="started"
          label="Ingreso"
          type="date"
          defaultValue={today}
        />
        <AccountSelect
          accounts={accounts}
          name="usual_account_id"
          label="Cuenta habitual"
        />
      </>
    );
  } else if (form.type === "payroll_create") {
    title = "Registrar nómina";
    body = (
      <>
        <Select name="employee_id" label="Empleado">
          {data.employees
            .filter((x) => x.active)
            .map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
        </Select>
        <Field
          name="period"
          label="Período"
          type="month"
          defaultValue={today.slice(0, 7)}
        />
        {money("base_salary", "Salario base", { required: true })}
        {money("bonuses", "Bonificaciones", { defaultValue: "0" })}
        {money("advances", "Anticipos", { defaultValue: "0" })}
        {money("deductions", "Deducciones", { defaultValue: "0" })}
      </>
    );
  } else if (form.type === "payroll_pay") {
    title = "Pagar nómina";
    body = (
      <>
        <Notice info>Saldo: {cop(form.item.net_total - form.item.paid)}</Notice>
        <input type="hidden" name="payroll_id" value={form.item.id} />
        {money("amount", "Valor", { required: true })}
        <AccountSelect accounts={accounts} />
        <Field name="date" label="Fecha" type="date" defaultValue={today} />
      </>
    );
  } else if (form.type === "profit_create") {
    title = "Registrar utilidad y valores";
    body = (
      <>
        <Notice info>
          La utilidad y los valores por cuenta se registran manualmente por
          separado. No se comparan con ventas y no tienen que coincidir entre
          sí.
        </Notice>
        <Field
          name="period"
          label="Mes"
          type="month"
          defaultValue={today.slice(0, 7)}
        />
        <Field
          name="date"
          label="Fecha del registro"
          type="date"
          defaultValue={today}
        />
        {money("profit", "Utilidad digitada", { required: true })}
        <h3>Valores independientes por cuenta</h3>
        {accounts.map((a) => (
          <React.Fragment key={a.id}>
            {money(`fund_${a.id}`, a.name, { defaultValue: "0" })}
          </React.Fragment>
        ))}
        <Field name="note" label="Observaciones" />
      </>
    );
  } else if (form.type === "profit_fund") {
    title = "Registrar valores por cuenta";
    body = (
      <>
        <Notice info>
          Estos valores son manuales e independientes de la utilidad y de las
          ventas.
        </Notice>
        <input type="hidden" name="profit_id" value={form.item.id} />
        <Field
          name="date"
          label="Fecha del registro"
          type="date"
          defaultValue={today}
        />
        {accounts.map((a) => (
          <React.Fragment key={a.id}>
            {money(`fund_${a.id}`, a.name, { defaultValue: "0" })}
          </React.Fragment>
        ))}
      </>
    );
  } else if (form.type === "beneficiary_create") {
    title = "Registrar beneficiario";
    body = (
      <>
        <Field name="name" label="Nombre" required />
        <Field name="document" label="Documento" />
      </>
    );
  } else if (form.type === "profit_payout") {
    title = "Pago de utilidad";
    body = (
      <>
        <Select name="profit_id" label="Período">
          {data.profits.map((x) => (
            <option key={x.id} value={x.id}>
              {x.period} · pendiente{" "}
              {cop(x.available_distribution - x.distributed)}
            </option>
          ))}
        </Select>
        <Select name="beneficiary_id" label="Beneficiario">
          {data.beneficiaries.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </Select>
        {money("amount", "Valor", { required: true })}
        <AccountSelect accounts={accounts} />
        <Field name="date" label="Fecha" type="date" defaultValue={today} />
      </>
    );
  } else if (form.type === "reinvestment_use") {
    title = "Pago con reinversión";
    body = (
      <>
        <Notice info>
          Fondo disponible: {cop(data.summary.reinvestment_available)}
        </Notice>
        {money("amount", "Valor", { required: true })}
        <Field name="concept" label="Concepto" required />
        <AccountSelect accounts={accounts} />
        <Field name="date" label="Fecha" type="date" defaultValue={today} />
        <Field name="invoice_id" label="Factura vinculada" type="number" />
      </>
    );
  } else if (form.type === "transfer") {
    title = "Transferir dinero";
    body = (
      <>
        <AccountSelect
          accounts={accounts}
          name="from_account_id"
          label="Desde"
        />
        <AccountSelect accounts={accounts} name="to_account_id" label="Hacia" />
        {money("amount", "Valor", { required: true })}
        <Field name="date" label="Fecha" type="date" defaultValue={today} />
        <Field name="concept" label="Descripción" />
      </>
    );
  } else if (form.type === "reconcile") {
    title = "Comparar saldo real";
    body = (
      <>
        <AccountSelect accounts={accounts} />
        {money("observed", "Saldo contado", { required: true })}
        <Field name="note" label="Observación" />
      </>
    );
  } else if (form.type === "settings") {
    title = "Porcentajes";
    body = (
      <>
        <Field
          name="distribution_pct"
          label="Fondo de distribución (%)"
          type="number"
          defaultValue={data.settings.distribution_pct / 100}
        />
        <Field
          name="reinvestment_pct"
          label="Reinversión sobre el fondo (%)"
          type="number"
          defaultValue={data.settings.reinvestment_pct / 100}
        />
      </>
    );
  }
  return (
    <Modal
      title={title}
      onClose={onClose}
      onSubmit={onSave}
      submit="Guardar operación"
      wide
    >
      {body}
    </Modal>
  );
}
