import { cardFee, validateCardSettings } from '../cloudflare/card-fees.mjs';
import { selectSaleMethod } from '../src/lib/payments.js';
import test from "node:test";
import assert from "node:assert/strict";
import {
  initialPayments,
  updatePayment,
  paymentState,
  keypadValue,
} from "../src/lib/payments.js";
test("el teclado numérico reemplaza el total inicial con el primer dígito", () => {
  assert.equal(keypadValue("5000", "1", true), "1");
  assert.equal(keypadValue("1", "00"), "100");
  assert.equal(keypadValue("100", "⌫"), "10");
});
test("todo inicia en efectivo", () =>
  assert.equal(initialPayments(100000).Efectivo, "1000"));
test("500 de Nequi reduce efectivo de 1000 a 500", () => {
  const v = updatePayment(100000, initialPayments(100000), "Nequi", "500");
  assert.equal(v.Efectivo, "500");
  assert.equal(paymentState(100000, v).remaining, 0);
});
test("varios medios restan del efectivo sin modificar los demás", () => {
  let v = initialPayments(100000);
  v = updatePayment(100000, v, "Nequi", "300");
  v = updatePayment(100000, v, "Daviplata", "200");
  v = updatePayment(100000, v, "Bancolombia", "100");
  v = updatePayment(100000, v, "Datáfono", "150");
  assert.equal(v.Efectivo, "250");
  assert.equal(v.Nequi, "300");
  assert.equal(paymentState(100000, v).paid, 100000);
});
test("borrar un medio restaura su parte en efectivo", () => {
  let v = updatePayment(100000, initialPayments(100000), "Nequi", "500");
  v = updatePayment(100000, v, "Nequi", "");
  assert.equal(v.Efectivo, "1000");
});
test("efectivo recibido mayor permite calcular cambio", () => {
  let v = updatePayment(100000, initialPayments(100000), "Nequi", "500");
  v = updatePayment(100000, v, "Efectivo", "1000");
  assert.equal(paymentState(100000, v).change, 50000);
});
test("reducción manual de efectivo deja faltante para fiado", () => {
  let v = updatePayment(100000, initialPayments(100000), "Efectivo", "300");
  assert.equal(paymentState(100000, v).remaining, 70000);
});
test("excedente electrónico se marca, nunca crea efectivo negativo", () => {
  const v = updatePayment(100000, initialPayments(100000), "Nequi", "1500");
  assert.equal(v.Efectivo, "0");
  assert.equal(paymentState(100000, v).excessElectronic, true);
});
test("centavos no producen diferencia por error binario", () => {
  let v = updatePayment(100030, initialPayments(100030), "Nequi", "500.10");
  v = updatePayment(100030, v, "Daviplata", "0.20");
  assert.equal(v.Efectivo, "500");
  assert.equal(paymentState(100030, v).remaining, 0);
});
test("el saldo a favor puede combinarse con efectivo sin duplicar el pago", () => {
  const available = ["Efectivo", "Nequi", "Daviplata", "Bancolombia", "Datáfono", "Saldo a favor"];
  let values = initialPayments(200000, available);
  values = updatePayment(200000, values, "Saldo a favor", "750", available);
  assert.equal(values.Efectivo, "1250");
  assert.equal(paymentState(200000, values, available).paid, 200000);
});


const bold={provider:'Bold',commission_bps:269,fixed:30000,withholding_bps:150,vat_bps:0,
  other_bps:0,other_fixed:0,cover_withholding:1,cover_vat:0,enabled:1,pass_through:1};

test('datáfono calcula $2.401 y redondea cada descuento en centavos',()=>{
  const fee=cardFee(200000,bold);
  assert.deepEqual(fee,{principal:200000,percentage:6459,fixed:30000,withholding:3602,vat:0,other:0,
    surcharge:40100,gross:240100,net:200039});
  assert.equal(cardFee(0,bold),null);
  for(const value of [100,100000000000]){
    assert.ok(cardFee(value,bold).net>=value);
    assert.equal(cardFee(value,bold).gross%100,0);
  }
  assert.equal(cardFee(200000,{...bold,pass_through:0}).gross,200000);
  assert.equal(cardFee(200000,{...bold,enabled:0}),null);
  assert.equal(cardFee(200000,{...bold,enabled:0},true).gross,240100);
});

test('datáfono admite tarifas fijas, porcentajes, retenciones e IVA independientes',()=>{
  assert.equal(cardFee(200000,{...bold,fixed:0}).fixed,0);
  assert.equal(cardFee(200000,{...bold,commission_bps:0}).percentage,0);
  const ignored=cardFee(200000,{...bold,cover_withholding:0});
  assert.ok(ignored.withholding>0 && ignored.surcharge<40100);
  const exempt=cardFee(200000,{...bold,withholding_bps:0});
  assert.equal(exempt.withholding,0);
  const withVat=cardFee(200000,{...bold,vat_bps:1900,cover_vat:1,other_bps:50,other_fixed:1000});
  assert.ok(withVat.vat>0 && withVat.other>1000 && withVat.net>=200000);
  assert.throws(()=>validateCardSettings({...bold,commission_bps:10000}),/inferior/);
  assert.throws(()=>validateCardSettings({...bold,fixed:-1}),/tasas/);
});

test('cambiar medio, cantidades o descuento recalcula la porción de tarjeta sin acumular cargos',()=>{
  const methods=['Efectivo','Nequi','Datáfono'];
  const selected=selectSaleMethod(10000000,'Datáfono',methods);
  const mixed=updatePayment(10000000,selected,'Datáfono','50000',methods);
  assert.equal(Number(mixed.Efectivo),50000);
  assert.equal(cardFee(5000000,bold).fixed,30000);
  for(const method of ['Efectivo','Nequi']){
    const next=selectSaleMethod(10000000,method,methods);
    assert.equal(next.Datáfono,'');
  }
  const reduced=selectSaleMethod(9000000,'Datáfono',methods);
  assert.equal(Number(reduced.Datáfono),90000);
  const discounted=selectSaleMethod(8500000,'Datáfono',methods);
  assert.ok(cardFee(8500000,bold).surcharge<cardFee(9000000,bold).surcharge);
});
