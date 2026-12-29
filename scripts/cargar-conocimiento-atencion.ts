// CARGA del primer borrador de Conocimiento (Atención). Corre a mano, no es parte de la app.
//
//   DATABASE_URL=... npx tsx scripts/cargar-conocimiento-atencion.ts --cuenta=<id>             (muestra qué cargaría)
//   DATABASE_URL=... npx tsx scripts/cargar-conocimiento-atencion.ts --cuenta=<id> --confirmar (escribe)
//
// Sale de leer las preguntas ya respondidas y las publicaciones. Todo entra SIN aprobar: nada se usa para
// responder hasta que un supervisor lo apruebe en /atencion/conocimiento. Lo que no tiene texto es una duda
// que el equipo contestó de formas distintas. No pisa lo que ya exista, así que se puede repetir.
import { conTransaccion, cerrarConexiones } from "../lib/inventarioTx";
import { cargarBorradores, migrarConocimiento, type CargaInicial } from "../lib/atencion/conocimiento";

const EMS = "Línea Ultra EMS";
export const CARGA: CargaInicial = {
  productos: [
    { nombre: EMS, codigos: "ABDOMEN, BRAZOS, GLUTEOS, PIERNAS" },
    { nombre: "Abdomen", codigos: "ABDOMEN" }, { nombre: "Brazos", codigos: "BRAZOS" }, { nombre: "Glúteos", codigos: "GLUTEOS" },
    { nombre: "Piernas", codigos: "PIERNAS" }, { nombre: "Cervical Pro", codigos: "CERVICAL" }, { nombre: "Lumbar Pro", codigos: "LUMBAR" },
  ],
  entradas: [
    { tema: "¿Es original?", contenido: "Sí, es un producto original. Somos la tienda oficial Nuveo en Mercado Libre.", nota: "18 publicaciones figuran con marca \"Genérica\" o \"General\" y eso genera la duda." },
    { tema: "¿Hacen factura?", contenido: "Sí, hacemos factura A o B. Los datos fiscales se cargan al momento de la compra." },
    { tema: "Fecha de entrega y sucursal", contenido: "La fecha de entrega y la sucursal las asigna Mercado Libre. Al ingresar tu ubicación en la publicación vas a ver la fecha estimada." },
    { tema: "¿Por qué hay precios distintos?", contenido: "Son publicaciones distintas, cada una con sus propias promociones." },
    { tema: "Garantía", siempreRevisar: true, nota: "Las 57 publicaciones dicen \"Sin garantía\" y el equipo contestó 30 días, 1 mes o sin garantía. La ley fija 6 meses para productos nuevos: consultarlo con un abogado o contador antes de definir la respuesta." },

    { producto: EMS, tema: "Programas e intensidad", contenido: "Tiene 12 programas y 19 niveles de intensidad, que se eligen con los botones del controlador. No usa aplicación." },
    { producto: EMS, tema: "Duración de la sesión", contenido: "Cada sesión dura 20 minutos y el equipo se apaga solo al terminar." },
    { producto: EMS, tema: "Carga", contenido: "Se carga por USB-C con una fuente de 5 V, en unos 40 minutos. No se debe conectar a 12 o 24 V ni usar mientras carga." },
    { producto: EMS, tema: "Batería", contenido: "Tiene batería recargable interna. No usa pilas.", nota: "Una respuesta anterior decía \"no lleva batería\". Confirmar." },
    { producto: EMS, tema: "Autonomía", contenido: "La duración de la carga varía según el modo y la intensidad que se usen.", nota: "No hay una duración medida. Si el manual la trae, agregarla." },
    { producto: EMS, tema: "Cómo se humedece", contenido: "Se usa con agua: hay que humedecer la piel y los electrodos antes de cada uso. Incluye un atomizador, que viene vacío." },
    { producto: EMS, tema: "Cambio de electrodos", contenido: "Los electrodos son de tela conductiva y están integrados al equipo: no se cambian." },
    { producto: EMS, tema: "Qué incluye", contenido: "Incluye los controladores, el cable USB-C, un atomizador y el manual en español." },
    { producto: EMS, tema: "Talle y ajuste", contenido: "Es unisex y de talle único. Se ajusta con velcro." },
    { producto: EMS, tema: "Controladores", contenido: "Cada zona tiene su propio controlador, así que se manejan por separado." },
    { producto: EMS, tema: "Ficha técnica", contenido: "Frecuencia de 0 a 110 Hz, ancho de pulso de 96 µs y salida de 1 a 142 Vpp (con carga de 1 kΩ).", nota: "Confirmar los valores y las unidades con el manual." },
    { producto: EMS, tema: "Gel conductor", nota: "El equipo contestó \"no recomendamos utilizar gel\" y también \"se puede usar\"." },
    { producto: EMS, tema: "Frecuencia de uso", siempreRevisar: true, nota: "El equipo contestó 3 veces por semana, hasta 2 sesiones por día y \"varias según tolerancia\". Definir con el manual." },
    { producto: EMS, tema: "Extensor", nota: "Viene con los productos que incluyen glúteos. Falta definir si se vende suelto." },
    { producto: EMS, tema: "Contraindicaciones", siempreRevisar: true, nota: "Cargar lo que diga el manual, textual. Marcapasos, problemas cardíacos, embarazo, posparto, cirugías, hernias o dolor siempre los responde una persona." },
    { producto: EMS, tema: "Registro sanitario y certificación eléctrica", siempreRevisar: true, nota: "Hay una pregunta sin responder sobre esto. Contestar solo con la documentación del importador en mano." },
    { producto: EMS, tema: "Resultados", siempreRevisar: true, nota: "No prometer bajar de peso, reducir medidas ni quemar grasa. Definir una respuesta que el manual respalde." },

    { producto: "Abdomen", tema: "Medidas", contenido: "El cinturón mide 116 cm de largo por 16 cm de ancho. No es elástico: para contornos mayores hace falta un extensor." },
    { producto: "Abdomen", tema: "Cantidad de electrodos", nota: "El equipo contestó casi siempre 6 (4 al frente y 2 laterales) y otras veces 8. Hay publicaciones que dicen 2 y 4. Contarlos en el producto." },
    { producto: "Abdomen", tema: "Uso en la espalda baja", siempreRevisar: true, nota: "Una respuesta dice que se puede. Confirmar con el manual." },
    { producto: "Brazos", tema: "Medidas", contenido: "Son 2 bandas de 43 cm de largo por 11 cm de ancho cada una.", nota: "Una foto de la publicación dice 34 cm: hay que corregirla." },
    { producto: "Brazos", tema: "Uso en gemelos", contenido: "Las bandas de brazos también se pueden usar en los gemelos.", nota: "Hay respuestas distintas sobre las bandas de piernas. Confirmar." },
    { producto: "Glúteos", tema: "Medidas", contenido: "Mide 117 cm de largo por 16,5 cm de ancho e incluye un extensor de unos 40 cm." },
    { producto: "Glúteos", tema: "Control remoto", contenido: "Incluye control remoto, que funciona solo con el equipo de glúteos." },
    { producto: "Glúteos", tema: "Posición de uso", contenido: "Se usa parado o acostado. Sentado no, porque se pueden apretar los botones sin querer." },
    { producto: "Piernas", tema: "Qué bandas trae", nota: "El equipo contestó que son las mismas que las de brazos y también que son distintas y elastizadas. ¿Depende del combo?" },
    { producto: "Piernas", tema: "Uso en muslos", nota: "El equipo contestó que sí y que solo sirve para gemelos." },
    { producto: "Cervical Pro", tema: "Funciones", contenido: "Tiene calor, vibración y tracción por inflado. El calor tiene un solo nivel. Se maneja con los botones, sin control remoto." },
    { producto: "Cervical Pro", tema: "Batería y carga", contenido: "Es inalámbrica, con batería de 2500 mAh: unos 90 minutos de uso y unas 3,5 horas de carga." },
    { producto: "Lumbar Pro", tema: "Funciones", contenido: "Tiene calor, vibración y tracción por inflado." },
    { producto: "Lumbar Pro", tema: "¿Se vende sola?", contenido: "Por el momento se vende solo en combo con la cervical." },
  ],
};

