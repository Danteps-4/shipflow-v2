// Lo que se puede responder: datos por producto y preguntas frecuentes, aprobados por un supervisor.
//
// Cada entrada tiene `contenido` (lo aprobado, lo único que se usa para responder) y `propuesta` (un cambio
// que espera aprobación). Proponer nunca toca lo aprobado. Hay una sola entrada por producto y tema, para que
// no puedan convivir dos versiones del mismo dato.
import type { Queryable } from "../inventario";
import { Conflicto, type Usuario } from "./consultas";

export const MAX_TEMA = 120;
export const MAX_CONTENIDO = 4000;
const MAX_NOTA = 1000;

export type Origen = "manual" | "historial" | "consulta";
// `codigos` son las partes del SKU a las que se aplica. Con varias sirve para una línea entera.
export interface Producto { id: number; nombre: string; codigos: string[] }
export interface Entrada {
  id: number; productoId: number | null; tema: string; contenido: string; propuesta: string | null; nota: string;
  siempreRevisar: boolean; version: number; revision: number; archivada: boolean; origen: Origen;
  propuestoPor: string; propuestoEn: string | null; aprobadoPor: string; aprobadoEn: string | null;
}
export interface EntradaNueva { productoId: number | null; tema: string; contenido: string; nota?: string; siempreRevisar?: boolean; origen?: Origen }
export interface Cambio { contenido: string; nota?: string; tema?: string; siempreRevisar?: boolean }

export async function migrarConocimiento(db: Queryable): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS atc_productos (
    id        SERIAL PRIMARY KEY,
    cuenta_id INTEGER NOT NULL REFERENCES atc_cuentas(id),
    nombre    TEXT NOT NULL,
    codigos   TEXT[] NOT NULL,
    UNIQUE (cuenta_id, nombre)
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_conocimiento (
    id              SERIAL PRIMARY KEY,
    cuenta_id       INTEGER NOT NULL REFERENCES atc_cuentas(id),
    producto_id     INTEGER REFERENCES atc_productos(id),
    tema            TEXT NOT NULL,
    contenido       TEXT NOT NULL DEFAULT '',
    propuesta       TEXT,
    nota            TEXT NOT NULL DEFAULT '',
    siempre_revisar BOOLEAN NOT NULL DEFAULT FALSE,
    version         INTEGER NOT NULL DEFAULT 0,
    revision        INTEGER NOT NULL DEFAULT 1,
    archivada       BOOLEAN NOT NULL DEFAULT FALSE,
    origen          TEXT NOT NULL CHECK (origen IN ('manual','historial','consulta')),
    propuesto_por   TEXT NOT NULL DEFAULT '',
    propuesto_en    TIMESTAMPTZ,
    aprobado_por    TEXT NOT NULL DEFAULT '',
    aprobado_en     TIMESTAMPTZ
  )`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS atc_conocimiento_unico
    ON atc_conocimiento (cuenta_id, COALESCE(producto_id, 0), LOWER(tema)) WHERE NOT archivada`);
  await db.query(`CREATE TABLE IF NOT EXISTS atc_conocimiento_historial (
    id               SERIAL PRIMARY KEY,
    conocimiento_id  INTEGER NOT NULL REFERENCES atc_conocimiento(id),
    accion           TEXT NOT NULL,
    actor            TEXT NOT NULL,
    texto            TEXT NOT NULL DEFAULT '',
    fecha            TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_conocimiento_historial_de ON atc_conocimiento_historial (conocimiento_id)`);
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const aEntrada = (r: Record<string, unknown>): Entrada => ({
  id: Number(r.id), productoId: r.producto_id === null ? null : Number(r.producto_id), tema: r.tema as string, contenido: r.contenido as string,
  propuesta: r.propuesta as string | null, nota: r.nota as string, siempreRevisar: r.siempre_revisar as boolean, version: Number(r.version),
  revision: Number(r.revision), archivada: r.archivada as boolean, origen: r.origen as Origen, propuestoPor: r.propuesto_por as string,
  propuestoEn: iso(r.propuesto_en), aprobadoPor: r.aprobado_por as string, aprobadoEn: iso(r.aprobado_en),
});

