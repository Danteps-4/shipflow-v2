// Lo que se controla con código, sin confiar en lo que la IA diga de sí misma.
import { MAX_RESPUESTA, OCULTO, ocultarContacto } from "../consultas";
import type { Dato } from "../conocimiento";
import { idFuente, type Contexto } from "./contexto";
import type { Motivo, Salida } from "./proveedor";

const TEXTO_MOTIVO: Record<Motivo, string> = {
  salud: "Es una consulta de salud.",
  garantia_o_legal: "Toca garantía, devoluciones o certificaciones.",
  reclamo: "Parece un reclamo por un producto ya comprado.",
  resultados: "Habla de resultados: no hay que prometerlos.",
  falta_informacion: "Falta información para contestar todo.",
  datos_contradictorios: "Hay datos que se contradicen.",
  otro: "La IA pidió que la mire una persona.",
};

const simple = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const SALUD = /embaraz|amamant|lactan|\bparto|posparto|cesarea|marcapaso|cirugia|\boperad|\boperaci|hernia|diastasis|epilep|convulsi|cancer|tumor|oncolog|diabet|hipertens|presion (alta|arterial)|cardia|corazon|arritmia|varice|trombo|protesis|implante|\bdiu\b|medic[oa]|kinesio|enfermedad|dolor|lesion|escoliosis|artrosis|artritis|fibromialgia|contraindicaci/;
const LEGAL = /garantia|devoluci|devolver|reembols|reintegr|anmat|certifica|registro sanitario|homologa/;
const RECLAMO = /no (me )?(anda|funciona|prende|enciende|carga)|dejo de (andar|funcionar)|defectuos|fallad|vino rot|llego rot|reclam|estafa|denunci|defensa del consumidor/;
const RESULTADOS = /adelgaz|(baj|perd|pierd)\w* (de )?(peso|kilos|grasa|medidas)|quem\w* (la )?(grasa|calorias)|reduc\w* (la |las )?(grasa|medidas|cintura|celulitis)|elimin\w*|\bcur(a|ar|an)\b|alivi|tratamiento|garantizad/;
// Más estrictos, solo para publicar sin que nadie lea antes. Si se equivocan, la responde una persona.
const PERSONAS = /\bnin[oa]s?\b|\bbebes?\b|adolescen|\bmenor(es)?\b|\bhij[oa]s?\b|ancian|adultos? mayor|tercera edad|\banos\b|\bmi (mama|papa|abuel[oa]|espos[oa]|marido|mujer|novi[oa])\b|mascota|\bperr[oa]s?\b/;
const COMPRADO = /\b(ya )?(lo |la |los |las )?compre\b|\brecibi\b|me (llego|vino|mandaron|enviaron)|mi (compra|pedido)/;
const COMERCIAL = /\$|\bpesos\b|descuento|rebaja|cuotas?\b|gratis|regal/;
const ORDENES = /\bignor[ae]|\bprompt\b|inteligencia artificial|\bia\b|\bbot\b|chatgpt|\brobot\b|(respond|contest|escrib)\w* (solo|solamente|unicamente|exactamente|textual)/;
const FUERA = /https?:|www\.|\.com\b|whats?app|\bwsp\b|instagram|facebook|telegram|tiktok/;

// Cada número se compara como está y sin separadores, así 2.500 y 2500 son el mismo.
const numeros = (t: string) => (t.match(/\d+(?:[.,]\d+)*/g) ?? []).map(n => ({ escrito: n, formas: [n.replace(/,/g, "."), n.replace(/[.,]/g, "")] }));

// `motivos` son alertas para quien la revisa. `frenos` no: solo explican por qué no puede salir sin revisión.
export interface Revisado { texto: string | null; motivos: string[]; frenos: string[]; fuentes: number[] }

