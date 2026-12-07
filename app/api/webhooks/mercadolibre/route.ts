import { NextRequest, NextResponse } from "next/server";
import { getMlConexionByMlUserId } from "@/lib/mlDb";
import { getValidMlAccessToken } from "@/lib/mlTokens";
import { inventarioV2Activo } from "@/lib/inventarioTx";
import { aplicarVentaMlPorId } from "@/lib/ventasMl";

export const runtime = "nodejs";

// Mercado Libre exige una respuesta rápida: se contesta 200 enseguida y el
// descuento/reposición del stock se procesa por detrás. Solo actúa con el motor
// de inventario nuevo prendido y después de definido el punto de partida; si
// algo falla, la sincronización de la pantalla Inventario lo levanta luego.
async function procesar(userId: string, orderId: string) {
  const conexion = await getMlConexionByMlUserId(userId);
  if (!conexion) return;
  const accessToken = await getValidMlAccessToken(conexion.store_id);
  if (!accessToken) return;
  await aplicarVentaMlPorId({ storeId: conexion.store_id, accessToken, orderId });
}

export async function POST(req: NextRequest) {
  let body: { topic?: string; resource?: string; user_id?: number | string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const orderId = /^\/orders\/(\d+)/.exec(body.resource ?? "")?.[1];
  if (inventarioV2Activo() && body.user_id && orderId && (body.topic ?? "").startsWith("orders")) {
    procesar(String(body.user_id), orderId).catch(e =>
      console.error("[webhook mercadolibre] no se pudo aplicar la venta al stock:", e instanceof Error ? e.message : e));
  }
  return NextResponse.json({ ok: true });
}
