// Quien redacta. El resto del módulo trabaja contra `ProveedorIA`, sin saber qué empresa ni qué modelo hay detrás.
import Anthropic from "@anthropic-ai/sdk";

export const CATEGORIAS = ["producto", "uso", "disponibilidad", "envio", "garantia", "salud", "reclamo", "otra"] as const;
export const MOTIVOS = ["salud", "garantia_o_legal", "reclamo", "resultados", "falta_informacion", "datos_contradictorios", "otro"] as const;
export type Motivo = (typeof MOTIVOS)[number];

export interface Salida { respuesta: string | null; categoria: (typeof CATEGORIAS)[number]; motivos: Motivo[]; falta: string | null; fuentes: string[] }
export interface Uso { modelo: string; tokensEntrada: number; tokensSalida: number; costo: number }
export interface ProveedorIA { generar(instrucciones: string, contexto: object): Promise<{ salida: Salida; uso: Uso }> }

// Se muestra tal cual en pantalla. `uso` viene cuando el pedido falló pero se cobró igual.
export class ErrorIA extends Error { constructor(mensaje: string, readonly uso?: Uso) { super(mensaje); } }

// Dólares por millón de tokens (entrada, salida), precios de lista a diciembre de 2026.
const PRECIOS: Record<string, [number, number]> = { "claude-opus-5-6": [4, 20], "claude-sonnet-5-6": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
export const MODELO = "claude-opus-5-6";
const MAX_TOKENS = 8000; // incluye lo que el modelo razona antes de contestar
const ESPERA_MS = 60_000;

const texto = { type: "string" } as const, textoONada = { type: ["string", "null"] } as const;
const ESQUEMA = {
  type: "object", additionalProperties: false, required: ["respuesta", "categoria", "motivos", "falta", "fuentes"],
  properties: {
    respuesta: textoONada, categoria: { type: "string", enum: [...CATEGORIAS] },
    motivos: { type: "array", items: { type: "string", enum: [...MOTIVOS] } }, falta: textoONada, fuentes: { type: "array", items: texto },
  },
};

const esTextoONada = (v: unknown): v is string | null => v === null || typeof v === "string";
function leerSalida(crudo: string): Salida | null {
  let s: Partial<Salida> | null;
  try { s = JSON.parse(crudo); } catch { return null; }
  const ok = !!s && esTextoONada(s.respuesta) && esTextoONada(s.falta) && CATEGORIAS.includes(s.categoria!)
    && Array.isArray(s.motivos) && s.motivos.every(m => MOTIVOS.includes(m)) && Array.isArray(s.fuentes) && s.fuentes.every(f => typeof f === "string");
  return ok ? s as Salida : null;
}

function traducir(e: unknown): ErrorIA {
  if (e instanceof Anthropic.AuthenticationError) return new ErrorIA("Anthropic rechazó la clave. Hay que revisar ANTHROPIC_API_KEY en Railway.");
  if (e instanceof Anthropic.RateLimitError) return new ErrorIA("Se llegó al límite de pedidos de Anthropic. Probá de nuevo en unos minutos.");
  if (e instanceof Anthropic.APIConnectionError) return new ErrorIA("No se pudo conectar con Anthropic. Probá de nuevo.");
  if (e instanceof Anthropic.APIError) return new ErrorIA(`Anthropic respondió con un error (${e.status ?? "sin código"}): ${e.message.slice(0, 200)}`);
  return new ErrorIA("No se pudo preparar el borrador.");
}

export function crearAnthropic(o: { clave: string; modelo?: string; fetch?: typeof fetch; reintentos?: number }): ProveedorIA {
  const modelo = o.modelo && PRECIOS[o.modelo] ? o.modelo : MODELO;
  const cliente = new Anthropic({ apiKey: o.clave, timeout: ESPERA_MS, maxRetries: o.reintentos ?? 2, ...(o.fetch && { fetch: o.fetch }) });
  return {
    async generar(instrucciones, contexto) {
      let r: Anthropic.Message;
      try {
        r = await cliente.messages.create({
          model: modelo, max_tokens: MAX_TOKENS, system: instrucciones, messages: [{ role: "user", content: JSON.stringify(contexto) }],
          output_config: { effort: "medium", format: { type: "json_schema", schema: ESQUEMA } },
        });
      } catch (e) {
        console.error("[atencion] IA:", e instanceof Error ? e.message : e);
        throw traducir(e);
      }
      const [entrada, salida] = PRECIOS[modelo];
      const uso: Uso = {
        modelo, tokensEntrada: r.usage.input_tokens, tokensSalida: r.usage.output_tokens,
        costo: (r.usage.input_tokens * entrada + r.usage.output_tokens * salida) / 1e6,
      };
      if (r.stop_reason === "refusal") throw new ErrorIA("La IA prefirió no contestar esta pregunta: la tiene que responder una persona.", uso);
      const bloque = r.content.filter((b): b is Anthropic.TextBlock => b.type === "text").pop();
      const leida = r.stop_reason === "end_turn" && bloque ? leerSalida(bloque.text) : null;
      if (!leida) throw new ErrorIA("La IA devolvió una respuesta incompleta. Probá de nuevo.", uso);
      return { salida: leida, uso };
    },
  };
}
