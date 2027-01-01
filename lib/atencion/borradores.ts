// Borradores de respuesta escritos por la IA. Los publica una persona desde la bandeja, salvo que un
// supervisor haya puesto la cuenta en automático: ahí `responderSola` publica los que no tienen nada para mirar.
import type { Queryable } from "../inventario";
import type { Canal } from "./canales/tipos";
import { Conflicto, leerConsulta, responderConsulta, type ConsultaDetalle, type ResultadoEnvio, type Usuario } from "./consultas";
import { conocimientoPara, type Dato } from "./conocimiento";
import type { Transaccion } from "./eventos";
import { leerCatalogo } from "./ia/catalogo";
import { armarContexto, huellaDe, INSTRUCCIONES, VERSION_PROMPT } from "./ia/contexto";
import { revisar } from "./ia/controles";
import { ErrorIA, type ProveedorIA, type Uso } from "./ia/proveedor";

const CORTE = "INTERVAL '3 minutes'"; // más que lo que puede tardar un pedido con sus reintentos
const MAX_POR_CONSULTA = 8;
const INTENTOS_SOLOS = 3;
export const TOPE_USD = 20;
// Así figura en el historial lo que se publicó sin que nadie lo lea antes.
export const IA: Usuario = { id: "ia", nombre: "IA automática" };
export const MODOS = ["apagada", "borradores", "automatica"] as const;
export type Modo = (typeof MODOS)[number];

