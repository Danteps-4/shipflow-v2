import type { Queryable } from "./inventario";
import { crearPedido, crearEnvio, crearPago, editarCostosEnvio } from "./abastecimiento";
import type { Plan } from "./abastecimientoImport";

// Escribe en la base el plan armado por planificarImportacion. Se espera que el llamador lo corra dentro de UNA
// transacción (conTransaccion): o se carga todo o no se carga nada.
//
// Deliberadamente NO toca el stock: la mercadería que ya llegó está en el conteo físico y la que falta llegar se
// suma recién al recibirla por escaneo. Solo carga el registro (pedidos, envíos, costos y pagos).

export interface ResultadoCarga { pedidos: number; envios: number; pagos: number }

export async function aplicarPlan(db: Queryable, plan: Plan, p: { storeId: string; usuario: string }): Promise<ResultadoCarga> {
  // Cargar dos veces la misma planilla duplicaría todo: si la tienda ya tiene pedidos, se frena.
  const previos = await db.query(`SELECT count(*)::int AS n FROM abs_pedidos WHERE store_id = $1`, [p.storeId]);
  if (Number(previos.rows[0].n) > 0) throw new Error(`La tienda ${p.storeId} ya tiene pedidos cargados en Abastecimiento: no se importa encima para no duplicar`);

  const idPedido = new Map<number, number>();
  let envios = 0;

  for (const x of plan.pedidos.filter(y => !y.omitido)) {
    // Se conservan en la nota del pedido las advertencias que importan para corregirlo después (no el "llegada vencida").
    const avisos = x.advertencias.filter(a => !a.startsWith("Llegada estimada"));
    const nota = [x.nota, ...avisos].filter(Boolean).join(" · ");
    const id = await crearPedido(db, {
      storeId: p.storeId, fecha: x.fecha, proveedor: "Jean", nota, costoUsd: x.costoUsd,
      lineas: x.lineas.map(l => ({ sku: l.sku, cantidad: l.cantidad })), usuario: p.usuario,
    });
    idPedido.set(x.clave, id);

    if (!x.creaEnvio) continue;
    // El envío lleva todas las unidades del pedido: en la planilla cada fila es un envío completo.
    const linea = (await db.query(`SELECT id, cantidad FROM abs_pedido_lineas WHERE pedido_id = $1 ORDER BY id`, [id])).rows;
    const envioId = await crearEnvio(db, {
      storeId: p.storeId, tracking: x.tracking, transportista: "DHL", estado: "en_transito", eta: x.eta,
      nota: x.tracking ? "" : "Tracking pendiente de corregir (en la planilla estaba repetido)",
      lineas: linea.map(l => ({ pedidoLineaId: Number(l.id), cantidad: Number(l.cantidad) })), usuario: p.usuario,
    });
    await editarCostosEnvio(db, { storeId: p.storeId, id: envioId, declaradoUsd: x.declaradoUsd, impuestosArs: x.impuestosArs });
    envios++;
  }

  for (const g of plan.pagos) {
    const cabecera = plan.pedidos.find(y => y.fila === g.filaCabecera)!;
    await crearPago(db, {
      storeId: p.storeId, fecha: g.fecha || cabecera.fecha, montoUsd: g.montoUsd, comisionUsd: g.comisionUsd, tipoCambio: g.tipoCambio,
      nota: `Importado de la planilla (fila ${g.filaCabecera}). ${g.detalle}`,
      asignaciones: g.asignaciones.map(a => ({ pedidoId: idPedido.get(a.pedidoClave)!, montoUsd: a.montoUsd })), usuario: p.usuario,
    });
  }
  return { pedidos: idPedido.size, envios, pagos: plan.pagos.length };
}
