// Seguro de publicación: un canal envuelto con conEnvioProtegido no publica nada mientras
// ATENCION_ENVIO_ACTIVO no sea "1". Todo canal real se tiene que entregar siempre envuelto.
// Se prende en Railway recién con autorización.
import { SinPublicar, type Canal } from "./canales/tipos";

export const envioActivo = (): boolean => process.env.ATENCION_ENVIO_ACTIVO === "1";

export class EnvioDesactivado extends SinPublicar {
  constructor() {
    super("El envío de respuestas está desactivado: no se publicó nada.");
    this.name = "EnvioDesactivado";
  }
}

export function conEnvioProtegido(canal: Canal, activo: () => boolean = envioActivo): Canal {
  return {
    id: canal.id,
    listarSinResponder: () => canal.listarSinResponder(),
    listarHistorial: pagina => canal.listarHistorial(pagina),
    leerPregunta: id => canal.leerPregunta(id),
    leerPublicacion: id => canal.leerPublicacion(id),
    async responder(externoId, texto) {
      if (!activo()) throw new EnvioDesactivado();
      await canal.responder(externoId, texto);
    },
  };
}
