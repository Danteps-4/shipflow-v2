import { NextRequest } from "next/server";
import { readTokens } from "./tnTokens";
import { getSessionUserId } from "./getSessionUser";
import { getMlConexionByStoreId } from "./mlDb";
import { getValidMlAccessToken } from "./mlTokens";
import type { CanalesVentas } from "./ventas";

// La tienda activa del usuario y los canales de venta conectados (Tienda Nube y Mercado Libre).
export async function getTienda(req: NextRequest): Promise<{ storeId: string; canales: CanalesVentas } | null> {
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
    console.error("[tienda] Mercado Libre no disponible:", e instanceof Error ? e.message : e);
  }
  return { storeId, canales };
}
