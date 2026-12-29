// Lo mínimo que un canal de atención tiene que saber hacer. El resto del módulo trabaja contra esto,
// sin saber si la consulta vino de Mercado Libre o (más adelante) de WhatsApp o Tiendanube.

export type EstadoPregunta = "sin_responder" | "respondida" | "cerrada" | "moderada" | "eliminada";

export interface Pregunta {
  externoId: string;
  publicacionId: string;
  texto: string;
  estado: EstadoPregunta;
  creadaEn: string;
  respuesta?: { texto: string; creadaEn: string };
}

export interface Publicacion {
  id: string;
  titulo: string;
  descripcion: string;
  imagenUrl: string;
  permalink: string;
  activa: boolean;
  disponible: number;
  sku: string;
  atributos: { nombre: string; valor: string }[];
  variantes: { nombre: string; disponible: number; sku: string }[];
}

// Error que garantiza que no se publicó nada. Cualquier otro error al responder deja la duda:
// la respuesta pudo haber salido, y no se reintenta sin comprobarlo antes.
export class SinPublicar extends Error {}

export interface Canal {
  id: string;
  listarSinResponder(): Promise<Pregunta[]>;
  // Todas las preguntas, de la más nueva a la más vieja. La primera página es la 0.
  listarHistorial(pagina: number): Promise<{ preguntas: Pregunta[]; hayMas: boolean }>;
  leerPregunta(externoId: string): Promise<Pregunta | null>;
  leerPublicacion(id: string): Promise<Publicacion | null>;
  responder(externoId: string, texto: string): Promise<void>;
}
