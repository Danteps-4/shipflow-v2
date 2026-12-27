import { getMlConexionByStoreId, updateMlTokens, type MlConexion } from "./mlDb";
import { conTransaccion } from "./inventarioTx";
import type { Queryable } from "./inventario";

const ML_TOKEN_URL = "https://api.mercadolibre.com/oauth/token";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
// Holgado a propósito: si se corta la espera cuando ML ya rotó el token, el nuevo se pierde.
const TIMEOUT_MS = 30_000;

interface TokensNuevos { access: string; refresh: string; refreshAnterior: string; expiraEn: Date }

// Lo que necesita para funcionar; los tests lo reemplazan para no tocar Mercado Libre.
export interface DepsToken {
  leer: (storeId: string) => Promise<Pick<MlConexion, "access_token" | "expires_at"> | null>;
  transaccion: <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;
  // Guardado de emergencia, por fuera de la transacción.
  guardar: (storeId: string, t: TokensNuevos) => Promise<void>;
  fetch: typeof fetch;
}

const vigente = (expiresAt: unknown) => Date.now() < new Date(expiresAt as string).getTime() - REFRESH_MARGIN_MS;

async function pedirTokens(deps: DepsToken, refreshAnterior: string): Promise<TokensNuevos | null> {
  const res = await deps.fetch(ML_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: process.env.ML_CLIENT_ID ?? "",
      client_secret: process.env.ML_CLIENT_SECRET ?? "",
      refresh_token: refreshAnterior,
    }),
    cache: "no-store", // que Next nunca guarde credenciales en su caché de fetch
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    console.error("[mlTokens] refresh failed:", res.status, await res.text());
    return null;
  }
  const data = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!data.access_token || !Number.isFinite(data.expires_in)) {
    console.error("[mlTokens] respuesta de refresco incompleta");
    return null;
  }
  return {
    access: data.access_token,
    refresh: data.refresh_token || refreshAnterior,
    refreshAnterior,
    expiraEn: new Date(Date.now() + data.expires_in! * 1000),
  };
}

async function renovar(deps: DepsToken, storeId: string): Promise<string | null> {
  // Fuera de la transacción: si esta se repite o se corta, no hay que volver a gastar el refresh token.
  const obtenido: { tokens?: TokensNuevos } = {};
  try {
    return await deps.transaccion(async db => {
      if (!obtenido.tokens) {
        await db.query(`SET LOCAL lock_timeout = '${TIMEOUT_MS + 5_000}ms'`);
        const { rows } = await db.query(
          `SELECT access_token, refresh_token, expires_at FROM ml_conexiones WHERE store_id = $1 FOR UPDATE`,
          [storeId],
        );
        const actual = rows[0];
        if (!actual) return null;
        // Mientras esperábamos el bloqueo, otro proceso pudo haberlo refrescado.
        if (vigente(actual.expires_at)) return actual.access_token as string;
        const nuevos = await pedirTokens(deps, actual.refresh_token as string);
        if (!nuevos) return null;
        obtenido.tokens = nuevos;
      }
      const t = obtenido.tokens;
      await db.query(
        `UPDATE ml_conexiones SET access_token = $2, refresh_token = $3, expires_at = $4 WHERE store_id = $1 AND refresh_token = $5`,
        [storeId, t.access, t.refresh, t.expiraEn.toISOString(), t.refreshAnterior],
      );
      return t.access;
    });
  } catch (e) {
    const t = obtenido.tokens;
    if (!t) throw e;
    // ML ya entregó tokens nuevos y el viejo no sirve más: hay que guardarlos sí o sí.
    for (let intento = 1; intento <= 3; intento++) {
      try { await deps.guardar(storeId, t); return t.access; }
      catch { await new Promise(r => setTimeout(r, 300 * intento)); }
    }
    console.error(`[mlTokens] no se pudo guardar el token renovado de la tienda ${storeId}: habrá que reconectar Mercado Libre.`, e);
    return t.access;
  }
}

// ML rota el refresh_token en cada refresh: hay que persistir el nuevo, el viejo queda invalidado.
// Si dos refrescaran a la vez, el segundo usaría un token ya gastado. Dos protecciones:
//   • en este proceso, los pedidos simultáneos comparten un único refresco (y una única conexión:
//     si cada uno esperara el bloqueo por su cuenta, agotarían el pool que usa el inventario);
//   • entre procesos (dos instancias durante un deploy, un script), la fila bloqueada.
export function crearLectorDeToken(deps: DepsToken): (storeId: string) => Promise<string | null> {
  const enCurso = new Map<string, Promise<string | null>>();
  return async storeId => {
    const conexion = await deps.leer(storeId);
    if (!conexion) return null;
    if (vigente(conexion.expires_at)) return conexion.access_token;
    let refresco = enCurso.get(storeId);
    if (!refresco) {
      refresco = renovar(deps, storeId).finally(() => enCurso.delete(storeId));
      enCurso.set(storeId, refresco);
    }
    return refresco;
  };
}

// Devuelve un access_token vigente para la conexión ML de la tienda, refrescándolo si está por vencer.
export const getValidMlAccessToken = crearLectorDeToken({
  leer: getMlConexionByStoreId,
  transaccion: fn => conTransaccion(fn),
  guardar: (storeId, t) => updateMlTokens(storeId, t.refreshAnterior, t.access, t.refresh, t.expiraEn),
  fetch: (...a) => fetch(...a),
});
