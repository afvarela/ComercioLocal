export const rateFields = ["commission_bps", "withholding_bps", "vat_bps", "other_bps"];
export const moneyFields = ["fixed", "other_fixed"];
const flags = ["enabled", "pass_through", "cover_withholding", "cover_vat"];
const scale = 10000n;
const square = scale * scale;
const round = (value, divisor) => (value + divisor / 2n) / divisor;
const ceil = (value, divisor) => (value + divisor - 1n) / divisor;

export function validateCardSettings(input) {
  const config = { provider: String(input.provider ?? "").trim().slice(0,100) };
  if (!config.provider) throw Error("Indique el proveedor del datáfono.");
  for (const key of [...rateFields, ...moneyFields, ...flags]) {
    const max = flags.includes(key) ? 1 : rateFields.includes(key) ? 10000 : 1e11;
    const value = input[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw Error("Revise las tasas y comisiones del datáfono.");
    config[key] = value;
  }
  const vat = BigInt(config.vat_bps);
  const effective = BigInt(config.commission_bps) * (scale + vat)
    + BigInt(config.withholding_bps + config.other_bps) * scale;
  if (effective >= square) throw Error("El porcentaje efectivo total debe ser inferior al 100 %.");
  return config;
}

export function cardFee(principal, input, simulate = false) {
  if (!input || (!input.enabled && !simulate) || !principal) return null;
  if (!Number.isSafeInteger(principal) || principal < 0) throw Error("Importe de datáfono inválido.");
  const c = validateCardSettings(input);
  const p = BigInt(principal), fixed = BigInt(c.fixed), otherFixed = BigInt(c.other_fixed);
  const commission = BigInt(c.commission_bps), withholding = BigInt(c.withholding_bps);
  const vat = BigInt(c.vat_bps), other = BigInt(c.other_bps);
  const coveredVat = c.cover_vat ? vat : 0n, coveredWithholding = c.cover_withholding ? withholding : 0n;
  const denominator = square - commission * (scale + coveredVat) - (coveredWithholding + other) * scale;
  const breakdown = gross => {
    const percentage = round(gross * commission,scale);
    return { percentage, fixed, withholding:round(gross*withholding,scale),
      vat:round((percentage+fixed)*vat,scale), other:round(gross*other,scale)+otherFixed };
  };
  let gross = p;
  if (c.pass_through || simulate) {
    const numerator = (p + fixed + otherFixed) * square + fixed * coveredVat * scale;
    gross = ceil(numerator, denominator * 100n) * 100n;
    // If cent-level deductions happen to round above the analytical result, add whole pesos.
    const f = breakdown(gross);
    const covered = f.percentage + f.fixed + f.other + (c.cover_vat ? f.vat : 0n) + (c.cover_withholding ? f.withholding : 0n);
    if (gross - covered < p) gross = ceil(numerator + 3n * square, denominator * 100n) * 100n;
  }
  const fees = breakdown(gross);
  const net = gross - Object.values(fees).reduce((a,b)=>a+b,0n);
  if (gross > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("El total por datáfono supera el límite permitido.");
  return Object.fromEntries(Object.entries({ principal:p,...fees,surcharge:gross-p,gross,net }).map(([k,v])=>[k,Number(v)]));
}
