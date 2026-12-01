import test from "node:test";
import assert from "node:assert/strict";
import { matchesProductSearch, mergeStableProductResults } from "../src/lib/productSearch.js";

const product = {
  name: "SHAMPOO JOHNSONS ORIGINAL 25ML",
  sku: "TDESC-00737",
  barcode: "7701234567890",
  description: "Línea para niños",
  category: "Importación Excel",
};

test("encuentra una palabra ubicada en la mitad del nombre", () => {
  assert.equal(matchesProductSearch(product, "ORIGINAL"), true);
});

test("encuentra varias palabras sin exigir el orden del nombre", () => {
  assert.equal(matchesProductSearch(product, "original shampoo"), true);
});

test("acepta asteriscos para separar fragmentos recordados", () => {
  assert.equal(matchesProductSearch(product, "SHA* ORI*"), true);
  assert.equal(matchesProductSearch(product, "JOHN* 25M*"), true);
});

test("ignora mayúsculas, tildes y signos", () => {
  assert.equal(matchesProductSearch(product, "linea ninos"), true);
});

test("encuentra coincidencias parciales de SKU y código de barras", () => {
  assert.equal(matchesProductSearch(product, "0737 4567"), true);
});

test("descarta productos sin ninguna coincidencia", () => {
  assert.equal(matchesProductSearch(product, "acondicionador"), false);
});

test("no confunde UM original del Excel con el nombre comercial", () => {
  const imported = {
    name: "ACEITE BEBE JUNIORS 50ml",
    sku: "TDESC-01099",
    description: "Importado desde Excel, fila 1099. UM original: un",
    category: "Importacion Excel",
  };
  assert.equal(matchesProductSearch(imported, "ORIGINAL"), false);
  assert.equal(matchesProductSearch(imported, "JUNIORS"), true);
});

test("mantiene la posición visible cuando llegan resultados remotos", () => {
  const local = [
    { id: 7, name: "BUJE PRESION 2 X 1", available: 2 },
    { id: 8, name: "BUJE PRESION 3 X 2", available: 1 },
  ];
  const remote = [
    { id: 8, name: "BUJE PRESION 3 X 2", available: 5 },
    { id: 7, name: "BUJE PRESION 2 X 1", available: 9 },
    { id: 9, name: "BUJE LISO", available: 3 },
  ];
  const merged = mergeStableProductResults(local, remote, 90);
  assert.deepEqual(merged.map((item) => item.id), [7, 8, 9]);
  assert.equal(merged[0].available, 9);
  assert.equal(merged[1].available, 5);
});
