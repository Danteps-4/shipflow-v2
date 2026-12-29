import { NextRequest, NextResponse } from "next/server";
import { requireAtencionSupervisor, requireModule } from "@/lib/permissions";
import { cambiarIa, gastoDelMes, TOPE_USD } from "@/lib/atencion/borradores";
import { Conflicto } from "@/lib/atencion/consultas";
import { canalActivo, proveedorIa } from "@/lib/atencion/fabrica";
import { asegurarEsquema, despertar, lectura } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Interruptor de los borradores con IA y cuánto se lleva gastado en el mes.
export async function GET(req: NextRequest) {
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  await asegurarEsquema();
  const [cuentas, gasto] = await Promise.all([
    lectura.query(`SELECT id, nombre, ia_activa FROM atc_cuentas WHERE canal = $1 AND activa ORDER BY id`, [canalActivo()]), gastoDelMes(lectura),
  ]);
  return NextResponse.json({
    configurada: !!proveedorIa(), gasto, tope: TOPE_USD,
    cuentas: cuentas.rows.map(r => ({ id: Number(r.id), nombre: r.nombre as string, activa: r.ia_activa as boolean })),
  });
}

export async function POST(req: NextRequest) {
  const guard = await requireAtencionSupervisor(req);
  if (!guard.ok) return guard.response;
  const b = await req.json().catch(() => null) as { cuentaId?: unknown; activa?: unknown } | null;
  if (typeof b?.cuentaId !== "number" || !Number.isInteger(b.cuentaId) || typeof b.activa !== "boolean") return NextResponse.json({ error: "Pedido inválido" }, { status: 400 });
  // Apagar funciona siempre; prender, solo si hay con qué redactar.
  if (b.activa && !proveedorIa()) return NextResponse.json({ error: "Falta cargar la clave de Anthropic en Railway (ANTHROPIC_API_KEY)." }, { status: 409 });
  await asegurarEsquema();
  try { await cambiarIa(lectura, b.cuentaId, b.activa); } catch (e) {
    if (e instanceof Conflicto) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
  console.log(`[atencion] ${guard.user.name} ${b.activa ? "prendió" : "apagó"} los borradores con IA de la cuenta ${b.cuentaId}`);
  if (b.activa) despertar(true);
  return NextResponse.json({ ok: true });
}
