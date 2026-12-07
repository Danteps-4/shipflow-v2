"use client";

import { useState, useEffect, useCallback, useRef, KeyboardEvent } from "react";
import Link from "next/link";
import StoreSwitcher from "@/components/StoreSwitcher";
import UserMenu from "@/components/UserMenu";
import Sidebar from "@/components/Sidebar";
import { encontrarEnvios } from "@/lib/abastecimientoScan";

// Recepción por escaneo: se escanea el tracking de la caja, la pantalla muestra qué envío es y de qué pedidos
// viene cada producto, se confirman las unidades que llegaron y se suman directo al stock.

interface LineaEnvio { id: number; pedidoLineaId: number; pedidoId: number; sku: string; nombre: string; cantidad: number; recibida: number; danada: number }
interface Envio { id: number; tracking: string | null; transportista: string; estado: "preparando" | "en_transito" | "recibido"; fechaSalida: string | null; eta: string | null; fechaLlegada: string | null; lineas: LineaEnvio[]; unidades: number; diasAtraso: number }
interface Recepcion { id: number; envioId: number; tracking: string | null; sku: string; recibida: number; danada: number; sumaStock: boolean; usuario: string; fecha: string }
interface Datos { envios: Envio[]; recepciones: Recepcion[] }
interface Entrada { buenas: string; danadas: string }

