import { conTransaccion } from "./inventarioTx";
import { getBaseVentas, definirBaseVentas, restaurarBaseVentas, marcarSync, BaseVentas } from "./inventario";
import { sincronizarVentasTn, ResumenSync } from "./ventasTn";
import { sincronizarVentasMl } from "./ventasMl";

// Activación y sincronización de las ventas automáticas de TODOS los canales
// (Tienda Nube y Mercado Libre) con un solo punto de partida por tienda.

export interface CanalesVentas {
  tn?: { accessToken: string; tnStoreId?: string };
  ml?: { accessToken: string; mlUserId: string };
}
export interface ResumenVentas { tn?: ResumenSync; ml?: ResumenSync }

const enCurso = new Map<string, Promise<ResumenVentas>>();
const ultimaAuto = new Map<string, number>();

// Evita dos sincronizaciones a la vez de la misma tienda (aviso en vivo + botón +
// apertura de pantalla); la segunda espera y comparte el resultado de la primera.
async function unaSolaVez(storeId: string, tarea: () => Promise<ResumenVentas>): Promise<ResumenVentas> {
  const activa = enCurso.get(storeId);
  if (activa) return activa;
  const p = tarea().finally(() => enCurso.delete(storeId));
  enCurso.set(storeId, p);
  return p;
}

export async function leerBase(storeId: string, conexion?: string): Promise<BaseVentas | null> {
  return conTransaccion(db => getBaseVentas(db, storeId), conexion);
}

function exigirCanal(canales: CanalesVentas) {
  if (!canales.tn && !canales.ml) throw new Error("No hay ninguna tienda conectada (Tienda Nube o Mercado Libre) para tomar las ventas");
}

// Activa el descuento automático: fija el punto de partida AHORA (hay que hacerlo
// justo después del conteo físico) y toma los pedidos pagados que todavía no
// salieron, que siguen en el depósito. Si algo falla se deshace por completo.
export async function activarVentas(opts: {
  storeId: string; usuario: string; canales: CanalesVentas; conexion?: string;
}): Promise<ResumenVentas> {
  exigirCanal(opts.canales);
  return unaSolaVez(opts.storeId, async () => {
    const previa = await leerBase(opts.storeId, opts.conexion);
    const desde = await conTransaccion(db => definirBaseVentas(db, { storeId: opts.storeId, usuario: opts.usuario }), opts.conexion);
    try {
      const resumen: ResumenVentas = {};
      if (opts.canales.tn) resumen.tn = await sincronizarVentasTn({ storeId: opts.storeId, ...opts.canales.tn, modo: "base", desde, conexion: opts.conexion });
      if (opts.canales.ml) resumen.ml = await sincronizarVentasMl({ storeId: opts.storeId, ...opts.canales.ml, modo: "base", desde, conexion: opts.conexion });
      const errores = (resumen.tn?.errores ?? 0) + (resumen.ml?.errores ?? 0);
      if (errores > 0) {
        throw new Error(`${errores} pedido(s) dieron error al activar, así que no se activó. Volvé a intentarlo: lo ya descontado no se repite.`);
      }
      await conTransaccion(async db => {
        if (resumen.tn) await marcarSync(db, opts.storeId, desde, "tn");
        if (resumen.ml) await marcarSync(db, opts.storeId, desde, "ml");
      }, opts.conexion);
      return resumen;
    } catch (e) {
      // Sin la corrida de partida completa el sistema creería estar activo sin haber
      // descontado los pedidos pendientes: se deshace el punto de partida.
      await conTransaccion(db => restaurarBaseVentas(db, opts.storeId, previa), opts.conexion);
      throw e;
    }
  });
}

// Trae los pedidos que cambiaron desde la última vez en cada canal y los aplica.
export async function sincronizarVentas(opts: {
  storeId: string; canales: CanalesVentas; conexion?: string;
}): Promise<ResumenVentas> {
  exigirCanal(opts.canales);
  return unaSolaVez(opts.storeId, async () => {
    const base = await leerBase(opts.storeId, opts.conexion);
    if (!base) throw new Error("Todavía no se activó el descuento automático de ventas");
    const resumen: ResumenVentas = {};
    // Cada canal lleva su propia marca: si falla no avanza y se reintenta la misma ventana.
    const inicioTn = new Date();
    if (opts.canales.tn) {
      resumen.tn = await sincronizarVentasTn({ storeId: opts.storeId, ...opts.canales.tn, modo: "incremental", desde: base.desde, ultimaSync: base.ultimaSync, conexion: opts.conexion });
      if (resumen.tn.errores === 0) await conTransaccion(db => marcarSync(db, opts.storeId, inicioTn, "tn"), opts.conexion);
    }
    const inicioMl = new Date();
    if (opts.canales.ml) {
      resumen.ml = await sincronizarVentasMl({ storeId: opts.storeId, ...opts.canales.ml, modo: "incremental", desde: base.desde, ultimaSync: base.ultimaSyncMl, conexion: opts.conexion });
      if (resumen.ml.errores === 0) await conTransaccion(db => marcarSync(db, opts.storeId, inicioMl, "ml"), opts.conexion);
    }
    return resumen;
  });
}

// Respaldo del aviso en tiempo real, sin bloquear: como mucho una vez cada 2 minutos por tienda.
export function sincronizarEnSegundoPlano(opts: { storeId: string; canales: CanalesVentas }): void {
  if (Date.now() - (ultimaAuto.get(opts.storeId) ?? 0) < 120_000 || enCurso.has(opts.storeId)) return;
  ultimaAuto.set(opts.storeId, Date.now());
  sincronizarVentas(opts).catch(e => console.error("[ventas] sincronización automática:", e instanceof Error ? e.message : e));
}
