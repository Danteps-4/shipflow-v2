import { NextRequest, NextResponse } from "next/server";
import { requireModule } from "@/lib/permissions";
import { modoDemo } from "@/lib/atencion/fabrica";
import { canalDemo, preguntaNuevaDemo } from "@/lib/atencion/canales/demo";
import { leerConsulta } from "@/lib/atencion/consultas";
import { asegurarEsquema, lectura, sincronizarAhora } from "@/lib/atencion/servicio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Provoca situaciones para probar la bandeja. No existe fuera del modo de prueba.
export async function POST(req: NextRequest) {
  if (!modoDemo()) return NextResponse.json({ error: "No encontrado" }, { status: 404 });
  const guard = await requireModule(req, "atencion", "/atencion");
  if (!guard.ok) return guard.response;
  const { accion, id } = await req.json() as { accion?: string; id?: number };
  await asegurarEsquema();

  if (accion === "nueva") { preguntaNuevaDemo(); await sincronizarAhora(); }
  else if (accion === "corte") canalDemo().fallarLaProxima("despues_de_publicar");
  else if (accion === "sin_conexion") canalDemo().fallarLaProxima("antes_de_publicar");
  else if (accion === "por_fuera" && id) {
    const r = (await lectura.query(`SELECT externo_id FROM atc_consultas WHERE id = $1`, [id])).rows[0];
    if (r && await leerConsulta(lectura, "falso", id)) canalDemo().responderPorFuera(r.externo_id as string, "Respuesta escrita desde la app del canal");
  } else return NextResponse.json({ error: "Acción desconocida" }, { status: 400 });
  return NextResponse.json({ ok: true });
}