const anotar = (db: Queryable, id: number, accion: string, actor: string, texto = "") =>
  db.query(`INSERT INTO atc_conocimiento_historial (conocimiento_id, accion, actor, texto) VALUES ($1,$2,$3,$4)`, [id, accion, actor, texto]);

function limpiar(texto: string, max: number, que: string): string {
  const t = texto.trim();
  if (t.length > max) throw new Conflicto(`${que} tiene ${t.length} caracteres y el máximo es ${max}.`);
  return t;
}
function temaValido(tema: string): string {
  const t = limpiar(tema.replace(/\s+/g, " "), MAX_TEMA, "El tema");
  if (!t) throw new Conflicto("Escribí el tema.");
  return t;
}
// El índice único es quien decide; acá solo se traduce a algo que se entienda.
async function sinRepetir<T>(tema: string, hacer: () => Promise<T>): Promise<T> {
  try { return await hacer(); } catch (e) {
    if ((e as { code?: string })?.code === "23505") throw new Conflicto(`Ya hay una entrada sobre "${tema}" para ese producto. Editá esa, así no quedan dos versiones.`);
    throw e;
  }
}

export const partesSku = (sku: string) => sku.toUpperCase().split(/[\s,-]+/).filter(Boolean);

// Sin `id` lo crea; con `id` corrige el nombre o los códigos.
export async function guardarProducto(db: Queryable, cuentaId: number, p: { id?: number | null; nombre: string; codigos: string }): Promise<number> {
  const nombre = limpiar(p.nombre, 80, "El nombre"), codigos = [...new Set(partesSku(limpiar(p.codigos, 200, "La lista de códigos")))];
  if (!nombre || !codigos.length) throw new Conflicto("Completá el nombre y al menos un código.");
  try {
    const { rows } = p.id
      ? await db.query(`UPDATE atc_productos SET nombre = $3, codigos = $4::text[] WHERE id = $1 AND cuenta_id = $2 RETURNING id`, [p.id, cuentaId, nombre, codigos])
      : await db.query(`INSERT INTO atc_productos (cuenta_id, nombre, codigos) VALUES ($1,$2,$3::text[]) RETURNING id`, [cuentaId, nombre, codigos]);
    if (!rows[0]) throw new Conflicto("El producto no existe.");
    return Number(rows[0].id);
  } catch (e) {
    if ((e as { code?: string })?.code === "23505") throw new Conflicto(`Ya hay un producto llamado "${nombre}".`);
    throw e;
  }
}

// Una entrada sin texto es una pregunta abierta: queda anotada, pero no se puede aprobar.
export async function crearEntrada(db: Queryable, cuentaId: number, e: EntradaNueva, u: Usuario, { aprobar = false } = {}): Promise<number> {
  const tema = temaValido(e.tema), contenido = limpiar(e.contenido, MAX_CONTENIDO, "El texto");
  if (e.productoId !== null && !(await db.query(`SELECT 1 FROM atc_productos WHERE id = $1 AND cuenta_id = $2`, [e.productoId, cuentaId])).rows[0]) throw new Conflicto("El producto no existe.");
  const { rows } = await sinRepetir(tema, () => db.query(
    `INSERT INTO atc_conocimiento (cuenta_id, producto_id, tema, propuesta, nota, siempre_revisar, origen, propuesto_por, propuesto_en)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW()) RETURNING id, revision`,
    [cuentaId, e.productoId, tema, contenido, limpiar(e.nota ?? "", MAX_NOTA, "La nota"), !!e.siempreRevisar, e.origen ?? "manual", u.nombre]));
  const id = Number(rows[0].id);
  await anotar(db, id, "propuesta", u.nombre, contenido);
  if (aprobar) await aprobarEntrada(db, cuentaId, id, Number(rows[0].revision), u);
  return id;
}

// `revision` es la que la persona tenía en pantalla: si alguien la cambió en el medio, no se pisa ni se
// aprueba algo que no se leyó.
async function abrir(db: Queryable, cuentaId: number, id: number, revision: number): Promise<Entrada> {
  const r = (await db.query(`SELECT * FROM atc_conocimiento WHERE id = $1 AND cuenta_id = $2 FOR UPDATE`, [id, cuentaId])).rows[0];
  if (!r) throw new Conflicto("La entrada no existe.");
  if (Number(r.revision) !== revision) throw new Conflicto("Otra persona la cambió mientras la mirabas. Revisá la versión nueva.");
  return aEntrada(r);
}

