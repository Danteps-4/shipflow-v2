// Planificador de la carga de la planilla IMPORTACIONES (pestaña de pedidos a Jean) al módulo Abastecimiento.
// Es PURO: recibe el texto pegado de la planilla (TSV) y devuelve el plan de qué se crearía (pedidos, envíos,
// pagos) con las advertencias de todo lo dudoso. No toca ninguna base de datos; la carga real es otro paso.
//
// Columnas de la planilla: fecha | tracking | cantidad | producto | DAP | Pagué | TC | declarado | impuestos ARS |
// total ARS | llegada estimada | días | nota. Una fila con fecha abre un pedido; las filas siguientes sin fecha son
// más productos del mismo pedido.

export interface LineaPlan { sku: string; cantidad: number; original: string }
export interface PedidoPlan {
  clave: number; fila: number; fecha: string; tracking: string | null; lineas: LineaPlan[];
  costoUsd: number | null; pct: number; declaradoUsd: number | null; impuestosArs: number | null; eta: string | null; nota: string;
  advertencias: string[]; omitido: boolean;
  creaEnvio: boolean; // tiene tracking, o ya pagó impuestos de aduana (o sea que viajó aunque falte el tracking)
}
export interface AsignacionPlan { pedidoClave: number; montoUsd: number }
export interface PagoPlan {
  filaCabecera: number; fecha: string; montoUsd: number; comisionUsd: number; tipoCambio: number | null;
  asignaciones: AsignacionPlan[]; cubreClaves: number[]; ajusteUsd: number; // ajuste = diferencia entre lo transferido y lo esperado
  estado: "ok" | "revisar"; detalle: string;
}
export interface Plan {
  pedidos: PedidoPlan[]; pagos: PagoPlan[]; advertencias: string[];
  resumen: { pedidos: number; omitidos: number; conTracking: number; sinTracking: number; envios: number; costoUsd: number; pagadoUsd: number; saldoUsd: number; comisionesUsd: number; pagosARevisar: number };
}

// Producto de la planilla → SKU. Un producto que no está acá se avisa y no se importa.
const SKU_POR_PRODUCTO: Record<string, string> = {
  "ABS": "ABDOMEN", "ABS+BRAZOS": "ABDOMEN-BRAZOS", "GLUTEOS": "GLUTEOS", "LUMBAR": "LUMBAR", "CERVICAL": "CERVICAL",
  "RODILLERA": "RODILLERA", "MUESTRAS": "MUESTRAS", "BRAZOS": "BRAZOS", "MUSLOS": "MUSLOS", "PANTORILLAS": "PANTORRILLAS",
  "PANTORRILLAS": "PANTORRILLAS", "DESCOMPRESOR": "DESCOMPRESOR",
};
// Productos que el usuario indicó que no hay que tener en cuenta.
const IGNORAR = new Set(["NEGRO"]);

const num = (t: string | undefined): number | null => {
  const s = (t ?? "").trim().replace(/[$\s]/g, "").replace(/,/g, "");
  if (!s) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
};
const redondear = (x: number) => Math.round(x * 100) / 100;

// Al repartir un monto en partes proporcionales y redondear cada una, la suma puede correrse unos centavos:
// la diferencia se le carga a la última parte para que cierre exacto.
function cerrarCentavos(partes: number[], objetivo: number): number[] {
  if (partes.length === 0) return partes;
  const r = [...partes];
  r[r.length - 1] = redondear(r[r.length - 1] + (objetivo - r.reduce((t, x) => t + x, 0)));
  return r;
}

