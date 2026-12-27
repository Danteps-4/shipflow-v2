import { Pool, neonConfig } from "@neondatabase/serverless";
import ws from "ws";
import { migrarInventario, type Queryable } from "./inventario";

// Transacciones reales (BEGIN/COMMIT) sobre Neon. El driver `neon()` por HTTP
// que usa el resto de la app no las soporta entre consultas separadas; esto
// usa el Pool por WebSocket del mismo paquete, que en Node necesita `ws`.
neonConfig.webSocketConstructor = ws;

const pools = new Map<string, Pool>();

function getPool(connectionString: string): Pool {
  let pool = pools.get(connectionString);
  if (!pool) {
    pool = new Pool({ connectionString, max: 5 });
    // Sin esto, que la base cierre una conexión ociosa es una excepción no capturada.
    pool.on("error", (e: Error) => console.error("[db] se cortó una conexión ociosa:", e.message));
    pools.set(connectionString, pool);
  }
  return pool;
}

// Ejecuta `fn` dentro de una transacción: si lanza, se hace ROLLBACK y no
// queda ningún cambio a medias. Por defecto usa DATABASE_URL; los scripts de
// prueba pasan explícitamente la URL de staging.
const ES_REINTENTABLE = new Set(["40P01", "40001"]); // deadlock detectado / fallo de serialización

// Ejecuta `fn` dentro de una transacción: si lanza, se hace ROLLBACK y no
// queda ningún cambio a medias. Por defecto usa DATABASE_URL; los scripts de
// prueba pasan explícitamente la URL de staging. Si la base aborta la
// transacción por un bloqueo cruzado con otra (deadlock), se reintenta sola:
// `fn` solo hace consultas, así que repetirla desde cero es seguro.
export async function conTransaccion<T>(
  fn: (db: Queryable) => Promise<T>,
  connectionString: string | undefined = process.env.DATABASE_URL,
): Promise<T> {
  if (!connectionString) throw new Error("No hay cadena de conexión: DATABASE_URL no está configurada.");
  for (let intento = 1; ; intento++) {
    const client = await getPool(connectionString).connect();
    // Un corte entre dos consultas llega como evento suelto; la consulta siguiente ya falla y hace el rollback.
    const alCortarse = (e: Error) => console.error("[db] se cortó la conexión en una transacción:", e.message);
    client.on("error", alCortarse);
    try {
      await client.query("BEGIN");
      const resultado = await fn(client as unknown as Queryable);
      await client.query("COMMIT");
      return resultado;
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch { /* la conexión ya cayó: nada más que hacer */ }
      const codigo = (e as { code?: string }).code;
      if (intento < 5 && codigo && ES_REINTENTABLE.has(codigo)) {
        await new Promise(r => setTimeout(r, 25 * intento + Math.random() * 50));
        continue;
      }
      throw e;
    } finally {
      client.removeListener("error", alCortarse);
      client.release();
    }
  }
}

export async function cerrarConexiones(): Promise<void> {
  await Promise.all([...pools.values()].map(p => p.end()));
  pools.clear();
}

// Interruptor del motor de inventario nuevo. Apagado por defecto: con
// INVENTARIO_V2 distinto de "1" todo funciona exactamente como antes. Se
// prende en Railway recién después de validarlo.
export function inventarioV2Activo(): boolean {
  return process.env.INVENTARIO_V2 === "1";
}

let esquemaInventarioListo = false;

// Crea (si faltan) las columnas y la tabla del motor nuevo. Solo agrega, es
// idempotente, y se corre una vez por proceso la primera vez que se lo usa.
export async function asegurarEsquemaInventario(db: Queryable): Promise<void> {
  if (esquemaInventarioListo) return;
  await migrarInventario(db);
  esquemaInventarioListo = true;
}
