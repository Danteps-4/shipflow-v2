// Qué trae cada publicación y qué más se vende, según el SKU con el que se despacha. Es más confiable que el
// título o la descripción, que a veces no coinciden con lo que se envía.
import type { Queryable } from "../../inventario";
import { partesSku } from "../conocimiento";

const VIGENCIA = "INTERVAL '12 hours'"; // pasado ese tiempo no se afirma si hay o no hay

// `hay`: null = no se sabe con certeza.
export interface Combo { trae: string[]; titulo: string; hay: boolean | null }
export interface FilaCatalogo { externoId: string; sku: string; titulo: string; hay: boolean | null }
export interface Catalogo { nombres: Record<string, string>; filas: FilaCatalogo[] }

export async function leerCatalogo(db: Queryable, cuentaId: number): Promise<Catalogo> {
  // Solo los productos de un código: los que juntan varios son líneas, no algo que venga en la caja.
  const productos = (await db.query(`SELECT codigos[1] AS codigo, nombre FROM atc_productos WHERE cuenta_id = $1 AND cardinality(codigos) = 1 ORDER BY id DESC`, [cuentaId])).rows;
  const filas = (await db.query(
    `SELECT externo_id, sku, titulo, CASE WHEN sincronizada_en > NOW() - ${VIGENCIA} THEN activa AND disponible > 0 END AS hay
     FROM atc_publicaciones WHERE cuenta_id = $1 AND sku <> '' ORDER BY externo_id`, [cuentaId])).rows;
  return {
    nombres: Object.fromEntries(productos.map(p => [p.codigo as string, p.nombre as string])),
    filas: filas.map(f => ({ externoId: f.externo_id as string, sku: f.sku as string, titulo: f.titulo as string, hay: f.hay as boolean | null })),
  };
}

// null si algún código no está cargado: es mejor no decir nada que decir la mitad.
export function traeSku(sku: string, nombres: Catalogo["nombres"]): string[] | null {
  const partes = [...new Set(partesSku(sku))].sort();
  return partes.length && partes.every(p => nombres[p]) ? partes.map(p => nombres[p]) : null;
}

// Los títulos se pueden citar en una respuesta: se prefieren los que no prometen nada.
const PROMETE = /adelgaz|quema|reduc|reafirm|realza/i;

// Una entrada por combinación, sin contar la publicación por la que preguntan.
export function otrosCombos(c: Catalogo, publicacionExt: string): Combo[] {
  const grupos = new Map<string, { trae: string[]; filas: FilaCatalogo[] }>();
  for (const f of c.filas) {
    const trae = f.externoId === publicacionExt ? null : traeSku(f.sku, c.nombres);
    if (!trae) continue;
    const g = grupos.get(trae.join()) ?? { trae, filas: [] };
    g.filas.push(f);
    grupos.set(trae.join(), g);
  }
  const puntaje = (f: FilaCatalogo) => (f.hay ? 0 : f.hay === null ? 2 : 4) + (PROMETE.test(f.titulo) ? 1 : 0);
  return [...grupos.values()].map(g => {
    const mejor = g.filas.reduce((a, b) => (puntaje(b) < puntaje(a) ? b : a));
    return { trae: g.trae, titulo: mejor.titulo, hay: mejor.hay };
  }).sort((a, b) => a.trae.length - b.trae.length || (a.trae.join() < b.trae.join() ? -1 : 1));
}
