import { Queryable, aplicar, registrarAuditoria } from "./inventario";

// Conciliación de SKUs: compara los SKUs que usan las publicaciones de las tiendas con los que
// conoce el stock (filas, combos y alias) y propone qué hacer con los que no encajan.

export type Fuente = "tn" | "ml";
export interface SkuObservado { sku: string; nombre: string; fuentes: Fuente[] }
export interface FilaStock { sku: string; cantidad: number }

export type Sugerencia =
  | { tipo: "producto" }
  | { tipo: "alias"; sku: string; motivo: string }
  | { tipo: "combo"; componentes: { sku: string; cantidad: number }[]; motivo: string };

export interface SkuSinResolver { sku: string; nombre: string; fuentes: Fuente[]; sugerencia: Sugerencia }
export interface SkuSinUso { sku: string; cantidad: number; sugerencia: Sugerencia | null }
export interface ResultadoConciliacion { sinResolver: SkuSinResolver[]; sinUso: SkuSinUso[]; resueltos: number }

const clave = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function distancia(a: string, b: string): number {
  const d: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let previo = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, previo + (a[i - 1] === b[j - 1] ? 0 : 1));
      previo = tmp;
    }
  }
  return d[b.length];
}

// Parte "ABDOMEN-BRAZOS-GLUTEOS" en SKUs conocidos ("ABDOMEN-BRAZOS" + "GLUTEOS"), prefiriendo los tramos más largos.
function segmentar(sku: string, conocidos: Set<string>): string[] | null {
  const t = sku.split("-");
  const mejor: (string[] | null)[] = Array(t.length + 1).fill(null);
  mejor[t.length] = [];
  for (let i = t.length - 1; i >= 0; i--) {
    for (let j = t.length; j > i; j--) {
      const tramo = t.slice(i, j).join("-");
      const resto = mejor[j];
      if (resto && conocidos.has(tramo) && tramo !== sku) { mejor[i] = [tramo, ...resto]; break; }
    }
  }
  return mejor[0] && mejor[0].length >= 2 ? mejor[0] : null;
}

function sugerir(sku: string, conocidos: Set<string>, usados: Set<string>): Sugerencia {
  const k = clave(sku);
  for (const c of conocidos) if (c !== sku && clave(c) === k) return { tipo: "alias", sku: c, motivo: "Es el mismo nombre escrito distinto" };

  const pack = /^(.+?)\s*[xX]\s*(\d+)$/.exec(sku);
  if (pack && conocidos.has(pack[1].trim().toUpperCase())) {
    return { tipo: "combo", componentes: [{ sku: pack[1].trim().toUpperCase(), cantidad: Number(pack[2]) }], motivo: `Parece un pack de ${pack[2]} unidades` };
  }

  const partes = segmentar(sku, conocidos);
  if (partes) return { tipo: "combo", componentes: partes.map(p => ({ sku: p, cantidad: 1 })), motivo: "El nombre es la suma de otros SKUs" };

  if (sku.length >= 6) {
    let mejor: { c: string; d: number } | null = null;
    for (const c of usados) {
      if (c === sku) continue;
      const d = distancia(clave(sku), clave(c));
      if (d <= 2 && (!mejor || d < mejor.d)) mejor = { c, d };
    }
    if (mejor) return { tipo: "alias", sku: mejor.c, motivo: "Parece un error de tipeo" };
  }
  return { tipo: "producto" };
}

export type DefinicionKits = Map<string, { sku: string; cantidad: number }[]>;

// El motor expande los combos un solo nivel: un combo tiene que listar productos FÍSICOS, nunca otro combo.
function aplanar(comp: { sku: string; cantidad: number }[], kitsDef: DefinicionKits, pendientes: Map<string, { sku: string; cantidad: number }[]>, profundidad = 0): { sku: string; cantidad: number }[] {
  const suma = new Map<string, number>();
  for (const c of comp) {
    const interno = profundidad < 6 ? (kitsDef.get(c.sku) ?? pendientes.get(c.sku)) : undefined;
    if (interno) for (const x of aplanar(interno, kitsDef, pendientes, profundidad + 1)) suma.set(x.sku, (suma.get(x.sku) ?? 0) + x.cantidad * c.cantidad);
    else suma.set(c.sku, (suma.get(c.sku) ?? 0) + c.cantidad);
  }
  return [...suma].map(([sku, cantidad]) => ({ sku, cantidad }));
}

