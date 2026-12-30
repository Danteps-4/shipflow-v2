// PRUEBA de la IA con preguntas que el equipo ya respondió. Corre a mano, no es parte de la app.
//
//   DATABASE_URL=... ANTHROPIC_API_KEY=... npx tsx scripts/probar-ia-atencion.ts --cuenta=<id> [--cantidad=100] [--con-propuestas]
//
// Solo lee la base (la transacción es de solo lectura) y no publica nada. Cada pregunta se cobra en Anthropic.
// --con-propuestas usa también lo que todavía no se aprobó, para ver cómo respondería una vez aprobado.
// El informe queda en prueba-ia-atencion.md, que no se sube al repositorio.
import { writeFileSync } from "node:fs";
import { conTransaccion, cerrarConexiones } from "../lib/inventarioTx";
import { listarConocimiento, partesSku, type Dato } from "../lib/atencion/conocimiento";
import type { Publicacion } from "../lib/atencion/canales/tipos";
import { leerCatalogo } from "../lib/atencion/ia/catalogo";
import { armarContexto, INSTRUCCIONES, VERSION_PROMPT } from "../lib/atencion/ia/contexto";
import { revisar } from "../lib/atencion/ia/controles";
import { crearAnthropic, ErrorIA, MODELO } from "../lib/atencion/ia/proveedor";

const A_LA_VEZ = 10, ARCHIVO = "prueba-ia-atencion.md", TOPE_USD = 10;
const opcion = (n: string) => process.argv.find(a => a.startsWith(`--${n}=`))?.split("=")[1];

async function main() {
  const cuenta = Number(opcion("cuenta")), cantidad = Math.min(Number(opcion("cantidad") ?? 100), 200), conPropuestas = process.argv.includes("--con-propuestas");
  const clave = process.env.ANTHROPIC_API_KEY;
  if (!cuenta || !cantidad || !clave) { console.error("Uso: DATABASE_URL=... ANTHROPIC_API_KEY=... npx tsx scripts/probar-ia-atencion.ts --cuenta=<id> [--cantidad=100] [--con-propuestas]"); process.exitCode = 1; return; }

  const { preguntas, base, catalogo } = await conTransaccion(async db => {
    await db.query("SET TRANSACTION READ ONLY");
    // Repartidas en todo el historial y siempre las mismas, para poder comparar una prueba con otra.
    const { rows } = await db.query(
      `SELECT c.id, c.texto, c.respuesta, c.publicacion_ext, p.titulo, p.descripcion, p.sku, p.atributos, p.variantes
       FROM atc_consultas c JOIN atc_publicaciones p ON p.cuenta_id = c.cuenta_id AND p.externo_id = c.publicacion_ext
       WHERE c.cuenta_id = $1 AND c.estado = 'respondida' AND c.respuesta <> '' ORDER BY md5(c.externo_id) LIMIT $2`, [cuenta, cantidad]);
    return { preguntas: rows, base: await listarConocimiento(db, cuenta), catalogo: await leerCatalogo(db, cuenta) };
  });

  const datosPara = (sku: string): Dato[] => {
    const partes = partesSku(sku), productos = new Map(base.productos.map(p => [p.id, p]));
    return base.entradas.filter(e => !e.archivada && (e.productoId === null || productos.get(e.productoId)?.codigos.some(c => partes.includes(c))))
      .map(e => ({ id: e.id, producto: e.productoId === null ? null : productos.get(e.productoId)!.nombre, tema: e.tema, contenido: (conPropuestas && e.propuesta) || e.contenido, siempreRevisar: e.siempreRevisar, version: e.version }))
      .filter(d => d.contenido);
  };

  const ia = crearAnthropic({ clave, modelo: process.env.ATENCION_IA_MODELO });
  const partes: string[] = [], cuenta_ = { listo: 0, revisar: 0, sinTexto: 0, error: 0 };
  let costo = 0, siguiente = 0;
  await Promise.all(Array.from({ length: A_LA_VEZ }, async () => {
    while (siguiente < preguntas.length && costo < TOPE_USD) {
      const i = siguiente++, q = preguntas[i];
      const datos = datosPara(q.sku as string);
      const contexto = armarContexto({ texto: q.texto as string, publicacion: { id: q.publicacion_ext as string, sku: q.sku as string, titulo: q.titulo as string, descripcion: q.descripcion as string, activa: true, disponible: 1, atributos: q.atributos as Publicacion["atributos"], variantes: (q.variantes as Publicacion["variantes"]).map(v => ({ ...v, disponible: 1 })) } }, datos, catalogo);
      const cabeza = `### ${i + 1}. ${contexto.pregunta}\n\n*${q.titulo}*\n\n**Equipo:** ${q.respuesta}\n\n`;
      try {
        const { salida, uso } = await ia.generar(INSTRUCCIONES, contexto);
        costo += uso.costo;
        const r = revisar(contexto, datos, salida);
        cuenta_[r.texto ? (r.motivos.length ? "revisar" : "listo") : "sinTexto"]++;
        partes[i] = `${cabeza}**IA:** ${r.texto ?? "(la deja para una persona)"}\n\n${r.motivos.length ? `Alertas: ${r.motivos.join(" ")}\n\n` : ""}${salida.falta ? `Falta: ${salida.falta}\n\n` : ""}Fuentes: ${salida.fuentes.map(f => datos.find(d => `D${d.id}` === f)?.tema ?? f).join(", ") || "ninguna"}\n`;
      } catch (e) {
        if (e instanceof ErrorIA && e.uso) costo += e.uso.costo;
        cuenta_.error++;
        partes[i] = `${cabeza}**Error:** ${e instanceof Error ? e.message : e}\n`;
      }
    }
  }));

  const hechas = partes.filter(Boolean).length;
  const resumen = `${hechas} preguntas · ${cuenta_.listo} sin alertas · ${cuenta_.revisar} con algo para revisar · ${cuenta_.sinTexto} para una persona · ${cuenta_.error} con error · US$ ${costo.toFixed(2)}`;
  writeFileSync(ARCHIVO, `# Prueba de la IA con preguntas ya respondidas\n\n${resumen}\n\nModelo ${process.env.ATENCION_IA_MODELO ?? MODELO}, instrucciones v${VERSION_PROMPT}, ${conPropuestas ? "con datos sin aprobar incluidos" : "solo con datos aprobados"}. Se supone que todo tiene stock. No se publicó nada.\n\n${partes.filter(Boolean).join("\n---\n\n")}`);
  console.log(`${resumen}\nInforme: ${ARCHIVO}`);
}
main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }).finally(() => cerrarConexiones());
