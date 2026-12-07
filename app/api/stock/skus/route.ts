import { NextRequest, NextResponse } from "next/server";
import { requireModule } from "@/lib/permissions";
import { getTienda } from "@/lib/tiendaActiva";
import { conTransaccion, inventarioV2Activo, asegurarEsquemaInventario } from "@/lib/inventarioTx";
import {
  analizar, cargarEstadoSkus, skusDeTiendaNube, skusDeMercadoLibre, unirObservados,
  crearProducto, definirAlias, definirCombo,
} from "@/lib/conciliacionSkus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Conciliación de SKUs: qué SKUs usan las publicaciones de Tienda Nube y Mercado Libre que el
// stock no conoce, y cómo resolverlos (producto, alias o combo). Solo con INVENTARIO_V2=1.

const error = (e: unknown) => NextResponse.json({ error: e instanceof Error ? e.message : "Error" }, { status: 400 });

export async function GET(req: NextRequest) {
  const guard = await requireModule(req, "stock", "/stock");
  if (!guard.ok) return guard.response;
  if (!inventarioV2Activo()) return NextResponse.json({ error: "No disponible" }, { status: 404 });
  const tienda = await getTienda(req);
  if (!tienda) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  try {
    const tn = tienda.canales.tn ? await skusDeTiendaNube(tienda.storeId, tienda.canales.tn.accessToken) : [];
    const ml = tienda.canales.ml ? await skusDeMercadoLibre(tienda.canales.ml.mlUserId, tienda.canales.ml.accessToken) : [];
    const estado = await conTransaccion(async db => { await asegurarEsquemaInventario(db); return cargarEstadoSkus(db, tienda.storeId); });
    return NextResponse.json({
      ...analizar(unirObservados(tn, ml), estado.stock, estado.kits, estado.alias, estado.kitsDef),
      skusDeStock: estado.stock.map(s => s.sku).sort(),
      mercadoLibre: !!tienda.canales.ml,
    });
  } catch (e) {
    return error(e);
  }
}

// Body: { accion: "producto", sku, nombre? } | { accion: "alias", alias, sku } | { accion: "combo", sku, componentes: [{ sku, cantidad }] }
export async function POST(req: NextRequest) {
  const guard = await requireModule(req, "stock", "/stock");
  if (!guard.ok) return guard.response;
  if (!inventarioV2Activo()) return NextResponse.json({ error: "No disponible" }, { status: 404 });
  const tienda = await getTienda(req);
  if (!tienda) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  const b = await req.json() as { accion?: string; sku?: string; alias?: string; nombre?: string; componentes?: { sku?: string; cantidad?: number }[] };
  const norm = (x?: string) => String(x ?? "").trim().toUpperCase();
  const usuario = guard.user.name;
  try {
    await conTransaccion(async db => {
      await asegurarEsquemaInventario(db);
      if (b.accion === "producto") {
        if (!norm(b.sku)) throw new Error("Falta el SKU");
        await crearProducto(db, { storeId: tienda.storeId, sku: norm(b.sku), nombre: String(b.nombre ?? "").trim(), usuario });
      } else if (b.accion === "alias") {
        if (!norm(b.alias) || !norm(b.sku)) throw new Error("Faltan el alias y el SKU principal");
        await definirAlias(db, { storeId: tienda.storeId, alias: norm(b.alias), sku: norm(b.sku), usuario });
      } else if (b.accion === "combo") {
        const componentes = (b.componentes ?? []).map(c => ({ sku: norm(c.sku), cantidad: Number(c.cantidad) })).filter(c => c.sku);
        if (!norm(b.sku)) throw new Error("Falta el SKU del combo");
        await definirCombo(db, { storeId: tienda.storeId, sku: norm(b.sku), componentes, usuario });
      } else {
        throw new Error("Acción desconocida");
      }
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return error(e);
  }
}
