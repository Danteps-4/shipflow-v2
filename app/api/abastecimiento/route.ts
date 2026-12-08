import { NextRequest, NextResponse } from "next/server";
import { readTokens } from "@/lib/tnTokens";
import { getSessionUserId } from "@/lib/getSessionUser";
import { requireModule } from "@/lib/permissions";
import { conTransaccion, inventarioV2Activo, asegurarEsquemaInventario } from "@/lib/inventarioTx";
import {
  migrarAbastecimiento, leerAbastecimiento, crearPedido, editarPedido, borrarPedido, crearEnvio, editarEnvio, borrarEnvio,
  recibirLinea, cerrarEnvioConFaltantes, marcarRecibidoSinStock, editarCostosEnvio, crearPago, editarPago, borrarPago,
  ESTADOS_ENVIO, EstadoEnvio, LineaPedidoInput, LineaEnvioInput,
} from "@/lib/abastecimiento";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Abastecimiento: pedidos a Jean (China) y envíos que juntan varios pedidos.

async function getStoreId(req: NextRequest): Promise<string | null> {
  const sfUserId = await getSessionUserId(req);
  if (!sfUserId) return null;
  const tokens = readTokens(sfUserId);
  return tokens ? String(tokens.user_id) : null;
}

let esquema: Promise<void> | null = null;
// La recepción suma stock con el motor de inventario, así que sus tablas también tienen que existir.
const asegurarEsquema = () => (esquema ??= conTransaccion(async db => {
  await asegurarEsquemaInventario(db);
  await migrarAbastecimiento(db);
}).catch(e => { esquema = null; throw e; }));

const permitido = (req: NextRequest) => requireModule(req, "abastecimiento", "/abastecimiento");

export async function GET(req: NextRequest) {
  const guard = await permitido(req);
  if (!guard.ok) return guard.response;
  const storeId = await getStoreId(req);
  if (!storeId) return NextResponse.json({ error: "No autenticado" }, { status: 401 });
  await asegurarEsquema();
  const data = await conTransaccion(async db => {
    const stock = (await db.query(`SELECT sku, nombre, cantidad FROM stock WHERE store_id = $1 ORDER BY sku`, [storeId])).rows
      .map(r => ({ sku: r.sku as string, nombre: r.nombre as string, cantidad: Number(r.cantidad) }));
    return { ...(await leerAbastecimiento(db, storeId)), stock };
  });
  return NextResponse.json(data);
}

type Body = {
  accion?: string; id?: number; fecha?: string; proveedor?: string; nota?: string; cancelado?: boolean; lineas?: unknown[];
  tracking?: string | null; transportista?: string; estado?: string; fechaSalida?: string | null; eta?: string | null;
  costoUsd?: number | string | null; declaradoUsd?: number | string | null; impuestosArs?: number | string | null;
  montoUsd?: number; comisionUsd?: number; tipoCambio?: number | string | null; asignaciones?: unknown[];
};

const lineasPedido = (x: unknown[] | undefined): LineaPedidoInput[] | undefined =>
  x?.map(l => { const o = l as Record<string, unknown>; return {
    id: o.id ? Number(o.id) : undefined, sku: String(o.sku ?? ""), nombre: String(o.nombre ?? ""), cantidad: Number(o.cantidad),
    precioUsd: o.precioUsd === null || o.precioUsd === undefined || o.precioUsd === "" ? null : Number(o.precioUsd),
  }; });
const lineasEnvio = (x: unknown[] | undefined): LineaEnvioInput[] | undefined =>
  x?.map(l => { const o = l as Record<string, unknown>; return { pedidoLineaId: Number(o.pedidoLineaId), cantidad: Number(o.cantidad) }; });

// undefined = no tocar; null/"" = borrar el valor; número = guardarlo.
const opcional = (v: unknown): number | null | undefined => v === undefined ? undefined : v === null || v === "" ? null : Number(v);
const asignaciones = (x: unknown[] | undefined) => (x ?? []).map(a => { const o = a as Record<string, unknown>; return { pedidoId: Number(o.pedidoId), montoUsd: Number(o.montoUsd) }; });

const recepcionLineas = (x: unknown[] | undefined) =>
  x?.map(l => { const o = l as Record<string, unknown>; return {
    envioLineaId: Number(o.envioLineaId), recibidas: Number(o.recibidas ?? 0), danadas: Number(o.danadas ?? 0), operacionId: String(o.operacionId ?? ""),
  }; });

