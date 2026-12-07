// Corre con: npm run test:skus
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { Queryable, migrarInventario, getDisponibilidad, despacharPedido, despacharLote } from "../lib/inventario";
import { analizar, definirAlias, definirCombo, crearProducto, SkuObservado } from "../lib/conciliacionSkus";

const S = "TIENDA-TEST";
const obs = (...skus: string[]): SkuObservado[] => skus.map(sku => ({ sku, nombre: sku, fuentes: ["tn"] }));
const stock = (...x: [string, number][]) => x.map(([sku, cantidad]) => ({ sku, cantidad }));

describe("Conciliación de SKUs: qué sugiere", () => {
  const filas = stock(["ABDOMEN", 10], ["GLUTEOS", 10], ["ABDOMEN-BRAZOS", 10], ["CERVICAL-LUMBAR", 5], ["GLUTEOS-ABODMEN", -49], ["FAJA", -3]);
  const kits = new Set(["ABDOMEN-BRAZOS-GLUTEOS"]);
  const r = analizar(obs("ABDOMEN", "GLUTEOS", "ABDOMEN-BRAZOS", "ABDOMEN-BRAZOS-GLUTEOS", "CERVICAL - LUMBAR", "ABDOMEN-GLUTEOS",
    "RODILLERA", "RODILLERA X2", "MINI", "FAJA", "ABDOMEN-BRAZOS-PIERNAS", "PIERNAS"), filas, kits, new Map());
  const de = (sku: string) => r.sinResolver.find(x => x.sku === sku)!;

  it("lo que ya existe (producto o combo) queda resuelto", () => {
    assert.equal(r.resueltos, 5); // ABDOMEN, GLUTEOS, ABDOMEN-BRAZOS, ABDOMEN-BRAZOS-GLUTEOS, FAJA
    assert.ok(!r.sinResolver.some(x => ["ABDOMEN", "FAJA", "ABDOMEN-BRAZOS-GLUTEOS"].includes(x.sku)));
  });
  it("el mismo nombre con otro formato se propone como alias", () => {
    assert.deepEqual(de("CERVICAL - LUMBAR").sugerencia, { tipo: "alias", sku: "CERVICAL-LUMBAR", motivo: "Es el mismo nombre escrito distinto" });
  });
  it("la suma de SKUs conocidos se propone como combo", () => {
    const s = de("ABDOMEN-GLUTEOS").sugerencia;
    assert.equal(s.tipo, "combo");
    assert.deepEqual(s.tipo === "combo" && s.componentes, [{ sku: "ABDOMEN", cantidad: 1 }, { sku: "GLUTEOS", cantidad: 1 }]);
  });
  it("prefiere el tramo más largo conocido (ABDOMEN-BRAZOS + PIERNAS)", () => {
    const s = de("ABDOMEN-BRAZOS-PIERNAS").sugerencia;
    assert.deepEqual(s.tipo === "combo" && s.componentes.map(c => c.sku), ["ABDOMEN-BRAZOS", "PIERNAS"]);
  });
  it("un combo dentro de otro se propone con los productos físicos (aplanado)", () => {
    const x = analizar(obs("ABDOMEN-BRAZOS-GLUTEOS-PIERNAS", "ABDOMEN-GLUTEOS-PIERNAS", "ABDOMEN-GLUTEOS", "PIERNAS"),
      stock(["ABDOMEN", 1], ["GLUTEOS", 1], ["ABDOMEN-BRAZOS", 1]), new Set(["ABDOMEN-BRAZOS-GLUTEOS"]), new Map(),
      new Map([["ABDOMEN-BRAZOS-GLUTEOS", [{ sku: "ABDOMEN-BRAZOS", cantidad: 1 }, { sku: "GLUTEOS", cantidad: 1 }]]]));
    const comp = (sku: string) => { const s = x.sinResolver.find(f => f.sku === sku)!.sugerencia; return s.tipo === "combo" ? s.componentes.map(c => c.sku).sort() : s; };
    assert.deepEqual(comp("ABDOMEN-BRAZOS-GLUTEOS-PIERNAS"), ["ABDOMEN-BRAZOS", "GLUTEOS", "PIERNAS"]);
    assert.deepEqual(comp("ABDOMEN-GLUTEOS-PIERNAS"), ["ABDOMEN", "GLUTEOS", "PIERNAS"]);
  });
  it("un pack 'X2' se propone como 2 unidades del producto base", () => {
    const s = de("RODILLERA X2").sugerencia;
    assert.deepEqual(s.tipo === "combo" && s.componentes, [{ sku: "RODILLERA", cantidad: 2 }]);
  });
  it("un producto suelto nuevo se propone como producto", () => {
    assert.deepEqual(de("MINI").sugerencia, { tipo: "producto" });
    assert.deepEqual(de("RODILLERA").sugerencia, { tipo: "producto" });
  });
  it("filas de stock que ninguna tienda usa: se avisa y, si parece un tipeo, se propone el SKU bueno", () => {
    const sinUso = r.sinUso.find(x => x.sku === "GLUTEOS-ABODMEN")!;
    assert.equal(sinUso.cantidad, -49);
    assert.equal(sinUso.sugerencia, null); // no hay un SKU "GLUTEOS-ABDOMEN" usado: no se inventa
  });
  it("un error de tipeo con un SKU bueno parecido se propone como alias", () => {
    const x = analizar(obs("GLUTEOS-ABDOMEN"), stock(["GLUTEOS-ABDOMEN", 1], ["GLUTEOS-ABODMEN", -49]), new Set(), new Map());
    const sinUso = x.sinUso.find(s => s.sku === "GLUTEOS-ABODMEN")!;
    assert.deepEqual(sinUso.sugerencia && sinUso.sugerencia.tipo, "alias");
  });
});

