"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import StoreSwitcher from "@/components/StoreSwitcher";
import UserMenu from "@/components/UserMenu";
import Sidebar from "@/components/Sidebar";
import AtencionDetalle, { haceCuanto } from "@/components/AtencionDetalle";
import AtencionIa from "@/components/AtencionIa";
import type { ConsultaLista, Filtro } from "@/lib/atencion/consultas";
import type { Semaforo } from "@/lib/atencion/borradores";

// Bandeja de preguntas de los compradores. Muestra las cuentas conectadas juntas, sin depender de la tienda activa.

interface Datos {
  consultas: ConsultaLista[]; hayMas: boolean; pendientes: number; envioActivo: boolean; demo: boolean; borradores: Record<number, Semaforo>;
  cuentas: { id: number; nombre: string; error: string; ultimaSync: string | null; importando: boolean }[];
}
const REFRESCO_MS = 20_000;
const SOLAPAS: { id: Filtro; label: string }[] = [{ id: "pendientes", label: "Sin responder" }, { id: "respondidas", label: "Respondidas" }, { id: "otras", label: "Cerradas" }];
const BORRADOR: Record<Semaforo, [string, string]> = { listo: ["sf-badge-ok", "Borrador listo"], revisar: ["sf-badge-warning", "Borrador para revisar"], sin_respuesta: ["sf-badge-error", "Responder a mano"] };
const VACIO: Record<Filtro, string> = { pendientes: "No hay preguntas sin responder.", respondidas: "Todavía no hay preguntas respondidas.", otras: "No hay preguntas cerradas, moderadas ni eliminadas." };

