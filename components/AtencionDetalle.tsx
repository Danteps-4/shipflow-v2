"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ConsultaDetalle } from "@/lib/atencion/consultas";
import type { Dato } from "@/lib/atencion/conocimiento";
import type { Borrador } from "@/lib/atencion/borradores";
import AtencionBorrador from "@/components/AtencionBorrador";

const MAX = 2000; // igual que MAX_RESPUESTA, que valida el servidor
const RENOVAR_MS = 60_000;
const REFRESCO_MS = 20_000;

// Lo escrito y no enviado, para no perderlo al mirar otra pregunta.
const borradores = new Map<number, string>();

export function haceCuanto(iso: string): string {
  const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return "recién";
  if (min < 60) return `hace ${min} min`;
  if (min < 24 * 60) return `hace ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
  const d = Math.floor(min / 1440);
  return `hace ${d} día${d !== 1 ? "s" : ""}`;
}
const fecha = (iso: string) => new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const ACCIONES: Record<string, string> = {
  recibida: "Se recibió la pregunta", respondida: "Respondió", respondida_fuera: "Se respondió por fuera de ShipFlow", envio_fallido: "No se pudo publicar",
  envio_incierto: "Envío sin confirmación", tomada_a_otro: "Tomó la pregunta", importada: "Se importó del historial", eliminada: "Se eliminó", cerrada: "Se cerró sin responder", moderada: "Quedó en moderación", reabierta: "Volvió a estar pendiente",
};

interface Props {
  id: number; yo: { id: string; supervisa: boolean }; envioActivo: boolean; version: number;
  onVolver: () => void; onRespondida: () => void; onCambio: () => void;
}

export default function AtencionDetalle({ id, yo, envioActivo, version, onVolver, onRespondida, onCambio }: Props) {
  const [c, setC] = useState<ConsultaDetalle | null>(null);
  const [datos, setDatos] = useState<Dato[]>([]);
  const [ia, setIa] = useState<{ activa: boolean; automatica: boolean; borrador: Borrador | null }>({ activa: false, automatica: false, borrador: null });
  const [texto, setTexto] = useState(() => borradores.get(id) ?? "");
  const [error, setError] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [verFicha, setVerFicha] = useState(false);
  const tomada = useRef(false);

  const cargar = useCallback(async () => {
    try {
      const r = await fetch(`/api/atencion/${id}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo cargar la pregunta");
      setC(d.consulta); setDatos(d.conocimiento ?? []); setIa({ activa: !!d.ia, automatica: !!d.automatica, borrador: d.borrador ?? null });
    } catch (e) { setError(e instanceof Error ? e.message : "Error"); }
  }, [id]);
  useEffect(() => {
    cargar();
    const t = setInterval(() => { if (document.visibilityState === "visible") cargar(); }, REFRESCO_MS);
    return () => clearInterval(t);
  }, [cargar, version]);

  const accion = useCallback(async (body: Record<string, unknown>, keepalive = false) => {
    const r = await fetch(`/api/atencion/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error ?? "No se pudo completar");
    return d as { ocupadaPor?: string | null; resultado?: string };
  }, [id]);

  // Al empezar a escribir queda a nombre del operador; se renueva mientras la tenga abierta.
  const tomar = useCallback(async () => {
    try {
      const { ocupadaPor } = await accion({ accion: "tomar" });
      tomada.current = !ocupadaPor;
      if (ocupadaPor) { setError(`La está respondiendo ${ocupadaPor}.`); cargar(); }
    } catch { /* si no se pudo reservar, el servidor igual controla al enviar */ }
  }, [accion, cargar]);
  useEffect(() => {
    const t = setInterval(() => { if (tomada.current) tomar(); }, RENOVAR_MS);
    const soltar = () => { if (tomada.current) { tomada.current = false; accion({ accion: "soltar" }, true).catch(() => {}); } };
    window.addEventListener("pagehide", soltar);
    return () => { clearInterval(t); window.removeEventListener("pagehide", soltar); soltar(); };
  }, [accion, tomar]);

  function escribir(v: string) { setTexto(v); if (v) borradores.set(id, v); else borradores.delete(id); }

  function usar(d: Dato) {
    if (!tomada.current && !texto) tomar();
    escribir(texto.trim() ? `${texto.trimEnd()}\n${d.contenido}` : d.contenido);
  }

  function usarBorrador(t: string) {
    if (texto.trim() && texto !== t && !confirm("Ya hay algo escrito en la respuesta. ¿Querés reemplazarlo por el borrador?")) return;
    if (!tomada.current) tomar();
    escribir(t);
  }
  async function pedirBorrador() {
    setError(null);
    try { await accion({ accion: "borrador" }); } catch (e) { setError(e instanceof Error ? e.message : "Error"); }
    await cargar(); onCambio();
  }

  async function responder() {
    setEnviando(true); setError(null);
    try {
      const { resultado } = await accion({ accion: "responder", texto });
      if (resultado === "enviada") { borradores.delete(id); tomada.current = false; onRespondida(); return; }
      await cargar(); onCambio();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error"); await cargar(); onCambio();
    } finally { setEnviando(false); }
  }
  async function comprobar() {
    setEnviando(true); setError(null);
    try {
      const { resultado } = await accion({ accion: "comprobar" });
      if (resultado === "enviada") { borradores.delete(id); onRespondida(); return; }
      if (resultado === "incierta") setError("Todavía no se puede confirmar. Se vuelve a comprobar sola en un par de minutos.");
      await cargar(); onCambio();
    } catch (e) { setError(e instanceof Error ? e.message : "Error"); } finally { setEnviando(false); }
  }
  async function quitar() {
    if (!confirm(`La está respondiendo ${c?.tomadaPor}. ¿Querés tomarla igual?`)) return;
    try { await accion({ accion: "quitar" }); tomada.current = true; setError(null); await cargar(); onCambio(); } catch (e) { setError(e instanceof Error ? e.message : "Error"); }
  }

  if (!c) return <div className="sf-card" style={{ padding: "1.25rem" }}>{error ?? <><i className="fas fa-spinner fa-spin" /> Cargando…</>}</div>;

  const p = c.publicacion;
  const ajena = !!c.tomadaPor && c.tomadaPorId !== yo.id;
  const enCamino = c.envios.find(e => e.estado === "incierta" || e.estado === "enviando");
  const fallo = c.estado === "pendiente" && c.envios[0]?.estado === "fallida" ? c.envios[0] : null;
  const largo = texto.trim().length;

  return (
    <div className="sf-card" style={{ padding: "1.25rem", display: "flex", flexDirection: "column", gap: "1rem" }}>
      <button className="sf-btn sf-btn-secondary atc-volver" style={{ alignSelf: "flex-start", padding: "0.35rem 0.8rem", fontSize: "0.8rem" }} onClick={onVolver}><i className="fas fa-arrow-left" /> Volver a la lista</button>

      <div style={{ display: "flex", gap: "0.9rem" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {p?.imagenUrl && <img src={p.imagenUrl} alt="" width={72} height={72} style={{ borderRadius: 8, objectFit: "cover", flexShrink: 0 }} />}
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, overflowWrap: "anywhere" }}>
            {p?.titulo ?? "Publicación sin datos todavía"}
            {p?.permalink && <a href={p.permalink} target="_blank" rel="noreferrer" style={{ marginLeft: "0.5rem", color: "var(--primary-color)", fontSize: "0.8rem" }}>Ver publicación <i className="fas fa-arrow-up-right-from-square" /></a>}
          </div>
          {p && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", marginTop: "0.4rem", alignItems: "center", fontSize: "0.78rem", color: "var(--text-muted)" }}>
              <span className={`sf-badge ${p.activa && p.disponible > 0 ? "sf-badge-ok" : "sf-badge-error"}`}>{p.activa ? (p.disponible > 0 ? `${p.disponible} disponibles` : "Sin stock") : "Publicación pausada"}</span>
              {p.sku && <span>SKU {p.sku}</span>}
              <span>Datos de {haceCuanto(p.sincronizadaEn)}</span>
              <button onClick={() => setVerFicha(v => !v)} style={{ background: "none", border: "none", padding: 0, color: "var(--primary-color)", cursor: "pointer", fontSize: "0.78rem" }}>{verFicha ? "Ocultar ficha" : "Ver ficha"}</button>
            </div>
          )}
        </div>
      </div>

      {verFicha && p && (
        <div style={{ fontSize: "0.82rem", border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.8rem", maxHeight: 280, overflowY: "auto" }}>
          {p.variantes.length > 0 && <><strong>Variantes</strong><ul style={{ margin: "0.3rem 0 0.8rem 1.1rem" }}>{p.variantes.map((v, i) => <li key={i}>{v.nombre || "Variante"}: {v.disponible} disponibles{v.sku && ` · ${v.sku}`}</li>)}</ul></>}
          {p.atributos.length > 0 && <><strong>Características</strong><ul style={{ margin: "0.3rem 0 0.8rem 1.1rem" }}>{p.atributos.map((a, i) => <li key={i}>{a.nombre}: {a.valor}</li>)}</ul></>}
          {p.descripcion && <><strong>Descripción</strong><p style={{ whiteSpace: "pre-wrap", margin: "0.3rem 0 0", overflowWrap: "anywhere" }}>{p.descripcion}</p></>}
        </div>
      )}

      <div style={{ background: "rgba(15,23,42,0.6)", borderRadius: "var(--radius)", padding: "0.9rem 1rem" }}>
        <div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginBottom: "0.3rem" }}>Pregunta del comprador · {fecha(c.recibidaEn)} ({haceCuanto(c.recibidaEn)}) · {c.cuenta}</div>
        <div style={{ fontSize: "1.02rem", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{c.texto}</div>
      </div>

      {error && <div className="sf-alert sf-alert-warning" role="alert"><i className="fas fa-triangle-exclamation" /> {error}</div>}
      {!error && fallo && <div className="sf-alert sf-alert-warning"><i className="fas fa-triangle-exclamation" /> <span>El último intento no se publicó: {fallo.error}. Podés volver a intentarlo.</span></div>}

      {c.estado === "pendiente" && enCamino && (
        <div className="sf-alert sf-alert-warning" style={{ flexDirection: "column" }}>
          <span><i className="fas fa-hourglass-half" /> No llegó la confirmación de esta respuesta. Puede haberse publicado, así que no se puede enviar otra hasta comprobarlo.</span>
          <span style={{ whiteSpace: "pre-wrap", color: "var(--text-color)" }}>{enCamino.texto}</span>
          <button className="sf-btn sf-btn-secondary" style={{ padding: "0.4rem 0.9rem", fontSize: "0.82rem" }} disabled={enviando} onClick={comprobar}><i className={`fas fa-rotate ${enviando ? "fa-spin" : ""}`} /> Comprobar ahora</button>
        </div>
      )}

      {c.estado === "pendiente" && !enCamino && (ajena ? (
        <div className="sf-alert" style={{ border: "1px solid var(--border-color)", alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ flex: 1 }}><i className="fas fa-user-pen" /> La está respondiendo <strong>{c.tomadaPor}</strong>.</span>
          {yo.supervisa && <button className="sf-btn sf-btn-secondary" style={{ padding: "0.35rem 0.8rem", fontSize: "0.8rem" }} onClick={quitar}>Tomarla igual</button>}
        </div>
      ) : (
        <div>
          {ia.activa && <AtencionBorrador borrador={ia.borrador} automatica={ia.automatica} datos={datos} ocupado={enviando} onPedir={pedirBorrador} onUsar={usarBorrador} />}
          {datos.length > 0 && (
            <details style={{ marginBottom: "0.9rem", fontSize: "0.82rem", border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.6rem 0.8rem" }}>
              <summary style={{ cursor: "pointer" }}><i className="fas fa-book-open" style={{ color: "var(--primary-color)" }} /> Datos aprobados para responder ({datos.length})</summary>
              <ul style={{ listStyle: "none", padding: 0, margin: "0.5rem 0 0", maxHeight: 260, overflowY: "auto" }}>
                {datos.map(d => (
                  <li key={d.id} style={{ display: "flex", gap: "0.6rem", alignItems: "flex-start", padding: "0.45rem 0", borderTop: "1px solid var(--border-color)" }}>
                    <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                      <strong>{d.tema}</strong>{d.producto && <span style={{ color: "var(--text-muted)" }}> · {d.producto}</span>}{d.siempreRevisar && <span className="sf-badge sf-badge-warning" style={{ marginLeft: "0.4rem" }}>Tema delicado</span>}
                      <span style={{ display: "block", whiteSpace: "pre-wrap", color: "var(--text-muted)" }}>{d.contenido}</span>
                    </span>
                    <button className="sf-btn-edit" disabled={enviando} onClick={() => usar(d)}>Usar</button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <label className="sf-label" htmlFor="atc-respuesta">Tu respuesta</label>
          <textarea id="atc-respuesta" className="sf-input" style={{ minHeight: "8rem", marginTop: "0.4rem" }} value={texto} disabled={enviando}
            placeholder="Escribí la respuesta que va a ver el comprador" onChange={e => { if (!tomada.current && !texto) tomar(); escribir(e.target.value); }} />
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", marginTop: "0.6rem" }}>
            <button className="sf-btn" disabled={enviando || !envioActivo || largo === 0 || largo > MAX} onClick={responder}>
              <i className={`fas ${enviando ? "fa-spinner fa-spin" : "fa-paper-plane"}`} /> {enviando ? "Publicando…" : "Publicar respuesta"}
            </button>
            <span style={{ fontSize: "0.78rem", color: largo > MAX ? "var(--error-color)" : "var(--text-muted)" }}>{largo} / {MAX}</span>
            <span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>{envioActivo ? "Se publica a la vista de todos y no se puede editar." : "El envío está desactivado."}</span>
          </div>
        </div>
      ))}

      {c.estado === "respondida" && (
        <div style={{ borderLeft: "3px solid var(--success-color)", paddingLeft: "0.9rem" }}>
          <div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginBottom: "0.3rem" }}>
            Respuesta{c.respondidaEn && ` · ${fecha(c.respondidaEn)}`} · {c.origenRespuesta === "shipflow" ? c.respondidaPor : "por fuera de ShipFlow"}
          </div>
          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{c.respuesta || "(sin texto)"}</div>
        </div>
      )}
      {["cerrada", "moderada", "eliminada"].includes(c.estado) && <div className="sf-alert sf-alert-warning"><i className="fas fa-ban" /> Esta pregunta está {c.estado}: ya no se puede responder.</div>}

      <details style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
        <summary style={{ cursor: "pointer" }}>Historial ({c.historial.length})</summary>
        <ul style={{ listStyle: "none", padding: 0, margin: "0.6rem 0 0" }}>
          {c.historial.map((h, i) => <li key={i} style={{ padding: "0.25rem 0" }}>{fecha(h.fecha)} · <strong>{h.actor}</strong> · {ACCIONES[h.accion] ?? h.accion}{h.detalle && ` — ${h.detalle}`}</li>)}
        </ul>
      </details>
    </div>
  );
}
