"use client";

import { useCallback, useEffect, useState } from "react";

interface Estado { configurada: boolean; gasto: number; tope: number; cuentas: { id: number; nombre: string; activa: boolean }[] }

// Interruptor de los borradores con IA. Solo lo ven los supervisores.
export default function AtencionIa({ onCambio }: { onCambio: () => void }) {
  const [e, setE] = useState<Estado | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const cargar = useCallback(async () => {
    try { const r = await fetch("/api/atencion/ia"); if (r.ok) setE(await r.json()); } catch { /* se reintenta al volver a entrar */ }
  }, []);
  useEffect(() => { cargar(); }, [cargar]);

  async function cambiar(cuentaId: number, activa: boolean) {
    setGuardando(true); setError(null);
    try {
      const r = await fetch("/api/atencion/ia", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cuentaId, activa }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? "No se pudo guardar");
      await cargar(); onCambio();
    } catch (x) { setError(x instanceof Error ? x.message : "Error"); } finally { setGuardando(false); }
  }

  if (!e) return null;
  const dolares = (n: number) => `US$ ${n.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return (
    <div className="atc-barra" style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem", alignItems: "center", marginBottom: "0.9rem", fontSize: "0.82rem", color: "var(--text-muted)" }}>
      {e.cuentas.map(c => (
        <span key={c.id} style={{ display: "inline-flex", gap: "0.5rem", alignItems: "center" }}>
          <span><i className="fas fa-wand-magic-sparkles" /> Borradores con IA{e.cuentas.length > 1 && ` · ${c.nombre}`}: <strong style={{ color: "var(--text-color)" }}>{c.activa ? "prendidos" : "apagados"}</strong></span>
          {(c.activa || e.configurada) && (
            <button className="sf-btn sf-btn-secondary" style={{ padding: "0.3rem 0.7rem", fontSize: "0.78rem" }} disabled={guardando} onClick={() => cambiar(c.id, !c.activa)}>{c.activa ? "Apagar" : "Prender"}</button>
          )}
        </span>
      ))}
      <span>{e.configurada ? `Gasto del mes: ${dolares(e.gasto)} de ${dolares(e.tope)}` : "Falta cargar la clave de Anthropic en Railway."}</span>
      {error && <span role="alert" style={{ color: "var(--error-color)" }}>{error}</span>}
    </div>
  );
}
