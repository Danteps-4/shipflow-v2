// Corre con: npm run test:ventas:ml
// Regla de decisión de ventas de Mercado Libre sobre un Postgres real en memoria (PGlite).
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { Queryable, migrarInventario, getDisponibilidad } from "../lib/inventario";
import { aplicarPedidoMl, decidirMlConEnvio, decidirMlSinEnvio, MlOrderVenta, EnvioMl } from "../lib/ventasMl";

const S = "TIENDA-TEST";
const BASE = new Date("2026-12-10T21:00:00Z"); // punto de partida: después del conteo
const ESQUEMA = `
  CREATE TABLE stock (store_id TEXT NOT NULL, sku TEXT NOT NULL, nombre TEXT NOT NULL DEFAULT '', cantidad INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), destacado BOOLEAN NOT NULL DEFAULT false, importado BOOLEAN NOT NULL DEFAULT false, PRIMARY KEY (store_id, sku));
  CREATE TABLE movimientos (id SERIAL PRIMARY KEY, store_id TEXT NOT NULL, sku TEXT NOT NULL, cantidad INTEGER NOT NULL, motivo TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), canal TEXT NOT NULL DEFAULT 'tiendanube', tipo TEXT NOT NULL DEFAULT 'ajuste');
  CREATE TABLE kits (store_id TEXT NOT NULL, kit_sku TEXT NOT NULL, component_sku TEXT NOT NULL, cantidad INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (store_id, kit_sku, component_sku));
`;

let pg: PGlite;
const db = () => pg as unknown as Queryable;
async function preparar() {
  pg = new PGlite();
  await pg.exec(ESQUEMA);
  await migrarInventario(db());
  await pg.query(`INSERT INTO stock (store_id, sku, nombre, cantidad) VALUES ($1,'ABDOMEN','Abdomen',100),($1,'CERVICAL','Cervical',100),($1,'GLUTEOS','Gluteos',100),($1,'ABDOMEN-BRAZOS','AB',100)`, [S]);
  await pg.query(`INSERT INTO kits (store_id, kit_sku, component_sku, cantidad) VALUES ($1,'ABDOMEN-BRAZOS-GLUTEOS','ABDOMEN-BRAZOS',1),($1,'ABDOMEN-BRAZOS-GLUTEOS','GLUTEOS',1)`, [S]);
}
const stock = async (sku: string) => (await getDisponibilidad(db(), S)).find(x => x.sku === sku)!.fisico;

const NORMAL: EnvioMl = { status: "ready_to_ship", subestado: "ready_to_print", logistica: "drop_off" };
const IMPRESO: EnvioMl = { status: "ready_to_ship", subestado: "printed", logistica: "drop_off" };
const ENVIADO: EnvioMl = { status: "shipped", subestado: "", logistica: "drop_off" };
const FULL: EnvioMl = { status: "delivered", subestado: "", logistica: "fulfillment" };

function pedido(n: number, extra: Partial<MlOrderVenta> = {}): MlOrderVenta {
  return {
    id: n, status: "paid", date_created: "2026-12-11T10:00:00Z", date_closed: "2026-12-11T10:00:00Z",
    payments: [{ status: "approved", date_approved: "2026-12-11T10:00:00Z" }], shipping: { id: n * 10 },
    order_items: [{ quantity: 1, item: { id: "MLA1", title: "Abdomen", seller_sku: "ABDOMEN" } }], ...extra,
  } as MlOrderVenta;
}
const items = (...x: [string, number][]) => x.map(([sku, cantidad]) => ({ sku, nombre: sku, cantidad }));
const aplicar = (o: MlOrderVenta, envio: EnvioMl | null, it = items(["ABDOMEN", 1]), incluirPrevios = false) =>
  pg.transaction(t => aplicarPedidoMl(t as unknown as Queryable, S, o, envio, it, { desde: BASE, incluirPrevios }));

