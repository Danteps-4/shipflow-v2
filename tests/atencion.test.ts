// Corre con: npm run test:atencion
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import type { Queryable } from "../lib/inventario";
import {
  migrarEventos, encolar, tomar, completar, fallar, procesarPendientes, MAX_INTENTOS, type Transaccion,
} from "../lib/atencion/eventos";
import { CanalFalso } from "../lib/atencion/canales/falso";
import { conEnvioProtegido, envioActivo, EnvioDesactivado } from "../lib/atencion/envio";

let pg: PGlite;
const db = () => pg as unknown as Queryable;
const tx: Transaccion = fn => pg.transaction(t => fn(t as unknown as Queryable)) as never;
const T0 = new Date("2026-12-27T12:00:00Z");
const en = (minutos: number) => new Date(T0.getTime() + minutos * 60_000);
const aviso = (n: number, cuenta = "1") => ({ canal: "mercadolibre", cuentaExternaId: cuenta, topic: "questions", recurso: `/questions/${n}` });
const estados = async () => (await db().query(`SELECT estado FROM atc_eventos ORDER BY id`)).rows.map(r => r.estado);
const tomarSi = async (ahora: Date) => { const e = await tomar(db(), ahora); assert.ok(e, "tenía que haber un aviso"); return e; };

describe("Atención: cola de avisos", () => {
  before(async () => { pg = new PGlite(); await migrarEventos(db()); });
  beforeEach(async () => { await pg.exec(`TRUNCATE atc_eventos RESTART IDENTITY`); });

  it("crear el esquema dos veces no rompe nada", async () => {
    await encolar(db(), aviso(1), T0);
    await migrarEventos(db());
    assert.deepEqual(await estados(), ["pendiente"]);
  });

  it("un aviso repetido no se acumula, pero el de otra cuenta sí se guarda", async () => {
    assert.equal(await encolar(db(), aviso(1), T0), true);
    assert.equal(await encolar(db(), aviso(1), T0), false);
    assert.equal(await encolar(db(), aviso(1, "2"), T0), true);
    assert.equal((await estados()).length, 2);
  });

  it("un aviso nuevo del mismo recurso espera a que termine el que está en curso", async () => {
    await encolar(db(), aviso(1), T0);
    const primero = await tomarSi(T0);
    assert.equal(await encolar(db(), aviso(1), T0), true);
    assert.equal(await tomar(db(), T0), null, "no se procesan dos a la vez");
    await completar(db(), primero, T0);
    assert.equal((await tomarSi(T0)).id, 2);
  });

  it("un recurso en curso no frena a los demás ni al mismo recurso de otra cuenta", async () => {
    for (const a of [aviso(1), aviso(2), aviso(1, "2")]) await encolar(db(), a, T0);
    assert.deepEqual([(await tomarSi(T0)).id, (await tomarSi(T0)).id, (await tomarSi(T0)).id], [1, 2, 3]);
  });

  it("lo tomado no se vuelve a entregar, salvo que quede abandonado", async () => {
    await encolar(db(), aviso(1), T0);
    const primero = await tomarSi(T0);
    assert.equal(await tomar(db(), en(1)), null);
    const retomado = await tomarSi(en(6));
    assert.equal(retomado.intentos, 2);
    // El proceso lento termina tarde: no puede cerrar ni fallar la toma del otro.
    await completar(db(), primero, en(6));
    await fallar(db(), primero, "tarde", en(6));
    assert.deepEqual(await estados(), ["procesando"]);
  });

  it("uno que siempre voltea al proceso termina en error, no se reintenta para siempre", async () => {
    await encolar(db(), aviso(1), T0);
    for (let i = 0; i < MAX_INTENTOS; i++) assert.equal((await tomarSi(en(i * 6))).intentos, i + 1);
    assert.equal(await tomar(db(), en(MAX_INTENTOS * 6)), null);
    assert.deepEqual(await estados(), ["error"]);
  });

  it("un error se reintenta con espera creciente (tope 1 h) y al final queda en error", async () => {
    await encolar(db(), aviso(1), T0);
    let ahora = T0;
    const esperas: number[] = [];
    for (let i = 1; i <= MAX_INTENTOS; i++) {
      await fallar(db(), await tomarSi(ahora), "ML 500", ahora);
      const prox = new Date((await db().query(`SELECT proximo_intento p FROM atc_eventos`)).rows[0].p as string);
      esperas.push((+prox - +ahora) / 60_000);
      if (i < MAX_INTENTOS) assert.equal(await tomar(db(), new Date(+prox - 1000)), null, "no se adelanta");
      ahora = prox;
    }
    assert.deepEqual(esperas.slice(0, 7), [1, 2, 4, 8, 16, 32, 60]);
    assert.deepEqual(await estados(), ["error"]);
    assert.equal(await tomar(db(), en(60 * 24 * 30)), null);
    assert.equal(await encolar(db(), aviso(1), ahora), true, "un aviso nuevo vuelve a empezar");
  });

  it("si falla y ya hay un aviso nuevo del mismo recurso, el viejo se descarta", async () => {
    await encolar(db(), aviso(1), T0);
    const e = await tomarSi(T0);
    await encolar(db(), aviso(1), T0);
    await fallar(db(), e, "ML 500", T0);
    assert.deepEqual(await estados(), ["reemplazado", "pendiente"]);
  });

  it("procesa todos aunque uno falle, y guarda el motivo", async () => {
    for (const n of [1, 2, 3]) await encolar(db(), aviso(n), T0);
    const r = await procesarPendientes(tx, async e => { if (e.recurso.endsWith("/2")) throw new Error("ML 500"); }, { reloj: () => T0 });
    assert.deepEqual(r, { hechos: 2, fallidos: 1 });
    assert.deepEqual(await estados(), ["hecho", "pendiente", "hecho"]);
    assert.equal((await db().query(`SELECT error FROM atc_eventos WHERE id = 2`)).rows[0].error, "ML 500");
  });

  it("una tanda lenta no deja vencer la toma de los que siguen", async () => {
    for (const n of [1, 2, 3]) await encolar(db(), aviso(n), T0);
    let minuto = 0;
    const vistos: string[] = [];
    await procesarPendientes(tx, async e => {
      vistos.push(e.recurso);
      minuto += 4; // cada uno tarda 4 minutos: con una toma por tanda, el tercero ya estaría vencido
      const otro = await tomar(db(), en(minuto));
      if (otro) { vistos.push(otro.recurso); await completar(db(), otro, en(minuto)); }
    }, { reloj: () => en(minuto) });
    assert.equal(new Set(vistos).size, vistos.length, "ninguno se procesó dos veces");
    assert.deepEqual(await estados(), ["hecho", "hecho", "hecho"]);
  });

  it("no tiene una transacción abierta mientras se maneja el aviso", async () => {
    await encolar(db(), aviso(1), T0);
    let abiertas = 0;
    const contada: Transaccion = async fn => { abiertas++; try { return await tx(fn); } finally { abiertas--; } };
    await procesarPendientes(contada, async () => { assert.equal(abiertas, 0); }, { reloj: () => T0 });
    assert.deepEqual(await estados(), ["hecho"]);
  });

  it("si entra un aviso igual justo al registrar la falla, no se corta la tanda", async () => {
    for (const n of [1, 2]) await encolar(db(), aviso(n), T0);
    let choques = 0;
    // Simula la carrera: la primera vez que se registra la falla, la base rechaza por duplicado.
    const conChoque: Transaccion = fn => tx(d => fn({
      query: async (sql, p) => {
        if (sql.includes("'reemplazado'") && choques++ === 0) throw Object.assign(new Error("duplicado"), { code: "23505" });
        return d.query(sql, p);
      },
    }));
    const r = await procesarPendientes(conChoque, async e => { if (e.id === 1) throw new Error("x"); }, { reloj: () => T0 });
    assert.deepEqual(r, { hechos: 1, fallidos: 1 });
    assert.deepEqual(await estados(), ["pendiente", "hecho"]);
  });
});

