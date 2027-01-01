"use client";

import { useState } from "react";
import type { Borrador } from "@/lib/atencion/borradores";
import type { Dato } from "@/lib/atencion/conocimiento";

interface Props { borrador: Borrador | null; automatica: boolean; datos: Dato[]; ocupado: boolean; onPedir: () => Promise<void>; onUsar: (texto: string) => void }

// La sugerencia de la IA. Desde acá no se publica: "Usar" la copia a la respuesta, que la persona revisa y envía.
// En automático, las que salen solas pasan a respondidas; las que se ven acá quedaron para una persona.
export default function AtencionBorrador({ borrador: b, automatica, datos, ocupado, onPedir, onUsar }: Props) {
  const [pidiendo, setPidiendo] = useState(false);
  const preparando = pidiendo || b?.estado === "generando";
  async function pedir() { setPidiendo(true); try { await onPedir(); } finally { setPidiendo(false); } }
  const listo = !preparando && b?.estado === "listo" ? b : null;
  const usados = listo ? datos.filter(d => listo.fuentes.includes(d.id)) : [];

  return (
    <section aria-label="Borrador de la IA" style={{ marginBottom: "0.9rem", border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.8rem 0.9rem", fontSize: "0.85rem" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
        <strong><i className="fas fa-wand-magic-sparkles" style={{ color: "var(--primary-color)" }} /> Borrador de la IA</strong>
        {listo && (listo.texto
          ? <span className={`sf-badge ${listo.motivos.length ? "sf-badge-warning" : "sf-badge-ok"}`}>{listo.motivos.length ? "Revisar con cuidado" : "Sin alertas"}</span>
          : <span className="sf-badge sf-badge-error">Para responder a mano</span>)}
        <button className="sf-btn sf-btn-secondary" style={{ marginLeft: "auto", padding: "0.3rem 0.7rem", fontSize: "0.78rem" }} disabled={preparando || ocupado} onClick={pedir}>
          {preparando ? <><i className="fas fa-spinner fa-spin" /> Preparando…</> : b ? "Hacer otro" : "Preparar borrador"}
        </button>
      </div>

      {!preparando && b?.estado === "error" && <p style={{ margin: "0.6rem 0 0", color: "var(--error-color)" }}>{b.error}</p>}
      {listo && (
        <>
          {listo.viejo && <p style={{ margin: "0.6rem 0 0", color: "var(--text-muted)" }}><i className="fas fa-clock-rotate-left" /> Cambió algún dato o la publicación desde que se escribió. Conviene hacer otro.</p>}
          {listo.motivos.length > 0 && <ul style={{ margin: "0.6rem 0 0 1.1rem" }}>{listo.motivos.map(m => <li key={m}>{m}</li>)}</ul>}
          {automatica && listo.texto && !listo.motivos.length && listo.frenos.length > 0 && <p style={{ margin: "0.6rem 0 0" }}><strong>Por qué no salió sola:</strong> {listo.frenos.join(" ")}</p>}
          {listo.falta && <p style={{ margin: "0.6rem 0 0" }}><strong>Qué falta:</strong> {listo.falta}</p>}
          {listo.texto && (
            <>
              <p style={{ margin: "0.7rem 0", padding: "0.7rem 0.8rem", background: "rgba(15,23,42,0.6)", borderRadius: "var(--radius)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: "0.92rem" }}>{listo.texto}</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem", alignItems: "center" }}>
                <button className="sf-btn" style={{ padding: "0.4rem 0.9rem", fontSize: "0.82rem" }} disabled={ocupado} onClick={() => onUsar(listo.texto!)}>Usar este borrador</button>
                {usados.length > 0 && <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>Sale de: {usados.map(d => d.producto ? `${d.tema} (${d.producto})` : d.tema).join(", ")}</span>}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
