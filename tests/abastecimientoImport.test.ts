// Corre con: npm run test:abastecimiento
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planificarImportacion, skuDeProducto, fechaISO } from "../lib/abastecimientoImport";

// fecha | tracking | cantidad | producto | DAP | Pagué | TC | declarado | impuestos | total | llegada | días | nota
const fila = (c: Partial<Record<number, string>>) => Array.from({ length: 13 }, (_, i) => c[i] ?? "").join("\t");
const pedido = (fecha: string, trk: string, cant: number, prod: string, dap: number, pague: string, tc: string, nota = "", imp = "$1,000.00") =>
  fila({ 0: fecha, 1: trk, 2: String(cant), 3: prod, 4: `$${dap.toLocaleString("en-US")}.00`, 5: pague, 6: tc, 7: "$2,361.00", 8: imp, 10: "30/11/2026", 12: nota });
const mas = (cant: number, prod: string) => fila({ 2: String(cant), 3: prod });

describe("Importación de la planilla: productos y fechas", () => {
  it("traduce los nombres de la planilla a SKU y descarta las cajas CyTx", () => {
    assert.deepEqual(skuDeProducto("ABS"), { sku: "ABDOMEN", ignorar: false });
    assert.equal(skuDeProducto("ABS + BRAZOS").sku, "ABDOMEN-BRAZOS");
    assert.equal(skuDeProducto("ABS+BRAZOS").sku, "ABDOMEN-BRAZOS");
    assert.equal(skuDeProducto("GLUTEOS + CyTx3000").sku, "GLUTEOS");
    assert.equal(skuDeProducto("GLUTEOS + CyTx6000").sku, "GLUTEOS");
    assert.equal(skuDeProducto("PANTORILLAS").sku, "PANTORRILLAS");
    assert.deepEqual(skuDeProducto("NEGRO"), { sku: null, ignorar: true });
    assert.deepEqual(skuDeProducto("ALGO RARO"), { sku: null, ignorar: false });
  });
  it("las fechas dd/mm/aaaa pasan a ISO", () => {
    assert.equal(fechaISO("9/11/2026"), "2026-11-09");
    assert.equal(fechaISO("11/10/2026"), "2026-10-11");
    assert.equal(fechaISO("nada"), null);
  });
});

describe("Importación de la planilla: pedidos", () => {
  it("las filas sin fecha son más productos del mismo pedido", () => {
    const p = planificarImportacion([pedido("11/10/2026", "111", 216, "ABS", 10787, "$11,163.47", "$1,604"), mas(216, "ABS+BRAZOS"), mas(144, "GLUTEOS")].join("\n"));
    assert.equal(p.pedidos.length, 1);
    assert.deepEqual(p.pedidos[0].lineas.map(l => [l.sku, l.cantidad]), [["ABDOMEN", 216], ["ABDOMEN-BRAZOS", 216], ["GLUTEOS", 144]]);
    assert.equal(p.pedidos[0].costoUsd, 10787);
    assert.equal(p.pedidos[0].impuestosArs, 1000);
  });
  it("un pedido solo de NEGRO se omite y un producto desconocido se avisa sin romper el resto", () => {
    const p = planificarImportacion([pedido("2/11/2026", "222", 400, "NEGRO", 3507, "$3,542.07", "$1,650"), pedido("3/11/2026", "333", 10, "ABS", 100, "", ""), mas(5, "COSA")].join("\n"));
    assert.equal(p.pedidos[0].omitido, true);
    assert.equal(p.pedidos[1].omitido, false);
    assert.ok(p.pedidos[1].advertencias.some(a => /desconocido "COSA"/.test(a)));
    assert.equal(p.resumen.omitidos, 1);
    assert.equal(p.resumen.costoUsd, 100); // el DAP del omitido no cuenta
  });
  it("un tracking repetido queda sin tracking en la segunda aparición", () => {
    const p = planificarImportacion([pedido("21/10/2026", "9555891461", 10, "GLUTEOS", 100, "", ""), pedido("2/11/2026", "9555891461", 10, "GLUTEOS", 100, "", "")].join("\n"));
    assert.deepEqual(p.pedidos.map(x => x.tracking), ["9555891461", null]);
    assert.equal(p.resumen.conTracking, 1);
    assert.equal(p.resumen.sinTracking, 1);
  });
});

