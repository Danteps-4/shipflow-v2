import { aplicar, aplicarAlias, type Queryable } from "./inventario";
export { encontrarEnvios } from "./abastecimientoScan";

// Abastecimiento: pedidos a Jean (China) y envíos que juntan varios pedidos.
//   Pedido  = lo que se le pasa a Jean: productos, cantidades y precio.
//   Envío   = un viaje con tracking que puede juntar productos de VARIOS pedidos.
// Todo es por tienda (store_id). Las tablas son propias (abs_*).

// ─── Esquema ─────────────────────────────────────────────────────────────────

export async function migrarAbastecimiento(db: Queryable): Promise<void> {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS abs_pedidos (
       id          SERIAL PRIMARY KEY,
       store_id    TEXT NOT NULL,
       fecha       DATE NOT NULL,
       proveedor   TEXT NOT NULL DEFAULT 'Jean',
       nota        TEXT NOT NULL DEFAULT '',
       cancelado   BOOLEAN NOT NULL DEFAULT false,
       creado_por  TEXT NOT NULL DEFAULT '',
       created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS abs_pedidos_store ON abs_pedidos (store_id, fecha DESC)`,
    `CREATE TABLE IF NOT EXISTS abs_pedido_lineas (
       id         SERIAL PRIMARY KEY,
       pedido_id  INTEGER NOT NULL REFERENCES abs_pedidos(id) ON DELETE CASCADE,
       sku        TEXT NOT NULL,
       nombre     TEXT NOT NULL DEFAULT '',
       cantidad   INTEGER NOT NULL CHECK (cantidad > 0),
       precio_usd NUMERIC(12,4)
     )`,
    `CREATE INDEX IF NOT EXISTS abs_pedido_lineas_pedido ON abs_pedido_lineas (pedido_id)`,
    `CREATE TABLE IF NOT EXISTS abs_envios (
       id            SERIAL PRIMARY KEY,
       store_id      TEXT NOT NULL,
       tracking      TEXT,
       transportista TEXT NOT NULL DEFAULT 'DHL',
       estado        TEXT NOT NULL DEFAULT 'preparando' CHECK (estado IN ('preparando','en_transito','recibido')),
       fecha_salida  DATE,
       eta           DATE,
       fecha_llegada DATE,
       nota          TEXT NOT NULL DEFAULT '',
       creado_por    TEXT NOT NULL DEFAULT '',
       created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS abs_envios_store ON abs_envios (store_id, estado)`,
    `CREATE TABLE IF NOT EXISTS abs_envio_lineas (
       id               SERIAL PRIMARY KEY,
       envio_id         INTEGER NOT NULL REFERENCES abs_envios(id) ON DELETE CASCADE,
       pedido_linea_id  INTEGER NOT NULL REFERENCES abs_pedido_lineas(id),
       cantidad         INTEGER NOT NULL CHECK (cantidad > 0),
       recibida         INTEGER NOT NULL DEFAULT 0 CHECK (recibida >= 0),
       danada           INTEGER NOT NULL DEFAULT 0 CHECK (danada >= 0),
       UNIQUE (envio_id, pedido_linea_id)
     )`,
    // Historial de cada confirmación de recepción. operacion_id evita sumar dos veces un mismo envío del formulario.
    `CREATE TABLE IF NOT EXISTS abs_recepciones (
       id              SERIAL PRIMARY KEY,
       store_id        TEXT NOT NULL,
       envio_id        INTEGER NOT NULL REFERENCES abs_envios(id) ON DELETE CASCADE,
       envio_linea_id  INTEGER NOT NULL REFERENCES abs_envio_lineas(id) ON DELETE CASCADE,
       sku             TEXT NOT NULL,
       recibida        INTEGER NOT NULL DEFAULT 0,
       danada          INTEGER NOT NULL DEFAULT 0,
       suma_stock      BOOLEAN NOT NULL DEFAULT true,
       operacion_id    TEXT NOT NULL UNIQUE,
       usuario         TEXT NOT NULL DEFAULT '',
       created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS abs_recepciones_envio ON abs_recepciones (envio_id)`,
    // Costos: lo que Jean cobra (DAP) va en el pedido porque se conoce desde que se pide; el valor declarado y los
    // impuestos (ARS) son de la aduana y van en el envío.
    `ALTER TABLE abs_pedidos ADD COLUMN IF NOT EXISTS costo_usd NUMERIC(14,2)`,
    `ALTER TABLE abs_envios ADD COLUMN IF NOT EXISTS declarado_usd NUMERIC(14,2)`,
    `ALTER TABLE abs_envios ADD COLUMN IF NOT EXISTS impuestos_ars NUMERIC(16,2)`,
    // Una transferencia a Jean: monto_usd es lo que salió de la cuenta (incluye la comisión, que varía por transferencia).
    `CREATE TABLE IF NOT EXISTS abs_pagos (
       id           SERIAL PRIMARY KEY,
       store_id     TEXT NOT NULL,
       fecha        DATE NOT NULL,
       monto_usd    NUMERIC(14,2) NOT NULL CHECK (monto_usd > 0),
       comision_usd NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (comision_usd >= 0),
       tipo_cambio  NUMERIC(14,4),
       nota         TEXT NOT NULL DEFAULT '',
       creado_por   TEXT NOT NULL DEFAULT '',
       created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS abs_pagos_store ON abs_pagos (store_id, fecha DESC)`,
    // Cuánto de esa transferencia (sin comisión) se abona a cada pedido.
    `CREATE TABLE IF NOT EXISTS abs_pago_pedidos (
       id         SERIAL PRIMARY KEY,
       pago_id    INTEGER NOT NULL REFERENCES abs_pagos(id) ON DELETE CASCADE,
       pedido_id  INTEGER NOT NULL REFERENCES abs_pedidos(id) ON DELETE CASCADE,
       monto_usd  NUMERIC(14,2) NOT NULL CHECK (monto_usd > 0),
       UNIQUE (pago_id, pedido_id)
     )`,
  ];
  for (const sentencia of ddl) await db.query(sentencia);
}

// ─── Tipos ───────────────────────────────────────────────────────────────────

export type EstadoEnvio = "preparando" | "en_transito" | "recibido";
export const ESTADOS_ENVIO: EstadoEnvio[] = ["preparando", "en_transito", "recibido"];

export interface AsignacionInput { pedidoId: number; montoUsd: number }
export interface LineaPedidoInput { id?: number; sku: string; nombre?: string; cantidad: number; precioUsd?: number | null }
export interface LineaEnvioInput { pedidoLineaId: number; cantidad: number }

export interface LineaPedido {
  id: number; sku: string; nombre: string; cantidad: number; precioUsd: number | null;
  enviada: number; recibida: number; sinEnviar: number;
}
export type EstadoPedido = "cancelado" | "con_jean" | "envio_parcial" | "en_camino" | "recibido";
export interface Pedido {
  id: number; fecha: string; proveedor: string; nota: string; cancelado: boolean; creadoPor: string;
  lineas: LineaPedido[]; unidades: number; totalUsd: number; estado: EstadoPedido;
  costoUsd: number | null; pagadoUsd: number; saldoUsd: number | null; // saldo = null si todavía no se cargó el costo
}
export interface LineaEnvio {
  id: number; pedidoLineaId: number; pedidoId: number; sku: string; nombre: string;
  cantidad: number; recibida: number; danada: number;
}
export interface Envio {
  id: number; tracking: string | null; transportista: string; estado: EstadoEnvio;
  fechaSalida: string | null; eta: string | null; fechaLlegada: string | null; nota: string; creadoPor: string;
  lineas: LineaEnvio[]; unidades: number; diasAtraso: number;
  declaradoUsd: number | null; impuestosArs: number | null;
}
export interface Pago {
  id: number; fecha: string; montoUsd: number; comisionUsd: number; tipoCambio: number | null; nota: string; creadoPor: string;
  asignaciones: AsignacionInput[]; sinAsignarUsd: number; // lo abonado a Jean que todavía no se imputó a ningún pedido
  gastoArs: number | null; // monto_usd × tipo de cambio
}
export interface Deuda {
  costoUsd: number; pagadoUsd: number; saldoUsd: number; comisionesUsd: number; sinAsignarUsd: number; pagadoSinCostoUsd: number;
  pedidosSinCosto: number; gastoPagosArs: number; impuestosArs: number; gastoTotalArs: number;
}
export interface FilaProducto {
  sku: string; nombre: string; enCamino: number; conJean: number; proximaLlegada: string | null; atrasado: boolean;
}
export interface Recepcion {
  id: number; envioId: number; tracking: string | null; sku: string; recibida: number; danada: number;
  sumaStock: boolean; usuario: string; fecha: string;
}
export interface Abastecimiento {
  pedidos: Pedido[]; envios: Envio[]; porProducto: FilaProducto[]; recepciones: Recepcion[]; pagos: Pago[]; deuda: Deuda;
  totales: { enviosEnCamino: number; unidadesEnCamino: number; unidadesConJean: number; enviosAtrasados: number };
}

// ─── Lectura ─────────────────────────────────────────────────────────────────

const n = (v: unknown) => Number(v ?? 0);
const redondear = (x: number) => Math.round(x * 100) / 100; // evita 0.1 + 0.2 en las sumas de plata
const fecha = (v: unknown): string | null => (v ? String(v).slice(0, 10) : null);

export function diasEntre(desde: string, hasta: string): number {
  return Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86400000);
}

// Todo el estado de abastecimiento de la tienda, con los cálculos ya hechos.
export async function leerAbastecimiento(db: Queryable, storeId: string, hoy = new Date().toISOString().slice(0, 10)): Promise<Abastecimiento> {
  const peds = (await db.query(
    `SELECT id, fecha::text AS fecha, proveedor, nota, cancelado, creado_por, costo_usd FROM abs_pedidos WHERE store_id = $1 ORDER BY fecha DESC, id DESC`, [storeId])).rows;
  const lins = (await db.query(
    `SELECT l.id, l.pedido_id, l.sku, l.nombre, l.cantidad, l.precio_usd
       FROM abs_pedido_lineas l JOIN abs_pedidos p ON p.id = l.pedido_id WHERE p.store_id = $1 ORDER BY l.id`, [storeId])).rows;
  const envs = (await db.query(
    `SELECT id, tracking, transportista, estado, fecha_salida::text AS fecha_salida, eta::text AS eta, fecha_llegada::text AS fecha_llegada, nota, creado_por, declarado_usd, impuestos_ars
       FROM abs_envios WHERE store_id = $1 ORDER BY (estado = 'recibido'), COALESCE(eta, fecha_salida, created_at::date) , id DESC`, [storeId])).rows;
  const elins = (await db.query(
    `SELECT el.id, el.envio_id, el.pedido_linea_id, el.cantidad, el.recibida, el.danada, pl.pedido_id, pl.sku, pl.nombre, e.estado AS envio_estado
       FROM abs_envio_lineas el
       JOIN abs_envios e ON e.id = el.envio_id
       JOIN abs_pedido_lineas pl ON pl.id = el.pedido_linea_id
      WHERE e.store_id = $1 ORDER BY el.id`, [storeId])).rows;

  const recs = (await db.query(
    `SELECT r.id, r.envio_id, e.tracking, r.sku, r.recibida, r.danada, r.suma_stock, r.usuario, to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS fecha
       FROM abs_recepciones r JOIN abs_envios e ON e.id = r.envio_id
      WHERE r.store_id = $1 ORDER BY r.id DESC LIMIT 40`, [storeId])).rows;

  const pagosRows = (await db.query(
    `SELECT id, fecha::text AS fecha, monto_usd, comision_usd, tipo_cambio, nota, creado_por FROM abs_pagos WHERE store_id = $1 ORDER BY fecha DESC, id DESC`, [storeId])).rows;
  const asigRows = (await db.query(
    `SELECT pp.pago_id, pp.pedido_id, pp.monto_usd FROM abs_pago_pedidos pp JOIN abs_pagos g ON g.id = pp.pago_id WHERE g.store_id = $1 ORDER BY pp.id`, [storeId])).rows;
  const pagadoPorPedido = new Map<number, number>();
  for (const a of asigRows) pagadoPorPedido.set(n(a.pedido_id), redondear((pagadoPorPedido.get(n(a.pedido_id)) ?? 0) + n(a.monto_usd)));

  const enviadaPorLinea = new Map<number, number>();
  const recibidaPorLinea = new Map<number, number>();
  const abiertaPorLinea = new Set<number>(); // líneas con algún envío todavía sin cerrar
  for (const x of elins) {
    const id = n(x.pedido_linea_id);
    enviadaPorLinea.set(id, (enviadaPorLinea.get(id) ?? 0) + n(x.cantidad));
    recibidaPorLinea.set(id, (recibidaPorLinea.get(id) ?? 0) + n(x.recibida));
    if (x.envio_estado !== "recibido") abiertaPorLinea.add(id);
  }

  const pedidos: Pedido[] = peds.map(p => {
    const lineas: LineaPedido[] = lins.filter(l => n(l.pedido_id) === n(p.id)).map(l => {
      const enviada = enviadaPorLinea.get(n(l.id)) ?? 0;
      return {
        id: n(l.id), sku: l.sku as string, nombre: (l.nombre as string) || (l.sku as string), cantidad: n(l.cantidad),
        precioUsd: l.precio_usd === null ? null : n(l.precio_usd), enviada, recibida: recibidaPorLinea.get(n(l.id)) ?? 0,
        sinEnviar: Math.max(0, n(l.cantidad) - enviada),
      };
    });
    const unidades = lineas.reduce((t, l) => t + l.cantidad, 0);
    const enviadas = lineas.reduce((t, l) => t + l.enviada, 0);
    // Una línea está resuelta si llegó todo, o si ya se cerró todo lo enviado (aunque hayan faltado unidades).
    const todoRecibido = lineas.length > 0 && lineas.every(l =>
      l.recibida >= l.cantidad || (l.enviada > 0 && l.sinEnviar === 0 && !abiertaPorLinea.has(l.id)));
    const estado: EstadoPedido = p.cancelado ? "cancelado" : todoRecibido ? "recibido"
      : enviadas === 0 ? "con_jean" : lineas.some(l => l.sinEnviar > 0) ? "envio_parcial" : "en_camino";
    const costoUsd = p.costo_usd === null || p.costo_usd === undefined ? null : n(p.costo_usd);
    const pagadoUsd = pagadoPorPedido.get(n(p.id)) ?? 0;
    return {
      id: n(p.id), fecha: fecha(p.fecha)!, proveedor: p.proveedor as string, nota: p.nota as string, cancelado: !!p.cancelado,
      creadoPor: p.creado_por as string, lineas, unidades, estado,
      totalUsd: lineas.reduce((t, l) => t + l.cantidad * (l.precioUsd ?? 0), 0),
      costoUsd, pagadoUsd, saldoUsd: costoUsd === null ? null : redondear(costoUsd - pagadoUsd),
    };
  });

  const envios: Envio[] = envs.map(e => {
    const lineas: LineaEnvio[] = elins.filter(l => n(l.envio_id) === n(e.id)).map(l => ({
      id: n(l.id), pedidoLineaId: n(l.pedido_linea_id), pedidoId: n(l.pedido_id), sku: l.sku as string,
      nombre: (l.nombre as string) || (l.sku as string), cantidad: n(l.cantidad), recibida: n(l.recibida), danada: n(l.danada),
    }));
    const eta = fecha(e.eta);
    const abierto = e.estado !== "recibido";
    return {
      id: n(e.id), tracking: (e.tracking as string | null) ?? null, transportista: e.transportista as string, estado: e.estado as EstadoEnvio,
      fechaSalida: fecha(e.fecha_salida), eta, fechaLlegada: fecha(e.fecha_llegada), nota: e.nota as string, creadoPor: e.creado_por as string,
      lineas, unidades: lineas.reduce((t, l) => t + l.cantidad, 0),
      diasAtraso: abierto && eta && eta < hoy ? diasEntre(eta, hoy) : 0,
      declaradoUsd: e.declarado_usd === null || e.declarado_usd === undefined ? null : n(e.declarado_usd),
      impuestosArs: e.impuestos_ars === null || e.impuestos_ars === undefined ? null : n(e.impuestos_ars),
    };
  });

  // Por producto: lo que viene en camino (envíos abiertos) y lo que Jean todavía no despachó.
  const porSku = new Map<string, FilaProducto>();
  const fila = (sku: string, nombre: string) => {
    const f = porSku.get(sku) ?? { sku, nombre, enCamino: 0, conJean: 0, proximaLlegada: null, atrasado: false };
    porSku.set(sku, f);
    return f;
  };
  for (const e of envios.filter(x => x.estado !== "recibido")) {
    for (const l of e.lineas) {
      const f = fila(l.sku, l.nombre);
      f.enCamino += Math.max(0, l.cantidad - l.recibida - l.danada);
      if (e.eta && (!f.proximaLlegada || e.eta < f.proximaLlegada)) f.proximaLlegada = e.eta;
      if (e.diasAtraso > 0) f.atrasado = true;
    }
  }
  for (const p of pedidos.filter(x => !x.cancelado)) for (const l of p.lineas) if (l.sinEnviar > 0) fila(l.sku, l.nombre).conJean += l.sinEnviar;

  const pagos: Pago[] = pagosRows.map(g => {
    const asignaciones = asigRows.filter(a => n(a.pago_id) === n(g.id)).map(a => ({ pedidoId: n(a.pedido_id), montoUsd: n(a.monto_usd) }));
    const aplicado = redondear(n(g.monto_usd) - n(g.comision_usd));
    const tc = g.tipo_cambio === null || g.tipo_cambio === undefined ? null : n(g.tipo_cambio);
    return {
      id: n(g.id), fecha: fecha(g.fecha)!, montoUsd: n(g.monto_usd), comisionUsd: n(g.comision_usd), tipoCambio: tc, nota: g.nota as string,
      creadoPor: g.creado_por as string, asignaciones,
      sinAsignarUsd: redondear(aplicado - asignaciones.reduce((t, a) => t + a.montoUsd, 0)),
      gastoArs: tc === null ? null : redondear(n(g.monto_usd) * tc),
    };
  });
  const vigentes = pedidos.filter(p => !p.cancelado);
  const conCosto = vigentes.filter(p => p.costoUsd !== null);
  const impuestosArs = redondear(envios.reduce((t, e) => t + (e.impuestosArs ?? 0), 0));
  const gastoPagosArs = redondear(pagos.reduce((t, g) => t + (g.gastoArs ?? 0), 0));
  const deuda: Deuda = {
    costoUsd: redondear(conCosto.reduce((t, p) => t + p.costoUsd!, 0)),
    pagadoUsd: redondear(conCosto.reduce((t, p) => t + p.pagadoUsd, 0)),
    saldoUsd: redondear(conCosto.reduce((t, p) => t + p.saldoUsd!, 0)),
    comisionesUsd: redondear(pagos.reduce((t, g) => t + g.comisionUsd, 0)),
    sinAsignarUsd: redondear(pagos.reduce((t, g) => t + g.sinAsignarUsd, 0)),
    // Imputado a pedidos cancelados o a los que todavía no se les cargó el costo: no entra en el saldo, pero es plata ya pagada.
    pagadoSinCostoUsd: redondear(pedidos.filter(p => p.cancelado || p.costoUsd === null).reduce((t, p) => t + p.pagadoUsd, 0)),
    pedidosSinCosto: vigentes.length - conCosto.length,
    gastoPagosArs, impuestosArs, gastoTotalArs: redondear(gastoPagosArs + impuestosArs),
  };

  const abiertos = envios.filter(e => e.estado !== "recibido");
  return {
    pedidos, envios, pagos, deuda,
    porProducto: [...porSku.values()].sort((a, b) => a.sku.localeCompare(b.sku)),
    recepciones: recs.map(r => ({
      id: n(r.id), envioId: n(r.envio_id), tracking: (r.tracking as string | null) ?? null, sku: r.sku as string,
      recibida: n(r.recibida), danada: n(r.danada), sumaStock: !!r.suma_stock, usuario: r.usuario as string, fecha: String(r.fecha),
    })),
    totales: {
      enviosEnCamino: abiertos.length,
      unidadesEnCamino: abiertos.reduce((t, e) => t + e.lineas.reduce((s, l) => s + Math.max(0, l.cantidad - l.recibida - l.danada), 0), 0),
      unidadesConJean: [...porSku.values()].reduce((t, f) => t + f.conJean, 0),
      enviosAtrasados: abiertos.filter(e => e.diasAtraso > 0).length,
    },
  };
}

// ─── Escritura ───────────────────────────────────────────────────────────────

const limpiarSku = (s: string) => s.trim().toUpperCase();

function validarLineasPedido(lineas: LineaPedidoInput[]) {
  if (lineas.length === 0) throw new Error("El pedido necesita al menos un producto");
  const vistos = new Set<string>();
  for (const l of lineas) {
    if (!limpiarSku(l.sku)) throw new Error("Falta el SKU en una línea");
    if (!Number.isInteger(l.cantidad) || l.cantidad <= 0) throw new Error(`La cantidad de ${l.sku} tiene que ser un entero mayor a 0`);
    if (l.precioUsd != null && (!Number.isFinite(l.precioUsd) || l.precioUsd < 0)) throw new Error(`El precio de ${l.sku} no es válido`);
    if (vistos.has(limpiarSku(l.sku))) throw new Error(`${limpiarSku(l.sku)} está repetido en el pedido: sumá las cantidades en una sola línea`);
    vistos.add(limpiarSku(l.sku));
  }
}

function validarMonto(valor: number | null | undefined, que: string) {
  if (valor == null) return;
  if (!Number.isFinite(valor) || valor < 0) throw new Error(`${que} no es válido`);
}

function validarFecha(valor: string | null | undefined, que: string, obligatoria = false) {
  if (!valor) { if (obligatoria) throw new Error(`Falta ${que}`); return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor) || Number.isNaN(Date.parse(valor))) throw new Error(`${que} no es una fecha válida`);
}

export async function crearPedido(db: Queryable, p: {
  storeId: string; fecha: string; proveedor?: string; nota?: string; costoUsd?: number | null; lineas: LineaPedidoInput[]; usuario: string;
}): Promise<number> {
  validarFecha(p.fecha, "la fecha del pedido", true);
  validarLineasPedido(p.lineas);
  validarMonto(p.costoUsd, "El costo del pedido");
  const r = await db.query(
    `INSERT INTO abs_pedidos (store_id, fecha, proveedor, nota, costo_usd, creado_por) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [p.storeId, p.fecha, (p.proveedor ?? "").trim() || "Jean", p.nota ?? "", p.costoUsd ?? null, p.usuario]);
  const id = n(r.rows[0].id);
  for (const l of p.lineas) {
    await db.query(`INSERT INTO abs_pedido_lineas (pedido_id, sku, nombre, cantidad, precio_usd) VALUES ($1,$2,$3,$4,$5)`,
      [id, limpiarSku(l.sku), l.nombre ?? "", l.cantidad, l.precioUsd ?? null]);
  }
  return id;
}

async function pedidoDeTienda(db: Queryable, storeId: string, id: number) {
  const r = await db.query(`SELECT id FROM abs_pedidos WHERE id = $1 AND store_id = $2 FOR UPDATE`, [id, storeId]);
  if (!r.rows.length) throw new Error("El pedido no existe");
}

// Edita datos del pedido y sus líneas. Una línea con unidades ya asignadas a un envío no se puede borrar
// ni bajar por debajo de lo asignado; hay que corregir primero el envío.
export async function editarPedido(db: Queryable, p: {
  storeId: string; id: number; fecha?: string; proveedor?: string; nota?: string; cancelado?: boolean; costoUsd?: number | null; lineas?: LineaPedidoInput[];
}): Promise<void> {
  await pedidoDeTienda(db, p.storeId, p.id);
  if (p.fecha !== undefined) validarFecha(p.fecha, "la fecha del pedido", true);
  validarMonto(p.costoUsd, "El costo del pedido");
  if (p.costoUsd != null) {
    const pagado = n((await db.query(`SELECT COALESCE(SUM(monto_usd),0) AS t FROM abs_pago_pedidos WHERE pedido_id = $1`, [p.id])).rows[0].t);
    if (p.costoUsd + 0.005 < pagado) throw new Error(`Ya se pagaron USD ${pagado.toFixed(2)} de este pedido: el costo no puede ser menor`);
  }
  if (p.costoUsd !== undefined) await db.query(`UPDATE abs_pedidos SET costo_usd = $2 WHERE id = $1`, [p.id, p.costoUsd]);
  await db.query(
    `UPDATE abs_pedidos SET fecha = COALESCE($2, fecha), proveedor = COALESCE($3, proveedor), nota = COALESCE($4, nota), cancelado = COALESCE($5, cancelado) WHERE id = $1`,
    [p.id, p.fecha ?? null, p.proveedor?.trim() || null, p.nota ?? null, p.cancelado ?? null]);
  if (!p.lineas) return;

  validarLineasPedido(p.lineas);
  const actuales = (await db.query(
    `SELECT l.id, l.sku, COALESCE((SELECT SUM(el.cantidad) FROM abs_envio_lineas el WHERE el.pedido_linea_id = l.id),0)::int AS asignada
       FROM abs_pedido_lineas l WHERE l.pedido_id = $1`, [p.id])).rows;
  const conservadas = new Set<number>();
  for (const l of p.lineas) {
    const previa = l.id ? actuales.find(a => n(a.id) === l.id) : actuales.find(a => a.sku === limpiarSku(l.sku));
    if (previa) {
      conservadas.add(n(previa.id));
      if (l.cantidad < n(previa.asignada)) throw new Error(`${limpiarSku(l.sku)}: ya hay ${previa.asignada} unidades asignadas a envíos, no se puede bajar a ${l.cantidad}`);
      await db.query(`UPDATE abs_pedido_lineas SET sku = $2, nombre = $3, cantidad = $4, precio_usd = $5 WHERE id = $1`,
        [previa.id, limpiarSku(l.sku), l.nombre ?? "", l.cantidad, l.precioUsd ?? null]);
    } else {
      await db.query(`INSERT INTO abs_pedido_lineas (pedido_id, sku, nombre, cantidad, precio_usd) VALUES ($1,$2,$3,$4,$5)`,
        [p.id, limpiarSku(l.sku), l.nombre ?? "", l.cantidad, l.precioUsd ?? null]);
    }
  }
  for (const a of actuales.filter(x => !conservadas.has(n(x.id)))) {
    if (n(a.asignada) > 0) throw new Error(`${a.sku}: ya hay unidades asignadas a envíos, no se puede quitar del pedido`);
    await db.query(`DELETE FROM abs_pedido_lineas WHERE id = $1`, [a.id]);
  }
}

export async function borrarPedido(db: Queryable, storeId: string, id: number): Promise<void> {
  await pedidoDeTienda(db, storeId, id);
  const asignadas = await db.query(
    `SELECT 1 FROM abs_envio_lineas el JOIN abs_pedido_lineas l ON l.id = el.pedido_linea_id WHERE l.pedido_id = $1 LIMIT 1`, [id]);
  if (asignadas.rows.length) throw new Error("El pedido ya tiene unidades en algún envío: sacalas del envío o cancelá el pedido en lugar de borrarlo");
  await db.query(`DELETE FROM abs_pedidos WHERE id = $1`, [id]);
}

// Lo que todavía se puede asignar a un envío de cada línea de pedido (descontando lo asignado a OTROS envíos).
async function pendientesPorLinea(db: Queryable, storeId: string, ids: number[], excluirEnvio: number | null) {
  const r = await db.query(
    `SELECT l.id, l.sku, p.cancelado,
            l.cantidad - COALESCE((SELECT SUM(el.cantidad) FROM abs_envio_lineas el WHERE el.pedido_linea_id = l.id AND ($3::int IS NULL OR el.envio_id <> $3)),0)::int AS pendiente
       FROM abs_pedido_lineas l JOIN abs_pedidos p ON p.id = l.pedido_id
      WHERE p.store_id = $1 AND l.id = ANY($2)`, [storeId, ids, excluirEnvio]);
  return new Map(r.rows.map(x => [n(x.id), { sku: x.sku as string, pendiente: n(x.pendiente), cancelado: !!x.cancelado }]));
}

async function guardarLineasEnvio(db: Queryable, storeId: string, envioId: number, lineas: LineaEnvioInput[]) {
  if (lineas.length === 0) throw new Error("El envío necesita al menos un producto");
  const ids = lineas.map(l => l.pedidoLineaId);
  if (new Set(ids).size !== ids.length) throw new Error("Hay un producto repetido en el envío");
  const pend = await pendientesPorLinea(db, storeId, ids, envioId);
  for (const l of lineas) {
    const p = pend.get(l.pedidoLineaId);
    if (!p) throw new Error("Una línea del envío no pertenece a ningún pedido tuyo");
    if (p.cancelado) throw new Error(`${p.sku}: el pedido está cancelado`);
    if (!Number.isInteger(l.cantidad) || l.cantidad <= 0) throw new Error(`La cantidad de ${p.sku} tiene que ser un entero mayor a 0`);
    if (l.cantidad > p.pendiente) throw new Error(`${p.sku}: se pueden asignar como máximo ${p.pendiente} unidades (el resto ya está en otros envíos)`);
  }
  // Se conserva lo ya recibido de las líneas que siguen en el envío.
  const previas = new Map((await db.query(`SELECT pedido_linea_id, recibida, danada FROM abs_envio_lineas WHERE envio_id = $1`, [envioId])).rows
    .map(x => [n(x.pedido_linea_id), { recibida: n(x.recibida), danada: n(x.danada) }]));
  for (const [id, v] of previas) {
    if (!ids.includes(id) && (v.recibida > 0 || v.danada > 0)) throw new Error("No se puede quitar del envío un producto que ya se recibió");
  }
  for (const l of lineas) {
    const v = previas.get(l.pedidoLineaId);
    if (v && l.cantidad < v.recibida + v.danada) throw new Error(`${pend.get(l.pedidoLineaId)!.sku}: ya se recibieron ${v.recibida + v.danada} unidades, no se puede bajar a ${l.cantidad}`);
  }
  await db.query(`DELETE FROM abs_envio_lineas WHERE envio_id = $1`, [envioId]);
  for (const l of lineas) {
    const v = previas.get(l.pedidoLineaId);
    await db.query(`INSERT INTO abs_envio_lineas (envio_id, pedido_linea_id, cantidad, recibida, danada) VALUES ($1,$2,$3,$4,$5)`,
      [envioId, l.pedidoLineaId, l.cantidad, v?.recibida ?? 0, v?.danada ?? 0]);
  }
}

export async function crearEnvio(db: Queryable, p: {
  storeId: string; tracking?: string | null; transportista?: string; estado?: EstadoEnvio; fechaSalida?: string | null;
  eta?: string | null; nota?: string; lineas: LineaEnvioInput[]; usuario: string;
}): Promise<number> {
  validarFecha(p.fechaSalida, "la fecha de salida"); validarFecha(p.eta, "la fecha estimada de llegada");
  const estado = p.estado ?? "preparando";
  if (estado === "recibido") throw new Error("Un envío nuevo no puede nacer recibido: la recepción se registra aparte");
  if (p.tracking?.trim()) {
    const dup = await db.query(`SELECT 1 FROM abs_envios WHERE store_id = $1 AND upper(tracking) = upper($2)`, [p.storeId, p.tracking.trim()]);
    if (dup.rows.length) throw new Error(`Ya existe un envío con el tracking ${p.tracking.trim()}`);
  }
  const r = await db.query(
    `INSERT INTO abs_envios (store_id, tracking, transportista, estado, fecha_salida, eta, nota, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [p.storeId, p.tracking?.trim() || null, (p.transportista ?? "").trim() || "DHL", estado, p.fechaSalida || null, p.eta || null, p.nota ?? "", p.usuario]);
  const id = n(r.rows[0].id);
  await guardarLineasEnvio(db, p.storeId, id, p.lineas);
  return id;
}

export async function editarEnvio(db: Queryable, p: {
  storeId: string; id: number; tracking?: string | null; transportista?: string; estado?: EstadoEnvio;
  fechaSalida?: string | null; eta?: string | null; nota?: string; lineas?: LineaEnvioInput[];
}): Promise<void> {
  const e = (await db.query(`SELECT estado FROM abs_envios WHERE id = $1 AND store_id = $2 FOR UPDATE`, [p.id, p.storeId])).rows[0];
  if (!e) throw new Error("El envío no existe");
  validarFecha(p.fechaSalida, "la fecha de salida"); validarFecha(p.eta, "la fecha estimada de llegada");
  if (p.estado === "recibido") throw new Error("La recepción se registra aparte, no se marca desde acá");
  if (e.estado === "recibido") throw new Error("El envío ya se recibió y no se puede modificar");
  if (p.tracking?.trim()) {
    const dup = await db.query(`SELECT 1 FROM abs_envios WHERE store_id = $1 AND upper(tracking) = upper($2) AND id <> $3`, [p.storeId, p.tracking.trim(), p.id]);
    if (dup.rows.length) throw new Error(`Ya existe un envío con el tracking ${p.tracking.trim()}`);
  }
  await db.query(
    `UPDATE abs_envios SET tracking = CASE WHEN $2::boolean THEN $3 ELSE tracking END, transportista = COALESCE($4, transportista), estado = COALESCE($5, estado),
            fecha_salida = CASE WHEN $6::boolean THEN $7::date ELSE fecha_salida END, eta = CASE WHEN $8::boolean THEN $9::date ELSE eta END, nota = COALESCE($10, nota)
      WHERE id = $1`,
    [p.id, p.tracking !== undefined, p.tracking?.trim() || null, p.transportista?.trim() || null, p.estado ?? null,
     p.fechaSalida !== undefined, p.fechaSalida || null, p.eta !== undefined, p.eta || null, p.nota ?? null]);
  if (p.lineas) await guardarLineasEnvio(db, p.storeId, p.id, p.lineas);
}

export async function borrarEnvio(db: Queryable, storeId: string, id: number): Promise<void> {
  const e = (await db.query(`SELECT estado FROM abs_envios WHERE id = $1 AND store_id = $2 FOR UPDATE`, [id, storeId])).rows[0];
  if (!e) throw new Error("El envío no existe");
  const recibido = await db.query(`SELECT 1 FROM abs_envio_lineas WHERE envio_id = $1 AND (recibida > 0 OR danada > 0) LIMIT 1`, [id]);
  if (e.estado === "recibido" || recibido.rows.length) throw new Error("El envío ya tiene mercadería recibida y no se puede borrar");
  await db.query(`DELETE FROM abs_envios WHERE id = $1`, [id]);
}

// ─── Recepción ───────────────────────────────────────────────────────────────

const hoyAr = `(NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;

// Cierra el envío si ya no queda nada por recibir en ninguna de sus líneas.
async function cerrarSiCompleto(db: Queryable, envioId: number): Promise<boolean> {
  const falta = await db.query(`SELECT 1 FROM abs_envio_lineas WHERE envio_id = $1 AND recibida + danada < cantidad LIMIT 1`, [envioId]);
  if (falta.rows.length) return false;
  await db.query(`UPDATE abs_envios SET estado = 'recibido', fecha_llegada = ${hoyAr} WHERE id = $1`, [envioId]);
  return true;
}

// Confirma lo que llegó de UNA línea de un envío (un producto de un pedido) y lo suma al stock.
//   recibidas = unidades en buen estado → stock apto.  danadas = unidades rotas → stock defectuoso.
// operacionId identifica la confirmación: repetirla (doble click, reintento) no suma dos veces.
export async function recibirLinea(db: Queryable, p: {
  storeId: string; envioLineaId: number; recibidas: number; danadas: number; operacionId: string; usuario: string;
}): Promise<{ aplicado: boolean; envioCerrado: boolean }> {
  if (!Number.isInteger(p.recibidas) || p.recibidas < 0 || !Number.isInteger(p.danadas) || p.danadas < 0) throw new Error("Las unidades tienen que ser números enteros, 0 o más");
  if (p.recibidas + p.danadas === 0) throw new Error("Indicá cuántas unidades llegaron");
  if (!p.operacionId.trim()) throw new Error("Falta el identificador de la operación");

  const l = (await db.query(
    `SELECT el.id, el.envio_id, el.cantidad, el.recibida, el.danada, pl.sku, pl.nombre, pl.pedido_id, e.estado, e.tracking
       FROM abs_envio_lineas el
       JOIN abs_envios e ON e.id = el.envio_id
       JOIN abs_pedido_lineas pl ON pl.id = el.pedido_linea_id
      WHERE el.id = $1 AND e.store_id = $2
      FOR UPDATE OF el`, [p.envioLineaId, p.storeId])).rows[0];
  if (!l) throw new Error("Esa línea del envío no existe");
  const envioId = n(l.envio_id);

  const ya = await db.query(`SELECT 1 FROM abs_recepciones WHERE operacion_id = $1`, [p.operacionId]);
  if (ya.rows.length) return { aplicado: false, envioCerrado: l.estado === "recibido" };

  if (l.estado === "recibido") throw new Error("Este envío ya está cerrado");
  const yaContado = n(l.recibida) + n(l.danada);
  if (yaContado + p.recibidas + p.danadas > n(l.cantidad)) {
    const resto = n(l.cantidad) - yaContado;
    throw new Error(`${l.sku}: del envío faltan recibir ${resto} unidades y estás confirmando ${p.recibidas + p.danadas}. Si llegó de más, corregí primero la cantidad del envío`);
  }

  await db.query(`UPDATE abs_envio_lineas SET recibida = recibida + $2, danada = danada + $3 WHERE id = $1`, [p.envioLineaId, p.recibidas, p.danadas]);
  await db.query(
    `INSERT INTO abs_recepciones (store_id, envio_id, envio_linea_id, sku, recibida, danada, suma_stock, operacion_id, usuario)
     VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8)`,
    [p.storeId, envioId, p.envioLineaId, l.sku, p.recibidas, p.danadas, p.operacionId, p.usuario]);

  const [sku] = [l.sku as string];
  const canonico = (await aplicarAlias(db, p.storeId, [sku])).get(sku) ?? sku;
  const referencia = `Envío ${l.tracking ?? `#${envioId}`} · Pedido #${l.pedido_id}`;
  await aplicar(db, {
    storeId: p.storeId, sku: canonico, nombre: (l.nombre as string) || canonico, dApto: p.recibidas, dDefectuoso: p.danadas,
    evento: "recepcion", referencia, motivo: `Recepción ${referencia}${p.danadas ? ` (${p.danadas} dañadas)` : ""}`,
    usuario: p.usuario, eventId: `abs:rec:${p.operacionId}`,
  });

  return { aplicado: true, envioCerrado: await cerrarSiCompleto(db, envioId) };
}

// Da por terminado un envío aunque falten unidades (se perdieron o Jean no las mandó). No toca el stock.
export async function cerrarEnvioConFaltantes(db: Queryable, p: { storeId: string; id: number }): Promise<void> {
  const e = (await db.query(`SELECT estado FROM abs_envios WHERE id = $1 AND store_id = $2 FOR UPDATE`, [p.id, p.storeId])).rows[0];
  if (!e) throw new Error("El envío no existe");
  if (e.estado === "recibido") throw new Error("El envío ya está cerrado");
  const algo = await db.query(`SELECT 1 FROM abs_envio_lineas WHERE envio_id = $1 AND (recibida > 0 OR danada > 0) LIMIT 1`, [p.id]);
  if (!algo.rows.length) throw new Error("Todavía no registraste nada de este envío. Si no llegó, editalo o borralo");
  await db.query(`UPDATE abs_envios SET estado = 'recibido', fecha_llegada = ${hoyAr} WHERE id = $1`, [p.id]);
}

// Para mercadería que ya llegó y ya está en el stock contado: cierra el envío SIN sumar nada al stock
// (si no, se contaría dos veces).
export async function marcarRecibidoSinStock(db: Queryable, p: { storeId: string; id: number; usuario: string }): Promise<void> {
  const e = (await db.query(`SELECT estado FROM abs_envios WHERE id = $1 AND store_id = $2 FOR UPDATE`, [p.id, p.storeId])).rows[0];
  if (!e) throw new Error("El envío no existe");
  if (e.estado === "recibido") throw new Error("El envío ya está cerrado");
  const lineas = (await db.query(`SELECT el.id, el.cantidad, el.recibida, el.danada, pl.sku FROM abs_envio_lineas el JOIN abs_pedido_lineas pl ON pl.id = el.pedido_linea_id WHERE el.envio_id = $1`, [p.id])).rows;
  if (lineas.some(x => n(x.recibida) > 0 || n(x.danada) > 0)) throw new Error("Este envío ya tiene recepciones registradas: usá \"Cerrar con faltantes\"");
  for (const x of lineas) {
    await db.query(`UPDATE abs_envio_lineas SET recibida = cantidad WHERE id = $1`, [x.id]);
    await db.query(
      `INSERT INTO abs_recepciones (store_id, envio_id, envio_linea_id, sku, recibida, danada, suma_stock, operacion_id, usuario) VALUES ($1,$2,$3,$4,$5,0,false,$6,$7)`,
      [p.storeId, p.id, x.id, x.sku, n(x.cantidad), `sinstock:${p.id}:${x.id}`, p.usuario]);
  }
  await db.query(
    `UPDATE abs_envios SET estado = 'recibido', fecha_llegada = ${hoyAr},
            nota = CASE WHEN nota = '' THEN $2 ELSE nota || E'\\n' || $2 END WHERE id = $1`,
    [p.id, `Marcado como recibido sin sumar al stock (ya estaba contado) por ${p.usuario}`]);
}

// ─── Costos y pagos ──────────────────────────────────────────────────────────

// Valor declarado y impuestos de aduana de un envío. Se pueden cargar o corregir aunque el envío ya esté recibido,
// porque los impuestos suelen llegar después.
export async function editarCostosEnvio(db: Queryable, p: {
  storeId: string; id: number; declaradoUsd?: number | null; impuestosArs?: number | null;
}): Promise<void> {
  const e = await db.query(`SELECT id FROM abs_envios WHERE id = $1 AND store_id = $2 FOR UPDATE`, [p.id, p.storeId]);
  if (!e.rows.length) throw new Error("El envío no existe");
  validarMonto(p.declaradoUsd, "El valor declarado"); validarMonto(p.impuestosArs, "Los impuestos");
  await db.query(
    `UPDATE abs_envios SET declarado_usd = CASE WHEN $2::boolean THEN $3::numeric ELSE declarado_usd END,
            impuestos_ars = CASE WHEN $4::boolean THEN $5::numeric ELSE impuestos_ars END WHERE id = $1`,
    [p.id, p.declaradoUsd !== undefined, p.declaradoUsd ?? null, p.impuestosArs !== undefined, p.impuestosArs ?? null]);
}

export interface PagoInput {
  fecha: string; montoUsd: number; comisionUsd?: number; tipoCambio?: number | null; nota?: string; asignaciones: AsignacionInput[];
}

async function validarPago(db: Queryable, storeId: string, p: PagoInput, excluirPago: number | null) {
  validarFecha(p.fecha, "la fecha del pago", true);
  const comision = p.comisionUsd ?? 0;
  if (!Number.isFinite(p.montoUsd) || p.montoUsd <= 0) throw new Error("El monto transferido tiene que ser mayor a 0");
  if (!Number.isFinite(comision) || comision < 0 || comision >= p.montoUsd) throw new Error("La comisión no es válida (tiene que ser menor al monto transferido)");
  if (p.tipoCambio != null && (!Number.isFinite(p.tipoCambio) || p.tipoCambio <= 0)) throw new Error("El tipo de cambio no es válido");
  const ids = p.asignaciones.map(a => a.pedidoId);
  if (new Set(ids).size !== ids.length) throw new Error("Hay un pedido repetido en el reparto del pago");
  let total = 0;
  for (const a of p.asignaciones) {
    if (!Number.isFinite(a.montoUsd) || a.montoUsd <= 0) throw new Error("Cada importe repartido tiene que ser mayor a 0");
    total += a.montoUsd;
  }
  if (total > p.montoUsd - comision + 0.005) {
    throw new Error(`Repartiste USD ${total.toFixed(2)} pero la transferencia, sin la comisión, es de USD ${(p.montoUsd - comision).toFixed(2)}`);
  }
  if (!ids.length) return;
  const peds = new Map((await db.query(
    `SELECT p.id, p.cancelado, p.costo_usd,
            COALESCE((SELECT SUM(pp.monto_usd) FROM abs_pago_pedidos pp WHERE pp.pedido_id = p.id AND ($3::int IS NULL OR pp.pago_id <> $3)),0) AS pagado
       FROM abs_pedidos p WHERE p.store_id = $1 AND p.id = ANY($2)`, [storeId, ids, excluirPago])).rows.map(r => [n(r.id), r]));
  for (const a of p.asignaciones) {
    const ped = peds.get(a.pedidoId);
    if (!ped) throw new Error(`El pedido #${a.pedidoId} no existe`);
    if (ped.cancelado) throw new Error(`El pedido #${a.pedidoId} está cancelado`);
    if (ped.costo_usd !== null && n(ped.pagado) + a.montoUsd > n(ped.costo_usd) + 0.005) {
      throw new Error(`Pedido #${a.pedidoId}: el costo es USD ${n(ped.costo_usd).toFixed(2)} y ya hay USD ${n(ped.pagado).toFixed(2)} pagados; no podés abonar USD ${a.montoUsd.toFixed(2)} más`);
    }
  }
}

async function guardarAsignaciones(db: Queryable, pagoId: number, asignaciones: AsignacionInput[]) {
  await db.query(`DELETE FROM abs_pago_pedidos WHERE pago_id = $1`, [pagoId]);
  for (const a of asignaciones) await db.query(`INSERT INTO abs_pago_pedidos (pago_id, pedido_id, monto_usd) VALUES ($1,$2,$3)`, [pagoId, a.pedidoId, a.montoUsd]);
}

export async function crearPago(db: Queryable, p: PagoInput & { storeId: string; usuario: string }): Promise<number> {
  await validarPago(db, p.storeId, p, null);
  const r = await db.query(
    `INSERT INTO abs_pagos (store_id, fecha, monto_usd, comision_usd, tipo_cambio, nota, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [p.storeId, p.fecha, p.montoUsd, p.comisionUsd ?? 0, p.tipoCambio ?? null, p.nota ?? "", p.usuario]);
  const id = n(r.rows[0].id);
  await guardarAsignaciones(db, id, p.asignaciones);
  return id;
}

export async function editarPago(db: Queryable, p: PagoInput & { storeId: string; id: number }): Promise<void> {
  const g = await db.query(`SELECT id FROM abs_pagos WHERE id = $1 AND store_id = $2 FOR UPDATE`, [p.id, p.storeId]);
  if (!g.rows.length) throw new Error("El pago no existe");
  await validarPago(db, p.storeId, p, p.id);
  await db.query(`UPDATE abs_pagos SET fecha = $2, monto_usd = $3, comision_usd = $4, tipo_cambio = $5, nota = $6 WHERE id = $1`,
    [p.id, p.fecha, p.montoUsd, p.comisionUsd ?? 0, p.tipoCambio ?? null, p.nota ?? ""]);
  await guardarAsignaciones(db, p.id, p.asignaciones);
}

export async function borrarPago(db: Queryable, storeId: string, id: number): Promise<void> {
  const r = await db.query(`DELETE FROM abs_pagos WHERE id = $1 AND store_id = $2 RETURNING id`, [id, storeId]);
  if (!r.rows.length) throw new Error("El pago no existe");
}
