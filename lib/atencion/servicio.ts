// Une todo: guarda los avisos, trae lo que falte y resuelve los envíos dudosos.
//
// No hay un proceso corriendo todo el tiempo: el trabajo se despierta cuando llega un aviso o cuando
// alguien tiene ShipFlow abierto. La base decide quién hace cada cosa, así que varias instancias
// pueden despertarse a la vez sin duplicar nada.
import { conTransaccion } from "../inventarioTx";
import { initMlTables } from "../mlDb";
import type { Queryable } from "../inventario";
import { getDb } from "../db";
import { encolar, procesarPendientes, type Aviso, type Evento, type Transaccion } from "./eventos";
import {
  comprobarEnvio, guardarHistorial, guardarPregunta, guardarPublicacion, marcarEliminada, migrarAtencion, type Cuenta,
} from "./consultas";
import { migrarConocimiento } from "./conocimiento";
import { consultasSinBorrador, generarBorrador, leerModo, migrarBorradores, responderSola } from "./borradores";
import type { Canal } from "./canales/tipos";
import { SinPermiso } from "./canales/mercadolibre";
import { asegurarCuentas, canalActivo, canalDe, modoDemo, proveedorIa, puedeEnviar } from "./fabrica";

const CADA_MS = 3 * 60_000;
const SIN_PERMISO_MS = 30 * 60_000;
const MINIMO_ENTRE_FORZADAS_MS = 10_000;
const DESPERTAR_CADA_MS = 60_000;
const MAX_RELECTURAS = 50;
const MAX_PUBLICACIONES = 20;
const MAX_REFRESCO = 10;
const MAX_BORRADORES = 10;
const PAGINAS_HISTORIAL = 5; // por pasada, para no demorar la bandeja

export const tx: Transaccion = fn => conTransaccion(fn);

// Para lecturas sueltas: no ocupa una conexión del pool que comparte el inventario.
export const lectura: Queryable = {
  query: async (texto, params = []) => ({ rows: await getDb().query(texto, params as unknown[]) as Record<string, unknown>[] }),
};

let esquema: Promise<void> | null = null;
export const asegurarEsquema = (): Promise<void> => (esquema ??= (async () => {
  if (!modoDemo()) await initMlTables();
  await tx(async db => { await migrarAtencion(db); await migrarConocimiento(db); await migrarBorradores(db); await asegurarCuentas(db); });
})().catch(e => { esquema = null; throw e; }));

const aCuenta = (r: Record<string, unknown>): Cuenta => ({
  id: Number(r.id), canal: r.canal as string, externoId: r.externo_id as string, nombre: r.nombre as string, storeId: r.store_id as string,
});
const COLUMNAS = "id, canal, externo_id, nombre, store_id";

export async function cuentaPorId(db: Queryable, id: number): Promise<Cuenta | null> {
  const r = (await db.query(`SELECT ${COLUMNAS} FROM atc_cuentas WHERE id = $1 AND activa`, [id])).rows[0];
  return r ? aCuenta(r) : null;
}

export async function estadoCuentas(db: Queryable) {
  const { rows } = await db.query(`SELECT id, nombre, ultima_sync, error_sync, historial_pagina FROM atc_cuentas WHERE canal = $1 AND activa ORDER BY id`, [canalActivo()]);
  return rows.map(r => ({
    id: Number(r.id), nombre: r.nombre as string, error: r.error_sync as string, importando: Number(r.historial_pagina) >= 0,
    ultimaSync: r.ultima_sync ? new Date(r.ultima_sync as string).toISOString() : null,
  }));
}

// ─── Avisos ──────────────────────────────────────────────────────────────────

// El aviso solo dice qué mirar: el contenido se le pide siempre al canal.
export async function recibirAviso(a: Aviso): Promise<void> {
  await asegurarEsquema();
  const cuenta = (await lectura.query(`SELECT 1 FROM atc_cuentas WHERE canal = $1 AND externo_id = $2 AND activa`, [a.canal, a.cuentaExternaId])).rows[0];
  if (!cuenta) return;
  await encolar(lectura, a);
  despertar(true);
}

