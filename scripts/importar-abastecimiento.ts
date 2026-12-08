// CARGA de la planilla IMPORTACIONES a Abastecimiento. Corre a mano, no es parte de la app.
//
//   DATABASE_URL=... npx tsx scripts/importar-abastecimiento.ts <planilla.tsv> --tienda=6524145             (dry-run: no escribe nada)
//   DATABASE_URL=... npx tsx scripts/importar-abastecimiento.ts <planilla.tsv> --tienda=6524145 --confirmar (recién ahí escribe)
//
// Por defecto es dry-run. No toca el stock (solo el registro de pedidos, envíos, costos y pagos) y se frena si la
// tienda ya tiene pedidos cargados, para no duplicar si se corre dos veces. Todo va en UNA transacción.

import { readFileSync } from "node:fs";
import { planificarImportacion } from "../lib/abastecimientoImport";
import { aplicarPlan } from "../lib/abastecimientoImportar";
import { conTransaccion, asegurarEsquemaInventario, cerrarConexiones } from "../lib/inventarioTx";
import { migrarAbastecimiento, leerAbastecimiento } from "../lib/abastecimiento";

const args = process.argv.slice(2);
const opcion = (k: string) => args.find(a => a.startsWith(`--${k}=`))?.split("=")[1];
const ruta = args.find(a => !a.startsWith("--"));
const tienda = opcion("tienda");
const confirmar = args.includes("--confirmar");
const usd = (n: number) => `USD ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function main() {
  if (!ruta || !tienda) { console.error("Uso: npx tsx scripts/importar-abastecimiento.ts <planilla.tsv> --tienda=<store_id> [--confirmar]"); process.exit(1); }
  const plan = planificarImportacion(readFileSync(ruta, "utf8"));
  const r = plan.resumen;
  console.log(`Tienda: ${tienda} · ${confirmar ? "ESCRIBE EN LA BASE" : "dry-run (no escribe nada)"}`);
  console.log(`Pedidos: ${r.pedidos} (${r.envios} como envío) · transferencias: ${plan.pagos.length} (${r.pagosARevisar} para revisar) · omitidos: ${r.omitidos}`);
  console.log(`Costo ${usd(r.costoUsd)} · pagado ${usd(r.pagadoUsd)} · deuda ${usd(r.saldoUsd)} · comisiones ${usd(r.comisionesUsd)}`);
  if (!confirmar) { console.log("Nada se escribió. Agregá --confirmar para cargar."); return; }

  const res = await conTransaccion(async db => {
    await asegurarEsquemaInventario(db);
    await migrarAbastecimiento(db);
    const hecho = await aplicarPlan(db, plan, { storeId: tienda, usuario: "Carga de planilla" });
    const a = await leerAbastecimiento(db, tienda);
    // Control: lo guardado tiene que coincidir con el plan, o se revierte todo.
    if (Math.abs(a.deuda.saldoUsd - r.saldoUsd) > 0.05) throw new Error(`La deuda guardada (${a.deuda.saldoUsd}) no coincide con la del plan (${r.saldoUsd}): se revierte`);
    return { hecho, deuda: a.deuda };
  });
  console.log(`Cargado: ${res.hecho.pedidos} pedidos, ${res.hecho.envios} envíos, ${res.hecho.pagos} transferencias.`);
  console.log(`Deuda en el sistema: ${usd(res.deuda.saldoUsd)} · comisiones ${usd(res.deuda.comisionesUsd)} · impuestos ARS ${res.deuda.impuestosArs.toLocaleString("es-AR")}`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => cerrarConexiones());
