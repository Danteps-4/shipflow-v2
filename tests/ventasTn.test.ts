// Corre con: npm run test:ventas
// Regla de decisión de ventas de Tienda Nube sobre un Postgres real en memoria (PGlite).
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { Queryable, migrarInventario, getDisponibilidad } from "../lib/inventario";
import { aplicarPedidoTn } from "../lib/ventasTn";
import type { TnOrder } from "../types/orders";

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

function pedido(n: number, extra: Partial<TnOrder> = {}, productos: { sku: string | null; quantity: number }[] = [{ sku: "ABDOMEN", quantity: 1 }]): TnOrder {
  return {
    id: n, number: n, created_at: "2026-12-11T10:00:00Z", paid_at: "2026-12-11T10:00:00Z", contact_name: "x", contact_email: "x@x.com",
    status: "open", payment_status: "paid", shipping_status: "unshipped", total: "1", currency: "ARS",
    products: productos.map(p => ({ name: "Prod", sku: p.sku, quantity: p.quantity, variant_name: null })),
    shipping_address: null, shipping_option: null, fulfillments: [], ...extra,
  } as TnOrder;
}
const aplicar = (o: TnOrder, incluirPrevios = false) => pg.transaction(t => aplicarPedidoTn(t as unknown as Queryable, S, o, { desde: BASE, incluirPrevios }));

describe("Ventas de Tienda Nube → stock", () => {
  beforeEach(preparar);

  it("un pedido pagado después del punto de partida descuenta, y repetirlo no vuelve a descontar", async () => {
    assert.equal((await aplicar(pedido(1))).accion, "descontado");
    assert.equal((await aplicar(pedido(1))).accion, "sin_cambios");
    assert.equal(await stock("ABDOMEN"), 99);
  });

  it("un combo descuenta sus componentes (y no un SKU propio)", async () => {
    await aplicar(pedido(2, {}, [{ sku: "ABDOMEN-BRAZOS-GLUTEOS", quantity: 2 }]));
    assert.deepEqual([await stock("ABDOMEN-BRAZOS"), await stock("GLUTEOS"), await stock("ABDOMEN")], [98, 98, 100]);
  });

  it("un pedido con dos productos distintos descuenta cada uno", async () => {
    await aplicar(pedido(3, {}, [{ sku: "CERVICAL", quantity: 1 }, { sku: "ABDOMEN", quantity: 1 }]));
    assert.deepEqual([await stock("CERVICAL"), await stock("ABDOMEN")], [99, 99]);
  });

  it("pendiente de pago NO descuenta", async () => {
    assert.equal((await aplicar(pedido(4, { payment_status: "pending" }))).accion, "no_pagado");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("pagado ANTES del punto de partida y ya enviado NO descuenta (el conteo ya lo refleja)", async () => {
    const r = await aplicar(pedido(5, { paid_at: "2026-12-09T10:00:00Z", created_at: "2026-12-09T10:00:00Z", shipping_status: "shipped" }), true);
    assert.equal(r.accion, "previo_a_la_base");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("pagado antes del punto de partida pero TODAVÍA SIN ENVIAR descuenta en la corrida de partida (sigue en el depósito)", async () => {
    const o = pedido(6, { paid_at: "2026-12-10T15:00:00Z", created_at: "2026-12-10T15:00:00Z", shipping_status: "unpacked" });
    assert.equal((await aplicar(o, false)).accion, "previo_a_la_base", "sin la corrida de partida no se toma");
    assert.equal((await aplicar(o, true)).accion, "descontado");
    assert.equal(await stock("ABDOMEN"), 99);
  });

  it("cancelar un pedido que todavía no salió repone el stock", async () => {
    await aplicar(pedido(7));
    assert.equal(await stock("ABDOMEN"), 99);
    assert.equal((await aplicar(pedido(7, { status: "cancelled" }))).accion, "repuesto");
    assert.equal(await stock("ABDOMEN"), 100);
    assert.equal((await aplicar(pedido(7, { status: "cancelled" }))).accion, "sin_cambios", "no repone dos veces");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("un pago anulado (voided) también repone", async () => {
    await aplicar(pedido(8));
    assert.equal((await aplicar(pedido(8, { payment_status: "voided" }))).accion, "repuesto");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("cancelar un pedido que YA SALIÓ no repone solo: avisa para ingresar la devolución cuando llegue", async () => {
    await aplicar(pedido(9));
    const r = await aplicar(pedido(9, { status: "cancelled", shipping_status: "shipped" }));
    assert.equal(r.accion, "cancelado_ya_enviado");
    assert.equal(await stock("ABDOMEN"), 99, "la mercadería todavía no volvió");
  });

  it("cancelar un pedido que nunca descontó (anterior a la base) no inventa stock", async () => {
    assert.equal((await aplicar(pedido(10, { status: "cancelled", paid_at: "2026-12-01T10:00:00Z" }))).accion, "sin_cambios");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("un pedido sin SKU en sus productos se marca para revisar y no descuenta nada", async () => {
    assert.equal((await aplicar(pedido(11, {}, [{ sku: null, quantity: 1 }]))).accion, "sin_sku");
    assert.equal(await stock("ABDOMEN"), 100);
  });

  it("un SKU que todavía no existe en el stock se crea en negativo, con el nombre del producto", async () => {
    await aplicar(pedido(12, {}, [{ sku: "RODILLERA", quantity: 3 }]));
    assert.equal(await stock("RODILLERA"), -3);
  });

  it("un pedido de pago reembolsado antes de salir repone; y se netea en ventas", async () => {
    await aplicar(pedido(13));
    await aplicar(pedido(13, { payment_status: "refunded" }));
    assert.equal(await stock("ABDOMEN"), 100);
    const v = await pg.query<{ u: string }>(`SELECT COALESCE(SUM(-cantidad),0) AS u FROM movimientos WHERE tipo = 'venta'`);
    assert.equal(Number(v.rows[0].u), 0);
  });
});
