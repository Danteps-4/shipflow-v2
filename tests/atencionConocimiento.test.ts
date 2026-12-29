// Fichas y preguntas frecuentes: qué se aprueba, quién y qué llega a usarse.   npm run test:atencion
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import type { Queryable } from "../lib/inventario";
import { Conflicto, migrarAtencion } from "../lib/atencion/consultas";
import {
  aprobarEntrada, archivarEntrada, cargarBorradores, conocimientoPara, crearEntrada, guardarProducto, historialEntrada, listarConocimiento,
  MAX_CONTENIDO, migrarConocimiento, proponerCambio, rechazarEntrada,
} from "../lib/atencion/conocimiento";

let pg: PGlite;
const db = () => pg as unknown as Queryable;
const ana = { id: "a", nombre: "Ana" }, sup = { id: "s", nombre: "Supervisora" };
const ver = async (id: number) => (await listarConocimiento(db(), 1)).entradas.find(e => e.id === id)!;
const usado = async (sku = "") => (await conocimientoPara(db(), 1, sku)).map(d => `${d.producto ?? "General"}/${d.tema}: ${d.contenido}`);
const nueva = (o: Partial<Parameters<typeof crearEntrada>[2]> = {}, opciones = {}) =>
  crearEntrada(db(), 1, { productoId: null, tema: "Factura", contenido: "A o B", ...o }, ana, opciones);

