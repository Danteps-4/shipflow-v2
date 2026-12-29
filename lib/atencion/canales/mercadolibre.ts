// Preguntas de publicaciones de Mercado Libre. No guarda ni devuelve ningún dato del comprador.
import { SinPublicar, type Canal, type EstadoPregunta, type Pregunta, type Publicacion } from "./tipos";

const API = "https://api.mercadolibre.com";
const TIMEOUT_MS = 15_000;
const POR_PAGINA = 50;
const MAX_PAGINAS = 20;
const MAX_PAGINAS_HISTORIAL = 100;

export class SinPermiso extends SinPublicar {
  constructor() { super("Mercado Libre no le da permiso a la aplicación para esta operación."); }
}

const ESTADOS: Record<string, EstadoPregunta> = {
  UNANSWERED: "sin_responder", ANSWERED: "respondida", CLOSED_UNANSWERED: "cerrada",
  UNDER_REVIEW: "moderada", BANNED: "moderada", DISABLED: "moderada", DELETED: "eliminada",
};

interface PreguntaMl {
  id: number | string; seller_id?: number | string; item_id?: string; text?: string; status?: string;
  date_created?: string; answer?: { text?: string; date_created?: string } | null;
}
interface ItemMl {
  id: string; title?: string; permalink?: string; status?: string; available_quantity?: number;
  seller_custom_field?: string | null; thumbnail?: string; pictures?: { secure_url?: string }[];
  attributes?: AtributoMl[];
  variations?: { available_quantity?: number; seller_custom_field?: string | null; attribute_combinations?: AtributoMl[]; attributes?: AtributoMl[] }[];
}
interface AtributoMl { id?: string; name?: string; value_name?: string | null }

const skuDe = (x: { seller_custom_field?: string | null; attributes?: AtributoMl[] }) =>
  (x.attributes?.find(a => a.id === "SELLER_SKU")?.value_name || x.seller_custom_field || "").trim().toUpperCase();

export function crearCanalMl(o: { mlUserId: string; token: () => Promise<string | null>; fetch?: typeof fetch }): Canal {
  const pedir = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function llamar(ruta: string, init: RequestInit = {}): Promise<Response> {
    const token = await o.token();
    if (!token) throw new SinPublicar("Mercado Libre no está conectado o no se pudo renovar la conexión.");
    return pedir(`${API}${ruta}`, {
      ...init, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
    });
  }

  // null = no existe (404).
  async function leer<T>(ruta: string): Promise<T | null> {
    const res = await llamar(ruta);
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) throw new SinPermiso();
    if (!res.ok) throw new Error(`Mercado Libre respondió ${res.status}`);
    return await res.json() as T;
  }

  // Cualquiera puede mandar un aviso con el número de una pregunta ajena: solo valen las propias.
  function convertir(p: PreguntaMl): Pregunta | null {
    if (String(p.seller_id) !== o.mlUserId || !p.item_id) return null;
    // Un estado que no conocemos no se puede responder: se muestra aparte en vez de frenar todo.
    const estado = ESTADOS[p.status ?? ""] ?? "moderada";
    return {
      externoId: String(p.id), publicacionId: p.item_id, texto: p.text ?? "", estado,
      creadaEn: new Date(p.date_created ?? Date.now()).toISOString(),
      ...(p.answer?.text ? { respuesta: { texto: p.answer.text, creadaEn: new Date(p.answer.date_created ?? Date.now()).toISOString() } } : {}),
    };
  }

  return {
    id: "mercadolibre",

    async listarSinResponder() {
      const todas = new Map<string, Pregunta>();
      for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
        const r = await leer<{ total?: number; questions?: PreguntaMl[] }>(
          `/questions/search?seller_id=${o.mlUserId}&status=UNANSWERED&api_version=4&limit=${POR_PAGINA}&offset=${pagina * POR_PAGINA}`);
        const lote = r?.questions ?? [];
        for (const q of lote) { const p = convertir(q); if (p) todas.set(p.externoId, p); }
        if (lote.length < POR_PAGINA) break;
      }
      return [...todas.values()];
    },

    // El campo `total` que devuelve Mercado Libre no es confiable en la última página: se corta por el largo.
    async listarHistorial(pagina) {
      const r = await leer<{ questions?: PreguntaMl[] }>(
        `/questions/search?seller_id=${o.mlUserId}&api_version=4&sort_fields=date_created&sort_types=DESC&limit=${POR_PAGINA}&offset=${pagina * POR_PAGINA}`);
      const lote = r?.questions ?? [];
      return {
        preguntas: lote.map(convertir).filter((p): p is Pregunta => p !== null),
        hayMas: lote.length === POR_PAGINA && pagina + 1 < MAX_PAGINAS_HISTORIAL,
      };
    },

    async leerPregunta(externoId) {
      const p = await leer<PreguntaMl>(`/questions/${encodeURIComponent(externoId)}?api_version=4`);
      return p && convertir(p);
    },

    async leerPublicacion(id): Promise<Publicacion | null> {
      const ruta = `/items/${encodeURIComponent(id)}`;
      const item = await leer<ItemMl>(`${ruta}?include_attributes=all`);
      if (!item) return null;
      const descripcion = await leer<{ plain_text?: string }>(`${ruta}/description`);
      return {
        id: item.id, titulo: item.title ?? "", descripcion: descripcion?.plain_text ?? "",
        imagenUrl: item.pictures?.[0]?.secure_url ?? (item.thumbnail ?? "").replace(/^http:/, "https:"),
        permalink: item.permalink ?? "", activa: item.status === "active", disponible: item.available_quantity ?? 0,
        sku: skuDe(item),
        atributos: (item.attributes ?? []).filter(a => a.name && a.value_name && a.id !== "SELLER_SKU")
          .map(a => ({ nombre: a.name!, valor: a.value_name! })),
        variantes: (item.variations ?? []).map(v => ({
          nombre: (v.attribute_combinations ?? []).map(a => a.value_name).filter(Boolean).join(" / "),
          disponible: v.available_quantity ?? 0, sku: skuDe(v),
        })),
      };
    },

    async responder(externoId, texto) {
      const res = await llamar("/answers", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question_id: Number(externoId), text: texto }),
      });
      if (res.ok) return;
      if (res.status === 401 || res.status === 403) throw new SinPermiso();
      const detalle = ((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "";
      // Un 4xx es un rechazo; ante un 5xx o un corte no se sabe si llegó a publicarse.
      if (res.status < 500 && res.status !== 408) throw new SinPublicar(`Mercado Libre rechazó la respuesta (${res.status}). ${detalle}`.trim());
      throw new Error(`Mercado Libre respondió ${res.status} al publicar`);
    },
  };
}
