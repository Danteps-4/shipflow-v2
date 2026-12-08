// SIMULACIÓN de la carga de la planilla IMPORTACIONES a Abastecimiento. No escribe NADA en ninguna base:
// lee el texto de la planilla, arma el plan (lib/abastecimientoImport.ts) y genera un informe en Markdown.
// Si hay DATABASE_URL, además hace un SELECT para saber qué SKUs ya existen en el stock de la tienda.
//
//   npx tsx scripts/simular-importacion-abastecimiento.ts <planilla.tsv> [informe.md] [--tienda=6524145] [--hoy=2026-12-08]

import { readFileSync, writeFileSync } from "node:fs";
import { planificarImportacion } from "../lib/abastecimientoImport";

const args = process.argv.slice(2);
const opcion = (k: string) => args.find(a => a.startsWith(`--${k}=`))?.split("=")[1];
const posicionales = args.filter(a => !a.startsWith("--"));
const [rutaTsv, rutaInforme = "simulacion-importacion-abastecimiento.md"] = posicionales;
if (!rutaTsv) { console.error("Uso: npx tsx scripts/simular-importacion-abastecimiento.ts <planilla.tsv> [informe.md]"); process.exit(1); }

const tienda = opcion("tienda") ?? "6524145";
const hoy = opcion("hoy") ?? new Date().toISOString().slice(0, 10);
const usd = (n: number) => `USD ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmt = (f: string | null) => (f ? `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}` : "—");
const diasAtraso = (eta: string | null) => (eta && eta < hoy ? Math.round((Date.parse(hoy) - Date.parse(eta)) / 86400000) : 0);

async function skusExistentes(): Promise<Set<string> | null> {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  try {
    const { neon } = await import("@neondatabase/serverless");
    const filas = await neon(url)`SELECT sku FROM stock WHERE store_id = ${tienda}`;
    return new Set(filas.map(f => String(f.sku)));
  } catch { return null; }
}

async function main() {
  const plan = planificarImportacion(readFileSync(rutaTsv, "utf8"), { hoy });
  const existentes = await skusExistentes();
  const r = plan.resumen;
  const salida: string[] = [];
  const w = (s = "") => salida.push(s);

  w(`# Simulación de carga: planilla IMPORTACIONES → Abastecimiento`);
  w();
  w(`> **Es solo una simulación: no se escribió nada en ninguna base de datos.** Fecha de referencia: ${fmt(hoy)}. Tienda: ${tienda}.`);
  w();
  w(`## Resumen`);
  w();
  w(`| | |`); w(`|---|---|`);
  w(`| Pedidos a crear | **${r.pedidos}** (${r.envios} también como envío: ${r.conTracking} con tracking${r.envios > r.conTracking ? ` + ${r.envios - r.conTracking} sin tracking pero con impuestos ya pagados` : ""}; el resto queda "con Jean") |`);
  w(`| Pedidos omitidos | ${r.omitidos} |`);
  w(`| Costo total que cobra Jean (DAP) | ${usd(r.costoUsd)} |`);
  w(`| Pagado a Jean (sin comisión) | ${usd(r.pagadoUsd)} |`);
  w(`| **Deuda con Jean que calcularía el sistema** | **${usd(r.saldoUsd)}** (tu planilla dice USD 112,614.16) |`);
  w(`| Comisiones pagadas | ${usd(r.comisionesUsd)} |`);
  w(`| Transferencias a crear | ${plan.pagos.length} (${r.pagosARevisar} para revisar) |`);
  w();

  w(`## Pedidos`);
  w();
  w(`| # | Fila | Fecha | Tracking | Productos | DAP | Pagado | Saldo | Llegada est. | Observaciones |`);
  w(`|---|---|---|---|---|---|---|---|---|---|`);
  const pagadoPorClave = new Map<number, number>();
  for (const g of plan.pagos) for (const a of g.asignaciones) pagadoPorClave.set(a.pedidoClave, (pagadoPorClave.get(a.pedidoClave) ?? 0) + a.montoUsd);
  for (const p of plan.pedidos) {
    const prods = p.lineas.map(l => `${l.cantidad} ${l.sku}${l.sku !== l.original.toUpperCase().replace(/\s+/g, "") && l.original.toUpperCase() !== l.sku ? ` _(${l.original})_` : ""}`).join(", ") || "—";
    const pag = pagadoPorClave.get(p.clave) ?? 0;
    const saldo = (p.costoUsd ?? 0) - pag;
    const atraso = p.tracking ? diasAtraso(p.eta) : 0;
    const obs = [...p.advertencias.filter(a => !a.startsWith("Llegada estimada")), atraso > 0 ? `${atraso} d. pasada la llegada estimada` : ""].filter(Boolean).join("; ");
    w(`| ${p.clave} | ${p.fila} | ${fmt(p.fecha)} | ${p.tracking ?? "_sin tracking_"} | ${prods} | ${p.costoUsd == null ? "—" : usd(p.costoUsd)} | ${p.omitido ? "—" : usd(pag)} | ${p.omitido ? "—" : usd(saldo)} | ${fmt(p.eta)} | ${p.omitido ? "**OMITIDO** · " : ""}${obs} |`);
  }
  w();

  w(`## Transferencias propuestas`);
  w();
  w(`| Fila | Transferido | Comisión | TC | Cubre pedidos | Estado |`);
  w(`|---|---|---|---|---|---|`);
  for (const g of plan.pagos) {
    w(`| ${g.filaCabecera} | ${usd(g.montoUsd)} | ${usd(g.comisionUsd)} (${(g.comisionUsd / (g.montoUsd - g.comisionUsd) * 100).toFixed(2)}%) | ${g.tipoCambio ?? "—"} | #${g.cubreClaves.join(", #")} | ${g.estado === "ok" ? "✅" : "⚠️"} ${g.detalle} |`);
  }
  w();

  w(`## Para revisar`);
  w();
  for (const a of plan.advertencias) w(`- ${a}`);
  for (const g of plan.pagos.filter(x => x.estado === "revisar")) w(`- Fila ${g.filaCabecera}: ${g.detalle}`);
  const conNota = plan.pedidos.filter(p => /\$/.test(p.nota));
  for (const p of conNota) w(`- Fila ${p.fila}: la nota "${p.nota}" parece un importe suelto; se guarda como nota del pedido sin interpretarla.`);
  w();

  w(`## SKUs`);
  w();
  const skus = new Map<string, number>();
  for (const p of plan.pedidos.filter(x => !x.omitido)) for (const l of p.lineas) skus.set(l.sku, (skus.get(l.sku) ?? 0) + l.cantidad);
  w(`| SKU | Unidades pedidas en total | ${existentes ? "¿Existe en el stock?" : ""} |`);
  w(`|---|---|---|`);
  for (const [sku, cant] of [...skus].sort()) w(`| ${sku} | ${cant} | ${existentes ? (existentes.has(sku) ? "sí" : "**no** (se crea al recibir)") : ""} |`);
  w();

  const enviosAbiertos = plan.pedidos.filter(p => !p.omitido && p.tracking);
  w(`## Envíos con tracking (${enviosAbiertos.length})`);
  w();
  w(`Todos figurarían **"en tránsito"** y, como su llegada estimada ya pasó, como atrasados. Hay que decirme cuáles siguen sin llegar al depósito: los demás se cargan como *recibidos, ya contados* (sin sumar stock).`);
  w();
  writeFileSync(rutaInforme, salida.join("\n"), "utf8");
  console.log(`Informe escrito en ${rutaInforme}`);
  console.log(JSON.stringify(plan.resumen));
  for (const a of plan.advertencias) console.log("-", a);
  for (const g of plan.pagos.filter(x => x.estado === "revisar")) console.log("- REVISAR fila", g.filaCabecera, g.detalle);
}

main().catch(e => { console.error(e); process.exit(1); });
