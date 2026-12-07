import { NextRequest, NextResponse } from "next/server";
import { readTokens } from "@/lib/tnTokens";
import { getSessionUserId } from "@/lib/getSessionUser";
import { requireModule } from "@/lib/permissions";
import { conTransaccion, inventarioV2Activo, asegurarEsquemaInventario } from "@/lib/inventarioTx";
import {
  getInventario, listarRecuentos, crearRecuento, resolverRecuento, ingresarDevolucion, moverEntreEstados, EstadoStock,
} from "@/lib/inventario";
import { leerBase, activarVentas, sincronizarVentas, sincronizarEnSegundoPlano, CanalesVentas } from "@/lib/ventas";
import { getMlConexionByStoreId } from "@/lib/mlDb";
import { getValidMlAccessToken } from "@/lib/mlTokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Estados de stock (reservado, defectuoso, en revisión), devoluciones y
// recuentos con aprobación. Solo existe con el motor de inventario nuevo
// prendido (INVENTARIO_V2=1); apagado, estas rutas responden como si no
// estuvieran.

async function getStoreId(req: NextRequest): Promise<string | null> {
  return (await getTienda(req))?.storeId ?? null;
}

// La tienda activa y los canales de venta conectados (Tienda Nube y Mercado Libre).
async function getTienda(req: NextRequest): Promise<{ storeId: string; canales: CanalesVentas } | null> {
  const sfUserId = await getSessionUserId(req);
  if (!sfUserId) return null;
  const tokens = readTokens(sfUserId);
  if (!tokens) return null;
  const storeId = String(tokens.user_id);
  const canales: CanalesVentas = { tn: { accessToken: tokens.access_token } };
  try {
    const ml = await getMlConexionByStoreId(storeId);
    const mlToken = ml ? await getValidMlAccessToken(storeId) : null;
    if (ml && mlToken) canales.ml = { accessToken: mlToken, mlUserId: String(ml.ml_user_id) };
  } catch (e) {
    console.error("[inventario] Mercado Libre no disponible:", e instanceof Error ? e.message : e);
  }
  return { storeId, canales };
}

const ESTADOS: EstadoStock[] = ["apto", "defectuoso", "revision"];

function errorNegocio(e: unknown) {
  return NextResponse.json({ error: e instanceof Error ? e.message : "Error" }, { status: 400 });
}

export async function GET(req: NextRequest) {
  const guard = await requireModule(req, "stock", "/stock");
  if (!guard.ok) return guard.response;
  if (!inventarioV2Activo()) return NextResponse.json({ activo: false });

  const storeId = await getStoreId(req);
  if (!storeId) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const data = await conTransaccion(async db => {
    await asegurarEsquemaInventario(db);
    return {
      items: await getInventario(db, storeId),
      pendientes: await listarRecuentos(db, storeId, "pendiente"),
      resueltos: (await listarRecuentos(db, storeId)).filter(r => r.estado !== "pendiente").slice(0, 15),
    };
  });
  const base = await leerBase(storeId);
  if (base) {
    // Respaldo del aviso en tiempo real de Tienda Nube: al abrir la pantalla se
    // ponen al día los pedidos que pudieran haberse perdido (sin bloquear).
    const tienda = await getTienda(req);
    if (tienda) sincronizarEnSegundoPlano(tienda);
  }
  return NextResponse.json({
    activo: true, puedeAprobar: guard.user.role === "admin", ...data,
    ventas: base ? {
      desde: base.desde.toISOString(), definidoPor: base.definidoPor,
      ultimaSync: base.ultimaSync?.toISOString() ?? null, ultimaSyncMl: base.ultimaSyncMl?.toISOString() ?? null,
    } : null,
  });
}