const fmtFecha = (f: string | null) => (f ? `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}` : "—");
const fmtHora = (iso: string) => new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const nuevoId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export default function RecepcionAbastecimientoPage() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [datos, setDatos] = useState<Datos | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [codigo, setCodigo] = useState("");
  const [coincidencias, setCoincidencias] = useState<Envio[] | null>(null);
  const [envioId, setEnvioId] = useState<number | null>(null);
  const [entradas, setEntradas] = useState<Record<number, Entrada>>({});
  const [guardando, setGuardando] = useState(false);
  // Un identificador por línea que se mantiene hasta que la confirmación sale bien: si se repite el click o se
  // reintenta tras un corte de red, el servidor reconoce la operación y no suma dos veces.
  const operaciones = useRef<Record<number, string>>({});
  const inputRef = useRef<HTMLInputElement>(null);

  const cargar = useCallback(async () => {
    try {
      const r = await fetch("/api/abastecimiento");
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo cargar");
      setDatos({ envios: d.envios, recepciones: d.recepciones });
      return d.envios as Envio[];
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
      return null;
    }
  }, []);
  useEffect(() => { cargar(); inputRef.current?.focus(); }, [cargar]);

  const envio = datos?.envios.find(e => e.id === envioId) ?? null;
  const abiertos = datos?.envios.filter(e => e.estado !== "recibido") ?? [];

  function abrirEnvio(e: Envio) {
    setEnvioId(e.id); setCoincidencias(null); setError(null); setAviso(null); setEntradas({}); operaciones.current = {};
  }
  function limpiar() {
    setEnvioId(null); setCoincidencias(null); setCodigo(""); setEntradas({}); operaciones.current = {};
    setTimeout(() => inputRef.current?.focus(), 0);
  }

  function buscar() {
    const c = codigo.trim();
    if (!c || !datos) return;
    setError(null); setAviso(null);
    const encontrados = encontrarEnvios(datos.envios, c);
    if (encontrados.length === 0) { setCoincidencias([]); setEnvioId(null); return; }
    if (encontrados.length === 1) { abrirEnvio(encontrados[0]); return; }
    setCoincidencias(encontrados); setEnvioId(null);
  }
  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") { e.preventDefault(); buscar(); }
  }

  const pendiente = (l: LineaEnvio) => l.cantidad - l.recibida - l.danada;
  const entrada = (l: LineaEnvio): Entrada => entradas[l.id] ?? { buenas: "", danadas: "" };
  const setEntrada = (l: LineaEnvio, parcial: Partial<Entrada>) => setEntradas(prev => ({ ...prev, [l.id]: { ...entrada(l), ...parcial } }));

  const confirmadas = envio ? envio.lineas.map(l => ({ l, buenas: Number(entrada(l).buenas || 0), danadas: Number(entrada(l).danadas || 0) })).filter(x => x.buenas + x.danadas > 0) : [];
  const totalBuenas = confirmadas.reduce((t, x) => t + x.buenas, 0);
  const totalDanadas = confirmadas.reduce((t, x) => t + x.danadas, 0);

  async function post(body: Record<string, unknown>): Promise<{ ok: boolean; error?: string; envioCerrado?: boolean }> {
    const r = await fetch("/api/abastecimiento", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    return r.ok ? d : { ok: false, error: d.error ?? "No se pudo guardar" };
  }

  async function confirmar() {
    if (!envio || confirmadas.length === 0) return;
    const invalida = confirmadas.find(x => !Number.isInteger(x.buenas) || !Number.isInteger(x.danadas) || x.buenas < 0 || x.danadas < 0);
    if (invalida) { setError(`${invalida.l.sku}: las unidades tienen que ser números enteros`); return; }
    const exceso = confirmadas.find(x => x.buenas + x.danadas > pendiente(x.l));
    if (exceso) { setError(`${exceso.l.sku}: el envío tenía ${pendiente(exceso.l)} unidades por recibir y estás confirmando ${exceso.buenas + exceso.danadas}. Si llegó de más, corregí la cantidad del envío primero.`); return; }
    setGuardando(true); setError(null);
    try {
      const res = await post({
        accion: "recibir_lineas", id: envio.id,
        lineas: confirmadas.map(x => ({
          envioLineaId: x.l.id, recibidas: x.buenas, danadas: x.danadas,
          operacionId: (operaciones.current[x.l.id] ??= nuevoId()),
        })),
      });
      if (!res.ok) { setError(res.error ?? "No se pudo guardar"); return; }
      setAviso(`Listo: sumé ${totalBuenas} unidad${totalBuenas !== 1 ? "es" : ""} al stock${totalDanadas ? ` y ${totalDanadas} dañada${totalDanadas !== 1 ? "s" : ""} a defectuosos` : ""}.${res.envioCerrado ? " El envío quedó completo." : " Al envío todavía le faltan unidades."}`);
      await cargar();
      limpiar();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setGuardando(false);
    }
  }

  async function accionEnvio(accion: "cerrar_envio" | "marcar_recibido_sin_stock", pregunta: string, mensaje: string) {
    if (!envio || !confirm(pregunta)) return;
    setGuardando(true); setError(null);
    try {
      const res = await post({ accion, id: envio.id });
      if (!res.ok) { setError(res.error ?? "No se pudo guardar"); return; }
      setAviso(mensaje); await cargar(); limpiar();
    } finally {
      setGuardando(false);
    }
  }

  const algoRecibido = !!envio?.lineas.some(l => l.recibida > 0 || l.danada > 0);

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: "100vh" }}>
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <header className="sf-header">
        <button className="sf-menu-toggle" onClick={() => setSidebarOpen(true)}><i className="fas fa-bars" /></button>
        <Link href="/" className="sf-brand"><i className="fas fa-rocket" /> ShipFlow</Link>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "0.75rem" }}><StoreSwitcher /><UserMenu /></div>
      </header>

      <main className="sf-main">
        <div className="sf-container">
          <h1 style={{ fontSize: "1.5rem", fontWeight: 700, marginBottom: "0.25rem" }}>Recepción de mercadería</h1>
          <p style={{ color: "var(--text-muted)", marginBottom: "1.25rem", fontSize: "0.9rem" }}>
            Escaneá el código de tracking de la caja. Te muestro qué envío es y de qué pedidos viene cada producto; confirmás las unidades que llegaron y se suman al stock.
          </p>

          {error && <div className="sf-alert sf-alert-warning" style={{ marginBottom: "1rem" }}><i className="fas fa-circle-exclamation" /><span>{error}</span></div>}
          {aviso && <div className="sf-alert sf-alert-success" style={{ marginBottom: "1rem" }}><i className="fas fa-circle-check" /><span>{aviso}</span></div>}

          <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1.25rem", maxWidth: 560 }}>
            <input ref={inputRef} className="sf-input" style={{ flex: 1, fontSize: "1.05rem" }} placeholder="Escaneá o escribí el tracking y apretá Enter"
              value={codigo} onChange={e => setCodigo(e.target.value)} onKeyDown={onKey} autoComplete="off" />
            <button className="sf-btn" onClick={buscar} disabled={!codigo.trim() || !datos}><i className="fas fa-search" /> Buscar</button>
          </div>

          {coincidencias && coincidencias.length === 0 && (
            <div className="sf-alert sf-alert-warning" style={{ marginBottom: "1rem" }}>
              <i className="fas fa-circle-question" />
              <span>No encontré ningún envío con ese tracking. Revisá que esté cargado en <Link href="/abastecimiento" style={{ textDecoration: "underline" }}>Pedidos a China</Link>, o elegilo de la lista de abajo.</span>
            </div>
          )}
          {coincidencias && coincidencias.length > 1 && (
            <div style={{ marginBottom: "1rem" }}>
              <p style={{ fontSize: "0.85rem", marginBottom: "0.4rem" }}>Ese código coincide con varios envíos, elegí cuál:</p>
              <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                {coincidencias.map(e => <button key={e.id} className="sf-btn sf-btn-secondary" onClick={() => abrirEnvio(e)}>Envío #{e.id} · {e.tracking}{e.estado === "recibido" ? " (ya recibido)" : ""}</button>)}
              </div>
            </div>
          )}

          {envio && (
            <div style={{ border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "1rem 1.1rem", marginBottom: "1.5rem" }}>
              <div style={{ display: "flex", gap: "0.7rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.7rem" }}>
                <span style={{ fontWeight: 700, fontSize: "1.05rem" }}>Envío #{envio.id}</span>
                <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
                  {envio.transportista}{envio.tracking ? ` · ${envio.tracking}` : " · sin tracking"} · llegaba {fmtFecha(envio.eta)}
                  {envio.diasAtraso > 0 ? ` (${envio.diasAtraso} día${envio.diasAtraso !== 1 ? "s" : ""} de atraso)` : ""}
                </span>
                <button className="sf-btn sf-btn-secondary" style={{ marginLeft: "auto" }} onClick={limpiar}><i className="fas fa-times" /> Cerrar</button>
              </div>

              {envio.estado === "recibido" ? (
                <div className="sf-alert sf-alert-warning"><i className="fas fa-circle-info" /><span>Este envío ya está cerrado ({fmtFecha(envio.fechaLlegada)}). No se puede volver a recibir.</span></div>
              ) : (
                <>
                  <div className="sf-table-wrap">
                    <table className="sf-table">
                      <thead><tr><th>Producto</th><th>Pedido</th><th style={{ textAlign: "right" }}>Enviado</th><th style={{ textAlign: "right" }}>Ya recibido</th><th style={{ textAlign: "right" }}>Falta</th><th style={{ width: 150 }}>Llegaron</th><th style={{ width: 90 }}>Dañadas</th></tr></thead>
                      <tbody>
                        {envio.lineas.map((l, i) => {
                          const falta = pendiente(l);
                          return (
                            <tr key={l.id} className={i % 2 === 0 ? "row-even" : "row-odd"}>
                              <td><span style={{ fontFamily: "monospace", fontWeight: 700 }}>{l.sku}</span>{l.nombre && l.nombre !== l.sku && <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}> · {l.nombre}</span>}</td>
                              <td>#{l.pedidoId}</td>
                              <td style={{ textAlign: "right" }}>{l.cantidad}</td>
                              <td style={{ textAlign: "right" }}>{l.recibida + l.danada}{l.danada ? <span style={{ color: "var(--error-color)" }}> ({l.danada} dañ.)</span> : null}</td>
                              <td style={{ textAlign: "right", fontWeight: 700, color: falta ? "#f59e0b" : "#10b981" }}>{falta}</td>
                              <td>
                                <div style={{ display: "flex", gap: "0.3rem" }}>
                                  <input className="sf-input" type="number" min={0} max={falta} style={{ width: 76 }} disabled={falta === 0} value={entrada(l).buenas} onChange={e => setEntrada(l, { buenas: e.target.value })} />
                                  <button className="sf-btn sf-btn-secondary" disabled={falta === 0} title="Llegó todo lo que faltaba" onClick={() => setEntrada(l, { buenas: String(falta), danadas: "" })}>Todo</button>
                                </div>
                              </td>
                              <td><input className="sf-input" type="number" min={0} max={falta} style={{ width: 76 }} disabled={falta === 0} value={entrada(l).danadas} onChange={e => setEntrada(l, { danadas: e.target.value })} /></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div style={{ display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap", marginTop: "0.9rem" }}>
                    <button className="sf-btn" disabled={guardando || confirmadas.length === 0} onClick={confirmar}>
                      <i className={`fas ${guardando ? "fa-spinner fa-spin" : "fa-check"}`} /> Confirmar y sumar al stock
                      {confirmadas.length > 0 && ` (${totalBuenas}${totalDanadas ? ` + ${totalDanadas} dañ.` : ""})`}
                    </button>
                    {algoRecibido
                      ? <button className="sf-btn sf-btn-secondary" disabled={guardando} onClick={() => accionEnvio("cerrar_envio", "¿Cerrar el envío aunque falten unidades? Lo que falta deja de figurar como en camino. No cambia el stock.", "Envío cerrado con faltantes.")}>Cerrar con faltantes</button>
                      : <button className="sf-btn sf-btn-secondary" disabled={guardando} title="La mercadería ya llegó y ya está en el stock contado" onClick={() => accionEnvio("marcar_recibido_sin_stock", "¿Marcar este envío como recibido SIN sumar al stock? Usalo solo si la mercadería ya llegó y ya estaba incluida en el conteo físico: si no, el stock queda corto.", "Envío marcado como recibido, sin tocar el stock.")}>Ya estaba contado: cerrar sin sumar</button>}
                  </div>
                </>
              )}
            </div>
          )}

          {!envio && (
            <>
              <h2 style={{ fontSize: "0.95rem", fontWeight: 700, marginBottom: "0.6rem" }}>Envíos abiertos</h2>
              {!datos && !error && <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1.5rem" }}><i className="fas fa-spinner fa-spin" /> Cargando…</p>}
              {datos && abiertos.length === 0
                ? <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1.5rem" }}>No hay envíos abiertos para recibir.</p>
                : datos && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem", marginBottom: "1.75rem" }}>
                    {abiertos.map(e => (
                      <button key={e.id} className="sf-btn sf-btn-secondary" style={{ justifyContent: "flex-start", textAlign: "left" }} onClick={() => abrirEnvio(e)}>
                        <b>Envío #{e.id}</b>&nbsp;· {e.tracking ?? "sin tracking"} · llega {fmtFecha(e.eta)} · {e.unidades} u.
                        {e.diasAtraso > 0 && <span style={{ color: "var(--error-color)" }}>&nbsp;· {e.diasAtraso} día{e.diasAtraso !== 1 ? "s" : ""} de atraso</span>}
                      </button>
                    ))}
                  </div>
                )}

              <h2 style={{ fontSize: "0.95rem", fontWeight: 700, marginBottom: "0.6rem" }}>Últimas recepciones</h2>
              {datos && datos.recepciones.length === 0
                ? <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>Todavía no se registró ninguna recepción.</p>
                : datos && (
                  <div className="sf-table-wrap">
                    <table className="sf-table">
                      <thead><tr><th>Cuándo</th><th>Envío</th><th>SKU</th><th style={{ textAlign: "right" }}>Llegaron</th><th style={{ textAlign: "right" }}>Dañadas</th><th>Stock</th><th>Usuario</th></tr></thead>
                      <tbody>
                        {datos.recepciones.map((r, i) => (
                          <tr key={r.id} className={i % 2 === 0 ? "row-even" : "row-odd"}>
                            <td>{fmtHora(r.fecha)}</td><td>#{r.envioId}{r.tracking ? ` · ${r.tracking}` : ""}</td>
                            <td style={{ fontFamily: "monospace", fontWeight: 600 }}>{r.sku}</td>
                            <td style={{ textAlign: "right" }}>{r.recibida}</td><td style={{ textAlign: "right" }}>{r.danada || "—"}</td>
                            <td>{r.sumaStock ? "Sumado" : <span style={{ color: "var(--text-muted)" }}>Ya contado</span>}</td><td>{r.usuario}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