async function main() {
  const cuenta = Number(process.argv.find(a => a.startsWith("--cuenta="))?.split("=")[1]);
  const confirmar = process.argv.includes("--confirmar");
  if (!cuenta) { console.error("Uso: npx tsx scripts/cargar-conocimiento-atencion.ts --cuenta=<id> [--confirmar]"); process.exitCode = 1; return; }
  console.log(`${CARGA.productos.length} productos · ${CARGA.entradas.filter(e => e.contenido).length} datos para revisar · ${CARGA.entradas.filter(e => !e.contenido).length} para definir`);
  if (!confirmar) { console.log("Nada se escribió. Agregá --confirmar para cargar."); return; }
  const r = await conTransaccion(async db => {
    const c = (await db.query(`SELECT nombre, canal FROM atc_cuentas WHERE id = $1`, [cuenta])).rows[0];
    if (!c) throw new Error("La cuenta no existe");
    console.log(`Cuenta: ${c.nombre} (${c.canal})`);
    await migrarConocimiento(db);
    return cargarBorradores(db, cuenta, CARGA, { id: "carga", nombre: "Carga inicial" });
  });
  console.log(`Cargado sin aprobar: ${r.productos} productos y ${r.entradas} entradas. Ya estaban: ${r.yaEstaban}.`);
}
main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; }).finally(() => cerrarConexiones());
