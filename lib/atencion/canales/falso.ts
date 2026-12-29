// Canal en memoria para probar sin publicar nada. Imita las situaciones que importan: pregunta
// respondida por fuera, y respuesta que sale bien pero cuya confirmación nunca llega.
import { SinPublicar, type Canal, type Pregunta, type Publicacion } from "./tipos";

export type FallaFalsa = "antes_de_publicar" | "despues_de_publicar";

export class CanalFalso implements Canal {
  id = "falso";
  preguntas = new Map<string, Pregunta>();
  publicaciones = new Map<string, Publicacion>();
  publicadas: { externoId: string; texto: string }[] = [];
  porPagina = 50;
  private falla: FallaFalsa | null = null;

  agregarPregunta(externoId: string, publicacionId: string, texto: string, creadaEn = new Date().toISOString()): void {
    this.preguntas.set(externoId, { externoId, publicacionId, texto, creadaEn, estado: "sin_responder" });
  }

  responderPorFuera(externoId: string, texto: string): void {
    this.marcarRespondida(externoId, texto);
  }

  fallarLaProxima(falla: FallaFalsa): void {
    this.falla = falla;
  }

  async listarSinResponder(): Promise<Pregunta[]> {
    return [...this.preguntas.values()].filter(p => p.estado === "sin_responder");
  }

  async listarHistorial(pagina: number): Promise<{ preguntas: Pregunta[]; hayMas: boolean }> {
    const todas = [...this.preguntas.values()].sort((a, b) => b.creadaEn.localeCompare(a.creadaEn));
    const desde = pagina * this.porPagina;
    return { preguntas: todas.slice(desde, desde + this.porPagina), hayMas: todas.length > desde + this.porPagina };
  }

  async leerPregunta(externoId: string): Promise<Pregunta | null> {
    return this.preguntas.get(externoId) ?? null;
  }

  async leerPublicacion(id: string): Promise<Publicacion | null> {
    return this.publicaciones.get(id) ?? null;
  }

  async responder(externoId: string, texto: string): Promise<void> {
    const falla = this.falla;
    this.falla = null;
    if (falla === "antes_de_publicar") throw new Error("Sin conexión con el canal");
    if (this.preguntas.get(externoId)?.estado !== "sin_responder") throw new SinPublicar("La pregunta ya no está pendiente");
    this.marcarRespondida(externoId, texto);
    this.publicadas.push({ externoId, texto });
    if (falla === "despues_de_publicar") throw new Error("El canal no contestó a tiempo");
  }

  private marcarRespondida(externoId: string, texto: string): void {
    const p = this.preguntas.get(externoId);
    if (!p) throw new Error("No existe la pregunta");
    this.preguntas.set(externoId, { ...p, estado: "respondida", respuesta: { texto, creadaEn: new Date().toISOString() } });
  }
}
