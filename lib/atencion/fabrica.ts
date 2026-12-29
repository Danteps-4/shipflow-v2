// Único lugar que decide con qué canal se trabaja. Todo canal real sale de acá ya protegido.
import { getValidMlAccessToken } from "../mlTokens";
import type { Queryable } from "../inventario";
import type { Cuenta } from "./consultas";
import type { Canal } from "./canales/tipos";
import { crearCanalMl } from "./canales/mercadolibre";
import { canalDemo, CUENTA_DEMO } from "./canales/demo";
import { conEnvioProtegido, envioActivo } from "./envio";
import { crearAnthropic, type ProveedorIA } from "./ia/proveedor";
import { iaDemo } from "./ia/demo";

const enProduccion = () => process.env.NODE_ENV === "production";

// Preguntas simuladas: solo fuera de producción y solo contra la base de staging.
export const modoDemo = (): boolean =>
  !enProduccion() && process.env.ATENCION_DEMO === "1" && !!process.env.DATABASE_URL && process.env.DATABASE_URL === process.env.STAGING_DATABASE_URL;

export const canalActivo = (): string => (modoDemo() ? "falso" : "mercadolibre");
// Con preguntas simuladas no hay nada real que publicar.
export const puedeEnviar = (): boolean => modoDemo() || envioActivo();

// null = esta copia de ShipFlow no puede hablar con ese canal. Mercado Libre solo se usa desde
// producción: la base de staging tiene una copia del token real, y renovarlo ahí la desconectaría.
export function canalDe(cuenta: Pick<Cuenta, "canal" | "externoId" | "storeId">): Canal | null {
  if (cuenta.canal === "falso") return modoDemo() ? canalDemo() : null;
  if (cuenta.canal === "mercadolibre" && enProduccion()) {
    return conEnvioProtegido(crearCanalMl({ mlUserId: cuenta.externoId, token: () => getValidMlAccessToken(cuenta.storeId) }));
  }
  return null;
}

// null = no hay con qué redactar. Igual que Mercado Libre, la IA real solo se usa desde producción.
export function proveedorIa(): ProveedorIA | null {
  if (modoDemo()) return iaDemo;
  const clave = process.env.ANTHROPIC_API_KEY;
  return enProduccion() && clave ? crearAnthropic({ clave, modelo: process.env.ATENCION_IA_MODELO }) : null;
}

// Da de alta las cuentas conectadas. Solo la primera queda activa: sumar otra cuenta tiene que ser
// una decisión, no una consecuencia de conectarla para ver sus pedidos.
export async function asegurarCuentas(db: Queryable): Promise<void> {
  if (modoDemo()) {
    await db.query(`INSERT INTO atc_cuentas (canal, externo_id, nombre, store_id, activa) VALUES ('falso',$1,'Cuenta de prueba','DEMO',TRUE)
                    ON CONFLICT (canal, externo_id) DO NOTHING`, [CUENTA_DEMO]);
    return;
  }
  await db.query(`INSERT INTO atc_cuentas (canal, externo_id, nombre, store_id, activa)
    SELECT 'mercadolibre', m.ml_user_id, m.nickname, m.store_id,
           NOT EXISTS (SELECT 1 FROM atc_cuentas WHERE canal = 'mercadolibre') AND ROW_NUMBER() OVER (ORDER BY m.connected_at) = 1
    FROM ml_conexiones m
    ON CONFLICT (canal, externo_id) DO UPDATE SET nombre = EXCLUDED.nombre, store_id = EXCLUDED.store_id
      WHERE atc_cuentas.nombre <> EXCLUDED.nombre OR atc_cuentas.store_id <> EXCLUDED.store_id`);
}