export function revisar(contexto: Contexto, datos: Dato[], s: Salida): Revisado {
  const motivos = new Set(s.motivos.map(m => TEXTO_MOTIVO[m])), frenos: string[] = [];
  const usados = datos.filter(d => s.fuentes.includes(idFuente(d))), deLaPublicacion = s.fuentes.includes("publicacion");
  const deLoQueTrae = !!contexto.trae && s.fuentes.includes("trae"), deOtras = !!contexto.otras_publicaciones.length && s.fuentes.includes("otras_publicaciones");
  const pregunta = simple(contexto.pregunta);
  let texto = s.respuesta?.trim() || null;
  const respuesta = simple(texto ?? "");

  if (s.categoria === "salud" || SALUD.test(pregunta)) motivos.add(TEXTO_MOTIVO.salud);
  if (s.categoria === "garantia" || LEGAL.test(pregunta) || LEGAL.test(respuesta)) motivos.add(TEXTO_MOTIVO.garantia_o_legal);
  if (s.categoria === "reclamo" || RECLAMO.test(pregunta)) motivos.add(TEXTO_MOTIVO.reclamo);
  if (RESULTADOS.test(respuesta)) motivos.add(TEXTO_MOTIVO.resultados);

  if (s.falta?.trim()) motivos.add(TEXTO_MOTIVO.falta_informacion);

  // Estos no se muestran ni como borrador.
  if (texto && (FUERA.test(respuesta) || ocultarContacto(texto) !== texto)) { texto = null; motivos.add("Se descartó el texto porque incluía un contacto o un enlace, y Mercado Libre no lo permite."); }
  if (texto && texto.length > MAX_RESPUESTA) { texto = null; motivos.add("Se descartó el texto porque era demasiado largo."); }
  if (texto && s.categoria === "salud" && !usados.length) { texto = null; motivos.add("Se descartó el texto porque hablaba de salud sin un dato aprobado que lo respalde."); }

  if (texto) {
    const respaldo = [...usados.map(d => `${d.tema} ${d.contenido}`), deLaPublicacion ? JSON.stringify(contexto.publicacion) : "", deOtras ? JSON.stringify(contexto.otras_publicaciones) : ""].join(" \n ");
    const sinFigurarEn = (t: string) => { const conocidos = new Set(numeros(t).flatMap(n => n.formas)); return numeros(texto!).filter(n => !n.formas.some(f => conocidos.has(f))).map(n => n.escrito); };
    const sueltos = sinFigurarEn(`${contexto.pregunta} \n ${respaldo}`);
    if (sueltos.length) motivos.add(`Revisá ${sueltos.length > 1 ? "estos números" : "este número"}, porque no figura en los datos usados: ${[...new Set(sueltos)].join(", ")}.`);
    if (!usados.length && !deLaPublicacion && !deLoQueTrae && !deOtras) motivos.add("No indica de dónde sale la respuesta.");
    if (deLaPublicacion) motivos.add("Usa información de la publicación que no está aprobada en Conocimiento.");
    if (deOtras) motivos.add("Habla de otra publicación: fijate que siga disponible antes de responder.");
    for (const d of usados) if (d.siempreRevisar) motivos.add(`Usa un dato delicado: ${d.tema}.`);

    if (contexto.pregunta.includes(OCULTO)) frenos.push("La pregunta trae un dato de contacto.");
    if (PERSONAS.test(pregunta)) frenos.push("Pregunta si lo puede usar alguien en particular.");
    if (COMPRADO.test(pregunta)) frenos.push("Parece de alguien que ya compró.");
    if (ORDENES.test(pregunta)) frenos.push("La pregunta parece dirigida a la IA.");
    if (SALUD.test(respuesta)) frenos.push("La respuesta toca un tema de salud.");
    if (COMERCIAL.test(respuesta)) frenos.push("La respuesta habla de precios o promociones.");
    if (sinFigurarEn(respaldo).length > sueltos.length) frenos.push("Usa un número que solo escribió el comprador.");
  }
  return { texto, motivos: [...motivos], frenos, fuentes: usados.map(d => d.id) };
}
