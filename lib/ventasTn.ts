import type { TnOrder } from "@/types/orders";
import { conTransaccion } from "./inventarioTx";
import { Queryable, despacharPedido, despacharLote, reponerPedido, getBaseVentas, definirBaseVentas, restaurarBaseVentas, marcarSync, BaseVentas } from "./inventario";

// Ventas de Tienda Nube → stock, sin escanear nada:
//   • pedido pagado  → descuenta (por componentes si es combo)
//   • pedido cancelado / pago anulado antes de salir → repone lo que se había descontado
//   • cancelado/reembolsado cuando el paquete YA SALIÓ → no repone solo: la mercadería
//     vuelve físicamente, y entra por "Ingresar devolución" (a revisión) cuando llegue.
// Todo es idempotente (cada movimiento tiene su event_id): se puede llamar
// desde el webhook, desde el botón de sincronizar o las dos a la vez.

const TN_API = "https://api.tiendanube.com/v1";
const USUARIO_AUTO = "Tienda Nube (automático)";
const NO_ENVIADO = ["unshipped", "unpacked", "packed"];
const PAGO_ANULADO = ["voided", "refunded"];

export type AccionPedido =
  | "descontado" | "repuesto" | "sin_cambios" | "previo_a_la_base" | "no_pagado" | "sin_sku" | "cancelado_ya_enviado";

export interface ResultadoPedido { accion: AccionPedido; skusSinNombre?: string[] }

function estaAnulado(o: TnOrder): boolean {
  return o.status === "cancelled" || PAGO_ANULADO.includes(o.payment_status);
}

function itemsDe(order: TnOrder) {
  return (order.products ?? [])
    .filter(p => p.sku && p.sku.trim())
    .map(p => ({
      sku: p.sku!.trim().toUpperCase(),
      nombre: p.variant_name ? `${p.name} - ${p.variant_name}` : p.name,
      cantidad: p.quantity,
    }));
}

// Casos que se resuelven mirando solo el pedido, sin tocar la base: la gran
// mayoría de los pedidos que devuelve Tienda Nube (ya enviados y anteriores al
// punto de partida, sin pagar, sin SKU) no necesitan ninguna transacción.
// Devuelve null cuando sí hay que consultar/escribir en la base.
export function decidirSinBase(order: TnOrder, opts: { desde: Date; incluirPrevios?: boolean }): ResultadoPedido | null {
  const anulado = order.status === "cancelled" || PAGO_ANULADO.includes(order.payment_status);
  if (anulado) return null; // reponer o avisar depende de lo que se haya descontado antes
  if (order.payment_status !== "paid") return { accion: "no_pagado" };
  const enviado = !NO_ENVIADO.includes(order.shipping_status);
  const pagadoEn = new Date(order.paid_at ?? order.created_at);
  if (!(pagadoEn >= opts.desde || (!!opts.incluirPrevios && !enviado))) return { accion: "previo_a_la_base" };
  if (itemsDe(order).length === 0) return { accion: "sin_sku" };
  return null;
}

// Decide qué hacer con UN pedido. `desde` es el punto de partida; `incluirPrevios`
// (solo en la corrida de partida) también toma los pagados antes pero que todavía
// no salieron: físicamente siguen en el depósito, así que ya están en el conteo
// y hay que restarlos para que el stock vendible sea el real.
export async function aplicarPedidoTn(
  db: Queryable, storeId: string, order: TnOrder, opts: { desde: Date; incluirPrevios?: boolean },
): Promise<ResultadoPedido> {
  const rapido = decidirSinBase(order, opts);
  if (rapido) return rapido;

  const numeroOrden = String(order.number);
  const ref = { storeId, canal: "tiendanube", numeroOrden, usuario: USUARIO_AUTO };
  const enviado = !NO_ENVIADO.includes(order.shipping_status);

  const anulado = order.status === "cancelled" || PAGO_ANULADO.includes(order.payment_status);
  if (anulado) {
    if (enviado) {
      // Solo se avisa si este motor había descontado algo de ese pedido.
      const previo = await db.query(
        `SELECT 1 FROM movimientos WHERE store_id = $1 AND evento = 'despacho' AND left(event_id, $3::int) = $2 LIMIT 1`,
        [storeId, `despacho:tiendanube:${numeroOrden}:`, `despacho:tiendanube:${numeroOrden}:`.length],
      );
      return { accion: previo.rows.length ? "cancelado_ya_enviado" : "sin_cambios" };
    }
    const repuestos = await reponerPedido(db, { ...ref, motivo: `Pedido TN #${numeroOrden} cancelado: repone stock` });
    return { accion: repuestos.length ? "repuesto" : "sin_cambios" };
  }

  if (order.payment_status !== "paid") return { accion: "no_pagado" };

  const pagadoEn = new Date(order.paid_at ?? order.created_at);
  const aTomar = pagadoEn >= opts.desde || (!!opts.incluirPrevios && !enviado);
  if (!aTomar) return { accion: "previo_a_la_base" };

  const items = itemsDe(order);
  if (items.length === 0) return { accion: "sin_sku" };

  const r = await despacharPedido(db, {
    ...ref, items, esVenta: true, motivo: `Venta TN #${numeroOrden}`,
  });
  return { accion: r.despachados.length ? "descontado" : "sin_cambios" };
}