describe("Importación de la planilla: pagos", () => {
  it("un pago completo separa la comisión: 11.163,47 por un DAP de 10.787 = 3,49 %", () => {
    const p = planificarImportacion(pedido("11/10/2026", "111", 10, "ABS", 10787, "$11,163.47", "$1,604"));
    assert.equal(p.pagos.length, 1);
    assert.equal(p.pagos[0].comisionUsd, 376.47);
    assert.equal(p.pagos[0].asignaciones[0].montoUsd, 10787);
    assert.equal(p.pagos[0].tipoCambio, 1604);
    assert.equal(p.resumen.saldoUsd, 0);
  });
  it("dos envíos distintos con el mismo monto son dos pagos reales, no un duplicado", () => {
    const p = planificarImportacion([pedido("11/10/2026", "111", 10, "ABS", 10787, "$11,163.47", "$1,604"), pedido("11/10/2026", "222", 10, "ABS", 10787, "$11,163.47", "$1,604")].join("\n"));
    assert.equal(p.pagos.length, 2);
    assert.equal(p.resumen.saldoUsd, 0);
  });
  it("sin nota de porcentaje deduce que se pagó el 50 % si así cuadra", () => {
    const p = planificarImportacion(pedido("25/10/2026", "111", 10, "ABS", 10396, "$5,379.42", "$1,645"));
    assert.equal(p.pagos[0].estado, "ok");
    assert.equal(p.pagos[0].asignaciones[0].montoUsd, 5198);
    assert.equal(p.resumen.saldoUsd, 5198);
    assert.match(p.pagos[0].detalle, /50%.*deduje/);
  });
  it("una transferencia sin 'Pagué' en las filas siguientes cubre a todo el grupo, con el % de cada nota", () => {
    // 17/11: 50 % de 8.522 + 60 % de 13.036 = 12.082,60; con 1 % de comisión ≈ 12.203 (en la planilla: 12.202,82)
    const p = planificarImportacion([
      pedido("17/11/2026", "111", 576, "ABS", 8522, "$12,202.82", "$1,680", "Pague el 50%"),
      pedido("17/11/2026", "222", 576, "ABS+BRAZOS", 13036, "", "", "Pague el 60%"),
    ].join("\n"));
    assert.equal(p.pagos.length, 1);
    assert.deepEqual(p.pagos[0].cubreClaves, [1, 2]);
    assert.deepEqual(p.pagos[0].asignaciones.map(a => a.montoUsd), [4261, 7821.6]);
    assert.equal(p.pagos[0].estado, "ok");
    assert.ok(p.pagos[0].comisionUsd > 100 && p.pagos[0].comisionUsd < 130);
  });
  it("lo que no cuadra se marca para revisar y no inventa deuda: asigna como mucho lo esperado", () => {
    const p = planificarImportacion(pedido("1/12/2026", "111", 10, "ABS", 1000, "$2,000.00", "$1,700"));
    assert.equal(p.pagos[0].estado, "revisar");
    assert.equal(p.pagos[0].asignaciones[0].montoUsd, 1000);
    assert.equal(p.pagos[0].comisionUsd, 1000);
    assert.equal(p.resumen.pagosARevisar, 1);
  });
  it("una transferencia repetida que además no cuadra se toma como fila copiada", () => {
    const p = planificarImportacion([
      pedido("29/11/2026", "", 10, "ABS", 1000, "$1,500.00", "$1,741", "Pague el 50%"),
      pedido("30/11/2026", "", 10, "ABS", 1000, "$1,500.00", "$1,741"),
    ].join("\n"));
    assert.equal(p.pagos.length, 1);
    assert.ok(p.advertencias.some(a => /fila copiada/.test(a)));
    assert.equal(p.pedidos[1].advertencias.some(a => /duplicado/.test(a)), true);
  });
  it("sin DAP no se inventa costo y se avisa", () => {
    const p = planificarImportacion(pedido("1/12/2026", "", 10, "ABS", 0, "", ""));
    assert.ok(p.pedidos[0].advertencias.some(a => /No tiene DAP/.test(a)));
  });
});
