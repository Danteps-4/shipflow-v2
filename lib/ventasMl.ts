import { conTransaccion } from "./inventarioTx";
import { Queryable, despacharLote, despacharPedido, reponerPedido, getBaseVentas } from "./inventario";
import { fetchMlOrder, resolveSku, MlOrder } from "./mlClient";
import type { AccionPedido, ResultadoPedido, ResumenSync } from "./ventasTn";

// Ventas de Mercado Libre → stock. Mismas reglas que Tienda Nube (ver ventasTn.ts):
//   • pedido pagado → descuenta; cancelado antes de salir → repone;
//   • cancelado cuando el envío YA salió (entregado, devuelto, en camino) → no repone solo;
//   • pedidos de Mercado Libre FULL (logística "fulfillment") NO se tocan: salen de la bodega de
//     ML, no de tu depósito (el stock de Full es otra ubicación, queda para una etapa posterior).

const ML_API = "https://api.mercadolibre.com";
const USUARIO_AUTO = "Mercado Libre (automático)";
const CANAL = "mercadolibre";
// Un pedido "sigue en el depósito" solo mientras NO tiene la etiqueta impresa: con la etiqueta
// impresa (ready_to_ship/printed) ya fue armado y salió de la estantería aunque el correo todavía
// no lo haya retirado, así que el conteo físico ya no lo incluye.
function sinSalir(e: EnvioMl): boolean {
  if (e.status === "pending" || e.status === "handling") return true;
  return e.status === "ready_to_ship" && (e.subestado === "ready_to_print" || e.subestado === "");
}
// En la corrida de partida solo se miran los pedidos pagados de los últimos días: más viejos que
// eso y todavía sin enviar no existen en la práctica (ML penaliza la demora) y cada uno costaría
// una consulta de envío.
const VENTANA_PREVIOS_MS = 5 * 86400e3;

export interface MlOrderVenta extends MlOrder {
  date_closed?: string | null;
  payments?: { status?: string; date_approved?: string | null }[];
  shipping?: { id?: number | null };
}

export interface EnvioMl { status: string; subestado: string; logistica: string }

export function pagadoEn(o: MlOrderVenta): Date {
  const aprobados = (o.payments ?? []).map(p => p.date_approved).filter((d): d is string => !!d).map(d => new Date(d).getTime());
  return new Date(aprobados.length ? Math.max(...aprobados) : (o.date_closed ?? o.date_created ?? 0));
}

type Regla = { desde: Date; incluirPrevios?: boolean };

// Resuelve sin consultar el envío lo que se puede. null = hace falta saber el estado/tipo del envío.
export function decidirMlSinEnvio(o: MlOrderVenta, regla: Regla): ResultadoPedido | null {
  if (o.status === "cancelled") return null;
  if (o.status !== "paid") return { accion: "no_pagado" };
  const pago = pagadoEn(o);
  if (pago >= regla.desde) return null; // hace falta el envío para detectar los de Full
  if (!regla.incluirPrevios) return { accion: "previo_a_la_base" };
  if (pago.getTime() < regla.desde.getTime() - VENTANA_PREVIOS_MS) return { accion: "previo_a_la_base" };
  return null;
}

export type DecisionMl = { tipo: "final"; accion: AccionPedido } | { tipo: "descontar" } | { tipo: "anular"; enviado: boolean };

// Con el envío a la vista: qué hacer con el pedido.
export function decidirMlConEnvio(o: MlOrderVenta, envio: EnvioMl | null, regla: Regla): DecisionMl {
  // Sin envío (retiro/acordar con el vendedor) se considera ya resuelto: no hay "pendiente de salir".
  const enviado = envio ? !sinSalir(envio) : true;
  if (o.status === "cancelled") return { tipo: "anular", enviado };
  if (envio?.logistica === "fulfillment") return { tipo: "final", accion: "full" };
  if (pagadoEn(o) >= regla.desde) return { tipo: "descontar" };
  if (regla.incluirPrevios && !enviado) return { tipo: "descontar" };
  return { tipo: "final", accion: "previo_a_la_base" };
}

const dormir = (ms: number) => new Promise(r => setTimeout(r, ms));

async function mlGet<T>(url: string, accessToken: string): Promise<{ status: number; json: T | null }> {
  for (let intento = 1; ; intento++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, "x-format-new": "true" }, cache: "no-store" });
    if ((res.status === 429 || res.status >= 500) && intento < 5) { await dormir(600 * intento); continue; }
    if (!res.ok) return { status: res.status, json: null };
    return { status: res.status, json: await res.json() as T };
  }
}