// Body: { accion: "devolucion" | "mover" | "recuento", sku, ... }
export async function POST(req: NextRequest) {
  const guard = await requireModule(req, "stock", "/stock");
  if (!guard.ok) return guard.response;
  if (!inventarioV2Activo()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const storeId = await getStoreId(req);
  if (!storeId) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const b = await req.json() as {
    accion?: string; sku?: string; cantidad?: number; cantidadContada?: number; de?: string; a?: string; motivo?: string;
  };

  // Ventas automáticas: activar (solo administradores; se hace justo después del
  // conteo) y sincronizar a mano.
  if (b.accion === "activar_ventas" || b.accion === "sincronizar_ventas") {
    const tienda = await getTienda(req);
    if (!tienda) return NextResponse.json({ error: "Tienda Nube no está conectado" }, { status: 400 });
    if (b.accion === "activar_ventas" && !tienda.canales.ml) {
      // Sin Mercado Libre los pedidos de ML quedarían sin descontar: se exige el canal completo.
      return NextResponse.json({ error: "Mercado Libre no está conectado o su conexión venció: reconectalo antes de activar, así el stock descuenta las ventas de los dos canales" }, { status: 400 });
    }
    try {
      if (b.accion === "activar_ventas") {
        if (guard.user.role !== "admin") {
          return NextResponse.json({ error: "Solo un administrador puede activar el descuento automático" }, { status: 403 });
        }
        return NextResponse.json({ resumen: await activarVentas({ ...tienda, usuario: guard.user.name }) });
      }
      return NextResponse.json({ resumen: await sincronizarVentas(tienda) });
    } catch (e) {
      return errorNegocio(e);
    }
  }

  const sku = String(b.sku ?? "").trim().toUpperCase();
  if (!sku) return NextResponse.json({ error: "Falta el SKU" }, { status: 400 });
  const usuario = guard.user.name;
  const motivo = String(b.motivo ?? "").trim();

  try {
    if (b.accion === "devolucion") {
      await conTransaccion(async db => {
        await asegurarEsquemaInventario(db);
        await ingresarDevolucion(db, { storeId, sku, cantidad: Number(b.cantidad), referencia: motivo || "manual", eventId: `devolucion:manual:${crypto.randomUUID()}`, usuario });
      });
    } else if (b.accion === "mover") {
      if (!ESTADOS.includes(b.de as EstadoStock) || !ESTADOS.includes(b.a as EstadoStock)) {
        return NextResponse.json({ error: "Estado inválido" }, { status: 400 });
      }
      if (!motivo) return NextResponse.json({ error: "Indicá el motivo" }, { status: 400 });
      await conTransaccion(async db => {
        await asegurarEsquemaInventario(db);
        await moverEntreEstados(db, { storeId, sku, cantidad: Number(b.cantidad), de: b.de as EstadoStock, a: b.a as EstadoStock, motivo, usuario });
      });
    } else if (b.accion === "recuento") {
      const rec = await conTransaccion(async db => {
        await asegurarEsquemaInventario(db);
        return crearRecuento(db, { storeId, sku, cantidadContada: Number(b.cantidadContada), motivo, usuario });
      });
      return NextResponse.json({ recuento: rec });
    } else {
      return NextResponse.json({ error: "Acción desconocida" }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorNegocio(e);
  }
}

// Body: { id, resolucion: "aprobar" | "rechazar", motivo? } — solo administradores.
export async function PATCH(req: NextRequest) {
  const guard = await requireModule(req, "stock", "/stock");
  if (!guard.ok) return guard.response;
  if (!inventarioV2Activo()) return NextResponse.json({ error: "No disponible" }, { status: 404 });
  if (guard.user.role !== "admin") {
    return NextResponse.json({ error: "Solo un administrador puede aprobar o rechazar un recuento" }, { status: 403 });
  }

  const storeId = await getStoreId(req);
  if (!storeId) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const b = await req.json() as { id?: number; resolucion?: string; motivo?: string };
  if (!b.id || (b.resolucion !== "aprobar" && b.resolucion !== "rechazar")) {
    return NextResponse.json({ error: "Faltan datos: id y resolucion" }, { status: 400 });
  }
  try {
    const recuento = await conTransaccion(db => resolverRecuento(db, {
      storeId, id: Number(b.id), resolucion: b.resolucion as "aprobar" | "rechazar", usuario: guard.user.name, motivo: b.motivo,
    }));
    return NextResponse.json({ recuento });
  } catch (e) {
    return errorNegocio(e);
  }
}