describe("Atención: conocimiento", () => {
  before(async () => { pg = new PGlite(); for (let i = 0; i < 2; i++) { await migrarAtencion(db()); await migrarConocimiento(db()); } });
  beforeEach(async () => {
    await pg.exec(`TRUNCATE atc_cuentas RESTART IDENTITY CASCADE; TRUNCATE atc_productos, atc_conocimiento, atc_conocimiento_historial RESTART IDENTITY CASCADE`);
    await pg.exec(`INSERT INTO atc_cuentas (canal, externo_id, store_id, activa) VALUES ('falso','1','S',TRUE), ('falso','2','S',FALSE)`);
  });

  it("un borrador no se usa hasta que se aprueba", async () => {
    const id = await nueva();
    assert.deepEqual(await usado(), []);
    await aprobarEntrada(db(), 1, id, (await ver(id)).revision, sup);
    assert.deepEqual(await usado(), ["General/Factura: A o B"]);
    assert.deepEqual([(await ver(id)).version, (await ver(id)).aprobadoPor], [1, "Supervisora"]);
  });

  it("mientras un cambio espera aprobación se sigue usando lo aprobado", async () => {
    const id = await nueva({}, { aprobar: true });
    await proponerCambio(db(), 1, id, (await ver(id)).revision, { contenido: "Solo B" }, ana);
    assert.deepEqual(await usado(), ["General/Factura: A o B"]);
    await rechazarEntrada(db(), 1, id, (await ver(id)).revision, sup);
    assert.deepEqual([(await ver(id)).propuesta, await usado()], [null, ["General/Factura: A o B"]]);
    await proponerCambio(db(), 1, id, (await ver(id)).revision, { contenido: "Solo A" }, ana);
    await aprobarEntrada(db(), 1, id, (await ver(id)).revision, sup);
    assert.deepEqual(await usado(), ["General/Factura: Solo A"]);
    assert.deepEqual((await historialEntrada(db(), 1, id)).map(h => `${h.actor} ${h.accion}`).reverse(),
      ["Ana propuesta", "Ana aprobada", "Ana propuesta", "Supervisora rechazada", "Ana propuesta", "Supervisora aprobada"]);
  });

  it("no se aprueba ni se pisa lo que otro cambió en el medio", async () => {
    const id = await nueva();
    const vista = (await ver(id)).revision;
    await proponerCambio(db(), 1, id, vista, { contenido: "Otra cosa" }, ana);
    await assert.rejects(aprobarEntrada(db(), 1, id, vista, sup), Conflicto);
    await assert.rejects(proponerCambio(db(), 1, id, vista, { contenido: "x" }, sup), Conflicto);
    assert.deepEqual(await usado(), []);
  });

  it("sin ser supervisor no se aprueba solo ni se cambia lo que ya está en uso", async () => {
    const id = await nueva({ siempreRevisar: true }, { aprobar: true });
    await proponerCambio(db(), 1, id, (await ver(id)).revision, { contenido: "Nada", tema: "Otro", siempreRevisar: false }, ana, { aprobar: true });
    const e = await ver(id);
    assert.deepEqual([e.contenido, e.propuesta, e.tema, e.siempreRevisar], ["A o B", "Nada", "Factura", true]);
    await proponerCambio(db(), 1, id, e.revision, { contenido: "Todo", tema: "Facturación", siempreRevisar: false }, sup, { supervisa: true, aprobar: true });
    const f = await ver(id);
    assert.deepEqual([f.contenido, f.propuesta, f.tema, f.siempreRevisar, f.version], ["Todo", null, "Facturación", false, 2]);
  });

  it("hay una sola entrada por tema y producto; archivada deja lugar y no se usa", async () => {
    const id = await nueva({}, { aprobar: true });
    await assert.rejects(nueva({ tema: "  FACTURA " }), /Ya hay una entrada/);
    const p = await guardarProducto(db(), 1, { nombre: "Abdomen", codigos: "abdomen" });
    await nueva({ productoId: p });
    await archivarEntrada(db(), 1, id, (await ver(id)).revision, sup, true);
    assert.deepEqual(await usado(), []);
    await nueva();
    await assert.rejects(archivarEntrada(db(), 1, id, (await ver(id)).revision, sup, false), Conflicto);
  });

  it("un combo reúne lo de cada producto y nada de los otros", async () => {
    const ids: Record<string, number> = {};
    for (const c of ["ABDOMEN", "BRAZOS", "CERVICAL"]) ids[c] = await guardarProducto(db(), 1, { nombre: c, codigos: c });
    for (const c of ["ABDOMEN", "BRAZOS", "CERVICAL"]) await nueva({ productoId: ids[c], tema: "Medidas", contenido: c }, { aprobar: true });
    await nueva({}, { aprobar: true });
    assert.deepEqual(await usado("abdomen-brazos"), ["ABDOMEN/Medidas: ABDOMEN", "BRAZOS/Medidas: BRAZOS", "General/Factura: A o B"]);
    assert.deepEqual(await usado("ABDOMENX"), ["General/Factura: A o B"]);
    // Lo común a una línea aparece una sola vez en el combo y no llega a los demás productos.
    const linea = await guardarProducto(db(), 1, { nombre: "Línea", codigos: "abdomen, brazos" });
    await nueva({ productoId: linea, tema: "Sesión", contenido: "20 min" }, { aprobar: true });
    assert.equal((await usado("ABDOMEN-BRAZOS")).filter(t => t.startsWith("Línea")).length, 1);
    assert.deepEqual(await usado("CERVICAL-LUMBAR"), ["CERVICAL/Medidas: CERVICAL", "General/Factura: A o B"]);
    await guardarProducto(db(), 1, { id: linea, nombre: "Línea", codigos: "BRAZOS" });
    assert.equal((await usado("ABDOMEN")).some(t => t.startsWith("Línea")), false);
    await assert.rejects(guardarProducto(db(), 1, { nombre: "Línea", codigos: "X" }), Conflicto);
    await assert.rejects(guardarProducto(db(), 2, { id: linea, nombre: "Otra", codigos: "X" }), /no existe/);
    assert.deepEqual(await conocimientoPara(db(), 2, "ABDOMEN"), []);
    await assert.rejects(aprobarEntrada(db(), 2, 1, 1, sup), /no existe/);
    await assert.rejects(crearEntrada(db(), 2, { productoId: ids.ABDOMEN, tema: "x", contenido: "y" }, ana), /no existe/);
  });

  it("valida tema y largo; rechazar algo nunca aprobado lo archiva", async () => {
    await assert.rejects(nueva({ tema: "  " }), Conflicto);
    await assert.rejects(nueva({ contenido: "x".repeat(MAX_CONTENIDO + 1) }), Conflicto);
    const id = await nueva();
    await rechazarEntrada(db(), 1, id, (await ver(id)).revision, sup);
    assert.equal((await ver(id)).archivada, true);
  });

  it("la carga inicial entra como borrador, se puede repetir y deja abiertas las dudas", async () => {
    const carga = { productos: [{ nombre: "Abdomen", codigos: "ABDOMEN" }], entradas: [{ producto: "Abdomen", tema: "Medidas", contenido: "116 cm" }, { tema: "Garantía", nota: "Se contradicen", siempreRevisar: true }] };
    assert.deepEqual(await cargarBorradores(db(), 1, carga, ana), { productos: 1, entradas: 2, yaEstaban: 0 });
    const g = (await listarConocimiento(db(), 1)).entradas.find(e => e.tema === "Garantía")!;
    await assert.rejects(aprobarEntrada(db(), 1, g.id, g.revision, sup), /Falta completar/);
    await rechazarEntrada(db(), 1, g.id, g.revision, sup);
    assert.deepEqual(await cargarBorradores(db(), 1, carga, ana), { productos: 0, entradas: 0, yaEstaban: 2 });
    assert.deepEqual(await usado("ABDOMEN"), []);
    await assert.rejects(cargarBorradores(db(), 1, { productos: [], entradas: [{ producto: "NADA", tema: "x" }] }, ana), /desconocido/);
  });
});
