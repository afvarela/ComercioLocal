import { methods } from "./format.js";
export function cents(value) {
  const v = Number(value || 0);
  return Number.isFinite(v) ? Math.round(v * 100) : 0;
}
export function paymentState(total, values, paymentMethods = methods) {
  const electronic = paymentMethods.slice(1).reduce((s, m) => s + cents(values[m]), 0);
  const cash = cents(values.Efectivo),
    paid = cash + electronic;
  return {
    electronic,
    cash,
    paid,
    remaining: Math.max(0, total - paid),
    change: Math.max(0, paid - total),
    excessElectronic: electronic > total,
  };
}
// Editing any non-cash field redistributes only the cash remainder.
// Other electronic entries stay intact. Cash may then be edited for tender/change or credit.
export function updatePayment(total, values, method, value, paymentMethods = methods) {
  const next = { ...values, [method]: value };
  if (method !== "Efectivo") {
    const electronic = paymentMethods.slice(1).reduce((s, m) => s + cents(next[m]), 0);
    next.Efectivo = String(Math.max(0, total - electronic) / 100);
  }
  return next;
}
export const initialPayments = (total, paymentMethods = methods) =>
  Object.fromEntries(
    paymentMethods.map((m) => [m, m === "Efectivo" ? String(total / 100) : ""]),
  );

export function selectSaleMethod(total, method, paymentMethods, depositAvailable = total) {
  if (method === "Efectivo") return initialPayments(total,paymentMethods);
  const amount = method === "Saldo a favor" ? Math.min(total,depositAvailable) : total;
  return updatePayment(total,initialPayments(total,paymentMethods),method,String(amount / 100),paymentMethods);
}

export function keypadValue(current, key, replace = false) {
  if (key === "⌫") return String(current || "").slice(0, -1);
  const digits = String(current || "").replace(/\D/g, "");
  const next = replace ? key : digits + key;
  return String(Math.min(999999999, Number(next || 0)));
}
