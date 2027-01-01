"use client";

import { useCallback, useEffect, useState } from "react";

type Modo = "apagada" | "borradores" | "automatica";
interface Estado { configurada: boolean; envioActivo: boolean; gasto: number; tope: number; cuentas: { id: number; nombre: string; modo: Modo }[] }

const EXPLICA: Record<Modo, string> = {
  apagada: "", borradores: "Prepara borradores. Los publica una persona.",
  automatica: "Publica sola las que no tienen alertas. Las demás quedan en la bandeja.",
};

// Qué hace la IA con las preguntas nuevas. Solo lo ven los supervisores.
export default function AtencionIa({ onCambio }: { onCambio: () => void }) {
  const [e, setE] = useState<Estado | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const cargar = useCallback(async () => {
    try { const r = await fetch("/api/atencion/ia"); if (r.ok) setE(await r.json()); } catch { /* se reintenta al volver a entrar */ }
  }, []);
  useEffect(() => { cargar(); }, [cargar]);

  async function cambiar(cuentaId: number, modo: Modo) {
    if (modo === "automatica" && !confirm("La IA va a publicar en Mercado Libre, sin que nadie las lea antes, las respuestas que no tengan alertas. Una respuesta publicada no se puede editar. ¿Activar el modo automático?")) return;
    setGuardando(true); setError(null);
    try {
      const r = await fetch("/api/atencion/ia", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cuentaId, modo }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? "No se pudo guardar");
      await cargar(); onCambio();
    } catch (x) { setError(x instanceof Error ? x.message : "Error"); } finally { setGuardando(false); }
  }

  if (!e) return null;
  const dolares = (n: number) => `US$ ${n.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return (
    <div className="atc-barra" style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem", alignItems: "center", marginBottom: "0.9rem", fontSize: "0.82rem", color: "var(--text-muted)" }}>
      {e.cuentas.map(c => (
        <span key={c.id} style={{ display: "inline-flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
          <label htmlFor={`atc-ia-${c.id}`}><i className="fas fa-wand-magic-sparkles" /> IA{e.cuentas.length > 1 && ` · ${c.nombre}`}</label>
          <select id={`atc-ia-${c.id}`} className="sf-input" style={{ width: "auto", padding: "0.3rem 0.6rem", fontSize: "0.82rem" }} value={c.modo} disabled={guardando} onChange={x => cambiar(c.id, x.target.value as Modo)}>
            <option value="apagada">Apagada</option>
            <option value="borradores" disabled={!e.configurada}>Solo borradores</option>
            <option value="automatica" disabled={!e.configurada || !e.envioActivo}>Automática</option>
          </select>
          {EXPLICA[c.modo] && <span>{EXPLICA[c.modo]}</span>}
        </span>
      ))}
      <span>{e.configurada ? `Gasto del mes: ${dolares(e.gasto)} de ${dolares(e.tope)}` : "Falta cargar la clave de Anthropic en Railway."}</span>
      {error && <span role="alert" style={{ color: "var(--error-color)" }}>{error}</span>}
    </div>
  );
}
