"use client";

import { useEffect, useRef, useState } from "react";

const POLL_MS = 30_000;
const VISTA_KEY = "atencion_ultima_vista";

// Contador de preguntas sin responder. Un solo componente cuenta y avisa, para no consultar dos veces.
export default function AtencionNotificationBell() {
  const [pendientes, setPendientes] = useState<number | null>(null);
  const [nueva, setNueva] = useState(false);
  const ultima = useRef<number | null>(null);

  useEffect(() => {
    let cancelado = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    async function consultar() {
      try {
        const r = await fetch("/api/atencion?aviso=1");
        if (!r.ok || cancelado) return;
        const d = await r.json() as { pendientes: number; ultimaId: number };
        setPendientes(d.pendientes);
        if (ultima.current !== null && d.ultimaId > ultima.current) setNueva(true);
        ultima.current = Math.max(ultima.current ?? 0, d.ultimaId);
        localStorage.setItem(VISTA_KEY, String(ultima.current));
      } catch { /* se reintenta en la próxima vuelta */ }
    }

    (async () => {
      try {
        const { user } = await (await fetch("/api/user/me")).json();
        if (cancelado || !user || (user.role !== "admin" && !((user.modules ?? []).includes("atencion") && (!user.linkAccess || user.linkAccess.includes("/atencion"))))) return;
        const guardada = localStorage.getItem(VISTA_KEY);
        ultima.current = guardada ? Number(guardada) : null;
        await consultar();
        if (!cancelado) timer = setInterval(consultar, POLL_MS);
      } catch { /* sin sesión */ }
    })();
    const alCambiar = (e: Event) => setPendientes(previo => (previo === null ? previo : (e as CustomEvent<number>).detail));
    window.addEventListener("atencion:pendientes", alCambiar);
    return () => { cancelado = true; if (timer) clearInterval(timer); window.removeEventListener("atencion:pendientes", alCambiar); };
  }, []);

  useEffect(() => { if (!nueva) return; const t = setTimeout(() => setNueva(false), 10_000); return () => clearTimeout(t); }, [nueva]);

  if (pendientes === null) return null;
  return (
    <>
      <a href="/atencion" title={`Preguntas sin responder: ${pendientes}`} aria-label={`Preguntas sin responder: ${pendientes}`}
        style={{ border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.35rem 0.6rem", color: "var(--text-color)", fontSize: "0.85rem", position: "relative", display: "flex", alignItems: "center", textDecoration: "none" }}>
        <i className="fas fa-comments" />
        {pendientes > 0 && (
          <span style={{ position: "absolute", top: -5, right: -5, background: "#ef4444", color: "#fff", borderRadius: "999px", fontSize: "0.62rem", fontWeight: 700, lineHeight: 1, padding: "2px 4px", minWidth: 15, textAlign: "center" }}>
            {pendientes > 99 ? "99+" : pendientes}
          </span>
        )}
      </a>
      {nueva && (
        <a href="/atencion" role="alert"
          style={{ position: "fixed", top: 80, right: 20, zIndex: 5000, width: "min(320px, calc(100vw - 2.5rem))", background: "var(--surface-color)", color: "var(--text-color)", border: "1px solid var(--border-color)", borderLeft: "4px solid var(--primary-color)", borderRadius: "var(--radius)", boxShadow: "0 15px 35px -8px rgba(0,0,0,0.6)", padding: "0.9rem 1rem", textDecoration: "none", fontSize: "0.85rem" }}>
          <i className="fas fa-comments" style={{ color: "var(--primary-color)", marginRight: "0.5rem" }} /><strong>Entró una pregunta nueva</strong>
        </a>
      )}
    </>
  );
}