export function analizar(obs: SkuObservado[], stock: FilaStock[], kits: Set<string>, alias: Map<string, string>, kitsDef: DefinicionKits = new Map()): ResultadoConciliacion {
  const enStock = new Set(stock.map(s => s.sku));
  const observados = new Set(obs.map(o => o.sku));
  const conocidos = new Set([...enStock, ...kits, ...observados]);
  // SKUs "buenos" contra los que se compara un posible error de tipeo: los que ya existen y se usan.
  const buenos = new Set([...observados].filter(s => enStock.has(s) || kits.has(s)));

  let resueltos = 0;
  const sinResolver: SkuSinResolver[] = [];
  for (const o of obs) {
    if (enStock.has(o.sku) || kits.has(o.sku) || alias.has(o.sku)) { resueltos++; continue; }
    sinResolver.push({ ...o, sugerencia: sugerir(o.sku, conocidos, buenos) });
  }

  // Un combo que contiene a otro combo (ya definido o también por definir) se propone con los productos físicos.
  const pendientes = new Map<string, { sku: string; cantidad: number }[]>();
  for (const f of sinResolver) if (f.sugerencia.tipo === "combo") pendientes.set(f.sku, f.sugerencia.componentes);
  for (const f of sinResolver) {
    if (f.sugerencia.tipo === "combo") f.sugerencia = { ...f.sugerencia, componentes: aplanar(f.sugerencia.componentes, kitsDef, pendientes) };
  }

  const usados = new Set([...observados, ...alias.keys()]);
  const sinUso: SkuSinUso[] = stock
    .filter(s => !usados.has(s.sku) && !kits.has(s.sku))
    .map(s => {
      const g = sugerir(s.sku, new Set([...buenos].filter(b => b !== s.sku)), buenos);
      return { sku: s.sku, cantidad: s.cantidad, sugerencia: g.tipo === "alias" ? g : null };
    });
  return { sinResolver: sinResolver.sort((a, b) => a.sku.localeCompare(b.sku)), sinUso: sinUso.sort((a, b) => a.sku.localeCompare(b.sku)), resueltos };
}

// ─── Lectura de las tiendas (solo lectura) ──────────────────────────────────

function juntar(mapa: Map<string, SkuObservado>, sku: string | null | undefined, nombre: string, fuente: Fuente) {
  const s = (sku ?? "").trim().toUpperCase();
  if (!s) return;
  const e = mapa.get(s) ?? { sku: s, nombre, fuentes: [] };
  if (!e.fuentes.includes(fuente)) e.fuentes.push(fuente);
  if (!e.nombre) e.nombre = nombre;
  mapa.set(s, e);
}

export async function skusDeTiendaNube(storeId: string, accessToken: string): Promise<SkuObservado[]> {
  const mapa = new Map<string, SkuObservado>();
  for (let pagina = 1; pagina <= 20; pagina++) {
    const r = await fetch(`https://api.tiendanube.com/v1/${storeId}/products?per_page=200&page=${pagina}&published=true`, {
      headers: { Authentication: `bearer ${accessToken}`, "User-Agent": "ShipFlow/1.0" }, cache: "no-store",
    });
    if (r.status === 404) break;
    if (!r.ok) throw new Error(`Tienda Nube respondió ${r.status} al leer los productos`);
    const lote = await r.json() as { name?: { es?: string }; variants?: { sku?: string | null }[] }[];
    for (const p of lote) for (const v of p.variants ?? []) juntar(mapa, v.sku, p.name?.es ?? "", "tn");
    if (lote.length < 200) break;
  }
  return [...mapa.values()];
}