export default function AtencionPage() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [yo, setYo] = useState<{ id: string; supervisa: boolean } | null>(null);
  const [datos, setDatos] = useState<Datos | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [filtro, setFiltro] = useState<Filtro>("pendientes");
  const [texto, setTexto] = useState("");
  const [buscar, setBuscar] = useState("");
  const [dias, setDias] = useState("");
  const [cuenta, setCuenta] = useState("");
  const [pagina, setPagina] = useState(0);
  const [elegida, setElegida] = useState<number | null>(null);
  const [actualizando, setActualizando] = useState(false);
  const [version, setVersion] = useState(0); // obliga al detalle a releerse
  const pedido = useRef(0);

  useEffect(() => {
    fetch("/api/user/me").then(r => r.json()).then(d => d.user && setYo({ id: d.user.id, supervisa: d.user.role === "admin" || !!d.user.atencionPuedeSupervisar })).catch(() => {});
  }, []);
  useEffect(() => { const t = setTimeout(() => { setBuscar(texto.trim()); setPagina(0); }, 350); return () => clearTimeout(t); }, [texto]);

  const cargar = useCallback(async (): Promise<Datos | null> => {
    const n = ++pedido.current;
    try {
      const q = new URLSearchParams({ filtro, pagina: String(pagina), ...(buscar && { q: buscar }), ...(dias && { dias }), ...(cuenta && { cuenta }) });
      const r = await fetch(`/api/atencion?${q}`);
      const d = await r.json().catch(() => ({}));
      if (n !== pedido.current) return null; // llegó tarde: ya se pidió otra cosa
      if (!r.ok) throw new Error(d.error ?? "No se pudieron cargar las preguntas");
      setDatos(d); setError(null);
      window.dispatchEvent(new CustomEvent("atencion:pendientes", { detail: d.pendientes })); // el contador de arriba no espera su turno
      return d;
    } catch (e) {
      if (n === pedido.current) setError(e instanceof Error ? e.message : "Error");
      return null;
    }
  }, [filtro, pagina, buscar, dias, cuenta]);

  useEffect(() => {
    cargar();
    const t = setInterval(() => { if (document.visibilityState === "visible") cargar(); }, REFRESCO_MS);
    return () => clearInterval(t);
  }, [cargar]);
  useEffect(() => { if (!aviso) return; const t = setTimeout(() => setAviso(null), 6000); return () => clearTimeout(t); }, [aviso]);

  async function actualizar() {
    setActualizando(true);
    try { await fetch("/api/atencion", { method: "POST" }); await cargar(); setVersion(v => v + 1); } finally { setActualizando(false); }
  }
  async function simular(accion: string, mensaje: string) {
    await fetch("/api/atencion/demo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accion, id: elegida }) });
    setAviso(mensaje); await cargar();
  }
  // Al responder se pasa a la siguiente, así se puede trabajar la lista de corrido.
  async function alResponder(id: number) {
    setAviso("Respuesta publicada.");
    const lista = datos?.consultas ?? [];
    const i = lista.findIndex(c => c.id === id);
    const siguiente = filtro === "pendientes" ? lista[i + 1] ?? lista[i - 1] : undefined;
    setElegida(siguiente && siguiente.id !== id ? siguiente.id : null);
    await cargar();
  }
  const cambiarFiltro = (f: Filtro) => { setFiltro(f); setPagina(0); setElegida(null); };

  const cuentasConError = datos?.cuentas.filter(c => c.error) ?? [];
  const ultima = datos?.cuentas.map(c => c.ultimaSync).filter(Boolean).sort()[0];

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: "100vh" }}>
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <header className="sf-header">
        <button className="sf-menu-toggle" onClick={() => setSidebarOpen(true)}><i className="fas fa-bars" /></button>
        <Link href="/" className="sf-brand"><i className="fas fa-rocket" /> ShipFlow</Link>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "0.75rem" }}><StoreSwitcher /><UserMenu /></div>
      </header>

      <main className="sf-main">
        <div className={`sf-container ${elegida ? "atc-con-detalle" : ""}`} style={{ maxWidth: 1280 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", marginBottom: "1rem" }}>
            <h1 style={{ fontSize: "1.4rem", fontWeight: 700, margin: 0 }}><i className="fas fa-comments" style={{ color: "var(--primary-color)", marginRight: "0.5rem" }} />Preguntas</h1>
            <span style={{ marginLeft: "auto", fontSize: "0.78rem", color: "var(--text-muted)" }}>{ultima ? `Actualizado ${haceCuanto(ultima)}` : ""}{datos?.cuentas.some(c => c.importando) ? " · Importando preguntas anteriores…" : ""}</span>
            <button className="sf-btn sf-btn-secondary" style={{ padding: "0.45rem 0.9rem", fontSize: "0.82rem" }} onClick={actualizar} disabled={actualizando}>
              <i className={`fas fa-rotate ${actualizando ? "fa-spin" : ""}`} /> Actualizar
            </button>
          </div>

          {error && <div className="sf-alert sf-alert-warning" role="alert" style={{ marginBottom: "0.75rem" }}><i className="fas fa-triangle-exclamation" /> {error}</div>}
          {cuentasConError.map(c => (
            <div key={c.id} className="sf-alert sf-alert-warning" role="alert" style={{ marginBottom: "0.75rem" }}>
              <i className="fas fa-triangle-exclamation" /> <span>No se pueden traer preguntas nuevas de <strong>{c.nombre}</strong>: {c.error}</span>
            </div>
          ))}
          {datos && !datos.demo && datos.cuentas.length === 0 && (
            <div className="sf-alert sf-alert-warning" style={{ marginBottom: "0.75rem" }}><i className="fas fa-plug" /> No hay ninguna cuenta de Mercado Libre conectada.</div>
          )}
          {datos && !datos.envioActivo && (
            <div className="sf-alert sf-alert-warning" style={{ marginBottom: "0.75rem" }}><i className="fas fa-lock" /> El envío está desactivado: podés ver las preguntas, pero no publicar respuestas.</div>
          )}
          {datos?.demo && (
            <div className="sf-alert" style={{ marginBottom: "0.75rem", border: "1px dashed var(--primary-color)", flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ flex: "1 1 220px" }}><i className="fas fa-flask" style={{ color: "var(--primary-color)" }} /> <strong>Modo de prueba.</strong> Las preguntas son inventadas y no se publica nada.</span>
              <BotonDemo onClick={() => simular("nueva", "Entró una pregunta simulada.")}>Simular pregunta</BotonDemo>
              <BotonDemo onClick={() => simular("sin_conexion", "El próximo envío va a fallar antes de publicarse.")}>Próximo envío sin conexión</BotonDemo>
              <BotonDemo onClick={() => simular("corte", "El próximo envío se va a publicar, pero sin confirmación.")}>Próximo envío sin confirmación</BotonDemo>
              <BotonDemo disabled={!elegida} onClick={() => simular("por_fuera", "La pregunta elegida se respondió por fuera de ShipFlow.")}>Responder por fuera la elegida</BotonDemo>
            </div>
          )}
          {aviso && <div className="sf-alert sf-alert-ok" role="status" style={{ marginBottom: "0.75rem" }}><i className="fas fa-check" /> {aviso}</div>}

          {yo?.supervisa && <AtencionIa onCambio={() => { cargar(); setVersion(v => v + 1); }} />}

          <div className="sf-tabs atc-barra" style={{ marginBottom: "0.9rem", overflowX: "auto", overflowY: "hidden" }}>
            {SOLAPAS.map(s => (
              <button key={s.id} className={`sf-tab ${filtro === s.id ? "active" : ""}`} style={{ whiteSpace: "nowrap" }} onClick={() => cambiarFiltro(s.id)}>
                {s.label}{s.id === "pendientes" && datos && <span className="sf-tab-badge">{datos.pendientes}</span>}
              </button>
            ))}
          </div>

          <div className="atc-barra atc-filtros">
            <input className="sf-input" style={{ flex: "1 1 240px", width: "auto" }} aria-label="Buscar" placeholder="Buscar por pregunta, producto, SKU o publicación" value={texto} onChange={e => setTexto(e.target.value)} />
            <select className="sf-input" style={{ width: "auto" }} aria-label="Período" value={dias} onChange={e => { setDias(e.target.value); setPagina(0); }}>
              <option value="">Cualquier fecha</option><option value="1">Últimas 24 h</option><option value="7">Últimos 7 días</option><option value="30">Últimos 30 días</option>
            </select>
            {(datos?.cuentas.length ?? 0) > 1 && (
              <select className="sf-input" style={{ width: "auto" }} aria-label="Cuenta" value={cuenta} onChange={e => { setCuenta(e.target.value); setPagina(0); }}>
                <option value="">Todas las cuentas</option>{datos!.cuentas.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
              </select>
            )}
          </div>

          <div className="atc-panel">
            <section className="atc-lista" aria-label="Lista de preguntas">
              {!datos && !error && <p style={{ color: "var(--text-muted)" }}><i className="fas fa-spinner fa-spin" /> Cargando…</p>}
              {datos?.consultas.length === 0 && (
                <div className="sf-empty"><div className="sf-empty-icon"><i className="fas fa-inbox" /></div>{buscar || dias ? "Ninguna pregunta coincide con el filtro." : VACIO[filtro]}</div>
              )}
              {datos?.consultas.map(c => (
                <button key={c.id} className={`atc-item ${elegida === c.id ? "activo" : ""}`} onClick={() => setElegida(c.id)} aria-current={elegida === c.id}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {c.imagenUrl ? <img src={c.imagenUrl} alt="" width={48} height={48} /> : <span className="atc-sinfoto"><i className="fas fa-image" /></span>}
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="atc-titulo">{c.titulo}</span>
                    <span className="atc-texto">{c.texto}</span>
                    <span className="atc-pie">
                      <span title={new Date(c.recibidaEn).toLocaleString("es-AR")}><i className="far fa-clock" /> {haceCuanto(c.recibidaEn)}</span>
                      {(datos.cuentas.length > 1) && <span>{c.cuenta}</span>}
                      {c.estado === "pendiente" && c.tomadaPor && <span className="sf-badge sf-badge-store">{c.tomadaPorId === yo?.id ? "La tenés vos" : `La responde ${c.tomadaPor}`}</span>}
                      {c.estado === "pendiente" && (c.envio === "incierta" || c.envio === "enviando") && <span className="sf-badge sf-badge-warning">Comprobando envío</span>}
                      {datos.borradores[c.id] && <span className={`sf-badge ${BORRADOR[datos.borradores[c.id]][0]}`}>{BORRADOR[datos.borradores[c.id]][1]}</span>}
                      {c.estado === "pendiente" && c.envio === "fallida" && <span className="sf-badge sf-badge-error">No se publicó</span>}
                      {c.estado === "respondida" && <span className="sf-badge sf-badge-ok">{c.origenRespuesta === "shipflow" ? c.respondidaPor : "Por fuera de ShipFlow"}</span>}
                      {["cerrada", "moderada", "eliminada"].includes(c.estado) && <span className="sf-badge sf-badge-warning">{c.estado}</span>}
                    </span>
                  </span>
                </button>
              ))}
              {datos && (pagina > 0 || datos.hayMas) && (
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "0.75rem", fontSize: "0.8rem", color: "var(--text-muted)" }}>
                  <button className="sf-btn sf-btn-secondary" style={{ padding: "0.35rem 0.8rem", fontSize: "0.8rem" }} disabled={pagina === 0} onClick={() => setPagina(p => p - 1)}>Anterior</button>
                  Página {pagina + 1}
                  <button className="sf-btn sf-btn-secondary" style={{ padding: "0.35rem 0.8rem", fontSize: "0.8rem" }} disabled={!datos.hayMas} onClick={() => setPagina(p => p + 1)}>Siguiente</button>
                </div>
              )}
            </section>

            <section className="atc-detalle" aria-label="Pregunta elegida">
              {elegida && yo
                ? <AtencionDetalle key={elegida} id={elegida} yo={yo} envioActivo={!!datos?.envioActivo} version={version} onVolver={() => setElegida(null)} onRespondida={() => alResponder(elegida)} onCambio={cargar} />
                : <div className="sf-empty atc-elegir"><div className="sf-empty-icon"><i className="fas fa-comment-dots" /></div>Elegí una pregunta de la lista para verla y responderla.</div>}
            </section>
          </div>
        </div>
      </main>

      <style jsx global>{`
        .atc-panel { display: grid; grid-template-columns: minmax(300px, 420px) minmax(0, 1fr); gap: 1.25rem; align-items: start; }
        .atc-filtros { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-bottom: 1rem; }
        .atc-item { display: flex; gap: 0.75rem; width: 100%; text-align: left; padding: 0.8rem; margin-bottom: 0.5rem; background: var(--surface-color); border: 1px solid var(--border-color); border-radius: var(--radius); color: var(--text-color); font-family: inherit; cursor: pointer; }
        .atc-item:hover, .atc-item.activo { border-color: var(--primary-color); }
        .atc-item.activo { background: rgba(59, 130, 246, 0.1); }
        .atc-item img, .atc-sinfoto { width: 48px; height: 48px; border-radius: 6px; object-fit: cover; flex-shrink: 0; background: var(--border-color); }
        .atc-sinfoto { display: flex; align-items: center; justify-content: center; color: var(--text-muted); }
        .atc-titulo { display: block; font-size: 0.75rem; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .atc-texto { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 0.9rem; font-weight: 500; margin: 0.15rem 0 0.35rem; overflow-wrap: anywhere; }
        .atc-pie { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; font-size: 0.74rem; color: var(--text-muted); }
        .atc-detalle { position: sticky; top: 1rem; }
        .atc-volver { display: none; }
        @media (max-width: 860px) {
          .atc-panel { grid-template-columns: minmax(0, 1fr); }
          .atc-con-detalle .atc-lista, .atc-con-detalle .atc-barra, .atc-elegir { display: none; }
          .atc-detalle { position: static; }
          .atc-volver { display: inline-flex; }
        }
      `}</style>
    </div>
  );
}

function BotonDemo({ children, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...p} className="sf-btn sf-btn-secondary" style={{ padding: "0.3rem 0.7rem", fontSize: "0.76rem" }}>{children}</button>;
}