// Cambiar el tema o si siempre la revisa una persona es inmediato, por eso es solo para supervisores.
export async function proponerCambio(db: Queryable, cuentaId: number, id: number, revision: number, c: Cambio, u: Usuario, { supervisa = false, aprobar = false } = {}): Promise<void> {
  const e = await abrir(db, cuentaId, id, revision);
  if (e.archivada) throw new Conflicto("La entrada está archivada. Restaurala para editarla.");
  const contenido = limpiar(c.contenido, MAX_CONTENIDO, "El texto");
  if (!contenido) throw new Conflicto("Escribí el texto.");
  const tema = supervisa && c.tema !== undefined ? temaValido(c.tema) : e.tema;
  const siempreRevisar = supervisa && c.siempreRevisar !== undefined ? c.siempreRevisar : e.siempreRevisar;
  const propuesta = contenido === e.contenido ? null : contenido;
  const nueva = Number((await sinRepetir(tema, () => db.query(
    `UPDATE atc_conocimiento SET tema = $2, siempre_revisar = $3, propuesta = $4, nota = $5, revision = revision + 1,
       propuesto_por = CASE WHEN $4::text IS NULL THEN propuesto_por ELSE $6 END, propuesto_en = CASE WHEN $4::text IS NULL THEN propuesto_en ELSE NOW() END
     WHERE id = $1 RETURNING revision`,
    [id, tema, siempreRevisar, propuesta, limpiar(c.nota ?? e.nota, MAX_NOTA, "La nota"), u.nombre]))).rows[0].revision);
  if (tema !== e.tema || siempreRevisar !== e.siempreRevisar) {
    await anotar(db, id, "ajustada", u.nombre, `${tema}${siempreRevisar ? " · siempre la revisa una persona" : ""}`);
  }
  if (propuesta === null) return;
  await anotar(db, id, "propuesta", u.nombre, contenido);
  if (aprobar && supervisa) await aprobarEntrada(db, cuentaId, id, nueva, u);
}

export async function aprobarEntrada(db: Queryable, cuentaId: number, id: number, revision: number, u: Usuario): Promise<void> {
  const e = await abrir(db, cuentaId, id, revision);
  if (e.archivada || e.propuesta === null) throw new Conflicto("No hay ningún cambio para aprobar.");
  if (!e.propuesta) throw new Conflicto("Falta completar el texto antes de aprobarla.");
  await db.query(
    `UPDATE atc_conocimiento SET contenido = propuesta, propuesta = NULL, nota = '', version = version + 1, revision = revision + 1, aprobado_por = $2, aprobado_en = NOW() WHERE id = $1`,
    [id, u.nombre]);
  await anotar(db, id, "aprobada", u.nombre, e.propuesta);
}

// Rechazar algo que nunca se aprobó lo archiva: no queda nada que usar.
export async function rechazarEntrada(db: Queryable, cuentaId: number, id: number, revision: number, u: Usuario): Promise<void> {
  const e = await abrir(db, cuentaId, id, revision);
  if (e.propuesta === null) throw new Conflicto("No hay ningún cambio para rechazar.");
  if (!e.contenido) { await archivarEntrada(db, cuentaId, id, revision, u, true); return; }
  await db.query(`UPDATE atc_conocimiento SET propuesta = NULL, revision = revision + 1 WHERE id = $1`, [id]);
  await anotar(db, id, "rechazada", u.nombre, e.propuesta);
}

export async function archivarEntrada(db: Queryable, cuentaId: number, id: number, revision: number, u: Usuario, archivar: boolean): Promise<void> {
  const e = await abrir(db, cuentaId, id, revision);
  if (e.archivada === archivar) return;
  await sinRepetir(e.tema, () => db.query(`UPDATE atc_conocimiento SET archivada = $2, revision = revision + 1 WHERE id = $1`, [id, archivar]));
  await anotar(db, id, archivar ? "archivada" : "restaurada", u.nombre);
}