export async function manejarAviso(t: Transaccion, e: Evento, canalPara: (c: Cuenta) => Canal | null = canalDe): Promise<void> {
  const r = await t(async db => (await db.query(`SELECT ${COLUMNAS} FROM atc_cuentas WHERE canal = $1 AND externo_id = $2 AND activa`, [e.canal, e.cuentaExternaId])).rows[0]);
  const externoId = /^\/questions\/(\d+)$/.exec(e.recurso)?.[1];
  if (!r || !externoId) return;
  const cuenta = aCuenta(r);
  const canal = canalPara(cuenta);
  if (!canal) return;
  const p = await canal.leerPregunta(externoId);
  if (!p) { await t(db => marcarEliminada(db, cuenta.id, externoId)); return; }
  await t(db => guardarPregunta(db, cuenta.id, p));
  await actualizarPublicaciones(t, canal, cuenta);
}

// ─── Sincronización ──────────────────────────────────────────────────────────

async function actualizarPublicaciones(t: Transaccion, canal: Canal, cuenta: Cuenta): Promise<void> {
  const { rows } = await t(db => db.query(
    `SELECT DISTINCT c.publicacion_ext AS id FROM atc_consultas c
     LEFT JOIN atc_publicaciones p ON p.cuenta_id = c.cuenta_id AND p.externo_id = c.publicacion_ext
     WHERE c.cuenta_id = $1 AND c.estado = 'pendiente' AND (p.id IS NULL OR p.sincronizada_en < NOW() - INTERVAL '1 hour') LIMIT $2`,
    [cuenta.id, MAX_PUBLICACIONES]));
  await traerPublicaciones(t, canal, cuenta, rows.map(r => r.id as string));
}

async function traerPublicaciones(t: Transaccion, canal: Canal, cuenta: Cuenta, ids: string[]): Promise<void> {
  for (const id of ids) {
    try {
      const p = await canal.leerPublicacion(id);
      await t(async db => {
        if (p) await guardarPublicacion(db, cuenta.id, p);
        else await db.query(`UPDATE atc_publicaciones SET activa = FALSE, sincronizada_en = NOW() WHERE cuenta_id = $1 AND externo_id = $2`, [cuenta.id, id]); // ya no existe
      });
    } catch (e) {
      // La pregunta se puede contestar igual; si está pendiente, la ficha se vuelve a pedir en la próxima pasada.
      console.error(`[atencion] publicación ${id}:`, e instanceof Error ? e.message : e);
    }
  }
}

// Trae de a poco lo que ya estaba respondido. Guarda por dónde va, así que un corte no lo hace empezar
// de nuevo. Si entran preguntas en el medio, las páginas se corren: se repite alguna, no se pierde ninguna.
export async function importarHistorial(t: Transaccion, canal: Canal, cuenta: Cuenta, maxPaginas = PAGINAS_HISTORIAL): Promise<void> {
  let pagina = Number((await t(db => db.query(`SELECT historial_pagina FROM atc_cuentas WHERE id = $1`, [cuenta.id]))).rows[0]?.historial_pagina ?? -1);
  for (let n = 0; pagina >= 0 && n < maxPaginas; n++) {
    const { preguntas, hayMas } = await canal.listarHistorial(pagina);
    const { rows } = await t(async db => {
      await guardarHistorial(db, cuenta.id, preguntas);
      return db.query(
        `SELECT x.ext FROM unnest($2::text[]) AS x(ext) WHERE NOT EXISTS (SELECT 1 FROM atc_publicaciones p WHERE p.cuenta_id = $1 AND p.externo_id = x.ext)`,
        [cuenta.id, [...new Set(preguntas.map(p => p.publicacionId))]]);
    });
    await traerPublicaciones(t, canal, cuenta, rows.map(r => r.ext as string));
    pagina = hayMas ? pagina + 1 : -1;
    await t(db => db.query(`UPDATE atc_cuentas SET historial_pagina = $2 WHERE id = $1`, [cuenta.id, pagina]));
  }
}