export async function skusDeMercadoLibre(mlUserId: string, accessToken: string): Promise<SkuObservado[]> {
  const mapa = new Map<string, SkuObservado>();
  const h = { Authorization: `Bearer ${accessToken}` };
  const ids: string[] = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const r = await fetch(`https://api.mercadolibre.com/users/${mlUserId}/items/search?status=active&limit=100&offset=${offset}`, { headers: h, cache: "no-store" });
    if (!r.ok) throw new Error(`Mercado Libre respondió ${r.status} al listar publicaciones`);
    const j = await r.json() as { results: string[]; paging: { total: number } };
    ids.push(...j.results);
    if (offset + 100 >= j.paging.total) break;
  }
  type Atr = { id?: string; value_name?: string | null };
  type Cuerpo = { title?: string; seller_custom_field?: string | null; attributes?: Atr[]; variations?: { seller_custom_field?: string | null; attributes?: Atr[] }[] };
  const sku = (x: { seller_custom_field?: string | null; attributes?: Atr[] }) => x.seller_custom_field || x.attributes?.find(a => a.id === "SELLER_SKU")?.value_name;
  const campos = "id,title,seller_custom_field,attributes,variations";
  const cargar = (x: { code: number; body: Cuerpo }) => {
    if (x.code !== 200) return;
    const b = x.body;
    if (b.variations?.length) for (const v of b.variations) juntar(mapa, sku(v) ?? sku(b), b.title ?? "", "ml");
    else juntar(mapa, sku(b), b.title ?? "", "ml");
  };
  for (let i = 0; i < ids.length; i += 20) {
    const lote = ids.slice(i, i + 20);
    const r = await fetch(`https://api.mercadolibre.com/items?ids=${lote.join(",")}&attributes=${campos}`, { headers: h, cache: "no-store" });
    if (r.ok) { (await r.json() as { code: number; body: Cuerpo }[]).forEach(cargar); continue; }
    // Si el lote entero falla (una publicación sin acceso lo rechaza), se piden de a una y se salta la que falle.
    for (const id of lote) {
      const u = await fetch(`https://api.mercadolibre.com/items/${id}?attributes=${campos}`, { headers: h, cache: "no-store" });
      if (u.ok) cargar({ code: 200, body: await u.json() as Cuerpo });
      else console.error(`[conciliación] publicación ${id} no accesible (${u.status})`);
    }
  }
  return [...mapa.values()];
}

export function unirObservados(...listas: SkuObservado[][]): SkuObservado[] {
  const mapa = new Map<string, SkuObservado>();
  for (const l of listas) for (const o of l) for (const f of o.fuentes) juntar(mapa, o.sku, o.nombre, f);
  return [...mapa.values()];
}

// ─── Acciones (dentro de una transacción) ────────────────────────────────────

export async function cargarEstadoSkus(db: Queryable, storeId: string) {
  const stock = (await db.query(`SELECT sku, cantidad FROM stock WHERE store_id = $1`, [storeId])).rows
    .map(r => ({ sku: r.sku as string, cantidad: Number(r.cantidad) }));
  const kits = new Set((await db.query(`SELECT DISTINCT kit_sku FROM kits WHERE store_id = $1`, [storeId])).rows.map(r => r.kit_sku as string));
  const alias = new Map((await db.query(`SELECT alias, sku FROM sku_alias WHERE store_id = $1`, [storeId])).rows.map(r => [r.alias as string, r.sku as string]));
  const filas = (await db.query(`SELECT kit_sku, component_sku, cantidad FROM kits WHERE store_id = $1`, [storeId])).rows;
  const kitsDef: DefinicionKits = new Map();
  for (const k of filas) kitsDef.set(k.kit_sku as string, [...(kitsDef.get(k.kit_sku as string) ?? []), { sku: k.component_sku as string, cantidad: Number(k.cantidad) }]);
  return { stock, kits, alias, kitsDef };
}

export async function crearProducto(db: Queryable, p: { storeId: string; sku: string; nombre: string; usuario: string }) {
  const r = await db.query(`INSERT INTO stock (store_id, sku, nombre, cantidad) VALUES ($1,$2,$3,0) ON CONFLICT (store_id, sku) DO NOTHING RETURNING sku`, [p.storeId, p.sku, p.nombre || p.sku]);
  if (r.rows.length) await registrarAuditoria(db, { storeId: p.storeId, entidad: "sku", entidadId: p.sku, accion: "crear", usuario: p.usuario, despues: { nombre: p.nombre }, motivo: "Conciliación de SKUs" });
}