// ─── Sincronización contra la API ────────────────────────────────────────────

export interface ResumenSync {
  revisados: number;
  descontados: number;
  repuestos: number;
  sinCambios: number;
  previosALaBase: number;
  sinSku: string[];
  canceladosYaEnviados: string[];
  errores: number;
  desde: string;
}

const dormir = (ms: number) => new Promise(r => setTimeout(r, ms));

async function paginar(
  url: (pagina: number) => string, headers: Record<string, string>, porPagina: (pedidos: TnOrder[]) => Promise<void>,
): Promise<void> {
  for (let pagina = 1; pagina <= 60; pagina++) {
    const res = await fetch(url(pagina), { headers, cache: "no-store" });
    if (res.status === 404) return; // Tienda Nube responde 404 cuando no hay resultados
    if (!res.ok) throw new Error(`Tienda Nube respondió ${res.status} al listar pedidos`);
    const pedidos = await res.json() as TnOrder[];
    await porPagina(pedidos);
    if (pedidos.length < 200) return;
    await dormir(450); // límite de Tienda Nube: ~2 pedidos por segundo
  }
}

// modo "base": corrida de partida (toma también los pagados-sin-enviar de los
//   últimos 21 días). modo "incremental": solo lo que cambió desde la última vez.
// `tnStoreId` permite probar escribiendo en una tienda de prueba pero leyendo
// pedidos reales; en producción es el mismo que `storeId`.
export async function sincronizarVentasTn(opts: {
  storeId: string; accessToken: string; tnStoreId?: string; modo: "base" | "incremental";
  desde: Date; ultimaSync?: Date | null; conexion?: string; concurrencia?: number;
}): Promise<ResumenSync> {
  const tnStore = opts.tnStoreId ?? opts.storeId;
  const headers = { "Authentication": `bearer ${opts.accessToken}`, "User-Agent": "ShipFlow/1.0" };
  const resumen: ResumenSync = {
    revisados: 0, descontados: 0, repuestos: 0, sinCambios: 0, previosALaBase: 0,
    sinSku: [], canceladosYaEnviados: [], errores: 0, desde: opts.desde.toISOString(),
  };

  const consulta = opts.modo === "base"
    ? `status=open&payment_status=paid&created_at_min=${encodeURIComponent(new Date(opts.desde.getTime() - 21 * 86400e3).toISOString())}`
    : `updated_at_min=${encodeURIComponent(new Date((opts.ultimaSync ?? opts.desde).getTime() - 10 * 60e3).toISOString())}`;

  const regla = { desde: opts.desde, incluirPrevios: opts.modo === "base" };
  const contar = (r: ResultadoPedido, numero: number | string) => {
    if (r.accion === "descontado") resumen.descontados++;
    else if (r.accion === "repuesto") resumen.repuestos++;
    else if (r.accion === "previo_a_la_base") resumen.previosALaBase++;
    else if (r.accion === "sin_sku") resumen.sinSku.push(String(numero));
    else if (r.accion === "cancelado_ya_enviado") resumen.canceladosYaEnviados.push(String(numero));
    else resumen.sinCambios++;
  };

  await paginar(p => `${TN_API}/${tnStore}/orders?${consulta}&per_page=200&page=${p}`, headers, async pedidos => {
    const paraLote: TnOrder[] = [];
    const anulados: TnOrder[] = [];
    for (const o of pedidos) {
      resumen.revisados++;
      const rapido = decidirSinBase(o, regla); // la mayoría se resuelve sin tocar la base
      if (rapido) contar(rapido, o.number);
      else if (estaAnulado(o)) anulados.push(o);
      else paraLote.push(o);
    }

    // Pedidos a descontar: por lotes (pocas consultas masivas en vez de ~10 por pedido).
    for (let i = 0; i < paraLote.length; i += 100) {
      const trozo = paraLote.slice(i, i + 100);
      try {
        const r = await conTransaccion(db => despacharLote(db, {
          storeId: opts.storeId, canal: "tiendanube", esVenta: true, usuario: USUARIO_AUTO,
          pedidos: trozo.map(o => ({ numeroOrden: String(o.number), items: itemsDe(o) })),
          motivoDe: n => `Venta TN #${n}`,
        }), opts.conexion);
        resumen.descontados += r.despachados.length;
        resumen.sinCambios += r.omitidos.length;
      } catch (e) {
        resumen.errores += trozo.length;
        console.error("[ventasTn] lote de pedidos:", e);
      }
    }

    // Cancelaciones: pocas, una por una (necesitan saber qué se había descontado).
    for (const o of anulados) {
      try {
        contar(await conTransaccion(db => aplicarPedidoTn(db, opts.storeId, o, regla), opts.conexion), o.number);
      } catch (e) {
        resumen.errores++;
        console.error(`[ventasTn] pedido #${o.number}:`, e);
      }
    }
  });
  return resumen;
}