export async function sincronizarCuenta(t: Transaccion, canal: Canal, cuenta: Cuenta): Promise<void> {
  const remotas = await canal.listarSinResponder();
  for (const p of remotas) await t(db => guardarPregunta(db, cuenta.id, p));

  // Las que acá figuran pendientes y allá ya no: se respondieron por fuera, se borraron o se cerraron.
  const { rows } = await t(db => db.query(
    `SELECT externo_id FROM atc_consultas WHERE cuenta_id = $1 AND estado = 'pendiente' AND NOT (externo_id = ANY($2::text[])) ORDER BY recibida_en LIMIT $3`,
    [cuenta.id, remotas.map(p => p.externoId), MAX_RELECTURAS]));
  for (const { externo_id } of rows) {
    const p = await canal.leerPregunta(externo_id as string);
    await t(async db => { if (p) await guardarPregunta(db, cuenta.id, p); else await marcarEliminada(db, cuenta.id, externo_id as string); });
  }

  await actualizarPublicaciones(t, canal, cuenta);

  // La IA también habla de las otras publicaciones, así que con ella prendida se refrescan todas, de a poco.
  const viejas = (await t(db => db.query(
    `SELECT p.externo_id AS id FROM atc_publicaciones p JOIN atc_cuentas a ON a.id = p.cuenta_id
     WHERE a.id = $1 AND a.ia_activa AND p.sincronizada_en < NOW() - INTERVAL '6 hours' ORDER BY p.sincronizada_en, p.id LIMIT $2`, [cuenta.id, MAX_REFRESCO]))).rows;
  await traerPublicaciones(t, canal, cuenta, viejas.map(r => r.id as string));
}

async function comprobarDudosos(t: Transaccion, canal: Canal, cuenta: Cuenta): Promise<void> {
  const { rows } = await t(db => db.query(
    `SELECT e.consulta_id FROM atc_envios e JOIN atc_consultas c ON c.id = e.consulta_id WHERE c.cuenta_id = $1 AND e.estado IN ('enviando','incierta') LIMIT 20`, [cuenta.id]));
  for (const r of rows) await comprobarEnvio(t, canal, Number(r.consulta_id));
}

async function atenderCuenta(cuenta: Cuenta, forzar: boolean): Promise<void> {
  const canal = canalDe(cuenta);
  if (!canal) return;
  // Reserva el turno en la base: si otra instancia ya lo tomó, no se repite.
  const turno = await tx(db => db.query(
    `UPDATE atc_cuentas SET proxima_sync = NOW() + make_interval(secs => $2)
     WHERE id = $1 AND (proxima_sync <= NOW() OR ($3 AND (ultima_sync IS NULL OR ultima_sync < NOW() - make_interval(secs => $4)))) RETURNING id`,
    [cuenta.id, CADA_MS / 1000, forzar, MINIMO_ENTRE_FORZADAS_MS / 1000]));
  if (!turno.rows.length) return;
  try {
    await comprobarDudosos(tx, canal, cuenta);
    await sincronizarCuenta(tx, canal, cuenta);
    await tx(db => db.query(`UPDATE atc_cuentas SET ultima_sync = NOW(), error_sync = '' WHERE id = $1`, [cuenta.id]));
    // Aparte: si el historial falla, la bandeja sigue al día y se reintenta en la próxima pasada.
    await importarHistorial(tx, canal, cuenta).catch(e => console.error(`[atencion] historial de ${cuenta.nombre}:`, e instanceof Error ? e.message : e));
  } catch (e) {
    const sinPermiso = e instanceof SinPermiso;
    console.error(`[atencion] sincronización de ${cuenta.nombre}:`, e instanceof Error ? e.message : e);
    await tx(db => db.query(`UPDATE atc_cuentas SET error_sync = $2, proxima_sync = NOW() + make_interval(secs => $3) WHERE id = $1`,
      [cuenta.id, (e instanceof Error ? e.message : String(e)).slice(0, 300), (sinPermiso ? SIN_PERMISO_MS : CADA_MS) / 1000]));
  }
}