export function fechaISO(t: string): string | null {
  const m = t.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

// "GLUTEOS + CyTx3000" → GLUTEOS (CyTx es la caja en la que viene y se queda en China).
export function skuDeProducto(texto: string): { sku: string | null; ignorar: boolean } {
  const limpio = texto.toUpperCase().replace(/\s*\+\s*CYTX\d*/g, "").replace(/\s+/g, "").trim();
  if (IGNORAR.has(limpio)) return { sku: null, ignorar: true };
  return { sku: SKU_POR_PRODUCTO[limpio] ?? null, ignorar: false };
}

// "Pague el 50%" / "Pague el 60%" → fracción del DAP que se pagó en esa transferencia. Sin nota = se pagó todo.
function porcentajeDeNota(nota: string): number {
  const m = nota.match(/(\d{2,3})\s*%/);
  return m ? Number(m[1]) / 100 : 1;
}

export function planificarImportacion(tsv: string, opts: { hoy?: string } = {}): Plan {
  const advertencias: string[] = [];
  const pedidos: PedidoPlan[] = [];

  tsv.split(/\r?\n/).forEach((linea, i) => {
    const c = linea.split("\t");
    const cantidad = Number((c[2] ?? "").trim());
    if (!Number.isInteger(cantidad) || cantidad <= 0) return; // encabezados, vacíos y "DEUDA TOTAL"
    const producto = (c[3] ?? "").trim();
    const prod = skuDeProducto(producto);
    const fila = i + 1;

    if ((c[0] ?? "").trim()) {
      const fecha = fechaISO(c[0]);
      const p: PedidoPlan = {
        clave: pedidos.length + 1, fila, fecha: fecha ?? "", tracking: (c[1] ?? "").trim() || null, lineas: [],
        costoUsd: num(c[4]), pct: porcentajeDeNota(c[12] ?? ""), declaradoUsd: num(c[7]), impuestosArs: num(c[8]),
        eta: fechaISO(c[10] ?? ""), nota: (c[12] ?? "").trim(), advertencias: [], omitido: false, creaEnvio: false,
      };
      if (!fecha) { p.advertencias.push(`Fecha inválida "${c[0]}"`); p.omitido = true; }
      if (!(p.costoUsd && p.costoUsd > 0)) p.advertencias.push("No tiene DAP (costo) cargado");
      pedidos.push(p);
    }
    const actual = pedidos[pedidos.length - 1];
    if (!actual) return;
    if (prod.ignorar) { actual.advertencias.push(`Producto "${producto}" ignorado por indicación del usuario`); return; }
    if (!prod.sku) { actual.advertencias.push(`Producto desconocido "${producto}" (${cantidad} u.): no se importa esa línea`); return; }
    const previa = actual.lineas.find(l => l.sku === prod.sku);
    if (previa) { previa.cantidad += cantidad; previa.original += ` + ${producto}`; } else actual.lineas.push({ sku: prod.sku, cantidad, original: producto });
  });

  // Un pedido sin ninguna línea importable (por ejemplo solo "NEGRO") se omite entero.
  for (const p of pedidos) {
    if (p.lineas.length === 0 && !p.omitido) { p.omitido = true; p.advertencias.push("Sin productos importables: se omite el pedido completo"); }
  }

  // Tracking repetido: según el usuario es un error en la planilla. Se conserva en el primero y el repetido queda sin tracking.
  const vistos = new Map<string, PedidoPlan>();
  for (const p of pedidos.filter(x => !x.omitido && x.tracking)) {
    const previo = vistos.get(p.tracking!);
    if (previo) {
      p.advertencias.push(`Tracking ${p.tracking} repetido (ya figura en el pedido de la fila ${previo.fila}): queda SIN tracking, corregilo cuando lo tengas`);
      advertencias.push(`Tracking repetido ${p.tracking}: filas ${previo.fila} y ${p.fila}`);
      p.tracking = null;
    } else vistos.set(p.tracking!, p);
  }

  for (const p of pedidos) p.creaEnvio = !p.omitido && (!!p.tracking || p.impuestosArs !== null);

  // Pagos. La columna "Pagué" aparece en la primera fila de un grupo de pedidos que se pagaron con la misma transferencia;
  // los pedidos siguientes sin "Pagué" pertenecen a ese grupo hasta que aparece la próxima transferencia.
  const filasPorFila = new Map<number, string[]>();
  tsv.split(/\r?\n/).forEach((l, i) => filasPorFila.set(i + 1, l.split("\t")));
  const cabeceras = pedidos.filter(p => !p.omitido && num(filasPorFila.get(p.fila)?.[5]) !== null);
  const pagos: PagoPlan[] = [];
  const vigentes = pedidos.filter(p => !p.omitido);

  for (let h = 0; h < cabeceras.length; h++) {
    const cab = cabeceras[h];
    const f = filasPorFila.get(cab.fila)!;
    const monto = num(f[5])!;
    const tc = num(f[6]);
    const desde = vigentes.indexOf(cab);
    const hasta = h + 1 < cabeceras.length ? vigentes.indexOf(cabeceras[h + 1]) : vigentes.length;
    const grupo = vigentes.slice(desde, hasta);

    // Se prueba primero el porcentaje que dicen las notas de cada pedido y, si no cuadra, un porcentaje único para todo
    // el grupo (100 %, 50 % o 60 %): hay pedidos pagados al 50 % cuya nota quedó vacía.
    const intentos: { pcts: number[]; supuesto: boolean }[] = [{ pcts: grupo.map(g => g.pct), supuesto: false }];
    for (const u of [1, 0.5, 0.6]) if (!grupo.every(g => g.pct === u)) intentos.push({ pcts: grupo.map(() => u), supuesto: true });
    const evaluar = (pcts: number[]) => {
      const esperado = grupo.map((g, k) => redondear((g.costoUsd ?? 0) * pcts[k]));
      const suma = redondear(esperado.reduce((t, x) => t + x, 0));
      return { esperado, suma, c: suma > 0 ? monto / suma - 1 : NaN };
    };
    const encaja = (c: number) => c >= -0.005 && c <= 0.05;
    let elegido = intentos[0], ev = evaluar(elegido.pcts);
    for (const it of intentos) { const e = evaluar(it.pcts); if (encaja(e.c)) { elegido = it; ev = e; break; } }
    const { esperado, suma: sumaEsperada, c: comisionImplicita } = ev;
    const cuadra = encaja(comisionImplicita);

    // Un monto idéntico al de la transferencia anterior es normal si cada pedido tiene su propio pago (dos envíos iguales),
    // pero si además no cuadra con sus pedidos es una fila copiada.
    const anterior = pagos[pagos.length - 1];
    if (!cuadra && anterior && anterior.montoUsd === monto && anterior.tipoCambio === tc) {
      advertencias.push(`Fila ${cab.fila}: repite la misma transferencia de la fila ${anterior.filaCabecera} (USD ${monto}, TC ${tc}) y no cuadra con sus pedidos; se tomó como fila copiada: no se crea pago y sus pedidos quedan sin pagar`);
      cab.advertencias.push(`Su "Pagué" (USD ${monto}) repite el de la fila ${anterior.filaCabecera}: se consideró duplicado y no se cargó como pago`);
      continue;
    }
    let comisionUsd: number, asignaciones: AsignacionPlan[], ajusteUsd = 0, detalle: string;
    const pctTexto = [...new Set(elegido.pcts.map(x => `${Math.round(x * 100)}%`))].join("/");

    if (cuadra && comisionImplicita >= 0) {
      comisionUsd = redondear(monto - sumaEsperada);
      asignaciones = grupo.map((g, k) => ({ pedidoClave: g.clave, montoUsd: esperado[k] }));
      detalle = `Cuadra: ${pctTexto} del DAP${elegido.supuesto ? " (la nota no lo decía, lo deduje)" : ""} + ${(comisionImplicita * 100).toFixed(2)}% de comisión`;
    } else if (cuadra) {
      // Transferencia levemente menor a lo esperado (hasta -0,5%): sin comisión, se reparte todo proporcionalmente.
      comisionUsd = 0; ajusteUsd = redondear(monto - sumaEsperada);
      { const partes = cerrarCentavos(esperado.map(e => redondear(e * monto / sumaEsperada)), monto); asignaciones = grupo.map((g, k) => ({ pedidoClave: g.clave, montoUsd: partes[k] })); }
      detalle = `Casi cuadra: ${pctTexto} del DAP; se transfirió USD ${Math.abs(ajusteUsd).toFixed(2)} menos de lo esperado, sin comisión`;
    } else {
      // No hay combinación razonable: se asigna como mucho lo esperado y el resto queda como comisión a revisar.
      const base = evaluar(intentos[0].pcts);
      const aplicado = Math.min(monto, base.suma);
      comisionUsd = redondear(monto - aplicado); ajusteUsd = redondear(monto - base.suma);
      { const partes = base.suma > 0 ? cerrarCentavos(base.esperado.map(e => redondear(e * aplicado / base.suma)), aplicado) : base.esperado.map(() => 0); asignaciones = grupo.map((g, k) => ({ pedidoClave: g.clave, montoUsd: partes[k] })); }
      detalle = `NO CUADRA: se transfirieron USD ${monto.toFixed(2)} y lo esperado para ${grupo.length} pedido(s) es USD ${base.suma.toFixed(2)} (${Number.isNaN(base.c) ? "—" : (base.c * 100).toFixed(1) + "%"} de diferencia)`;
    }
    pagos.push({
      filaCabecera: cab.fila, fecha: cab.fecha, montoUsd: monto, comisionUsd, tipoCambio: tc, asignaciones: asignaciones.filter(a => a.montoUsd > 0),
      cubreClaves: grupo.map(g => g.clave), ajusteUsd, estado: cuadra ? "ok" : "revisar", detalle,
    });
  }

  // La planilla no trae la fecha de la transferencia: se usa la del pedido (aproximada).
  if (pagos.length) advertencias.push("La planilla no trae la fecha de cada transferencia: se usa la fecha del primer pedido que cubre (aproximada).");

  const hoy = opts.hoy ?? new Date().toISOString().slice(0, 10);
  for (const p of vigentes.filter(x => x.tracking && x.eta && x.eta < hoy)) {
    p.advertencias.push(`Llegada estimada ${p.eta} ya pasó: confirmar si llegó`);
  }

  const aplicadoPorClave = new Map<number, number>();
  for (const g of pagos) for (const a of g.asignaciones) aplicadoPorClave.set(a.pedidoClave, redondear((aplicadoPorClave.get(a.pedidoClave) ?? 0) + a.montoUsd));
  const costoUsd = redondear(vigentes.reduce((t, p) => t + (p.costoUsd ?? 0), 0));
  const pagadoUsd = redondear(vigentes.reduce((t, p) => t + (aplicadoPorClave.get(p.clave) ?? 0), 0));

  return {
    pedidos, pagos, advertencias,
    resumen: {
      pedidos: vigentes.length, omitidos: pedidos.length - vigentes.length,
      conTracking: vigentes.filter(p => p.tracking).length, sinTracking: vigentes.filter(p => !p.tracking).length,
      envios: vigentes.filter(p => p.creaEnvio).length,
      costoUsd, pagadoUsd, saldoUsd: redondear(costoUsd - pagadoUsd),
      comisionesUsd: redondear(pagos.reduce((t, g) => t + g.comisionUsd, 0)), pagosARevisar: pagos.filter(g => g.estado === "revisar").length,
    },
  };
}
