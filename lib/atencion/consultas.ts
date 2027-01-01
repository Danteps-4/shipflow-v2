// Preguntas de los compradores: qué se guarda, quién las está atendiendo y qué se respondió.
// No sabe de qué canal vienen. No se guarda ningún dato del comprador.
import type { Queryable } from "../inventario";
import type { Canal, Pregunta, Publicacion } from "./canales/tipos";
import { SinPublicar } from "./canales/tipos";
import { migrarEventos, type Transaccion } from "./eventos";

export const MAX_RESPUESTA = 2000;
export const BLOQUEO_MS = 3 * 60_000; // la pantalla lo renueva mientras está abierta
export const ESPERA_COMPROBACION_MS = 2 * 60_000;

export type EstadoConsulta = "pendiente" | "respondida" | "cerrada" | "moderada" | "eliminada";
export interface Usuario { id: string; nombre: string }
export interface Cuenta { id: number; canal: string; externoId: string; nombre: string; storeId: string }

// Algo que el operador tiene que saber: se muestra tal cual en pantalla.
export class Conflicto extends Error {}

export async function migrarAtencion(db: Queryable): Promise<void> {
  // Dos instancias arrancando a la vez no pueden crear las mismas tablas al mismo tiempo.
  await db.query(`SELECT pg_advisory_xact_lock(724001)`);
  await migrarEventos(db);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_cuentas (
    id           SERIAL PRIMARY KEY,
    canal        TEXT NOT NULL,
    externo_id   TEXT NOT NULL,
    nombre       TEXT NOT NULL DEFAULT '',
    store_id     TEXT NOT NULL,
    activa       BOOLEAN NOT NULL DEFAULT FALSE,
    proxima_sync TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ultima_sync  TIMESTAMPTZ,
    error_sync   TEXT NOT NULL DEFAULT '',
    UNIQUE (canal, externo_id)
  )`);
  // Próxima página del historial a importar; -1 cuando ya está completo.
  await db.query(`ALTER TABLE atc_cuentas ADD COLUMN IF NOT EXISTS historial_pagina INTEGER NOT NULL DEFAULT 0`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_publicaciones (
    id              SERIAL PRIMARY KEY,
    cuenta_id       INTEGER NOT NULL REFERENCES atc_cuentas(id),
    externo_id      TEXT NOT NULL,
    titulo          TEXT NOT NULL,
    descripcion     TEXT NOT NULL DEFAULT '',
    imagen_url      TEXT NOT NULL DEFAULT '',
    permalink       TEXT NOT NULL DEFAULT '',
    activa          BOOLEAN NOT NULL,
    disponible      INTEGER NOT NULL,
    sku             TEXT NOT NULL DEFAULT '',
    atributos       JSONB NOT NULL DEFAULT '[]',
    variantes       JSONB NOT NULL DEFAULT '[]',
    sincronizada_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (cuenta_id, externo_id)
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_consultas (
    id               SERIAL PRIMARY KEY,
    cuenta_id        INTEGER NOT NULL REFERENCES atc_cuentas(id),
    externo_id       TEXT NOT NULL,
    publicacion_ext  TEXT NOT NULL,
    texto            TEXT NOT NULL,
    estado           TEXT NOT NULL CHECK (estado IN ('pendiente','respondida','cerrada','moderada','eliminada')),
    recibida_en      TIMESTAMPTZ NOT NULL,
    respuesta        TEXT NOT NULL DEFAULT '',
    respondida_en    TIMESTAMPTZ,
    respondida_por   TEXT NOT NULL DEFAULT '',
    origen_respuesta TEXT NOT NULL DEFAULT '' CHECK (origen_respuesta IN ('','shipflow','fuera')),
    tomada_por_id    TEXT,
    tomada_por       TEXT NOT NULL DEFAULT '',
    tomada_hasta     TIMESTAMPTZ,
    actualizado_en   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (cuenta_id, externo_id)
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_consultas_bandeja ON atc_consultas (estado, recibida_en)`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_envios (
    id             SERIAL PRIMARY KEY,
    consulta_id    INTEGER NOT NULL REFERENCES atc_consultas(id),
    texto          TEXT NOT NULL,
    usuario_id     TEXT NOT NULL,
    usuario        TEXT NOT NULL,
    estado         TEXT NOT NULL DEFAULT 'enviando' CHECK (estado IN ('enviando','enviada','fallida','incierta')),
    error          TEXT NOT NULL DEFAULT '',
    creado_en      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // La base garantiza que una pregunta no se responda dos veces: mientras un envío salió, está
  // saliendo o no se sabe si salió, no puede existir otro.
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS atc_envios_unico ON atc_envios (consulta_id) WHERE estado <> 'fallida'`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_envios_consulta ON atc_envios (consulta_id)`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_auditoria (
    id          SERIAL PRIMARY KEY,
    consulta_id INTEGER NOT NULL REFERENCES atc_consultas(id),
    accion      TEXT NOT NULL,
    actor       TEXT NOT NULL,
    detalle     TEXT NOT NULL DEFAULT '',
    fecha       TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_auditoria_consulta ON atc_auditoria (consulta_id)`);
}

const SISTEMA = "Sistema";
const auditar = (db: Queryable, consultaId: number, accion: string, actor: string, detalle = "") =>
  db.query(`INSERT INTO atc_auditoria (consulta_id, accion, actor, detalle) VALUES ($1,$2,$3,$4)`, [consultaId, accion, actor, detalle]);

// El canal puede devolver el texto con otros espacios o saltos de línea.
const igual = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

// ─── Lo que llega del canal ──────────────────────────────────────────────────

export async function guardarPregunta(db: Queryable, cuentaId: number, p: Pregunta): Promise<{ id: number; nueva: boolean }> {
  const estado: EstadoConsulta = p.estado === "sin_responder" ? "pendiente" : p.estado;
  const ins = await db.query(
    `INSERT INTO atc_consultas (cuenta_id, externo_id, publicacion_ext, texto, estado, recibida_en, respuesta, respondida_en, origen_respuesta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (cuenta_id, externo_id) DO NOTHING RETURNING id`,
    [cuentaId, p.externoId, p.publicacionId, p.texto, estado, p.creadaEn, p.respuesta?.texto ?? "", p.respuesta?.creadaEn ?? null, estado === "respondida" ? "fuera" : ""],
  );
  if (ins.rows[0]) {
    const id = Number(ins.rows[0].id);
    await auditar(db, id, "recibida", SISTEMA);
    return { id, nueva: true };
  }

  const actual = (await db.query(`SELECT id, estado FROM atc_consultas WHERE cuenta_id = $1 AND externo_id = $2 FOR UPDATE`, [cuentaId, p.externoId])).rows[0];
  const id = Number(actual.id);
  // Una lectura vieja (pedida antes de responder) no puede volver a abrir algo ya respondido.
  if (actual.estado === estado || actual.estado === "respondida") return { id, nueva: false };

  if (estado !== "respondida") {
    await db.query(`UPDATE atc_consultas SET estado = $2, actualizado_en = NOW() WHERE id = $1`, [id, estado]);
    await auditar(db, id, estado === "pendiente" ? "reabierta" : estado, SISTEMA);
    return { id, nueva: false };
  }

  const envio = (await db.query(`SELECT id, texto, usuario, estado FROM atc_envios WHERE consulta_id = $1 AND estado <> 'fallida'`, [id])).rows[0];
  const texto = p.respuesta?.texto ?? "";
  if (envio && igual(envio.texto as string, texto)) {
    await marcarEnviada(db, Number(envio.id), p.respuesta?.creadaEn);
    return { id, nueva: false };
  }
  // Un envío en curso lo cierra quien lo está haciendo; uno dudoso ya se sabe que no fue el que salió.
  if (envio?.estado === "incierta") await marcarFallida(db, Number(envio.id), "Se publicó otra respuesta por fuera de ShipFlow");
  await db.query(
    `UPDATE atc_consultas SET estado = 'respondida', respuesta = $2, respondida_en = $3, origen_respuesta = 'fuera',
       tomada_por_id = NULL, tomada_por = '', tomada_hasta = NULL, actualizado_en = NOW() WHERE id = $1`,
    [id, texto, p.respuesta?.creadaEn ?? new Date().toISOString()],
  );
  await auditar(db, id, "respondida_fuera", SISTEMA);
  return { id, nueva: false };
}

// Un comprador puede haber escrito su mail, teléfono o DNI. En lo ya respondido no hacen falta.
export const OCULTO = "[dato oculto]";
export const ocultarContacto = (texto: string) =>
  texto.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, OCULTO).replace(/\+?(?:\d[\s.-]?){6,}\d/g, OCULTO);

// Preguntas viejas, de a muchas. Las pendientes no entran por acá (las trae la sincronización) y las
// que ya están no se tocan. Devuelve cuántas eran nuevas.
export async function guardarHistorial(db: Queryable, cuentaId: number, preguntas: Pregunta[]): Promise<number> {
  const viejas = preguntas.filter(p => p.estado !== "sin_responder").map(p => ({
    externo_id: p.externoId, publicacion_ext: p.publicacionId, texto: ocultarContacto(p.texto), estado: p.estado, recibida_en: p.creadaEn,
    respuesta: p.respuesta?.texto ?? "", respondida_en: p.respuesta?.creadaEn ?? null, origen: p.estado === "respondida" ? "fuera" : "",
  }));
  if (!viejas.length) return 0;
  const { rows } = await db.query(
    `WITH nuevas AS (
       INSERT INTO atc_consultas (cuenta_id, externo_id, publicacion_ext, texto, estado, recibida_en, respuesta, respondida_en, origen_respuesta)
       SELECT $1, x.externo_id, x.publicacion_ext, x.texto, x.estado, x.recibida_en, x.respuesta, x.respondida_en, x.origen
       FROM jsonb_to_recordset($2::jsonb) AS x(externo_id TEXT, publicacion_ext TEXT, texto TEXT, estado TEXT, recibida_en TIMESTAMPTZ,
                                               respuesta TEXT, respondida_en TIMESTAMPTZ, origen TEXT)
       ON CONFLICT (cuenta_id, externo_id) DO NOTHING RETURNING id)
     INSERT INTO atc_auditoria (consulta_id, accion, actor) SELECT id, 'importada', $3 FROM nuevas RETURNING id`,
    [cuentaId, JSON.stringify(viejas), SISTEMA]);
  return rows.length;
}

export async function marcarEliminada(db: Queryable, cuentaId: number, externoId: string): Promise<void> {
  const { rows } = await db.query(
    `UPDATE atc_consultas SET estado = 'eliminada', actualizado_en = NOW()
     WHERE cuenta_id = $1 AND externo_id = $2 AND estado NOT IN ('eliminada','respondida') RETURNING id`, [cuentaId, externoId]);
  if (rows[0]) await auditar(db, Number(rows[0].id), "eliminada", SISTEMA);
}

export async function guardarPublicacion(db: Queryable, cuentaId: number, p: Publicacion): Promise<void> {
  await db.query(
    `INSERT INTO atc_publicaciones (cuenta_id, externo_id, titulo, descripcion, imagen_url, permalink, activa, disponible, sku, atributos, variantes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)
     ON CONFLICT (cuenta_id, externo_id) DO UPDATE SET titulo = EXCLUDED.titulo, descripcion = EXCLUDED.descripcion,
       imagen_url = EXCLUDED.imagen_url, permalink = EXCLUDED.permalink, activa = EXCLUDED.activa, disponible = EXCLUDED.disponible,
       sku = EXCLUDED.sku, atributos = EXCLUDED.atributos, variantes = EXCLUDED.variantes, sincronizada_en = NOW()`,
    [cuentaId, p.id, p.titulo, p.descripcion, p.imagenUrl, p.permalink, p.activa, p.disponible, p.sku, JSON.stringify(p.atributos), JSON.stringify(p.variantes)],
  );
}

// ─── Quién la está atendiendo ────────────────────────────────────────────────

const existe = async (db: Queryable, id: number) => {
  const r = (await db.query(`SELECT * FROM atc_consultas WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!r) throw new Conflicto("La pregunta no existe.");
  return r;
};
const deOtro = (r: Record<string, unknown>, u: Usuario, ahora: Date) =>
  r.tomada_por_id !== null && r.tomada_por_id !== u.id && new Date(r.tomada_hasta as string) > ahora;

// Devuelve el nombre de quien la tiene si es otra persona; null si quedó a nombre del usuario.
export async function tomarConsulta(db: Queryable, id: number, u: Usuario, { quitar = false, ahora = new Date() } = {}): Promise<string | null> {
  const r = await existe(db, id);
  if (r.estado !== "pendiente") return null;
  const ajena = deOtro(r, u, ahora);
  if (ajena && !quitar) return r.tomada_por as string;
  await db.query(`UPDATE atc_consultas SET tomada_por_id = $2, tomada_por = $3, tomada_hasta = $4 WHERE id = $1`,
    [id, u.id, u.nombre, new Date(ahora.getTime() + BLOQUEO_MS).toISOString()]);
  if (ajena) await auditar(db, id, "tomada_a_otro", u.nombre, `La tenía ${r.tomada_por}`);
  return null;
}

export async function soltarConsulta(db: Queryable, id: number, u: Usuario): Promise<void> {
  await db.query(`UPDATE atc_consultas SET tomada_por_id = NULL, tomada_por = '', tomada_hasta = NULL WHERE id = $1 AND tomada_por_id = $2`, [id, u.id]);
}

// ─── Responder ───────────────────────────────────────────────────────────────

async function marcarEnviada(db: Queryable, envioId: number, fecha = new Date().toISOString()): Promise<void> {
  const e = (await db.query(
    `UPDATE atc_envios SET estado = 'enviada', error = '', actualizado_en = NOW() WHERE id = $1 AND estado IN ('enviando','incierta')
     RETURNING consulta_id, texto, usuario`, [envioId])).rows[0];
  if (!e) return; // ya la había cerrado la sincronización
  await db.query(
    `UPDATE atc_consultas SET estado = 'respondida', respuesta = $2, respondida_en = $3, respondida_por = $4, origen_respuesta = 'shipflow',
       tomada_por_id = NULL, tomada_por = '', tomada_hasta = NULL, actualizado_en = NOW() WHERE id = $1`,
    [e.consulta_id, e.texto, fecha, e.usuario]);
  await auditar(db, Number(e.consulta_id), "respondida", e.usuario as string);
}

async function marcarFallida(db: Queryable, envioId: number, error: string): Promise<void> {
  const e = (await db.query(
    `UPDATE atc_envios SET estado = 'fallida', error = $2, actualizado_en = NOW() WHERE id = $1 AND estado IN ('enviando','incierta')
     RETURNING consulta_id, usuario`, [envioId, error.slice(0, 500)])).rows[0];
  if (e) await auditar(db, Number(e.consulta_id), "envio_fallido", e.usuario as string, error.slice(0, 500));
}

type Permiso = (db: Queryable) => Promise<void>;

async function iniciarEnvio(db: Queryable, id: number, texto: string, u: Usuario, ahora: Date, permiso?: Permiso): Promise<{ envioId: number; externoId: string; cuentaId: number }> {
  const r = await existe(db, id);
  if (r.estado !== "pendiente") throw new Conflicto("Esta pregunta ya no está pendiente: no se publicó nada.");
  if (deOtro(r, u, ahora)) throw new Conflicto(`La está respondiendo ${r.tomada_por}.`);
  // Con la fila de la pregunta bloqueada no hay carrera; el índice único es la segunda barrera.
  const previo = (await db.query(`SELECT 1 FROM atc_envios WHERE consulta_id = $1 AND estado <> 'fallida'`, [id])).rows[0];
  if (previo) throw new Conflicto("Ya hay una respuesta en camino para esta pregunta. Esperá a que se compruebe.");
  await permiso?.(db);
  const e = (await db.query(`INSERT INTO atc_envios (consulta_id, texto, usuario_id, usuario) VALUES ($1,$2,$3,$4) RETURNING id`, [id, texto, u.id, u.nombre])).rows[0];
  return { envioId: Number(e.id), externoId: r.externo_id as string, cuentaId: Number(r.cuenta_id) };
}

const mensaje = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type ResultadoEnvio = "enviada" | "incierta";

// Publica una respuesta una sola vez. Lanza Conflicto si se sabe que no salió nada.
// `permiso` es una última comprobación con la pregunta ya bloqueada: si lanza, no sale nada.
export async function responderConsulta(
  tx: Transaccion, canal: Canal, id: number, textoCrudo: string, u: Usuario, ahora = new Date(), permiso?: Permiso,
): Promise<ResultadoEnvio> {
  const texto = textoCrudo.trim();
  if (!texto) throw new Conflicto("Escribí una respuesta.");
  if (texto.length > MAX_RESPUESTA) throw new Conflicto(`La respuesta tiene ${texto.length} caracteres y el máximo es ${MAX_RESPUESTA}.`);
  const envio = await tx(db => iniciarEnvio(db, id, texto, u, ahora, permiso));

  // 1) ¿Sigue sin responder? Alguien pudo contestar desde la app de Mercado Libre.
  let previa: Pregunta | null;
  try {
    previa = await canal.leerPregunta(envio.externoId);
  } catch (e) {
    await tx(db => marcarFallida(db, envio.envioId, mensaje(e)));
    throw new Conflicto(`No se pudo comprobar la pregunta y no se publicó nada. ${mensaje(e)}`);
  }
  if (previa?.estado !== "sin_responder") {
    await tx(async db => {
      await marcarFallida(db, envio.envioId, "La pregunta ya no estaba pendiente");
      if (previa) await guardarPregunta(db, envio.cuentaId, previa); else await marcarEliminada(db, envio.cuentaId, envio.externoId);
    });
    throw new Conflicto(previa?.estado === "respondida"
      ? "Alguien ya la respondió por fuera de ShipFlow: no se publicó nada."
      : "La pregunta ya no se puede responder: no se publicó nada.");
  }

  // 2) Publicar. Si falla sin certeza, queda dudosa y se comprueba antes de permitir otro intento.
  try {
    await canal.responder(envio.externoId, texto);
  } catch (e) {
    if (e instanceof SinPublicar) {
      await tx(db => marcarFallida(db, envio.envioId, mensaje(e)));
      throw new Conflicto(mensaje(e));
    }
    await tx(async db => {
      await db.query(`UPDATE atc_envios SET estado = 'incierta', error = $2, actualizado_en = NOW() WHERE id = $1 AND estado = 'enviando'`, [envio.envioId, mensaje(e).slice(0, 500)]);
      await auditar(db, id, "envio_incierto", u.nombre, mensaje(e).slice(0, 500));
    });
    return (await comprobarEnvio(tx, canal, id, ahora)) === "enviada" ? "enviada" : "incierta";
  }
  try {
    await tx(db => marcarEnviada(db, envio.envioId));
    return "enviada";
  } catch (e) {
    // Ya salió: que falle el guardado no es un error de envío. Queda en curso y la comprobación lo cierra.
    console.error(`[atencion] la respuesta a la consulta ${id} se publicó pero no se pudo registrar:`, mensaje(e));
    return "incierta";
  }
}

// Averigua qué pasó con un envío dudoso (o que quedó a medias porque el servidor se reinició).
export async function comprobarEnvio(tx: Transaccion, canal: Canal, id: number, ahora = new Date()): Promise<ResultadoEnvio | "fallida" | "nada"> {
  const viejo = new Date(ahora.getTime() - ESPERA_COMPROBACION_MS);
  const e = await tx(async db => (await db.query(
    `SELECT e.id, e.texto, e.creado_en, c.externo_id, c.cuenta_id FROM atc_envios e JOIN atc_consultas c ON c.id = e.consulta_id
     WHERE e.consulta_id = $1 AND (e.estado = 'incierta' OR (e.estado = 'enviando' AND e.creado_en < $2))`, [id, viejo.toISOString()])).rows[0]);
  if (!e) return "nada";
  let p: Pregunta | null;
  try { p = await canal.leerPregunta(e.externo_id as string); } catch { return "incierta"; }
  return tx(async db => {
    if (!p) {
      await marcarFallida(db, Number(e.id), "La pregunta ya no existe");
      await marcarEliminada(db, Number(e.cuenta_id), e.externo_id as string);
    } else if (p.estado !== "sin_responder") {
      await guardarPregunta(db, Number(e.cuenta_id), p);
      // Lo que guardarPregunta no haya cerrado (la pregunta ya figuraba respondida) se define acá.
      if (p.estado === "respondida" && igual(e.texto as string, p.respuesta?.texto ?? "")) await marcarEnviada(db, Number(e.id), p.respuesta?.creadaEn);
      else await marcarFallida(db, Number(e.id), p.estado === "respondida" ? "Se publicó otra respuesta por fuera de ShipFlow" : "La pregunta ya no se puede responder");
    } else if (new Date(e.creado_en as string) < viejo) {
      // Pasó un tiempo prudencial y sigue sin responder: no salió, se puede volver a intentar.
      await marcarFallida(db, Number(e.id), "No llegó a publicarse");
    }
    const estado = (await db.query(`SELECT estado FROM atc_envios WHERE id = $1`, [e.id])).rows[0].estado as string;
    return estado === "enviando" ? "incierta" : estado as ResultadoEnvio | "fallida";
  });
}

// ─── Lecturas para la pantalla ───────────────────────────────────────────────

export const FILTROS = ["pendientes", "respondidas", "otras"] as const;
export type Filtro = (typeof FILTROS)[number];
const DE_FILTRO: Record<Filtro, string> = {
  pendientes: "c.estado = 'pendiente'", respondidas: "c.estado = 'respondida'", otras: "c.estado IN ('cerrada','moderada','eliminada')",
};

export interface ConsultaLista {
  id: number; cuenta: string; estado: EstadoConsulta; texto: string; recibidaEn: string; respondidaEn: string | null; respondidaPor: string;
  origenRespuesta: string; tomadaPor: string | null; tomadaPorId: string | null; titulo: string; imagenUrl: string; envio: string | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export async function listarConsultas(
  db: Queryable, o: { canal: string; filtro: Filtro; buscar?: string; cuentaId?: number; dias?: number; pagina?: number; porPagina?: number },
): Promise<{ consultas: ConsultaLista[]; hayMas: boolean }> {
  const porPagina = o.porPagina ?? 30;
  const patron = o.buscar ? `%${o.buscar.replace(/[\\%_]/g, "\\$&")}%` : null;
  const { rows } = await db.query(
    `SELECT c.id, c.estado, c.texto, c.recibida_en, c.respondida_en, c.respondida_por, c.origen_respuesta,
            CASE WHEN c.tomada_hasta > NOW() THEN c.tomada_por END AS tomada_por, CASE WHEN c.tomada_hasta > NOW() THEN c.tomada_por_id END AS tomada_por_id,
            a.nombre AS cuenta, COALESCE(p.titulo, c.publicacion_ext) AS titulo, COALESCE(p.imagen_url, '') AS imagen_url,
            (SELECT e.estado FROM atc_envios e WHERE e.consulta_id = c.id ORDER BY e.id DESC LIMIT 1) AS envio
     FROM atc_consultas c JOIN atc_cuentas a ON a.id = c.cuenta_id
     LEFT JOIN atc_publicaciones p ON p.cuenta_id = c.cuenta_id AND p.externo_id = c.publicacion_ext
     WHERE a.canal = $1 AND ${DE_FILTRO[o.filtro]}
       AND ($2::text IS NULL OR c.texto ILIKE $2 OR p.titulo ILIKE $2 OR p.sku ILIKE $2 OR c.publicacion_ext ILIKE $2)
       AND ($3::int IS NULL OR c.cuenta_id = $3)
       AND ($4::int IS NULL OR c.recibida_en > NOW() - make_interval(days => $4::int))
     ORDER BY ${o.filtro === "pendientes" ? "c.recibida_en, c.id" : "c.recibida_en DESC, c.id DESC"}
     LIMIT $5 OFFSET $6`,
    [o.canal, patron, o.cuentaId ?? null, o.dias ?? null, porPagina + 1, (o.pagina ?? 0) * porPagina],
  );
  return {
    hayMas: rows.length > porPagina,
    consultas: rows.slice(0, porPagina).map(r => ({
      id: Number(r.id), cuenta: r.cuenta as string, estado: r.estado as EstadoConsulta, texto: r.texto as string,
      recibidaEn: iso(r.recibida_en)!, respondidaEn: iso(r.respondida_en), respondidaPor: r.respondida_por as string,
      origenRespuesta: r.origen_respuesta as string, tomadaPor: (r.tomada_por as string) ?? null, tomadaPorId: (r.tomada_por_id as string) ?? null,
      titulo: r.titulo as string, imagenUrl: r.imagen_url as string, envio: (r.envio as string) ?? null,
    })),
  };
}

export async function resumenPendientes(db: Queryable, canal: string): Promise<{ pendientes: number; ultimaId: number }> {
  const r = (await db.query(
    `SELECT COUNT(*)::int AS n, COALESCE(MAX(c.id), 0) AS ultima FROM atc_consultas c JOIN atc_cuentas a ON a.id = c.cuenta_id
     WHERE a.canal = $1 AND c.estado = 'pendiente'`, [canal])).rows[0];
  return { pendientes: Number(r.n), ultimaId: Number(r.ultima) };
}

export async function leerConsulta(db: Queryable, canal: string, id: number) {
  const r = (await db.query(
    `SELECT c.*, c.tomada_hasta > NOW() AS tomada, a.nombre AS cuenta,
            p.titulo, p.descripcion, p.imagen_url, p.permalink, p.activa, p.disponible, p.sku, p.atributos, p.variantes, p.sincronizada_en
     FROM atc_consultas c JOIN atc_cuentas a ON a.id = c.cuenta_id
     LEFT JOIN atc_publicaciones p ON p.cuenta_id = c.cuenta_id AND p.externo_id = c.publicacion_ext
     WHERE a.canal = $1 AND c.id = $2`, [canal, id])).rows[0];
  if (!r) return null;
  const envios = (await db.query(`SELECT id, texto, usuario, estado, error, creado_en FROM atc_envios WHERE consulta_id = $1 ORDER BY id DESC LIMIT 20`, [id])).rows;
  const historial = (await db.query(`SELECT accion, actor, detalle, fecha FROM atc_auditoria WHERE consulta_id = $1 ORDER BY id DESC LIMIT 50`, [id])).rows;
  return {
    id: Number(r.id), cuentaId: Number(r.cuenta_id), cuenta: r.cuenta as string, estado: r.estado as EstadoConsulta, texto: r.texto as string,
    recibidaEn: iso(r.recibida_en)!, respuesta: r.respuesta as string, respondidaEn: iso(r.respondida_en), respondidaPor: r.respondida_por as string,
    origenRespuesta: r.origen_respuesta as string,
    tomadaPor: r.tomada ? r.tomada_por as string : null, tomadaPorId: r.tomada ? r.tomada_por_id as string : null,
    publicacion: r.titulo === null ? null : {
      id: r.publicacion_ext as string, titulo: r.titulo as string, descripcion: r.descripcion as string, imagenUrl: r.imagen_url as string,
      permalink: r.permalink as string, activa: r.activa as boolean, disponible: Number(r.disponible), sku: r.sku as string,
      atributos: r.atributos as Publicacion["atributos"], variantes: r.variantes as Publicacion["variantes"], sincronizadaEn: iso(r.sincronizada_en)!,
    },
    envios: envios.map(e => ({ id: Number(e.id), texto: e.texto as string, usuario: e.usuario as string, estado: e.estado as string, error: e.error as string, creadoEn: iso(e.creado_en)! })),
    historial: historial.map(h => ({ accion: h.accion as string, actor: h.actor as string, detalle: h.detalle as string, fecha: iso(h.fecha)! })),
  };
}
export type ConsultaDetalle = NonNullable<Awaited<ReturnType<typeof leerConsulta>>>;