describe("Ventas de Mercado Libre → stock", () => {
  beforeEach(preparar);

  it("un pedido pagado después del punto de partida descuenta, y repetirlo no vuelve a descontar", async () => {
    assert.equal((await aplicar(pedido(1), NORMAL)).accion, "descontado");
    assert.equal((await aplicar(pedido(1), NORMAL)).accion, "sin_cambios");
    assert.equal(await stock("ABDOMEN"), 99);
  });

  it("un combo descuenta sus componentes y un pedido con dos productos descuenta cada uno", async () => {
    await aplicar(pedido(2), NORMAL, items(["ABDOMEN-BRAZOS-GLUTEOS", 2]));
    assert.deepEqual([await stock("ABDOMEN-BRAZOS"), await stock("GLUTEOS")], [98, 98]);
    await aplicar(pedido(3), NORMAL, items(["CERVICAL", 1], ["ABDOMEN", 1]));
    assert.deepEqual([await stock("CERVICAL"), await stock("ABDOMEN")], [99, 99]);
  });

  it("un pedido de Mercado Libre Full NO descuenta del depósito", async () => {
    assert.equal((await aplicar(pedido(4), FULL)).accion, "full");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("un pedido de Full cancelado tampoco toca el stock", async () => {
    assert.equal((await aplicar(pedido(5, { status: "cancelled" }), FULL)).accion, "sin_cambios"); // nunca descontó, no hay nada que devolver
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("cancelado ANTES de salir devuelve lo descontado, una sola vez", async () => {
    await aplicar(pedido(6), NORMAL);
    assert.equal(await stock("ABDOMEN"), 99);
    assert.equal((await aplicar(pedido(6, { status: "cancelled" }), NORMAL)).accion, "repuesto");
    assert.equal((await aplicar(pedido(6, { status: "cancelled" }), NORMAL)).accion, "sin_cambios");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("cancelado cuando YA salió no repone solo: se avisa para cargar la devolución", async () => {
    await aplicar(pedido(7), NORMAL);
    assert.equal((await aplicar(pedido(7, { status: "cancelled" }), ENVIADO)).accion, "cancelado_ya_enviado");
    assert.equal(await stock("ABDOMEN"), 99);
  });

  it("cancelado que nunca descontó no inventa stock", async () => {
    assert.equal((await aplicar(pedido(8, { status: "cancelled" }), NORMAL)).accion, "sin_cambios");
    assert.equal((await aplicar(pedido(9, { status: "cancelled" }), ENVIADO)).accion, "sin_cambios");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("pedido sin SKU se marca para revisar a mano y no toca nada", async () => {
    assert.equal((await aplicar(pedido(10), NORMAL, [])).accion, "sin_sku");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("antes del punto de partida: ya enviado no descuenta; sin enviar sí en la corrida de partida", async () => {
    const viejo = { date_created: "2026-12-09T10:00:00Z", date_closed: "2026-12-09T10:00:00Z", payments: [{ date_approved: "2026-12-09T10:00:00Z" }] };
    assert.equal((await aplicar(pedido(11, viejo), ENVIADO, items(["ABDOMEN", 1]), true)).accion, "previo_a_la_base");
    assert.equal(await stock("ABDOMEN"), 100);
    assert.equal((await aplicar(pedido(12, viejo), NORMAL, items(["ABDOMEN", 1]), true)).accion, "descontado");
    assert.equal(await stock("ABDOMEN"), 99);
    // el aviso en vivo (sin incluir previos) nunca descuenta uno anterior al punto de partida
    assert.equal((await aplicar(pedido(13, viejo), NORMAL)).accion, "previo_a_la_base");
    assert.equal(await stock("ABDOMEN"), 99);
  });

  it("con la etiqueta ya impresa el pedido salió de la estantería: no se descuenta de nuevo en la corrida de partida", async () => {
    const viejo = { date_created: "2026-12-09T10:00:00Z", date_closed: "2026-12-09T10:00:00Z", payments: [{ date_approved: "2026-12-09T10:00:00Z" }] };
    assert.equal((await aplicar(pedido(15, viejo), IMPRESO, items(["ABDOMEN", 1]), true)).accion, "previo_a_la_base");
    assert.equal(await stock("ABDOMEN"), 100);
    // uno nuevo con etiqueta impresa sí descuenta (se vendió después del punto de partida)
    assert.equal((await aplicar(pedido(16), IMPRESO)).accion, "descontado");
    // y si se cancela con la etiqueta ya impresa, no repone solo: se avisa para cargar la devolución
    assert.equal((await aplicar(pedido(16, { status: "cancelled" }), IMPRESO)).accion, "cancelado_ya_enviado");
    assert.equal(await stock("ABDOMEN"), 99);
  });

  it("un pedido de Full anterior al punto de partida tampoco descuenta en la corrida de partida", async () => {
    const viejo = { payments: [{ date_approved: "2026-12-09T10:00:00Z" }], date_closed: "2026-12-09T10:00:00Z" };
    assert.equal((await aplicar(pedido(14, viejo), { status: "ready_to_ship", subestado: "ready_to_print", logistica: "fulfillment" }, items(["ABDOMEN", 1]), true)).accion, "full");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("decisión previa sin consultar el envío", () => {
    assert.equal(decidirMlSinEnvio(pedido(20, { status: "payment_required" }), { desde: BASE })?.accion, "no_pagado");
    assert.equal(decidirMlSinEnvio(pedido(21), { desde: BASE }), null);
    assert.equal(decidirMlSinEnvio(pedido(22, { status: "cancelled" }), { desde: BASE }), null);
    const hace20dias = { date_closed: "2026-11-20T10:00:00Z", payments: [{ date_approved: "2026-11-20T10:00:00Z" }] };
    assert.equal(decidirMlSinEnvio(pedido(23, hace20dias), { desde: BASE, incluirPrevios: true })?.accion, "previo_a_la_base");
  });

  it("un pedido sin envío (acordar con el vendedor) se considera resuelto", () => {
    const viejo = pedido(30, { payments: [{ date_approved: "2026-12-09T10:00:00Z" }], date_closed: "2026-12-09T10:00:00Z" });
    assert.deepEqual(decidirMlConEnvio(viejo, null, { desde: BASE, incluirPrevios: true }), { tipo: "final", accion: "previo_a_la_base" });
  });
});