export async function listarConocimiento(db: Queryable, cuentaId: number): Promise<{ productos: Producto[]; entradas: Entrada[] }> {
  const productos = (await db.query(`SELECT id, nombre, codigos FROM atc_productos WHERE cuenta_id = $1 ORDER BY id`, [cuentaId])).rows;
  const entradas = (await db.query(`SELECT * FROM atc_conocimiento WHERE cuenta_id = $1 ORDER BY LOWER(tema), id`, [cuentaId])).rows;
  return { productos: productos.map(p => ({ id: Number(p.id), nombre: p.nombre as string, codigos: p.codigos as string[] })), entradas: entradas.map(aEntrada) };
}

export async function historialEntrada(db: Queryable, cuentaId: number, id: number) {
  const { rows } = await db.query(
    `SELECT h.accion, h.actor, h.texto, h.fecha FROM atc_conocimiento_historial h JOIN atc_conocimiento k ON k.id = h.conocimiento_id
     WHERE k.id = $1 AND k.cuenta_id = $2 ORDER BY h.id DESC LIMIT 50`, [id, cuentaId]);
  return rows.map(h => ({ accion: h.accion as string, actor: h.actor as string, texto: h.texto as string, fecha: iso(h.fecha)! }));
}

export interface Dato { id: number; producto: string | null; tema: string; contenido: string; siempreRevisar: boolean; version: number }

// Lo aprobado que vale para una publicación: lo general más lo de cada producto que trae. El SKU de un
// combo junta los códigos con guiones (ABDOMEN-BRAZOS), así que alcanza con cargar cada producto una vez.
// Un cambio propuesto no aparece acá hasta que se aprueba.
export async function conocimientoPara(db: Queryable, cuentaId: number, sku: string): Promise<Dato[]> {
  const { rows } = await db.query(
    `SELECT k.id, p.nombre AS producto, k.tema, k.contenido, k.siempre_revisar, k.version
     FROM atc_conocimiento k LEFT JOIN atc_productos p ON p.id = k.producto_id
     WHERE k.cuenta_id = $1 AND NOT k.archivada AND k.contenido <> '' AND (k.producto_id IS NULL OR p.codigos && $2::text[])
     ORDER BY p.id NULLS LAST, LOWER(k.tema)`,
    [cuentaId, partesSku(sku)]);
  return rows.map(r => ({
    id: Number(r.id), producto: r.producto as string | null, tema: r.tema as string, contenido: r.contenido as string,
    siempreRevisar: r.siempre_revisar as boolean, version: Number(r.version),
  }));
}

export interface CargaInicial {
  productos: { nombre: string; codigos: string }[];
  entradas: { producto?: string; tema: string; contenido?: string; nota?: string; siempreRevisar?: boolean }[];
}

// Carga borradores: nada entra aprobado. Lo que ya existe no se toca, así que se puede repetir.
export async function cargarBorradores(db: Queryable, cuentaId: number, c: CargaInicial, u: Usuario): Promise<{ productos: number; entradas: number; yaEstaban: number }> {
  let productos = 0, entradas = 0, yaEstaban = 0;
  for (const p of c.productos) {
    if ((await db.query(`SELECT 1 FROM atc_productos WHERE cuenta_id = $1 AND nombre = $2`, [cuentaId, p.nombre])).rows[0]) continue;
    await guardarProducto(db, cuentaId, p);
    productos++;
  }
  const ids = new Map((await db.query(`SELECT id, nombre FROM atc_productos WHERE cuenta_id = $1`, [cuentaId])).rows.map(r => [r.nombre as string, Number(r.id)]));
  for (const e of c.entradas) {
    const productoId = e.producto ? ids.get(e.producto) : null;
    if (productoId === undefined) throw new Error(`Producto desconocido: ${e.producto}`);
    // Incluye las archivadas: si alguien ya la descartó, no vuelve a aparecer.
    const ya = (await db.query(`SELECT 1 FROM atc_conocimiento WHERE cuenta_id = $1 AND producto_id IS NOT DISTINCT FROM $2 AND LOWER(tema) = LOWER($3)`, [cuentaId, productoId, temaValido(e.tema)])).rows[0];
    if (ya) { yaEstaban++; continue; }
    await crearEntrada(db, cuentaId, { productoId, tema: e.tema, contenido: e.contenido ?? "", nota: e.nota, siempreRevisar: e.siempreRevisar, origen: "historial" }, u);
    entradas++;
  }
  return { productos, entradas, yaEstaban };
}
