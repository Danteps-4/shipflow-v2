import { NextRequest, NextResponse } from "next/server";
import { requireAtencionSupervisor, requireModule } from "@/lib/permissions";
import { aModo, cambiarModo, gastoDelMes, MODOS, TOPE_USD, type Modo } from "@/lib/atencion/borradores";
import { Conflicto } from "@/lib/atencion/consultas";
import { canalActivo, proveedorIa, puedeEnviar } from "@/lib/atencion/fabrica";
import { asegurarEsquema, despertar, lectura } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Modo de la IA (apagada, borradores o automática) y cuánto se lleva gastado en el mes.
export async function GET(req: NextRequest) {
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  await asegurarEsquema();
  const [cuentas, gasto] = await Promise.all([
    lectura.query(`SELECT id, nombre, ia_activa, ia_automatica FROM atc_cuentas WHERE canal = $1 AND activa ORDER BY id`, [canalActivo()]), gastoDelMes(lectura),
  ]);
  return NextResponse.json({
    configurada: !!proveedorIa(), envioActivo: puedeEnviar(), gasto, tope: TOPE_USD,
    cuentas: cuentas.rows.map(r => ({ id: Number(r.id), nombre: r.nombre as string, modo: aModo(r) })),
  });
}

export async function POST(req: NextRequest) {
  const guard = await requireAtencionSupervisor(req);
  if (!guard.ok) return guard.response;
  const b = await req.json().catch(() => null) as { cuentaId?: unknown; modo?: unknown } | null;
  const modo = MODOS.find(m => m === b?.modo) as Modo | undefined;
  if (typeof b?.cuentaId !== "number" || !Number.isInteger(b.cuentaId) || !modo) return NextResponse.json({ error: "Pedido inválido" }, { status: 400 });
  // Apagar funciona siempre; prender, solo si hay con qué redactar.
  if (modo !== "apagada" && !proveedorIa()) return NextResponse.json({ error: "Falta cargar la clave de Anthropic en Railway (ANTHROPIC_API_KEY)." }, { status: 409 });
  if (modo === "automatica" && !puedeEnviar()) return NextResponse.json({ error: "El envío de respuestas está desactivado en Railway." }, { status: 409 });
  await asegurarEsquema();
  try { await cambiarModo(lectura, b.cuentaId, modo); } catch (e) {
    if (e instanceof Conflicto) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
  console.log(`[atencion] ${guard.user.name} puso la IA de la cuenta ${b.cuentaId} en modo ${modo}`);
  if (modo !== "apagada") despertar(true);
  return NextResponse.json({ ok: true });
}
