import { NextRequest, NextResponse } from "next/server";
import { requireModule, supervisaAtencion } from "@/lib/permissions";
import { Conflicto } from "@/lib/atencion/consultas";
import { aprobarEntrada, archivarEntrada, historialEntrada, proponerCambio, rechazarEntrada } from "@/lib/atencion/conocimiento";
import { asegurarEsquema, cuentaPorId, lectura, tx } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const entero = (v: unknown) => (/^\d{1,9}$/.test(String(v ?? "")) ? Number(v) : null);
const error = (mensaje: string, status: number) => NextResponse.json({ error: mensaje }, { status });

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const guard = await requireModule(req, "atencion", "/atencion/conocimiento");
  if (!guard.ok) return guard.response;
  const id = entero(params.id), cuentaId = entero(req.nextUrl.searchParams.get("cuenta"));
  if (!id || !cuentaId) return error("Pedido inválido", 400);
  await asegurarEsquema();
  if (!(await cuentaPorId(lectura, cuentaId))) return error("La cuenta no existe", 404);
  return NextResponse.json({ historial: await historialEntrada(lectura, cuentaId, id) });
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const guard = await requireModule(req, "atencion", "/atencion/conocimiento");
  if (!guard.ok) return guard.response;
  const b = await req.json().catch(() => null) as Record<string, unknown> | null;
  const id = entero(params.id), cuentaId = entero(b?.cuentaId), revision = entero(b?.revision);
  if (!b || !id || !cuentaId || revision === null) return error("Pedido inválido", 400);
  await asegurarEsquema();
  if (!(await cuentaPorId(lectura, cuentaId))) return error("La cuenta no existe", 404);

  const u = { id: guard.user.id, nombre: guard.user.name };
  const supervisa = supervisaAtencion(guard.user);
  try {
    if (b.accion === "proponer") {
      await tx(db => proponerCambio(db, cuentaId, id, revision, {
        contenido: String(b.contenido ?? ""), nota: typeof b.nota === "string" ? b.nota : undefined, tema: typeof b.tema === "string" ? b.tema : undefined,
        siempreRevisar: typeof b.siempreRevisar === "boolean" ? b.siempreRevisar : undefined,
      }, u, { supervisa, aprobar: b.aprobar === true }));
      return NextResponse.json({ ok: true });
    }
    if (!["aprobar", "rechazar", "archivar", "restaurar"].includes(String(b.accion))) return error("Acción desconocida", 400);
    if (!supervisa) return error("Requiere permisos de supervisión", 403);
    await tx(db => b.accion === "aprobar" ? aprobarEntrada(db, cuentaId, id, revision, u)
      : b.accion === "rechazar" ? rechazarEntrada(db, cuentaId, id, revision, u)
      : archivarEntrada(db, cuentaId, id, revision, u, b.accion === "archivar"));
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof Conflicto) return error(e.message, 409);
    throw e;
  }
}
