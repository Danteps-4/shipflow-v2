// IA simulada para probar la bandeja sin clave ni costo. Solo se usa en desarrollo (ver fabrica.ts).
import type { Contexto } from "./contexto";
import type { ProveedorIA, Salida } from "./proveedor";

export const iaDemo: ProveedorIA = {
  async generar(_instrucciones, contexto) {
    await new Promise(r => setTimeout(r, 1500));
    const { datos_aprobados: datos, pregunta } = contexto as Contexto;
    const palabras = pregunta.toLowerCase().match(/\p{L}{5,}/gu) ?? [];
    const dato = datos.find(d => palabras.some(p => `${d.tema} ${d.texto}`.toLowerCase().includes(p)));
    const salida: Salida = dato
      ? { respuesta: `¡Hola! ${dato.texto} ¡Saludos!`, categoria: "producto", motivos: [], falta: null, fuentes: [dato.id] }
      : { respuesta: null, categoria: "otra", motivos: ["falta_informacion"], falta: "No hay un dato aprobado sobre lo que preguntan (respuesta simulada).", fuentes: [] };
    return { salida, uso: { modelo: "simulado", tokensEntrada: 0, tokensSalida: 0, costo: 0 } };
  },
};