export async function migrarBorradores(db: Queryable): Promise<void> {
  // Interruptor por cuenta. Arranca apagado y lo maneja un supervisor.
  await db.query(`ALTER TABLE atc_cuentas ADD COLUMN IF NOT EXISTS ia_activa BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.query(`ALTER TABLE atc_cuentas ADD COLUMN IF NOT EXISTS ia_automatica BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_borradores (
    id             SERIAL PRIMARY KEY,
    consulta_id    INTEGER NOT NULL REFERENCES atc_consultas(id),
    estado         TEXT NOT NULL DEFAULT 'generando' CHECK (estado IN ('generando','listo','error')),
    texto          TEXT,
    categoria      TEXT NOT NULL DEFAULT '',
    motivos        JSONB NOT NULL DEFAULT '[]',
    falta          TEXT,
    fuentes        JSONB NOT NULL DEFAULT '[]',
    huella         TEXT NOT NULL,
    version_prompt INTEGER NOT NULL,
    modelo         TEXT NOT NULL DEFAULT '',
    tokens_entrada INTEGER NOT NULL DEFAULT 0,
    tokens_salida  INTEGER NOT NULL DEFAULT 0,
    costo          NUMERIC(10,6) NOT NULL DEFAULT 0,
    error          TEXT NOT NULL DEFAULT '',
    pedido_por     TEXT NOT NULL,
    creado_en      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    terminado_en   TIMESTAMPTZ
  )`);
  // Por qué no puede salir sin revisión. NULL = nunca se evaluó, y entonces tampoco sale.
  await db.query(`ALTER TABLE atc_borradores ADD COLUMN IF NOT EXISTS frenos JSONB`);
  // Dos personas o dos servidores no pagan dos veces el mismo borrador.
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS atc_borradores_en_curso ON atc_borradores (consulta_id) WHERE estado = 'generando'`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_borradores_consulta ON atc_borradores (consulta_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_borradores_fecha ON atc_borradores (creado_en)`);
}

// ─── Interruptor y gasto ─────────────────────────────────────────────────────

// El tope es por mes calendario de Argentina y suma todas las cuentas.
export async function gastoDelMes(db: Queryable): Promise<number> {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(costo), 0) AS total FROM atc_borradores
     WHERE creado_en >= date_trunc('month', NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires') AT TIME ZONE 'America/Argentina/Buenos_Aires'`);
  return Number(rows[0].total);
}

export const aModo = (r?: Record<string, unknown>): Modo => (r?.ia_activa !== true ? "apagada" : r.ia_automatica === true ? "automatica" : "borradores");
export async function leerModo(db: Queryable, cuentaId: number): Promise<Modo> {
  return aModo((await db.query(`SELECT ia_activa, ia_automatica FROM atc_cuentas WHERE id = $1 AND activa`, [cuentaId])).rows[0]);
}
export async function cambiarModo(db: Queryable, cuentaId: number, modo: Modo): Promise<void> {
  const { rows } = await db.query(`UPDATE atc_cuentas SET ia_activa = $2, ia_automatica = $3 WHERE id = $1 AND activa RETURNING id`, [cuentaId, modo !== "apagada", modo === "automatica"]);
  if (!rows[0]) throw new Conflicto("La cuenta no existe.");
}

// ─── Preparar ────────────────────────────────────────────────────────────────

const contextoDe = async (db: Queryable, c: ConsultaDetalle, datos: Dato[]) => armarContexto(c, datos, await leerCatalogo(db, c.cuentaId));

export async function generarBorrador(tx: Transaccion, ia: ProveedorIA, canal: string, consultaId: number, pedidoPor: string, topeUsd = TOPE_USD): Promise<number> {
  const { id, contexto, datos } = await tx(async db => {
    const c = await leerConsulta(db, canal, consultaId);
    if (c?.estado !== "pendiente") throw new Conflicto("Esta pregunta ya no está pendiente.");
    if ((await leerModo(db, c.cuentaId)) === "apagada") throw new Conflicto("Los borradores con IA están apagados.");
    if ((await gastoDelMes(db)) >= topeUsd) throw new Conflicto(`Se llegó al tope de gasto de IA de este mes (US$ ${topeUsd}).`);
    await db.query(`UPDATE atc_borradores SET estado = 'error', error = 'Se cortó antes de terminar.', terminado_en = NOW()
                    WHERE consulta_id = $1 AND estado = 'generando' AND creado_en < NOW() - ${CORTE}`, [consultaId]);
    const hechos = Number((await db.query(`SELECT COUNT(*) AS n FROM atc_borradores WHERE consulta_id = $1`, [consultaId])).rows[0].n);
    if (hechos >= MAX_POR_CONSULTA) throw new Conflicto("Ya se hicieron varios borradores para esta pregunta. Respondela a mano.");
    const datos = await conocimientoPara(db, c.cuentaId, c.publicacion?.sku ?? "");
    const contexto = await contextoDe(db, c, datos);
    const nuevo = (await db.query(
      `INSERT INTO atc_borradores (consulta_id, huella, version_prompt, pedido_por) VALUES ($1,$2,$3,$4)
       ON CONFLICT (consulta_id) WHERE estado = 'generando' DO NOTHING RETURNING id`, [consultaId, huellaDe(contexto), VERSION_PROMPT, pedidoPor])).rows[0];
    if (!nuevo) throw new Conflicto("Ya se está preparando un borrador para esta pregunta.");
    return { id: Number(nuevo.id), contexto, datos };
  });

  // El pedido a la IA va fuera de la transacción: puede tardar y no hay que retener nada mientras tanto.
  const cerrar = (uso: Uso | undefined, campos: { estado: "listo" | "error"; texto?: string | null; categoria?: string; motivos?: string[]; frenos?: string[]; falta?: string | null; fuentes?: number[]; error?: string }) =>
    tx(db => db.query(
      `UPDATE atc_borradores SET estado = $2, texto = $3, categoria = $4, motivos = $5::jsonb, falta = $6, fuentes = $7::jsonb, error = $8,
         modelo = $9, tokens_entrada = $10, tokens_salida = $11, costo = $12, frenos = $13::jsonb, terminado_en = NOW() WHERE id = $1`,
      [id, campos.estado, campos.texto ?? null, campos.categoria ?? "", JSON.stringify(campos.motivos ?? []), campos.falta ?? null, JSON.stringify(campos.fuentes ?? []),
        campos.error ?? "", uso?.modelo ?? "", uso?.tokensEntrada ?? 0, uso?.tokensSalida ?? 0, uso?.costo ?? 0, campos.frenos ? JSON.stringify(campos.frenos) : null]));
  try {
    const { salida, uso } = await ia.generar(INSTRUCCIONES, contexto);
    await cerrar(uso, { estado: "listo", categoria: salida.categoria, falta: salida.falta?.trim() || null, ...revisar(contexto, datos, salida) });
    return id;
  } catch (e) {
    const conocido = e instanceof ErrorIA;
    if (!conocido) console.error("[atencion] borrador:", e instanceof Error ? e.message : e);
    const mensaje = conocido ? e.message : "No se pudo preparar el borrador.";
    await cerrar(conocido ? e.uso : undefined, { estado: "error", error: mensaje });
    throw new Conflicto(mensaje);
  }
}

// ─── Responder sin que nadie lo lea antes ────────────────────────────────────

// El texto, solo si se puede publicar así ahora mismo: la cuenta está en automático, el borrador es el último,
// no tiene alertas ni frenos, los datos no cambiaron, nadie la está atendiendo y nunca se intentó responder.
async function textoParaPublicar(db: Queryable, canal: string, consultaId: number, borradorId: number): Promise<string | null> {
  const b = (await db.query(
    `SELECT b.texto, b.huella FROM atc_borradores b JOIN atc_consultas c ON c.id = b.consulta_id JOIN atc_cuentas a ON a.id = c.cuenta_id
     WHERE b.id = $1 AND c.id = $2 AND a.activa AND a.ia_activa AND a.ia_automatica AND c.estado = 'pendiente'
       AND b.estado = 'listo' AND b.texto IS NOT NULL AND b.motivos = '[]'::jsonb AND b.frenos = '[]'::jsonb
       AND (c.tomada_hasta IS NULL OR c.tomada_hasta <= NOW())
       AND NOT EXISTS (SELECT 1 FROM atc_borradores x WHERE x.consulta_id = c.id AND x.id > b.id)
       AND NOT EXISTS (SELECT 1 FROM atc_envios e WHERE e.consulta_id = c.id)`, [borradorId, consultaId])).rows[0];
  const c = b && await leerConsulta(db, canal, consultaId);
  if (!c) return null;
  const actual = huellaDe(await contextoDe(db, c, await conocimientoPara(db, c.cuentaId, c.publicacion?.sku ?? "")));
  return actual === b.huella ? b.texto as string : null;
}

// null = le toca a una persona. Se intenta una sola vez: si falla, queda en la bandeja.
export async function responderSola(tx: Transaccion, canal: Canal, nombreCanal: string, consultaId: number, borradorId: number): Promise<ResultadoEnvio | null> {
  const texto = await tx(db => textoParaPublicar(db, nombreCanal, consultaId, borradorId));
  if (texto === null) return null;
  // Se vuelve a mirar con la pregunta bloqueada, por si justo apagaron el automático o alguien empezó a responder.
  return responderConsulta(tx, canal, consultaId, texto, IA, new Date(), async db => {
    if ((await textoParaPublicar(db, nombreCanal, consultaId, borradorId)) !== texto) throw new Conflicto("Cambió algo mientras se preparaba: la responde una persona.");
  });
}

// Las pendientes que todavía no tienen borrador. Si uno falló se reintenta más tarde, pocas veces.
export async function consultasSinBorrador(db: Queryable, canal: string, limite: number): Promise<number[]> {
  const { rows } = await db.query(
    `SELECT c.id FROM atc_consultas c JOIN atc_cuentas a ON a.id = c.cuenta_id
     JOIN atc_publicaciones p ON p.cuenta_id = c.cuenta_id AND p.externo_id = c.publicacion_ext
     WHERE a.canal = $1 AND a.activa AND a.ia_activa AND c.estado = 'pendiente' AND c.recibida_en > NOW() - INTERVAL '7 days'
       AND NOT EXISTS (SELECT 1 FROM atc_borradores b WHERE b.consulta_id = c.id AND (b.estado = 'listo' OR b.creado_en > NOW() - INTERVAL '10 minutes'))
       AND (SELECT COUNT(*) FROM atc_borradores b WHERE b.consulta_id = c.id) < ${INTENTOS_SOLOS}
     ORDER BY c.recibida_en, c.id LIMIT $2`, [canal, limite]);
  return rows.map(r => Number(r.id));
}

// ─── Lecturas para la pantalla ───────────────────────────────────────────────

export interface Borrador {
  id: number; estado: "generando" | "listo" | "error"; texto: string | null; motivos: string[]; frenos: string[]; falta: string | null; fuentes: number[];
  error: string; creadoEn: string; viejo: boolean; // cambió algún dato desde que se escribió
}

export async function leerBorrador(db: Queryable, c: ConsultaDetalle, datos: Dato[]): Promise<Borrador | null> {
  const r = (await db.query(`SELECT *, creado_en < NOW() - ${CORTE} AS cortado FROM atc_borradores WHERE consulta_id = $1 ORDER BY id DESC LIMIT 1`, [c.id])).rows[0];
  if (!r) return null;
  const cortado = r.estado === "generando" && r.cortado === true;
  return {
    id: Number(r.id), estado: cortado ? "error" : r.estado as Borrador["estado"], texto: r.texto as string | null, motivos: r.motivos as string[],
    frenos: (r.frenos as string[] | null) ?? [], falta: r.falta as string | null, fuentes: r.fuentes as number[], error: cortado ? "Se cortó antes de terminar." : r.error as string,
    creadoEn: new Date(r.creado_en as string).toISOString(), viejo: r.huella !== huellaDe(await contextoDe(db, c, datos)),
  };
}

export type Semaforo = "listo" | "revisar" | "sin_respuesta";
// Para la lista: cómo quedó el último borrador terminado de cada pregunta.
export async function semaforos(db: Queryable, consultas: number[]): Promise<Record<number, Semaforo>> {
  if (!consultas.length) return {};
  const { rows } = await db.query(
    `SELECT DISTINCT ON (b.consulta_id) b.consulta_id, b.texto IS NULL AS vacio, jsonb_array_length(b.motivos) AS motivos
     FROM atc_borradores b JOIN atc_consultas c ON c.id = b.consulta_id JOIN atc_cuentas a ON a.id = c.cuenta_id
     WHERE b.consulta_id = ANY($1::int[]) AND b.estado = 'listo' AND c.estado = 'pendiente' AND a.ia_activa ORDER BY b.consulta_id, b.id DESC`, [consultas]);
  return Object.fromEntries(rows.map(r => [Number(r.consulta_id), r.vacio ? "sin_respuesta" : Number(r.motivos) ? "revisar" : "listo"]));
}