async function trabajar(forzar: boolean): Promise<void> {
  await asegurarEsquema();
  if (forzar) await tx(asegurarCuentas); // por si la conexión cambió desde que arrancó el servidor
  await procesarPendientes(tx, e => manejarAviso(tx, e));
  const { rows } = await lectura.query(`SELECT ${COLUMNAS} FROM atc_cuentas WHERE canal = $1 AND activa`, [canalActivo()]);
  for (const r of rows) await atenderCuenta(aCuenta(r), forzar);
  await lectura.query(`DELETE FROM atc_eventos WHERE estado IN ('hecho','reemplazado','error') AND actualizado_en < NOW() - INTERVAL '30 days'`);
}

// ─── Borradores ──────────────────────────────────────────────────────────────

let preparando = false, otraTanda = false;

// Solo con la cuenta en automático. Que una no salga no frena a las demás: queda en la bandeja.
async function publicarSiPuede(consultaId: number, borradorId: number): Promise<void> {
  try {
    const r = (await lectura.query(`SELECT a.${COLUMNAS.replaceAll(", ", ", a.")} FROM atc_cuentas a JOIN atc_consultas c ON c.cuenta_id = a.id WHERE c.id = $1 AND a.activa`, [consultaId])).rows[0];
    if (!r || !puedeEnviar() || (await leerModo(lectura, Number(r.id))) !== "automatica") return;
    const canal = canalDe(aCuenta(r));
    const resultado = canal && await responderSola(tx, canal, canalActivo(), consultaId, borradorId);
    if (resultado) console.log(`[atencion] la IA respondió sola la consulta ${consultaId}: ${resultado}`);
  } catch (e) { console.error(`[atencion] respuesta automática de la consulta ${consultaId}:`, e instanceof Error ? e.message : e); }
}

// Aparte de la sincronización: redactar es lento y no tiene que demorar la llegada de preguntas.
async function prepararBorradores(): Promise<void> {
  const ia = proveedorIa();
  if (!ia) return;
  if (preparando) { otraTanda = true; return; } // de noche puede no haber otro aviso que la despierte
  preparando = true;
  try {
    do {
      otraTanda = false;
      for (const id of await consultasSinBorrador(lectura, canalActivo(), MAX_BORRADORES)) {
        await publicarSiPuede(id, await generarBorrador(tx, ia, canalActivo(), id, "Automático"));
      }
    } while (otraTanda);
  } catch (e) {
    // Si falla uno (sin crédito, tope de gasto) lo más probable es que fallen todos: se espera a la próxima pasada.
    console.error("[atencion] borradores:", e instanceof Error ? e.message : e);
  } finally { preparando = false; }
}

// ─── Despertar ───────────────────────────────────────────────────────────────

let enCurso: Promise<void> | null = null;
let otraVez = false;
let ultimo = 0;

// Trabaja por detrás y nunca lanza. `ya` se usa cuando llegó un aviso.
export function despertar(ya = false): void {
  if (enCurso) { otraVez ||= ya; return; } // lo que llegó en el medio se atiende al terminar
  if (!ya && Date.now() - ultimo < DESPERTAR_CADA_MS) return;
  void correr(false);
}

// Botón "Actualizar": espera a que termine.
export async function sincronizarAhora(): Promise<void> {
  if (enCurso) await enCurso;
  await correr(true);
}

function correr(forzar: boolean): Promise<void> {
  ultimo = Date.now();
  return (enCurso = trabajar(forzar)
    .catch(e => console.error("[atencion]", e instanceof Error ? e.message : e))
    .finally(() => { enCurso = null; void prepararBorradores(); if (otraVez) { otraVez = false; void correr(false); } }));
}
