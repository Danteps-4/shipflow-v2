// Preguntas simuladas para probar la bandeja sin Mercado Libre. Solo se usa en desarrollo (ver fabrica.ts).
import { CanalFalso } from "./falso";

export const CUENTA_DEMO = "demo";

const foto = (emoji: string, fondo: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" fill="${fondo}"/><text x="60" y="78" font-size="52" text-anchor="middle">${emoji}</text></svg>`)}`;

const PRODUCTOS = [
  { id: "DEMO-1", titulo: "Lámpara de escritorio LED recargable (ejemplo)", emoji: "💡", fondo: "#fde68a", disponible: 14, activa: true, sku: "DEMO-LAMPARA",
    variantes: [{ nombre: "Blanco", disponible: 9, sku: "DEMO-LAMPARA-B" }, { nombre: "Negro", disponible: 5, sku: "DEMO-LAMPARA-N" }] },
  { id: "DEMO-2", titulo: "Botella térmica 750 ml acero inoxidable (ejemplo)", emoji: "🧴", fondo: "#bfdbfe", disponible: 0, activa: false, sku: "DEMO-BOTELLA", variantes: [] },
  { id: "DEMO-3", titulo: "Masajeador cervical eléctrico (ejemplo)", emoji: "💆", fondo: "#fbcfe8", disponible: 32, activa: true, sku: "DEMO-MASAJE", variantes: [] },
];
const PREGUNTAS: [string, string][] = [
  ["DEMO-1", "Hola, ¿cuánto dura la batería con la luz al máximo?"],
  ["DEMO-2", "¿Cuándo vuelven a tener stock?"],
  ["DEMO-3", "Buenas, estoy embarazada, ¿lo puedo usar igual?"],
  ["DEMO-1", "¿Hacen envíos a Ushuaia? ¿Cuánto tarda?"],
  ["DEMO-3", "¿Tiene garantía? ¿De cuánto tiempo es?"],
];

const RESPONDIDAS: [string, string, string][] = [
  ["DEMO-3", "Hola, ¿trae cargador?", "¡Hola! Sí, viene con cable USB-C. ¡Saludos!"],
  ["DEMO-1", "¿Se puede usar enchufada? Mi número es 11 5555-0000", "¡Hola! Sí, se puede usar mientras carga. ¡Saludos!"],
];

const guardado = globalThis as unknown as { __atencionDemo?: CanalFalso };

// Vive en globalThis porque en desarrollo Next carga cada ruta por separado.
export function canalDemo(): CanalFalso {
  if (guardado.__atencionDemo) return guardado.__atencionDemo;
  const canal = new CanalFalso();
  for (const p of PRODUCTOS) canal.publicaciones.set(p.id, {
    id: p.id, titulo: p.titulo, descripcion: "Descripción de ejemplo del producto.", imagenUrl: foto(p.emoji, p.fondo), permalink: "",
    activa: p.activa, disponible: p.disponible, sku: p.sku, variantes: p.variantes,
    atributos: [{ nombre: "Marca", valor: "Ejemplo" }, { nombre: "Condición", valor: "Nuevo" }],
  });
  const minutos = [190, 95, 42, 17, 4];
  PREGUNTAS.forEach(([pub, texto], i) => canal.agregarPregunta(`demo-${i + 1}`, pub, texto, new Date(Date.now() - minutos[i] * 60_000).toISOString()));
  RESPONDIDAS.forEach(([pub, texto, respuesta], i) => {
    canal.agregarPregunta(`demo-vieja-${i + 1}`, pub, texto, new Date(Date.now() - (i + 5) * 86_400_000).toISOString());
    canal.responderPorFuera(`demo-vieja-${i + 1}`, respuesta);
  });
  return (guardado.__atencionDemo = canal);
}

export function preguntaNuevaDemo(): void {
  const [pub, texto] = PREGUNTAS[Math.floor(Math.random() * PREGUNTAS.length)];
  canalDemo().agregarPregunta(`demo-${Date.now()}`, pub, texto);
}
