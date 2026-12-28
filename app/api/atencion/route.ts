import { NextRequest, NextResponse } from "next/server";
import { requireModule } from "@/lib/permissions";
import { FILTROS, listarConsultas, resumenPendientes, type Filtro } from "@/lib/atencion/consultas";
import { canalActivo, modoDemo, puedeEnviar } from "@/lib/atencion/fabrica";
import { asegurarEsquema, despertar, estadoCuentas, lectura, sincronizarAhora } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const entero = (v: string | null) => (v && /^\d{1,9}$/.test(v) ? Number(v) : undefined);

// Bandeja de preguntas. ?aviso=1 devuelve solo el conteo (lo consulta cada pantalla abierta).
export async function GET(req: NextRequest) {
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  await asegurarEsquema();
  despertar();

  const sp = req.nextUrl.searchParams;
  const canal = canalActivo();
  const resumen = await resumenPendientes(lectura, canal);
  if (sp.get("aviso")) return NextResponse.json(resumen);

  const pedido = sp.get("filtro") as Filtro;
  const [lista, cuentas] = await Promise.all([
    listarConsultas(lectura, {
      canal, filtro: FILTROS.includes(pedido) ? pedido : "pendientes", buscar: sp.get("q")?.trim().slice(0, 100) || undefined,
      cuentaId: entero(sp.get("cuenta")), dias: entero(sp.get("dias")), pagina: entero(sp.get("pagina")),
    }),
    estadoCuentas(lectura),
  ]);
  return NextResponse.json({ ...lista, ...resumen, cuentas, envioActivo: puedeEnviar(), demo: modoDemo() });
}

// Botón "Actualizar": trae las preguntas ahora.
export async function POST(req: NextRequest) {
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  await asegurarEsquema();
  await sincronizarAhora();
  return NextResponse.json({ ok: true });
}