let pg: PGlite;
const db = () => pg as unknown as Queryable;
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
  await pg.query(`INSERT INTO stock (store_id, sku, nombre, cantidad) VALUES ($1,'ABDOMEN','Abdomen',100),($1,'GLUTEOS','Gluteos',100),($1,'CERVICAL-LUMBAR','CL',10),($1,'CERVICAL - LUMBAR','CL2',-3)`, [S]);
}
const fisico = async (sku: string) => (await getDisponibilidad(db(), S)).find(x => x.sku === sku)?.fisico;

describe("Conciliación de SKUs: acciones y motor", () => {
  beforeEach(preparar);

  it("una venta con un SKU alias descuenta del SKU principal", async () => {
    await definirAlias(db(), { storeId: S, alias: "CERVICAL - LUMBAR", sku: "CERVICAL-LUMBAR", usuario: "QA" });
    await despacharPedido(db(), { storeId: S, canal: "tiendanube", numeroOrden: "1", items: [{ sku: "CERVICAL - LUMBAR", nombre: "x", cantidad: 2 }], esVenta: true });
    // el alias traía -3: se fusionó (7 en total) y la venta de 2 deja 5
    assert.equal(await fisico("CERVICAL-LUMBAR"), 5);
    assert.equal(await fisico("CERVICAL - LUMBAR"), 0);
  });

  it("el lote de ventas también respeta los alias", async () => {
    await definirAlias(db(), { storeId: S, alias: "CERVICAL - LUMBAR", sku: "CERVICAL-LUMBAR", usuario: "QA" });
    await despacharLote(db(), { storeId: S, canal: "tiendanube", esVenta: true, pedidos: [{ numeroOrden: "2", items: [{ sku: "CERVICAL - LUMBAR", nombre: "x", cantidad: 1 }] }] });
    assert.equal(await fisico("CERVICAL-LUMBAR"), 6);
  });

  it("definir un alias deja el movimiento de fusión en el libro y es repetible sin duplicar", async () => {
    await definirAlias(db(), { storeId: S, alias: "CERVICAL - LUMBAR", sku: "CERVICAL-LUMBAR", usuario: "QA" });
    await definirAlias(db(), { storeId: S, alias: "CERVICAL - LUMBAR", sku: "CERVICAL-LUMBAR", usuario: "QA" });
    const m = await pg.query(`SELECT COUNT(*)::int AS n FROM movimientos WHERE evento = 'fusion'`);
    assert.equal((m.rows[0] as { n: number }).n, 2);
    assert.equal(await fisico("CERVICAL-LUMBAR"), 7);
  });

  it("no deja un alias hacia un SKU que no existe", async () => {
    await assert.rejects(definirAlias(db(), { storeId: S, alias: "X", sku: "NO-EXISTE", usuario: "QA" }), /no existe/);
  });

  it("un combo nuevo descuenta sus componentes y no crea fila propia", async () => {
    await definirCombo(db(), { storeId: S, sku: "ABDOMEN-GLUTEOS", componentes: [{ sku: "ABDOMEN", cantidad: 1 }, { sku: "GLUTEOS", cantidad: 1 }], usuario: "QA" });
    await despacharPedido(db(), { storeId: S, canal: "tiendanube", numeroOrden: "3", items: [{ sku: "ABDOMEN-GLUTEOS", nombre: "x", cantidad: 2 }], esVenta: true });
    assert.deepEqual([await fisico("ABDOMEN"), await fisico("GLUTEOS"), await fisico("ABDOMEN-GLUTEOS")], [98, 98, undefined]);
  });

  it("un combo crea los componentes que faltan y no pisa un producto con unidades", async () => {
    await definirCombo(db(), { storeId: S, sku: "ABDOMEN-PIERNAS", componentes: [{ sku: "ABDOMEN", cantidad: 1 }, { sku: "PIERNAS", cantidad: 1 }], usuario: "QA" });
    assert.equal(await fisico("PIERNAS"), 0);
    await assert.rejects(definirCombo(db(), { storeId: S, sku: "ABDOMEN", componentes: [{ sku: "GLUTEOS", cantidad: 1 }], usuario: "QA" }), /unidades como producto propio/);
  });

  it("un combo que contiene otro combo guarda los productos físicos", async () => {
    await definirCombo(db(), { storeId: S, sku: "ABDOMEN-GLUTEOS", componentes: [{ sku: "ABDOMEN", cantidad: 1 }, { sku: "GLUTEOS", cantidad: 1 }], usuario: "QA" });
    await definirCombo(db(), { storeId: S, sku: "ABDOMEN-GLUTEOS-PIERNAS", componentes: [{ sku: "ABDOMEN-GLUTEOS", cantidad: 1 }, { sku: "PIERNAS", cantidad: 2 }], usuario: "QA" });
    const k = await pg.query(`SELECT component_sku, cantidad FROM kits WHERE kit_sku = 'ABDOMEN-GLUTEOS-PIERNAS' ORDER BY component_sku`);
    assert.deepEqual(k.rows, [{ component_sku: "ABDOMEN", cantidad: 1 }, { component_sku: "GLUTEOS", cantidad: 1 }, { component_sku: "PIERNAS", cantidad: 2 }]);
  });

  it("crear producto es idempotente", async () => {
    await crearProducto(db(), { storeId: S, sku: "MINI", nombre: "Mini", usuario: "QA" });
    await crearProducto(db(), { storeId: S, sku: "MINI", nombre: "Mini", usuario: "QA" });
    const n = await pg.query(`SELECT COUNT(*)::int AS n FROM stock WHERE sku = 'MINI'`);
    assert.equal((n.rows[0] as { n: number }).n, 1);
  });
});