export async function fetchEnvioMl(accessToken: string, shippingId: number | null | undefined): Promise<EnvioMl | null> {
  if (!shippingId) return null;
  const r = await mlGet<{ status?: string; substatus?: string | null; logistic?: { type?: string } }>(`${ML_API}/shipments/${shippingId}`, accessToken);
  if (r.status === 404) return null;
  if (!r.json) throw new Error(`Mercado Libre respondió ${r.status} al consultar el envío ${shippingId}`);
  return { status: r.json.status ?? "", subestado: r.json.substatus ?? "", logistica: r.json.logistic?.type ?? "" };
}

async function itemsDe(storeId: string, accessToken: string, o: MlOrderVenta) {
  const out: { sku: string; nombre: string; cantidad: number }[] = [];
  for (const oi of o.order_items ?? []) {
    const variacion = oi.item.variation_id ? String(oi.item.variation_id) : "";
    let sku = (oi.item.seller_sku ?? "").trim().toUpperCase();
    if (!sku) sku = (await resolveSku(storeId, accessToken, oi.item.id, variacion)).trim().toUpperCase();
    if (!sku) continue; // sin SKU no hay forma de mapear a stock
    out.push({ sku, nombre: oi.item.title, cantidad: oi.quantity });
  }
  return out;
}

// Un pedido (para el aviso en tiempo real). Devuelve qué se hizo.
export async function aplicarPedidoMl(
  db: Queryable, storeId: string, o: MlOrderVenta, envio: EnvioMl | null,
  items: { sku: string; nombre: string; cantidad: number }[], regla: Regla,
): Promise<ResultadoPedido> {
  const numeroOrden = String(o.id);
  const ref = { storeId, canal: CANAL, numeroOrden, usuario: USUARIO_AUTO };
  const d = decidirMlConEnvio(o, envio, regla);
  if (d.tipo === "final") return { accion: d.accion };
  if (d.tipo === "anular") {
    if (d.enviado) {
      const prefijo = `despacho:${CANAL}:${numeroOrden}:`;
      const previo = await db.query(`SELECT 1 FROM movimientos WHERE store_id = $1 AND evento = 'despacho' AND left(event_id, $3::int) = $2 LIMIT 1`, [storeId, prefijo, prefijo.length]);
      return { accion: previo.rows.length ? "cancelado_ya_enviado" : "sin_cambios" };
    }
    const repuestos = await reponerPedido(db, { ...ref, motivo: `Pedido ML #${numeroOrden} cancelado: repone stock` });
    return { accion: repuestos.length ? "repuesto" : "sin_cambios" };
  }
  if (items.length === 0) return { accion: "sin_sku" };
  const r = await despacharPedido(db, { ...ref, items, esVenta: true, motivo: `Venta ML #${numeroOrden}` });
  return { accion: r.despachados.length ? "descontado" : "sin_cambios" };
}

// ─── Sincronización contra la API ────────────────────────────────────────────