// Define `alias` como otro nombre de `sku`. Si el alias tenía unidades cargadas, se pasan al SKU principal
// (movimiento de ida y de vuelta en el libro), así no quedan en una fila que nadie usa.
export async function definirAlias(db: Queryable, p: { storeId: string; alias: string; sku: string; usuario: string }) {
  if (p.alias === p.sku) throw new Error("Un SKU no puede ser alias de sí mismo");
  const hay = await db.query(`SELECT 1 FROM stock WHERE store_id = $1 AND sku = $2 UNION ALL SELECT 1 FROM kits WHERE store_id = $1 AND kit_sku = $2`, [p.storeId, p.sku]);
  if (!hay.rows.length) throw new Error(`El SKU ${p.sku} no existe: creá el producto primero`);
  const esKit = (await db.query(`SELECT 1 FROM kits WHERE store_id = $1 AND kit_sku = $2 LIMIT 1`, [p.storeId, p.alias])).rows.length > 0;
  if (esKit) throw new Error(`${p.alias} es un combo: quitá primero su definición de combo`);

  const [primero, segundo] = [p.alias, p.sku].sort();
  await db.query(`SELECT 1 FROM stock WHERE store_id = $1 AND sku = ANY($2) ORDER BY sku FOR UPDATE`, [p.storeId, [primero, segundo]]);
  const fila = (await db.query(`SELECT cantidad FROM stock WHERE store_id = $1 AND sku = $2`, [p.storeId, p.alias])).rows[0];
  const unidades = fila ? Number(fila.cantidad) : 0;
  if (unidades !== 0) {
    const base = { storeId: p.storeId, evento: "fusion" as const, usuario: p.usuario, motivo: `Fusión de ${p.alias} en ${p.sku}`, referencia: `${p.alias}>${p.sku}` };
    await aplicar(db, { ...base, sku: p.alias, dApto: -unidades, eventId: `fusion:${p.alias}>${p.sku}:salida` });
    await aplicar(db, { ...base, sku: p.sku, dApto: unidades, eventId: `fusion:${p.alias}>${p.sku}:entrada` });
  }
  await db.query(`INSERT INTO sku_alias (store_id, alias, sku, creado_por) VALUES ($1,$2,$3,$4)
                  ON CONFLICT (store_id, alias) DO UPDATE SET sku = EXCLUDED.sku, creado_por = EXCLUDED.creado_por`, [p.storeId, p.alias, p.sku, p.usuario]);
  await registrarAuditoria(db, { storeId: p.storeId, entidad: "sku", entidadId: p.alias, accion: "alias", usuario: p.usuario, despues: { sku: p.sku, unidadesMovidas: unidades }, motivo: "Conciliación de SKUs" });
}

// Define `sku` como combo de sus componentes (crea los componentes que falten). Un combo no tiene fila propia de stock.
export async function definirCombo(db: Queryable, p: { storeId: string; sku: string; componentes: { sku: string; cantidad: number }[]; usuario: string }) {
  if (p.componentes.length === 0) throw new Error("Un combo necesita al menos un componente");
  for (const c of p.componentes) {
    if (!Number.isInteger(c.cantidad) || c.cantidad <= 0) throw new Error(`La cantidad de ${c.sku} tiene que ser un entero mayor a 0`);
    if (c.sku === p.sku) throw new Error("Un combo no puede contenerse a sí mismo");
  }
  // Si un componente es a su vez un combo, se guardan sus productos físicos (el motor expande un solo nivel).
  const existentes = (await db.query(`SELECT kit_sku, component_sku, cantidad FROM kits WHERE store_id = $1`, [p.storeId])).rows;
  const kitsDef: DefinicionKits = new Map();
  for (const k of existentes) kitsDef.set(k.kit_sku as string, [...(kitsDef.get(k.kit_sku as string) ?? []), { sku: k.component_sku as string, cantidad: Number(k.cantidad) }]);
  kitsDef.delete(p.sku);
  p = { ...p, componentes: aplanar(p.componentes, kitsDef, new Map()) };
  const fila = (await db.query(`SELECT cantidad FROM stock WHERE store_id = $1 AND sku = $2`, [p.storeId, p.sku])).rows[0];
  if (fila && Number(fila.cantidad) !== 0) throw new Error(`${p.sku} ya tiene ${fila.cantidad} unidades como producto propio: pasalas a sus componentes antes de volverlo combo`);
  await db.query(`DELETE FROM kits WHERE store_id = $1 AND kit_sku = $2`, [p.storeId, p.sku]);
  for (const c of p.componentes) {
    await db.query(`INSERT INTO stock (store_id, sku, nombre, cantidad) VALUES ($1,$2,$2,0) ON CONFLICT (store_id, sku) DO NOTHING`, [p.storeId, c.sku]);
    await db.query(`INSERT INTO kits (store_id, kit_sku, component_sku, cantidad) VALUES ($1,$2,$3,$4)`, [p.storeId, p.sku, c.sku, c.cantidad]);
  }
  await db.query(`DELETE FROM stock WHERE store_id = $1 AND sku = $2 AND cantidad = 0 AND reservado = 0 AND defectuoso = 0 AND en_revision = 0`, [p.storeId, p.sku]);
  await registrarAuditoria(db, { storeId: p.storeId, entidad: "sku", entidadId: p.sku, accion: "combo", usuario: p.usuario, despues: { componentes: p.componentes }, motivo: "Conciliación de SKUs" });
}
