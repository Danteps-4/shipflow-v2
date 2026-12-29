import { NextRequest, NextResponse } from "next/server";
import { requireModule, supervisaAtencion } from "@/lib/permissions";
import { Conflicto } from "@/lib/atencion/consultas";
import { crearEntrada, guardarProducto, listarConocimiento } from "@/lib/atencion/conocimiento";
import { asegurarEsquema, cuentaPorId, estadoCuentas, lectura, tx } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const entero = (v: unknown) => (/^\d{1,9}$/.test(String(v ?? "")) ? Number(v) : null);
const error = (mensaje: string, status: number) => NextResponse.json({ error: mensaje }, { status });

export async function GET(req: NextRequest) {
  const guard = await requireModule(req, "atencion", "/atencion/conocimiento");
  if (!guard.ok) return guard.response;
  await asegurarEsquema();
  const cuentas = (await estadoCuentas(lectura)).map(c => ({ id: c.id, nombre: c.nombre }));
  const pedida = entero(req.nextUrl.searchParams.get("cuenta"));
  const cuenta = cuentas.find(c => c.id === pedida) ?? cuentas[0];
  const datos = cuenta ? await listarConocimiento(lectura, cuenta.id) : { productos: [], entradas: [] };
  return NextResponse.json({ ...datos, cuentas, cuentaId: cuenta?.id ?? null, supervisa: supervisaAtencion(guard.user) });
}

export async function POST(req: NextRequest) {
  const guard = await requireModule(req, "atencion", "/atencion/conocimiento");
  if (!guard.ok) return guard.response;
  const b = await req.json().catch(() => null) as Record<string, unknown> | null;
  const cuentaId = entero(b?.cuentaId);
  if (!b || !cuentaId) return error("Pedido inválido", 400);
  await asegurarEsquema();
  if (!(await cuentaPorId(lectura, cuentaId))) return error("La cuenta no existe", 404);
  const supervisa = supervisaAtencion(guard.user);
  try {
    if (b.accion === "producto") {
      if (!supervisa) return error("Requiere permisos de supervisión", 403);
      return NextResponse.json({ id: await tx(db => guardarProducto(db, cuentaId, { id: entero(b.id), nombre: String(b.nombre ?? ""), codigos: String(b.codigos ?? "") })) });
    }
    if (b.accion !== "crear") return error("Acción desconocida", 400);
    const productoId = b.productoId === null ? null : entero(b.productoId);
    if (b.productoId !== null && productoId === null) return error("Elegí el producto.", 400);
    if (!String(b.contenido ?? "").trim()) return error("Escribí el texto.", 400);
    const id = await tx(db => crearEntrada(db, cuentaId, {
      productoId, tema: String(b.tema ?? ""), contenido: String(b.contenido), nota: String(b.nota ?? ""),
      siempreRevisar: supervisa && b.siempreRevisar === true,
    }, { id: guard.user.id, nombre: guard.user.name }, { aprobar: supervisa && b.aprobar === true }));
    return NextResponse.json({ id });
  } catch (e) {
    if (e instanceof Conflicto) return error(e.message, 409);
    throw e;
  }
}
