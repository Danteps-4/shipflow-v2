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

export interface Canal {
  id: string;
  listarSinResponder(): Promise<Pregunta[]>;
  leerPregunta(externoId: string): Promise<Pregunta | null>;
  leerPublicacion(id: string): Promise<Publicacion | null>;
  responder(externoId: string, texto: string): Promise<void>;
}
