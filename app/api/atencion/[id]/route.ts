import { NextRequest, NextResponse } from "next/server";
import { requireAtencionSupervisor, requireModule } from "@/lib/permissions";
import { comprobarEnvio, Conflicto, leerConsulta, responderConsulta, soltarConsulta, tomarConsulta } from "@/lib/atencion/consultas";
import { conocimientoPara } from "@/lib/atencion/conocimiento";
import { generarBorrador, iaActiva, leerBorrador } from "@/lib/atencion/borradores";
import { armarContexto, huellaDe } from "@/lib/atencion/ia/contexto";
import { canalActivo, canalDe, proveedorIa, puedeEnviar } from "@/lib/atencion/fabrica";
import { asegurarEsquema, cuentaPorId, lectura, tx } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const idDe = (params: { id: string }) => (/^\d{1,9}$/.test(params.id) ? Number(params.id) : null);
const error = (mensaje: string, status: number) => NextResponse.json({ error: mensaje }, { status });

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  const id = idDe(params);
  if (!id) return error("Pregunta inválida", 400);
  await asegurarEsquema();
  const consulta = await leerConsulta(lectura, canalActivo(), id);
  if (!consulta) return error("La pregunta no existe", 404);
  if (consulta.estado !== "pendiente") return NextResponse.json({ consulta, conocimiento: [], ia: false, borrador: null });
  const [conocimiento, ia] = await Promise.all([
    conocimientoPara(lectura, consulta.cuentaId, consulta.publicacion?.sku ?? ""), !!proveedorIa() && iaActiva(lectura, consulta.cuentaId),
  ]);
  const borrador = ia ? await leerBorrador(lectura, id, huellaDe(armarContexto(consulta, conocimiento))) : null;
  return NextResponse.json({ consulta, conocimiento, ia, borrador });
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  const id = idDe(params);
  const body = await req.json().catch(() => null) as { accion?: string; texto?: unknown } | null;
  if (!id || !body) return error("Pedido inválido", 400);
  const usuario = { id: guard.user.id, nombre: guard.user.name };
  await asegurarEsquema();

  const consulta = await leerConsulta(lectura, canalActivo(), id);
  if (!consulta) return error("La pregunta no existe", 404);

  try {
    if (body.accion === "tomar") return NextResponse.json({ ocupadaPor: await tx(db => tomarConsulta(db, id, usuario)) });
    if (body.accion === "quitar") {
      const sup = await requireAtencionSupervisor(req);
      if (!sup.ok) return sup.response;
      await tx(db => tomarConsulta(db, id, usuario, { quitar: true }));
      return NextResponse.json({ ocupadaPor: null });
    }
    if (body.accion === "soltar") {
      await tx(db => soltarConsulta(db, id, usuario));
      return NextResponse.json({ ok: true });
    }

    if (body.accion === "borrador") {
      const ia = proveedorIa();
      if (!ia) return error("Falta configurar la IA.", 409);
      await generarBorrador(tx, ia, canalActivo(), id, usuario.nombre);
      return NextResponse.json({ ok: true });
    }

    if (body.accion !== "responder" && body.accion !== "comprobar") return error("Acción desconocida", 400);
    const cuenta = await cuentaPorId(lectura, consulta.cuentaId);
    const canal = cuenta && canalDe(cuenta);
    if (!canal) return error("Esta copia de ShipFlow no está conectada con Mercado Libre: no se publicó nada.", 409);
    if (body.accion === "comprobar") return NextResponse.json({ resultado: await comprobarEnvio(tx, canal, id) });

    if (!puedeEnviar()) return error("El envío de respuestas está desactivado: no se publicó nada.", 409);
    if (typeof body.texto !== "string") return error("Escribí una respuesta.", 400);
    return NextResponse.json({ resultado: await responderConsulta(tx, canal, id, body.texto, usuario) });
  } catch (e) {
    if (e instanceof Conflicto) return error(e.message, 409);
    throw e;
  }
}
