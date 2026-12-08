// Corre con: npm run test:abastecimiento
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { migrarInventario, type Queryable } from "../lib/inventario";
import {
  migrarAbastecimiento, crearPedido, editarPedido, borrarPedido, crearEnvio, editarEnvio, borrarEnvio, leerAbastecimiento,
  recibirLinea, cerrarEnvioConFaltantes, marcarRecibidoSinStock, encontrarEnvios,
  editarCostosEnvio, crearPago, editarPago, borrarPago,
} from "../lib/abastecimiento";

const S = "TIENDA-TEST";
let pg: PGlite;
const db = () => pg as unknown as Queryable;
const leer = (hoy = "2026-12-10") => leerAbastecimiento(db(), S, hoy);
const pedido = (lineas: { sku: string; cantidad: number; precioUsd?: number }[], fecha = "2026-12-01") =>
  crearPedido(db(), { storeId: S, fecha, lineas, usuario: "QA" });

async function preparar() {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE stock (store_id TEXT NOT NULL, sku TEXT NOT NULL, nombre TEXT NOT NULL DEFAULT '', cantidad INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), destacado BOOLEAN NOT NULL DEFAULT false, importado BOOLEAN NOT NULL DEFAULT false, PRIMARY KEY (store_id, sku));
    CREATE TABLE movimientos (id SERIAL PRIMARY KEY, store_id TEXT NOT NULL, sku TEXT NOT NULL, cantidad INTEGER NOT NULL, motivo TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), canal TEXT NOT NULL DEFAULT 'tiendanube', tipo TEXT NOT NULL DEFAULT 'ajuste');
    CREATE TABLE kits (store_id TEXT NOT NULL, kit_sku TEXT NOT NULL, component_sku TEXT NOT NULL, cantidad INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (store_id, kit_sku, component_sku));
  `);
  await migrarInventario(db());
  await migrarAbastecimiento(db());
}

describe("Abastecimiento: pedidos y envíos", () => {
  beforeEach(preparar);

  it("un pedido nuevo queda 'con Jean': todo sin enviar, con su total en USD", async () => {
    await pedido([{ sku: "abdomen", cantidad: 100, precioUsd: 12.5 }, { sku: "GLUTEOS", cantidad: 50, precioUsd: 10 }]);
    const a = await leer();
    assert.equal(a.pedidos[0].estado, "con_jean");
    assert.equal(a.pedidos[0].unidades, 150);
    assert.equal(a.pedidos[0].totalUsd, 1750);
    assert.deepEqual(a.porProducto.map(f => [f.sku, f.conJean, f.enCamino]), [["ABDOMEN", 100, 0], ["GLUTEOS", 50, 0]]);
    assert.equal(a.totales.unidadesConJean, 150);
  });

  it("un envío puede juntar productos de varios pedidos", async () => {
    await pedido([{ sku: "ABDOMEN", cantidad: 100 }]);
    await pedido([{ sku: "ABDOMEN", cantidad: 40 }, { sku: "GLUTEOS", cantidad: 60 }]);
    const a0 = await leer();
    const p1 = a0.pedidos.find(p => p.lineas.length === 1)!;
    const p2 = a0.pedidos.find(p => p.lineas.length === 2)!;
    // del pedido 1 sale todo el ABDOMEN y del pedido 2 solo el GLUTEOS: el ABDOMEN del pedido 2 queda con Jean
    await crearEnvio(db(), { storeId: S, tracking: "DHL123", estado: "en_transito", eta: "2026-12-20",
      lineas: [{ pedidoLineaId: p1.lineas[0].id, cantidad: 100 }, { pedidoLineaId: p2.lineas.find(l => l.sku === "GLUTEOS")!.id, cantidad: 60 }], usuario: "QA" });
    const a = await leer();
    assert.equal(a.envios.length, 1);
    assert.equal(a.envios[0].unidades, 160);
    assert.deepEqual(a.porProducto.map(f => [f.sku, f.enCamino, f.conJean]), [["ABDOMEN", 100, 40], ["GLUTEOS", 60, 0]]);
    assert.equal(a.pedidos.find(p => p.lineas.length === 1)!.estado, "en_camino");
    assert.equal(a.pedidos.find(p => p.lineas.length === 2)!.estado, "envio_parcial");
    assert.equal(a.totales.unidadesEnCamino, 160);
  });

  it("no deja asignar a un envío más de lo que falta del pedido", async () => {
    await pedido([{ sku: "ABDOMEN", cantidad: 100 }]);
    const id = (await leer()).pedidos[0].lineas[0].id;
    await crearEnvio(db(), { storeId: S, lineas: [{ pedidoLineaId: id, cantidad: 70 }], usuario: "QA" });
    await assert.rejects(crearEnvio(db(), { storeId: S, lineas: [{ pedidoLineaId: id, cantidad: 31 }], usuario: "QA" }), /como máximo 30/);
    await crearEnvio(db(), { storeId: S, lineas: [{ pedidoLineaId: id, cantidad: 30 }], usuario: "QA" });
    assert.equal((await leer()).pedidos[0].estado, "en_camino");
  });

  it("un envío atrasado se marca con los días de atraso, y un recibido no", async () => {
    await pedido([{ sku: "ABDOMEN", cantidad: 10 }]);
    const id = (await leer()).pedidos[0].lineas[0].id;
    await crearEnvio(db(), { storeId: S, estado: "en_transito", eta: "2026-12-05", lineas: [{ pedidoLineaId: id, cantidad: 10 }], usuario: "QA" });
    const a = await leer("2026-12-10");
    assert.equal(a.envios[0].diasAtraso, 5);
    assert.equal(a.totales.enviosAtrasados, 1);
    assert.equal(a.porProducto[0].atrasado, true);
    assert.equal((await leer("2026-12-04")).envios[0].diasAtraso, 0);
  });

  it("el tracking no se puede repetir", async () => {
    await pedido([{ sku: "ABDOMEN", cantidad: 10 }]);
    const id = (await leer()).pedidos[0].lineas[0].id;
    await crearEnvio(db(), { storeId: S, tracking: "ABC", lineas: [{ pedidoLineaId: id, cantidad: 5 }], usuario: "QA" });
    await assert.rejects(crearEnvio(db(), { storeId: S, tracking: "abc", lineas: [{ pedidoLineaId: id, cantidad: 5 }], usuario: "QA" }), /Ya existe un envío con el tracking/);
  });

  it("editar un envío (sacar unidades, cambiar la fecha) libera lo no enviado", async () => {
    await pedido([{ sku: "ABDOMEN", cantidad: 100 }]);
    const id = (await leer()).pedidos[0].lineas[0].id;
    const e = await crearEnvio(db(), { storeId: S, eta: "2026-12-20", lineas: [{ pedidoLineaId: id, cantidad: 100 }], usuario: "QA" });
    await editarEnvio(db(), { storeId: S, id: e, eta: "2026-12-28", estado: "en_transito", lineas: [{ pedidoLineaId: id, cantidad: 60 }] });
    const a = await leer();
    assert.equal(a.envios[0].eta, "2026-12-28");
    assert.equal(a.envios[0].estado, "en_transito");
    assert.deepEqual([a.porProducto[0].enCamino, a.porProducto[0].conJean], [60, 40]);
  });

  it("un pedido con unidades en un envío no se borra ni baja de lo asignado; sí se cancela", async () => {
    const p = await pedido([{ sku: "ABDOMEN", cantidad: 100 }, { sku: "GLUTEOS", cantidad: 20 }]);
    const lin = (await leer()).pedidos[0].lineas;
    const abd = lin.find(l => l.sku === "ABDOMEN")!;
    await crearEnvio(db(), { storeId: S, lineas: [{ pedidoLineaId: abd.id, cantidad: 80 }], usuario: "QA" });
    await assert.rejects(borrarPedido(db(), S, p), /ya tiene unidades en algún envío/);
    await assert.rejects(editarPedido(db(), { storeId: S, id: p, lineas: [{ id: abd.id, sku: "ABDOMEN", cantidad: 50 }, { sku: "GLUTEOS", cantidad: 20 }] }), /no se puede bajar a 50/);
    await editarPedido(db(), { storeId: S, id: p, lineas: [{ id: abd.id, sku: "ABDOMEN", cantidad: 120 }, { sku: "GLUTEOS", cantidad: 25 }] });
    assert.equal((await leer()).pedidos[0].unidades, 145);
    await editarPedido(db(), { storeId: S, id: p, cancelado: true });
    const a = await leer();
    assert.equal(a.pedidos[0].estado, "cancelado");
    assert.equal(a.totales.unidadesConJean, 0); // lo cancelado ya no cuenta como pendiente con Jean
  });

  it("un pedido sin envíos se puede borrar; un envío sin recibir también", async () => {
    const p = await pedido([{ sku: "ABDOMEN", cantidad: 10 }]);
    await borrarPedido(db(), S, p);
    assert.equal((await leer()).pedidos.length, 0);
    const p2 = await pedido([{ sku: "ABDOMEN", cantidad: 10 }]);
    const id = (await leer()).pedidos[0].lineas[0].id;
    const e = await crearEnvio(db(), { storeId: S, lineas: [{ pedidoLineaId: id, cantidad: 10 }], usuario: "QA" });
    await borrarEnvio(db(), S, e);
    assert.equal((await leer()).porProducto[0].conJean, 10);
    void p2;
  });

  it("validaciones: líneas repetidas, cantidades, fechas y tienda ajena", async () => {
    await assert.rejects(pedido([]), /al menos un producto/);
    await assert.rejects(pedido([{ sku: "A", cantidad: 1 }, { sku: "a", cantidad: 2 }]), /repetido/);
    await assert.rejects(pedido([{ sku: "A", cantidad: 0 }]), /entero mayor a 0/);
    await assert.rejects(crearPedido(db(), { storeId: S, fecha: "mañana", lineas: [{ sku: "A", cantidad: 1 }], usuario: "QA" }), /fecha/);
    const p = await pedido([{ sku: "A", cantidad: 1 }]);
    await assert.rejects(borrarPedido(db(), "OTRA-TIENDA", p), /no existe/);
    assert.equal((await leerAbastecimiento(db(), "OTRA-TIENDA")).pedidos.length, 0);
  });
});

// ─── Recepción ───────────────────────────────────────────────────────────────

const stockDe = async (sku: string) => {
  const r = await pg.query<{ cantidad: number; defectuoso: number }>(`SELECT cantidad, defectuoso FROM stock WHERE store_id = $1 AND sku = $2`, [S, sku]);
  return r.rows[0] ? { apto: Number(r.rows[0].cantidad), defectuoso: Number(r.rows[0].defectuoso) } : null;
};
const recibir = (envioLineaId: number, recibidas: number, danadas = 0, operacionId = `op-${Math.random()}`) =>
  recibirLinea(db(), { storeId: S, envioLineaId, recibidas, danadas, operacionId, usuario: "Depósito" });

// Dos pedidos de ABDOMEN y uno de GLUTEOS viajando juntos en un envío con tracking.
async function envioConDosPedidos() {
  await pedido([{ sku: "ABDOMEN", cantidad: 100 }]);
  await pedido([{ sku: "ABDOMEN", cantidad: 40 }, { sku: "GLUTEOS", cantidad: 60 }]);
  const a = await leer();
  const ids = a.pedidos.flatMap(p => p.lineas.map(l => l.id));
  await crearEnvio(db(), { storeId: S, tracking: "DHL-9555891461", estado: "en_transito", eta: "2026-12-05",
    lineas: ids.map(id => ({ pedidoLineaId: id, cantidad: a.pedidos.flatMap(p => p.lineas).find(l => l.id === id)!.cantidad })), usuario: "QA" });
  return (await leer()).envios[0];
}

describe("Abastecimiento: recepción", () => {
  beforeEach(preparar);

  it("recibir una línea suma al stock apto y descuenta lo que viene en camino", async () => {
    const e = await envioConDosPedidos();
    const abd = e.lineas.find(l => l.sku === "ABDOMEN" && l.cantidad === 100)!;
    const r = await recibir(abd.id, 100);
    assert.deepEqual(r, { aplicado: true, envioCerrado: false });
    assert.deepEqual(await stockDe("ABDOMEN"), { apto: 100, defectuoso: 0 });
    const a = await leer();
    assert.equal(a.porProducto.find(f => f.sku === "ABDOMEN")!.enCamino, 40); // quedan los 40 del otro pedido
    assert.equal(a.pedidos.find(p => p.lineas.length === 1)!.estado, "recibido");
    assert.equal(a.recepciones.length, 1);
  });

  it("el mismo operacionId no suma dos veces (doble click o reintento)", async () => {
    const e = await envioConDosPedidos();
    const l = e.lineas.find(x => x.sku === "GLUTEOS")!;
    assert.equal((await recibir(l.id, 30, 0, "op-fija")).aplicado, true);
    assert.equal((await recibir(l.id, 30, 0, "op-fija")).aplicado, false);
    assert.deepEqual(await stockDe("GLUTEOS"), { apto: 30, defectuoso: 0 });
    assert.equal((await leer()).envios[0].lineas.find(x => x.sku === "GLUTEOS")!.recibida, 30);
  });

  it("las unidades dañadas van a defectuoso, no al stock vendible", async () => {
    const e = await envioConDosPedidos();
    const l = e.lineas.find(x => x.sku === "GLUTEOS")!;
    await recibir(l.id, 55, 5);
    assert.deepEqual(await stockDe("GLUTEOS"), { apto: 55, defectuoso: 5 });
    assert.equal((await leer()).envios[0].lineas.find(x => x.sku === "GLUTEOS")!.danada, 5);
    // las 5 dañadas ya llegaron: no pueden seguir figurando "en camino" (60 - 55 - 5 = 0)
    const a = await leer();
    assert.equal(a.porProducto.find(f => f.sku === "GLUTEOS")!.enCamino, 0);
    assert.equal(a.totales.unidadesEnCamino, 140);
  });

  it("la fecha de la recepción sale en formato ISO que el navegador entiende", async () => {
    const e = await envioConDosPedidos();
    await recibir(e.lineas[0].id, 1);
    assert.ok(!Number.isNaN(Date.parse((await leer()).recepciones[0].fecha)));
  });

  it("no deja recibir más de lo que falta del envío", async () => {
    const e = await envioConDosPedidos();
    const l = e.lineas.find(x => x.sku === "GLUTEOS")!;
    await recibir(l.id, 50);
    await assert.rejects(recibir(l.id, 11), /faltan recibir 10/);
    await assert.rejects(recibir(l.id, 0, 0), /Indicá cuántas/);
    await assert.rejects(recibir(l.id, -1, 2), /enteros/);
    assert.deepEqual(await stockDe("GLUTEOS"), { apto: 50, defectuoso: 0 }); // el intento fallido no tocó nada
  });

  it("al completar todas las líneas el envío se cierra solo con fecha de llegada", async () => {
    const e = await envioConDosPedidos();
    let ultimo = { aplicado: false, envioCerrado: false };
    for (const l of e.lineas) ultimo = await recibir(l.id, l.cantidad);
    assert.equal(ultimo.envioCerrado, true);
    const a = await leer();
    assert.equal(a.envios[0].estado, "recibido");
    assert.match(a.envios[0].fechaLlegada ?? "", /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(a.totales.unidadesEnCamino, 0);
    assert.deepEqual(await stockDe("ABDOMEN"), { apto: 140, defectuoso: 0 }); // los dos pedidos de ABDOMEN suman
    await assert.rejects(recibir(e.lineas[0].id, 1), /ya está cerrado/);
    await assert.rejects(editarEnvio(db(), { storeId: S, id: e.id, nota: "x" }), /ya se recibió/);
  });

  it("recepción parcial por cajas y cierre con faltantes: no toca stock y el pedido queda resuelto", async () => {
    const e = await envioConDosPedidos();
    const l = e.lineas.find(x => x.sku === "GLUTEOS")!;
    await recibir(l.id, 20);
    await recibir(l.id, 25); // segunda caja del mismo tracking
    assert.deepEqual(await stockDe("GLUTEOS"), { apto: 45, defectuoso: 0 });
    for (const x of e.lineas.filter(y => y.sku === "ABDOMEN")) await recibir(x.id, x.cantidad);
    assert.equal((await leer()).envios[0].estado, "en_transito"); // faltan 15 de GLUTEOS
    await cerrarEnvioConFaltantes(db(), { storeId: S, id: e.id });
    const a = await leer();
    assert.equal(a.envios[0].estado, "recibido");
    assert.equal(a.totales.unidadesEnCamino, 0); // lo que faltó ya no figura en camino
    assert.deepEqual(await stockDe("GLUTEOS"), { apto: 45, defectuoso: 0 });
    assert.equal(a.pedidos.find(p => p.lineas.some(x => x.sku === "GLUTEOS"))!.estado, "recibido");
  });

  it("no se puede cerrar con faltantes un envío sin nada recibido", async () => {
    const e = await envioConDosPedidos();
    await assert.rejects(cerrarEnvioConFaltantes(db(), { storeId: S, id: e.id }), /Todavía no registraste nada/);
  });

  it("'ya contado' cierra el envío sin sumar nada al stock", async () => {
    const e = await envioConDosPedidos();
    await marcarRecibidoSinStock(db(), { storeId: S, id: e.id, usuario: "QA" });
    const a = await leer();
    assert.equal(a.envios[0].estado, "recibido");
    assert.equal(await stockDe("ABDOMEN"), null); // ni siquiera se creó el SKU en el stock
    assert.equal(a.totales.unidadesEnCamino, 0);
    assert.ok(a.recepciones.every(r => !r.sumaStock));
    assert.match(a.envios[0].nota, /sin sumar al stock/);
    await assert.rejects(marcarRecibidoSinStock(db(), { storeId: S, id: e.id, usuario: "QA" }), /ya está cerrado/);
  });

  it("'ya contado' no se permite si ya hubo recepciones (se contaría doble)", async () => {
    const e = await envioConDosPedidos();
    await recibir(e.lineas[0].id, 1);
    await assert.rejects(marcarRecibidoSinStock(db(), { storeId: S, id: e.id, usuario: "QA" }), /ya tiene recepciones/);
  });

  it("no se puede bajar la cantidad de una línea del envío por debajo de lo ya recibido", async () => {
    const e = await envioConDosPedidos();
    const l = e.lineas.find(x => x.sku === "GLUTEOS")!;
    await recibir(l.id, 40);
    await assert.rejects(editarEnvio(db(), { storeId: S, id: e.id, lineas: e.lineas.map(x => ({ pedidoLineaId: x.pedidoLineaId, cantidad: x.id === l.id ? 30 : x.cantidad })) }), /ya se recibieron 40/);
  });

  it("una recepción de otra tienda no se puede registrar", async () => {
    const e = await envioConDosPedidos();
    await assert.rejects(recibirLinea(db(), { storeId: "OTRA", envioLineaId: e.lineas[0].id, recibidas: 1, danadas: 0, operacionId: "x", usuario: "QA" }), /no existe/);
  });

  it("si el SKU del pedido es un alias, entra al stock del SKU canónico", async () => {
    await pg.query(`INSERT INTO sku_alias (store_id, alias, sku) VALUES ($1,'ABS','ABDOMEN')`, [S]);
    await pedido([{ sku: "ABS", cantidad: 10 }]);
    const id = (await leer()).pedidos[0].lineas[0].id;
    await crearEnvio(db(), { storeId: S, tracking: "T1", lineas: [{ pedidoLineaId: id, cantidad: 10 }], usuario: "QA" });
    await recibir((await leer()).envios[0].lineas[0].id, 10);
    assert.deepEqual(await stockDe("ABDOMEN"), { apto: 10, defectuoso: 0 });
    assert.equal(await stockDe("ABS"), null);
  });
});

describe("Abastecimiento: búsqueda por código escaneado", () => {
  const envios = [
    { id: 1, tracking: "9555891461", estado: "recibido" },
    { id: 2, tracking: "9555891461", estado: "en_transito" },
    { id: 3, tracking: "JD0146000123456789", estado: "en_transito" },
    { id: 4, tracking: null, estado: "preparando" },
  ];
  it("coincide exacto sin importar mayúsculas, espacios ni guiones, y prioriza los abiertos", () => {
    assert.deepEqual(encontrarEnvios(envios, " 9555-891 461 ").map(e => e.id), [2, 1]);
    assert.deepEqual(encontrarEnvios(envios, "jd0146000123456789").map(e => e.id), [3]);
  });
  it("tolera que la etiqueta traiga prefijo o sufijo alrededor del tracking", () => {
    assert.deepEqual(encontrarEnvios(envios, "00JD0146000123456789X").map(e => e.id), [3]);
  });
  it("códigos cortos o desconocidos no matchean por error; los envíos sin tracking no se encuentran", () => {
    assert.deepEqual(encontrarEnvios(envios, "9555"), []);
    assert.deepEqual(encontrarEnvios(envios, "NOEXISTE12345"), []);
    assert.deepEqual(encontrarEnvios(envios, ""), []);
  });
});

// ─── Costos, pagos y deuda ───────────────────────────────────────────────────

const pedidoCon = (costoUsd: number | null, fecha = "2026-12-01") =>
  crearPedido(db(), { storeId: S, fecha, costoUsd, lineas: [{ sku: "ABDOMEN", cantidad: 10 }], usuario: "QA" });
const pagar = (montoUsd: number, asignaciones: { pedidoId: number; montoUsd: number }[], comisionUsd = 0, tipoCambio: number | null = null, fecha = "2026-12-02") =>
  crearPago(db(), { storeId: S, fecha, montoUsd, comisionUsd, tipoCambio, asignaciones, usuario: "QA" });

describe("Abastecimiento: costos, pagos y deuda", () => {
  beforeEach(preparar);

  it("el saldo de un pedido es su costo menos lo pagado, y la deuda suma los saldos", async () => {
    const a = await pedidoCon(10787), b = await pedidoCon(6804);
    await pagar(5393.5, [{ pedidoId: a, montoUsd: 5393.5 }]);
    const r = await leer();
    assert.equal(r.pedidos.find(p => p.id === a)!.saldoUsd, 5393.5);
    assert.equal(r.pedidos.find(p => p.id === b)!.saldoUsd, 6804);
    assert.deepEqual([r.deuda.costoUsd, r.deuda.pagadoUsd, r.deuda.saldoUsd], [17591, 5393.5, 12197.5]);
  });

  it("la comisión no abona deuda: de lo transferido solo cuenta lo que llega a Jean", async () => {
    const a = await pedidoCon(10787);
    // Transfiero 11.163,47 (incluye 376,47 de comisión) y cancelo los 10.787 completos
    await pagar(11163.47, [{ pedidoId: a, montoUsd: 10787 }], 376.47, 1604);
    const r = await leer();
    assert.equal(r.deuda.saldoUsd, 0);
    assert.equal(r.deuda.comisionesUsd, 376.47);
    assert.equal(r.pagos[0].sinAsignarUsd, 0);
    assert.equal(r.pagos[0].gastoArs, 17906205.88); // lo que salió realmente en pesos: 11.163,47 × 1.604
    // pagar de menos la comisión deja plata "sin asignar", no la pierde
    const c = await pedidoCon(1000);
    await pagar(1000, [{ pedidoId: c, montoUsd: 900 }], 50);
    assert.equal((await leer()).deuda.sinAsignarUsd, 50);
  });

  it("una transferencia puede cubrir varios pedidos", async () => {
    const a = await pedidoCon(8522), b = await pedidoCon(13036), c = await pedidoCon(8522);
    await pagar(15040, [{ pedidoId: a, montoUsd: 4261 }, { pedidoId: b, montoUsd: 6518 }, { pedidoId: c, montoUsd: 4261 }]);
    const r = await leer();
    assert.deepEqual(r.pedidos.map(p => p.saldoUsd).sort(), [4261, 4261, 6518]);
    assert.equal(r.pagos.length, 1);
    assert.equal(r.pagos[0].asignaciones.length, 3);
  });

  it("no deja repartir más de lo transferido ni pagar de más un pedido", async () => {
    const a = await pedidoCon(100);
    await assert.rejects(pagar(100, [{ pedidoId: a, montoUsd: 60 }, { pedidoId: a, montoUsd: 10 }]), /repetido/);
    await assert.rejects(pagar(100, [{ pedidoId: a, montoUsd: 100 }], 5), /sin la comisión, es de USD 95/);
    await pagar(60, [{ pedidoId: a, montoUsd: 60 }]);
    await assert.rejects(pagar(50, [{ pedidoId: a, montoUsd: 50 }]), /ya hay USD 60.00 pagados/);
    await pagar(40, [{ pedidoId: a, montoUsd: 40 }]);
    assert.equal((await leer()).deuda.saldoUsd, 0);
    await assert.rejects(pagar(0, []), /mayor a 0/);
    await assert.rejects(pagar(10, [], 10), /comisión/);
    await assert.rejects(crearPago(db(), { storeId: S, fecha: "ayer", montoUsd: 1, asignaciones: [], usuario: "QA" }), /fecha/);
  });

  it("un pedido sin costo cargado no entra en la deuda (se avisa) y su adelanto se ve aparte", async () => {
    const a = await pedidoCon(null), b = await pedidoCon(500);
    await pagar(200, [{ pedidoId: a, montoUsd: 200 }]); // anticipo antes de conocer el costo
    const r = await leer();
    assert.equal(r.pedidos.find(p => p.id === a)!.saldoUsd, null);
    assert.equal(r.deuda.pedidosSinCosto, 1);
    assert.equal(r.deuda.saldoUsd, 500);
    assert.equal(r.deuda.pagadoSinCostoUsd, 200);
    await editarPedido(db(), { storeId: S, id: a, costoUsd: 800 });
    const r2 = await leer();
    assert.equal(r2.pedidos.find(p => p.id === a)!.saldoUsd, 600);
    assert.equal(r2.deuda.pedidosSinCosto, 0);
    assert.equal(r2.deuda.pagadoSinCostoUsd, 0);
    await assert.rejects(editarPedido(db(), { storeId: S, id: a, costoUsd: 100 }), /Ya se pagaron USD 200.00/);
  });

  it("un pedido cancelado sale de la deuda pero lo ya pagado no se pierde de vista; no se le puede abonar más", async () => {
    const a = await pedidoCon(1000);
    await pagar(300, [{ pedidoId: a, montoUsd: 300 }]);
    await editarPedido(db(), { storeId: S, id: a, cancelado: true });
    const r = await leer();
    assert.equal(r.deuda.saldoUsd, 0);
    assert.equal(r.deuda.pagadoSinCostoUsd, 300);
    await assert.rejects(pagar(10, [{ pedidoId: a, montoUsd: 10 }]), /cancelado/);
  });

  it("editar un pago recalcula y respeta lo pagado por otros pagos; borrarlo devuelve la deuda", async () => {
    const a = await pedidoCon(100);
    const p1 = await pagar(40, [{ pedidoId: a, montoUsd: 40 }]);
    const p2 = await pagar(50, [{ pedidoId: a, montoUsd: 50 }]);
    await assert.rejects(editarPago(db(), { storeId: S, id: p1, fecha: "2026-12-02", montoUsd: 70, asignaciones: [{ pedidoId: a, montoUsd: 70 }] }), /ya hay USD 50.00 pagados/);
    await editarPago(db(), { storeId: S, id: p1, fecha: "2026-12-02", montoUsd: 50, comisionUsd: 5, tipoCambio: 1600, asignaciones: [{ pedidoId: a, montoUsd: 45 }] });
    const r = await leer();
    assert.equal(r.pedidos[0].saldoUsd, 5);
    assert.equal(r.pagos.find(g => g.id === p1)!.gastoArs, 80000);
    await borrarPago(db(), S, p2);
    assert.equal((await leer()).pedidos[0].saldoUsd, 55);
  });

  it("valor declarado e impuestos de un envío se cargan aunque ya esté recibido, y suman al gasto en pesos", async () => {
    const a = await pedidoCon(1000);
    const lin = (await leer()).pedidos[0].lineas[0].id;
    const e = await crearEnvio(db(), { storeId: S, tracking: "T-COSTOS", lineas: [{ pedidoLineaId: lin, cantidad: 10 }], usuario: "QA" });
    await pagar(1035, [{ pedidoId: a, montoUsd: 1000 }], 35, 1600);
    await recibirLinea(db(), { storeId: S, envioLineaId: (await leer()).envios[0].lineas[0].id, recibidas: 10, danadas: 0, operacionId: "op-costos", usuario: "QA" });
    assert.equal((await leer()).envios[0].estado, "recibido");
    await editarCostosEnvio(db(), { storeId: S, id: e, declaradoUsd: 2361.6, impuestosArs: 3120109 });
    const r = await leer();
    assert.deepEqual([r.envios[0].declaradoUsd, r.envios[0].impuestosArs], [2361.6, 3120109]);
    assert.equal(r.deuda.gastoPagosArs, 1656000);
    assert.equal(r.deuda.gastoTotalArs, 4776109); // pagué × TC + impuestos, como en la planilla
    await editarCostosEnvio(db(), { storeId: S, id: e, impuestosArs: null }); // limpiar un valor deja el otro intacto
    assert.deepEqual([(await leer()).envios[0].declaradoUsd, (await leer()).envios[0].impuestosArs], [2361.6, null]);
    await assert.rejects(editarCostosEnvio(db(), { storeId: S, id: e, impuestosArs: -1 }), /no es válido/);
  });

  it("los pagos y pedidos de otra tienda no se mezclan", async () => {
    const a = await pedidoCon(100);
    await assert.rejects(crearPago(db(), { storeId: "OTRA", fecha: "2026-12-02", montoUsd: 10, asignaciones: [{ pedidoId: a, montoUsd: 10 }], usuario: "QA" }), /no existe/);
    await assert.rejects(borrarPago(db(), "OTRA", 1), /no existe/);
    const p = await pagar(10, [{ pedidoId: a, montoUsd: 10 }]);
    assert.equal((await leerAbastecimiento(db(), "OTRA")).pagos.length, 0);
    await assert.rejects(borrarPago(db(), "OTRA", p), /no existe/);
  });
});