export async function POST(req: NextRequest) {
  const guard = await permitido(req);
  if (!guard.ok) return guard.response;
  const storeId = await getStoreId(req);
  if (!storeId) return NextResponse.json({ error: "No autenticado" }, { status: 401 });
  const b = await req.json() as Body;
  const usuario = guard.user.name;
  const estado = b.estado === undefined ? undefined : (ESTADOS_ENVIO.includes(b.estado as EstadoEnvio) ? b.estado as EstadoEnvio : null);
  if (estado === null) return NextResponse.json({ error: "Estado de envío inválido" }, { status: 400 });

  try {
    await asegurarEsquema();
    const id = await conTransaccion(async db => {
      switch (b.accion) {
        case "crear_pedido":
          return crearPedido(db, { storeId, fecha: String(b.fecha ?? ""), proveedor: b.proveedor, nota: b.nota, costoUsd: opcional(b.costoUsd), lineas: lineasPedido(b.lineas) ?? [], usuario });
        case "editar_pedido":
          await editarPedido(db, { storeId, id: Number(b.id), fecha: b.fecha, proveedor: b.proveedor, nota: b.nota, cancelado: b.cancelado, costoUsd: opcional(b.costoUsd), lineas: lineasPedido(b.lineas) });
          return Number(b.id);
        case "borrar_pedido":
          await borrarPedido(db, storeId, Number(b.id)); return Number(b.id);
        case "crear_envio":
          return crearEnvio(db, { storeId, tracking: b.tracking, transportista: b.transportista, estado, fechaSalida: b.fechaSalida, eta: b.eta, nota: b.nota, lineas: lineasEnvio(b.lineas) ?? [], usuario });
        case "editar_envio":
          await editarEnvio(db, { storeId, id: Number(b.id), tracking: b.tracking, transportista: b.transportista, estado, fechaSalida: b.fechaSalida, eta: b.eta, nota: b.nota, lineas: lineasEnvio(b.lineas) });
          return Number(b.id);
        case "borrar_envio":
          await borrarEnvio(db, storeId, Number(b.id)); return Number(b.id);
        case "recibir_lineas": {
          if (!inventarioV2Activo()) throw new Error("El motor de inventario nuevo está apagado (INVENTARIO_V2): no se puede sumar stock desde acá");
          // Todas las líneas de la recepción se aplican juntas: o entra todo o no entra nada.
          let cerrado = false;
          for (const l of recepcionLineas(b.lineas) ?? []) {
            cerrado = (await recibirLinea(db, { storeId, ...l, usuario })).envioCerrado;
          }
          return cerrado ? -1 : 0; // -1: con esta recepción el envío quedó completo
        }
        case "editar_costos_envio":
          await editarCostosEnvio(db, { storeId, id: Number(b.id), declaradoUsd: opcional(b.declaradoUsd), impuestosArs: opcional(b.impuestosArs) }); return Number(b.id);
        case "crear_pago":
          return crearPago(db, { storeId, fecha: String(b.fecha ?? ""), montoUsd: Number(b.montoUsd), comisionUsd: Number(b.comisionUsd ?? 0), tipoCambio: opcional(b.tipoCambio), nota: b.nota, asignaciones: asignaciones(b.asignaciones), usuario });
        case "editar_pago":
          await editarPago(db, { storeId, id: Number(b.id), fecha: String(b.fecha ?? ""), montoUsd: Number(b.montoUsd), comisionUsd: Number(b.comisionUsd ?? 0), tipoCambio: opcional(b.tipoCambio), nota: b.nota, asignaciones: asignaciones(b.asignaciones) });
          return Number(b.id);
        case "borrar_pago":
          await borrarPago(db, storeId, Number(b.id)); return Number(b.id);
        case "cerrar_envio":
          await cerrarEnvioConFaltantes(db, { storeId, id: Number(b.id) }); return Number(b.id);
        case "marcar_recibido_sin_stock":
          await marcarRecibidoSinStock(db, { storeId, id: Number(b.id), usuario }); return Number(b.id);
        default:
          throw new Error("Acción desconocida");
      }
    });
    return NextResponse.json(b.accion === "recibir_lineas" ? { ok: true, envioCerrado: id === -1 } : { ok: true, id });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Error" }, { status: 400 });
  }
}