export async function sincronizarVentasMl(opts: {
  storeId: string; accessToken: string; mlUserId: string; modo: "base" | "incremental";
  desde: Date; ultimaSync?: Date | null; conexion?: string; concurrenciaEnvios?: number;
}): Promise<ResumenSync> {
  const resumen: ResumenSync = {
    revisados: 0, descontados: 0, repuestos: 0, sinCambios: 0, previosALaBase: 0,
    sinSku: [], canceladosYaEnviados: [], errores: 0, desde: opts.desde.toISOString(), full: 0,
  };
  const regla: Regla = { desde: opts.desde, incluirPrevios: opts.modo === "base" };

  const filtro = opts.modo === "base"
    ? `order.status=paid&order.date_created.from=${encodeURIComponent(new Date(opts.desde.getTime() - VENTANA_PREVIOS_MS).toISOString())}`
    : `order.date_last_updated.from=${encodeURIComponent(new Date((opts.ultimaSync ?? opts.desde).getTime() - 10 * 60e3).toISOString())}`;

  const contar = (r: ResultadoPedido, id: number) => {
    if (r.accion === "descontado") resumen.descontados++;
    else if (r.accion === "repuesto") resumen.repuestos++;
    else if (r.accion === "previo_a_la_base") resumen.previosALaBase++;
    else if (r.accion === "sin_sku") resumen.sinSku.push(String(id));
    else if (r.accion === "cancelado_ya_enviado") resumen.canceladosYaEnviados.push(String(id));
    else if (r.accion === "full") resumen.full = (resumen.full ?? 0) + 1;
    else resumen.sinCambios++;
  };

  for (let offset = 0; ; offset += 50) {
    const pagina = await mlGet<{ paging: { total: number }; results: MlOrderVenta[] }>(
      `${ML_API}/orders/search?seller=${opts.mlUserId}&${filtro}&sort=date_asc&limit=50&offset=${offset}`, opts.accessToken);
    if (!pagina.json) {
      if (pagina.status === 404) break;
      throw new Error(`Mercado Libre respondió ${pagina.status} al listar pedidos`);
    }
    const pedidos = pagina.json.results;

    // 1) lo que se resuelve sin consultar el envío
    const conEnvio: MlOrderVenta[] = [];
    for (const o of pedidos) {
      resumen.revisados++;
      const rapido = decidirMlSinEnvio(o, regla);
      if (rapido) contar(rapido, o.id); else conEnvio.push(o);
    }

    // 2) estado/tipo del envío de los que lo necesitan (de a varios a la vez)
    const envios = new Map<number, EnvioMl | null>();
    const cola = [...conEnvio];
    const trabajadores = Array.from({ length: opts.concurrenciaEnvios ?? 5 }, async () => {
      for (let o = cola.shift(); o; o = cola.shift()) {
        try { envios.set(o.id, await fetchEnvioMl(opts.accessToken, o.shipping?.id)); }
        catch (e) { resumen.errores++; console.error(`[ventasMl] envío del pedido ${o.id}:`, e); }
      }
    });
    await Promise.all(trabajadores);

    // 3) clasificar y aplicar
    const paraLote: { o: MlOrderVenta; items: { sku: string; nombre: string; cantidad: number }[] }[] = [];
    const anulados: MlOrderVenta[] = [];
    for (const o of conEnvio) {
      if (!envios.has(o.id)) continue; // falló la consulta del envío: ya contó como error
      const d = decidirMlConEnvio(o, envios.get(o.id) ?? null, regla);
      if (d.tipo === "final") contar({ accion: d.accion }, o.id);
      else if (d.tipo === "anular") anulados.push(o);
      else {
        try {
          const items = await itemsDe(opts.storeId, opts.accessToken, o);
          if (items.length === 0) contar({ accion: "sin_sku" }, o.id); else paraLote.push({ o, items });
        } catch (e) { resumen.errores++; console.error(`[ventasMl] SKUs del pedido ${o.id}:`, e); }
      }
    }

    for (let i = 0; i < paraLote.length; i += 100) {
      const trozo = paraLote.slice(i, i + 100);
      try {
        const r = await conTransaccion(db => despacharLote(db, {
          storeId: opts.storeId, canal: CANAL, esVenta: true, usuario: USUARIO_AUTO,
          pedidos: trozo.map(x => ({ numeroOrden: String(x.o.id), items: x.items })),
          motivoDe: n => `Venta ML #${n}`,
        }), opts.conexion);
        resumen.descontados += r.despachados.length;
        resumen.sinCambios += r.omitidos.length;
      } catch (e) {
        resumen.errores += trozo.length;
        console.error("[ventasMl] lote de pedidos:", e);
      }
    }
    for (const o of anulados) {
      try {
        contar(await conTransaccion(db => aplicarPedidoMl(db, opts.storeId, o, envios.get(o.id) ?? null, [], regla), opts.conexion), o.id);
      } catch (e) {
        resumen.errores++;
        console.error(`[ventasMl] pedido ${o.id}:`, e);
      }
    }

    if (offset + 50 >= pagina.json.paging.total) break;
    await dormir(250);
  }
  return resumen;
}

// Para el aviso en tiempo real (topic orders_v2 de Mercado Libre).
export async function aplicarVentaMlPorId(opts: {
  storeId: string; accessToken: string; orderId: string | number; conexion?: string;
}): Promise<ResultadoPedido | null> {
  const base = await conTransaccion(db => getBaseVentas(db, opts.storeId), opts.conexion);
  if (!base) return null;
  const o = await fetchMlOrder(opts.accessToken, opts.orderId) as MlOrderVenta;
  const regla: Regla = { desde: base.desde };
  const rapido = decidirMlSinEnvio(o, regla);
  if (rapido) return rapido;
  const envio = await fetchEnvioMl(opts.accessToken, o.shipping?.id);
  const items = o.status === "paid" ? await itemsDe(opts.storeId, opts.accessToken, o) : [];
  return conTransaccion(db => aplicarPedidoMl(db, opts.storeId, o, envio, items, regla), opts.conexion);
}