describe("Atención: envío protegido y canal de prueba", () => {
  let falso: CanalFalso;
  beforeEach(() => { falso = new CanalFalso(); falso.agregarPregunta("1", "MLA1", "¿Tienen stock?"); });

  it("solo se prende con el valor exacto \"1\"", () => {
    const previo = process.env.ATENCION_ENVIO_ACTIVO;
    delete process.env.ATENCION_ENVIO_ACTIVO;
    assert.equal(envioActivo(), false);
    for (const v of ["", "0", "true", "si", " 1"]) { process.env.ATENCION_ENVIO_ACTIVO = v; assert.equal(envioActivo(), false, `"${v}"`); }
    process.env.ATENCION_ENVIO_ACTIVO = "1";
    assert.equal(envioActivo(), true);
    if (previo === undefined) delete process.env.ATENCION_ENVIO_ACTIVO; else process.env.ATENCION_ENVIO_ACTIVO = previo;
  });

  it("con el envío apagado se puede leer pero no publica nada", async () => {
    const canal = conEnvioProtegido(falso, () => false);
    await assert.rejects(canal.responder("1", "Sí"), EnvioDesactivado);
    assert.equal(falso.publicadas.length, 0);
    assert.equal((await canal.listarSinResponder()).length, 1);
    assert.equal((await canal.leerPregunta("1"))?.estado, "sin_responder");
  });

  it("apagarlo tiene efecto en el acto, sin rearmar el canal", async () => {
    let activo = true;
    falso.agregarPregunta("2", "MLA1", "¿Hacen envíos?");
    const canal = conEnvioProtegido(falso, () => activo);
    await canal.responder("1", "Sí");
    activo = false;
    await assert.rejects(canal.responder("2", "Sí"), EnvioDesactivado);
    assert.equal(falso.publicadas.length, 1);
  });

  it("no publica dos veces ni sobre algo respondido por fuera", async () => {
    await falso.responder("1", "Sí");
    await assert.rejects(falso.responder("1", "Sí"));
    falso.agregarPregunta("2", "MLA1", "¿Hacen envíos?");
    falso.responderPorFuera("2", "Sí, a todo el país");
    await assert.rejects(falso.responder("2", "Sí"));
    assert.equal(falso.publicadas.length, 1);
  });

  it("imita las dos fallas: la que no publicó y la que publicó sin confirmar", async () => {
    falso.fallarLaProxima("antes_de_publicar");
    await assert.rejects(falso.responder("1", "Sí"));
    assert.equal((await falso.leerPregunta("1"))?.estado, "sin_responder");
    falso.fallarLaProxima("despues_de_publicar");
    await assert.rejects(falso.responder("1", "Sí"));
    assert.equal((await falso.leerPregunta("1"))?.estado, "respondida");
  });
});