// Para el webhook: trae el pedido y lo aplica. No hace nada si todavía no se
// definió el punto de partida (no hay conteo contra el cual descontar).
export async function aplicarVentaTnPorId(opts: {
  storeId: string; accessToken: string; orderId: string | number; tnStoreId?: string; conexion?: string;
}): Promise<ResultadoPedido | null> {
  const base = await conTransaccion(db => getBaseVentas(db, opts.storeId), opts.conexion);
  if (!base) return null;
  const res = await fetch(`${TN_API}/${opts.tnStoreId ?? opts.storeId}/orders/${opts.orderId}`, {
    headers: { "Authentication": `bearer ${opts.accessToken}`, "User-Agent": "ShipFlow/1.0" }, cache: "no-store",
  });
  if (!res.ok) throw new Error(`Tienda Nube respondió ${res.status} al traer el pedido ${opts.orderId}`);
  const order = await res.json() as TnOrder;
  return conTransaccion(db => aplicarPedidoTn(db, opts.storeId, order, { desde: base.desde }), opts.conexion);
}

// ─── Activar y sincronizar (lo que usa la pantalla) ──────────────────────────

const enCurso = new Map<string, Promise<ResumenSync>>();
const ultimaAuto = new Map<string, number>();

// Evita dos sincronizaciones a la vez de la misma tienda (webhook + botón +
// apertura de pantalla); la segunda espera y comparte el resultado de la primera.
async function unaSolaVez(storeId: string, tarea: () => Promise<ResumenSync>): Promise<ResumenSync> {
  const activa = enCurso.get(storeId);
  if (activa) return activa;
  const p = tarea().finally(() => enCurso.delete(storeId));
  enCurso.set(storeId, p);
  return p;
}

export async function leerBase(storeId: string, conexion?: string): Promise<BaseVentas | null> {
  return conTransaccion(db => getBaseVentas(db, storeId), conexion);
}

// Activa el descuento automático: fija el punto de partida AHORA (hay que
// hacerlo justo después del conteo físico) y toma los pedidos pagados que
// todavía no salieron, que siguen en el depósito.
export async function activarVentasTn(opts: {
  storeId: string; accessToken: string; usuario: string; tnStoreId?: string; conexion?: string;
}): Promise<ResumenSync> {
  return unaSolaVez(opts.storeId, async () => {
    const previa = await leerBase(opts.storeId, opts.conexion);
    const desde = await conTransaccion(db => definirBaseVentas(db, { storeId: opts.storeId, usuario: opts.usuario }), opts.conexion);
    try {
      const resumen = await sincronizarVentasTn({ ...opts, modo: "base", desde });
      if (resumen.errores > 0) {
        throw new Error(`${resumen.errores} pedido(s) dieron error al activar, así que no se activó. Volvé a intentarlo: lo ya descontado no se repite.`);
      }
      await conTransaccion(db => marcarSync(db, opts.storeId, desde), opts.conexion);
      return resumen;
    } catch (e) {
      // Sin la corrida de partida completa el sistema creería estar activo sin haber
      // descontado los pedidos pendientes: se deshace el punto de partida.
      await conTransaccion(db => restaurarBaseVentas(db, opts.storeId, previa), opts.conexion);
      throw e;
    }
  });
}

// Trae los pedidos que cambiaron desde la última vez y los aplica.
export async function sincronizarVentas(opts: {
  storeId: string; accessToken: string; tnStoreId?: string; conexion?: string;
}): Promise<ResumenSync> {
  return unaSolaVez(opts.storeId, async () => {
    const base = await leerBase(opts.storeId, opts.conexion);
    if (!base) throw new Error("Todavía no se activó el descuento automático de ventas");
    const inicio = new Date();
    const resumen = await sincronizarVentasTn({ ...opts, modo: "incremental", desde: base.desde, ultimaSync: base.ultimaSync });
    // Si hubo errores no se avanza la marca: la próxima vez se reintenta la misma ventana.
    if (resumen.errores === 0) await conTransaccion(db => marcarSync(db, opts.storeId, inicio), opts.conexion);
    return resumen;
  });
}

// Respaldo del webhook, sin bloquear: como mucho una vez cada 2 minutos por tienda.
export function sincronizarEnSegundoPlano(opts: { storeId: string; accessToken: string }): void {
  if (Date.now() - (ultimaAuto.get(opts.storeId) ?? 0) < 120_000 || enCurso.has(opts.storeId)) return;
  ultimaAuto.set(opts.storeId, Date.now());
  sincronizarVentas(opts).catch(e => console.error("[ventasTn] sincronización automática:", e instanceof Error ? e.message : e));
}
