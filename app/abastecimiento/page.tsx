"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import StoreSwitcher from "@/components/StoreSwitcher";
import UserMenu from "@/components/UserMenu";
import Sidebar from "@/components/Sidebar";

// Abastecimiento: pedidos a Jean (China) y envíos que juntan varios pedidos.
// Pantalla inicial: "En camino" (qué viene, cuándo llega y qué está atrasado).

type EstadoPedido = "cancelado" | "con_jean" | "envio_parcial" | "en_camino" | "recibido";
type EstadoEnvio = "preparando" | "en_transito" | "recibido";
interface LineaPedido { id: number; sku: string; nombre: string; cantidad: number; precioUsd: number | null; enviada: number; recibida: number; sinEnviar: number }
interface Pedido { id: number; fecha: string; proveedor: string; nota: string; cancelado: boolean; lineas: LineaPedido[]; unidades: number; totalUsd: number; estado: EstadoPedido }
interface LineaEnvio { id: number; pedidoLineaId: number; pedidoId: number; sku: string; nombre: string; cantidad: number; recibida: number; danada: number }
interface Envio { id: number; tracking: string | null; transportista: string; estado: EstadoEnvio; fechaSalida: string | null; eta: string | null; fechaLlegada: string | null; nota: string; lineas: LineaEnvio[]; unidades: number; diasAtraso: number }
interface FilaProducto { sku: string; nombre: string; enCamino: number; conJean: number; proximaLlegada: string | null; atrasado: boolean }
interface Datos {
  pedidos: Pedido[]; envios: Envio[]; porProducto: FilaProducto[]; stock: { sku: string; nombre: string; cantidad: number }[];
  totales: { enviosEnCamino: number; unidadesEnCamino: number; unidadesConJean: number; enviosAtrasados: number };
}
type Tab = "camino" | "pedidos" | "envios";

interface FormPedido { id?: number; fecha: string; proveedor: string; nota: string; lineas: { id?: number; sku: string; cantidad: string; precio: string }[] }
interface FormEnvio { id?: number; tracking: string; transportista: string; estado: EstadoEnvio; fechaSalida: string; eta: string; nota: string; cantidades: Record<number, string> }

const ETIQUETA_PEDIDO: Record<EstadoPedido, { texto: string; color: string }> = {
  con_jean: { texto: "Con Jean (sin enviar)", color: "#f59e0b" }, envio_parcial: { texto: "Envío parcial", color: "#a78bfa" },
  en_camino: { texto: "En camino", color: "#38bdf8" }, recibido: { texto: "Recibido", color: "#10b981" }, cancelado: { texto: "Cancelado", color: "#64748b" },
};
const ETIQUETA_ENVIO: Record<EstadoEnvio, { texto: string; color: string }> = {
  preparando: { texto: "Preparando", color: "#f59e0b" }, en_transito: { texto: "En tránsito", color: "#38bdf8" }, recibido: { texto: "Recibido", color: "#10b981" },
};

const hoyISO = () => new Date().toISOString().slice(0, 10);
const fmtFecha = (f: string | null) => (f ? `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}` : "—");
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

function Etiqueta({ texto, color }: { texto: string; color: string }) {
  return <span style={{ fontSize: "0.7rem", fontWeight: 700, padding: "0.15rem 0.55rem", borderRadius: 999, color: "#000", background: color, whiteSpace: "nowrap" }}>{texto}</span>;
}
function Tarjeta({ valor, titulo, icono, color }: { valor: number; titulo: string; icono: string; color: string }) {
  return (
    <div style={{ border: "1px solid var(--border-color)", borderLeft: `3px solid ${color}`, borderRadius: "var(--radius)", padding: "0.8rem 1rem", background: "rgba(15,23,42,0.4)" }}>
      <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.4px" }}><i className={icono} style={{ color, marginRight: "0.35rem" }} />{titulo}</div>
      <div style={{ fontSize: "1.6rem", fontWeight: 700, color }}>{valor}</div>
    </div>
  );
}

export default function AbastecimientoPage() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("camino");
  const [datos, setDatos] = useState<Datos | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cargando, setCargando] = useState(true);
  const [pedidoForm, setPedidoForm] = useState<FormPedido | null>(null);
  const [envioForm, setEnvioForm] = useState<FormEnvio | null>(null);
  const [guardando, setGuardando] = useState(false);
  const [errorForm, setErrorForm] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    try {
      const r = await fetch("/api/abastecimiento");
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo cargar");
      setDatos(d); setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setCargando(false);
    }
  }, []);
  useEffect(() => { cargar(); }, [cargar]);

  // Devuelve null si salió bien, o el mensaje de error.
  async function enviar(body: Record<string, unknown>): Promise<string | null> {
    setGuardando(true);
    try {
      const r = await fetch("/api/abastecimiento", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return d.error ?? "No se pudo guardar";
      await cargar();
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : "Error";
    } finally {
      setGuardando(false);
    }
  }
  async function accionDirecta(body: Record<string, unknown>, confirmar?: string) {
    if (confirmar && !confirm(confirmar)) return;
    setError(await enviar(body));
  }

  // ── Pedido ──
  function nuevoPedido() {
    setErrorForm(null);
    setPedidoForm({ fecha: hoyISO(), proveedor: "Jean", nota: "", lineas: [{ sku: "", cantidad: "", precio: "" }] });
  }
  function editarPedido(p: Pedido) {
    setErrorForm(null);
    setPedidoForm({ id: p.id, fecha: p.fecha, proveedor: p.proveedor, nota: p.nota, lineas: p.lineas.map(l => ({ id: l.id, sku: l.sku, cantidad: String(l.cantidad), precio: l.precioUsd == null ? "" : String(l.precioUsd) })) });
  }
  async function guardarPedido() {
    if (!pedidoForm) return;
    const nombre = (sku: string) => datos?.stock.find(s => s.sku === sku.trim().toUpperCase())?.nombre ?? "";
    setErrorForm(null);
    const fallo = await enviar({
      accion: pedidoForm.id ? "editar_pedido" : "crear_pedido", id: pedidoForm.id, fecha: pedidoForm.fecha, proveedor: pedidoForm.proveedor, nota: pedidoForm.nota,
      lineas: pedidoForm.lineas.filter(l => l.sku.trim() || l.cantidad).map(l => ({ id: l.id, sku: l.sku, nombre: nombre(l.sku), cantidad: Number(l.cantidad), precioUsd: l.precio === "" ? null : Number(l.precio) })),
    });
    if (fallo) setErrorForm(fallo); else setPedidoForm(null);
  }

  // ── Envío ──
  function nuevoEnvio() {
    setErrorForm(null);
    setEnvioForm({ tracking: "", transportista: "DHL", estado: "preparando", fechaSalida: "", eta: "", nota: "", cantidades: {} });
  }
  function editarEnvio(e: Envio) {
    setErrorForm(null);
    setEnvioForm({
      id: e.id, tracking: e.tracking ?? "", transportista: e.transportista, estado: e.estado === "recibido" ? "en_transito" : e.estado,
      fechaSalida: e.fechaSalida ?? "", eta: e.eta ?? "", nota: e.nota, cantidades: Object.fromEntries(e.lineas.map(l => [l.pedidoLineaId, String(l.cantidad)])),
    });
  }
  async function guardarEnvio() {
    if (!envioForm) return;
    setErrorForm(null);
    const fallo = await enviar({
      accion: envioForm.id ? "editar_envio" : "crear_envio", id: envioForm.id, tracking: envioForm.tracking, transportista: envioForm.transportista, estado: envioForm.estado,
      fechaSalida: envioForm.fechaSalida || null, eta: envioForm.eta || null, nota: envioForm.nota,
      lineas: Object.entries(envioForm.cantidades).filter(([, c]) => Number(c) > 0).map(([id, c]) => ({ pedidoLineaId: Number(id), cantidad: Number(c) })),
    });
    if (fallo) setErrorForm(fallo); else setEnvioForm(null);
  }

  const stockDe = (sku: string) => datos?.stock.find(s => s.sku === sku)?.cantidad;
  const abiertos = datos?.envios.filter(e => e.estado !== "recibido") ?? [];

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
          <h1 style={{ fontSize: "1.5rem", fontWeight: 700, marginBottom: "0.25rem" }}>Abastecimiento</h1>
          <p style={{ color: "var(--text-muted)", marginBottom: "1.25rem", fontSize: "0.9rem" }}>
            Lo que le pedís a Jean y lo que viaja desde China. Un <b>pedido</b> es la lista que le pasás; un <b>envío</b> es un viaje con tracking que puede juntar productos de varios pedidos.
          </p>

          <div style={{ marginBottom: "1rem" }}>
            <Link href="/abastecimiento/recepcion" className="sf-btn"><i className="fas fa-box-open" /> Recibir mercadería (escanear)</Link>
          </div>

          {error && <div className="sf-alert sf-alert-warning" style={{ marginBottom: "1rem" }}><i className="fas fa-circle-exclamation" /><span>{error}</span></div>}

          <div className="sf-tabs" style={{ marginBottom: "1.25rem" }}>
            <button className={`sf-tab ${tab === "camino" ? "active" : ""}`} onClick={() => setTab("camino")}><i className="fas fa-plane" /> En camino</button>
            <button className={`sf-tab ${tab === "pedidos" ? "active" : ""}`} onClick={() => setTab("pedidos")}>
              <i className="fas fa-clipboard-list" /> Pedidos{datos && datos.pedidos.length > 0 && <span className="sf-tab-badge">{datos.pedidos.length}</span>}
            </button>
            <button className={`sf-tab ${tab === "envios" ? "active" : ""}`} onClick={() => setTab("envios")}>
              <i className="fas fa-box" /> Envíos{datos && datos.envios.length > 0 && <span className="sf-tab-badge">{datos.envios.length}</span>}
            </button>
          </div>

          {cargando && <div style={{ color: "var(--text-muted)" }}><i className="fas fa-spinner fa-spin" /> Cargando…</div>}

          {datos && tab === "camino" && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "0.75rem", marginBottom: "1.5rem" }}>
                <Tarjeta valor={datos.totales.enviosEnCamino} titulo="Envíos abiertos" icono="fas fa-box" color="#38bdf8" />
                <Tarjeta valor={datos.totales.unidadesEnCamino} titulo="Unidades en camino" icono="fas fa-plane" color="#10b981" />
                <Tarjeta valor={datos.totales.unidadesConJean} titulo="Con Jean, sin enviar" icono="fas fa-industry" color="#f59e0b" />
                <Tarjeta valor={datos.totales.enviosAtrasados} titulo="Envíos atrasados" icono="fas fa-triangle-exclamation" color={datos.totales.enviosAtrasados > 0 ? "var(--error-color)" : "#64748b"} />
              </div>

              <h2 style={{ fontSize: "0.95rem", fontWeight: 700, marginBottom: "0.6rem" }}>Por producto</h2>
              {datos.porProducto.length === 0 ? (
                <div className="sf-empty"><i className="fas fa-plane sf-empty-icon" /><p style={{ fontWeight: 600 }}>No hay nada en camino ni pendiente con Jean</p>
                  <p style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>Cargá un pedido en la pestaña Pedidos y después los envíos en que va llegando.</p></div>
              ) : (
                <div className="sf-table-wrap" style={{ marginBottom: "1.75rem" }}>
                  <table className="sf-table">
                    <thead><tr><th>SKU</th><th style={{ textAlign: "right" }}>Stock hoy</th><th style={{ textAlign: "right" }}>En camino</th><th style={{ textAlign: "right" }}>Con Jean</th><th>Próxima llegada</th></tr></thead>
                    <tbody>
                      {datos.porProducto.map((f, i) => (
                        <tr key={f.sku} className={i % 2 === 0 ? "row-even" : "row-odd"}>
                          <td><span style={{ fontFamily: "monospace", fontWeight: 700 }}>{f.sku}</span>{f.nombre && f.nombre !== f.sku && <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}> · {f.nombre}</span>}</td>
                          <td style={{ textAlign: "right", color: (stockDe(f.sku) ?? 0) <= 0 ? "var(--error-color)" : undefined }}>{stockDe(f.sku) ?? "—"}</td>
                          <td style={{ textAlign: "right", fontWeight: 700, color: f.enCamino ? "#38bdf8" : "var(--text-muted)" }}>{f.enCamino}</td>
                          <td style={{ textAlign: "right", fontWeight: 700, color: f.conJean ? "#f59e0b" : "var(--text-muted)" }}>{f.conJean}</td>
                          <td>{fmtFecha(f.proximaLlegada)} {f.atrasado && <Etiqueta texto="Atrasado" color="#ef4444" />}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <h2 style={{ fontSize: "0.95rem", fontWeight: 700, marginBottom: "0.6rem" }}>Envíos abiertos</h2>
              {abiertos.length === 0
                ? <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>No hay envíos abiertos.</p>
                : <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>{abiertos.map(e => <TarjetaEnvio key={e.id} e={e} onEditar={() => editarEnvio(e)} onBorrar={() => accionDirecta({ accion: "borrar_envio", id: e.id }, "¿Borrar este envío? Sus productos vuelven a quedar pendientes con Jean.")} />)}</div>}
            </>
          )}

          {datos && tab === "pedidos" && (
            <>
              <div style={{ display: "flex", marginBottom: "1rem" }}><button className="sf-btn" onClick={nuevoPedido}><i className="fas fa-plus" /> Nuevo pedido</button></div>
              {datos.pedidos.length === 0 && <p style={{ color: "var(--text-muted)" }}>Todavía no cargaste ningún pedido.</p>}
              <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                {datos.pedidos.map(p => (
                  <div key={p.id} style={{ border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.9rem 1.1rem", opacity: p.cancelado ? 0.6 : 1 }}>
                    <div style={{ display: "flex", gap: "0.7rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.5rem" }}>
                      <span style={{ fontWeight: 700 }}>Pedido #{p.id}</span>
                      <Etiqueta {...ETIQUETA_PEDIDO[p.estado]} />
                      <span style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>{fmtFecha(p.fecha)} · {p.proveedor} · {p.unidades} u.{p.totalUsd > 0 ? ` · ${usd(p.totalUsd)}` : ""}</span>
                      <span style={{ marginLeft: "auto", display: "flex", gap: "0.4rem" }}>
                        <button className="sf-btn sf-btn-secondary" onClick={() => editarPedido(p)}><i className="fas fa-pen" /> Editar</button>
                        <button className="sf-btn sf-btn-secondary" onClick={() => accionDirecta({ accion: "editar_pedido", id: p.id, cancelado: !p.cancelado }, p.cancelado ? undefined : "¿Cancelar este pedido? Lo que no se envió deja de contar como pendiente con Jean.")}>
                          {p.cancelado ? "Reactivar" : "Cancelar"}
                        </button>
                        <button className="sf-btn sf-btn-secondary" onClick={() => accionDirecta({ accion: "borrar_pedido", id: p.id }, "¿Borrar el pedido? No se puede deshacer.")}><i className="fas fa-trash" /></button>
                      </span>
                    </div>
                    {p.nota && <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.4rem" }}>{p.nota}</div>}
                    <table className="sf-table"><thead><tr><th>SKU</th><th style={{ textAlign: "right" }}>Pedido</th><th style={{ textAlign: "right" }}>En envíos</th><th style={{ textAlign: "right" }}>Sin enviar</th><th style={{ textAlign: "right" }}>Precio USD</th></tr></thead>
                      <tbody>{p.lineas.map(l => (
                        <tr key={l.id}><td style={{ fontFamily: "monospace", fontWeight: 600 }}>{l.sku}</td><td style={{ textAlign: "right" }}>{l.cantidad}</td>
                          <td style={{ textAlign: "right" }}>{l.enviada}</td><td style={{ textAlign: "right", color: l.sinEnviar ? "#f59e0b" : "var(--text-muted)", fontWeight: l.sinEnviar ? 700 : 400 }}>{l.sinEnviar}</td>
                          <td style={{ textAlign: "right" }}>{l.precioUsd == null ? "—" : usd(l.precioUsd)}</td></tr>
                      ))}</tbody></table>
                  </div>
                ))}
              </div>
            </>
          )}

          {datos && tab === "envios" && (
            <>
              <div style={{ display: "flex", marginBottom: "1rem" }}>
                <button className="sf-btn" onClick={nuevoEnvio} disabled={datos.totales.unidadesConJean === 0} title={datos.totales.unidadesConJean === 0 ? "No hay productos pendientes con Jean para enviar" : undefined}><i className="fas fa-plus" /> Nuevo envío</button>
              </div>
              {datos.envios.length === 0 && <p style={{ color: "var(--text-muted)" }}>Todavía no cargaste ningún envío.</p>}
              <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                {datos.envios.map(e => <TarjetaEnvio key={e.id} e={e} onEditar={() => editarEnvio(e)} onBorrar={() => accionDirecta({ accion: "borrar_envio", id: e.id }, "¿Borrar este envío? Sus productos vuelven a quedar pendientes con Jean.")} />)}
              </div>
            </>
          )}
        </div>
      </main>

      {pedidoForm && (
        <>
          <div className="sf-modal-backdrop" onClick={() => setPedidoForm(null)} />
          <div className="sf-modal" role="dialog" style={{ width: "min(680px, calc(100vw - 2rem))" }}>
            <div className="sf-modal-header"><h3 className="sf-modal-title"><i className="fas fa-clipboard-list" /> {pedidoForm.id ? `Pedido #${pedidoForm.id}` : "Nuevo pedido a Jean"}</h3>
              <button className="sf-close-btn" onClick={() => setPedidoForm(null)}><i className="fas fa-times" /></button></div>
            <div className="sf-modal-body" style={{ display: "flex", flexDirection: "column", gap: "0.8rem" }}>
              <div style={{ display: "flex", gap: "0.7rem", flexWrap: "wrap" }}>
                <label style={{ fontSize: "0.75rem" }}>Fecha<input type="date" className="sf-input" style={{ display: "block" }} value={pedidoForm.fecha} onChange={e => setPedidoForm({ ...pedidoForm, fecha: e.target.value })} /></label>
                <label style={{ fontSize: "0.75rem" }}>Proveedor<input className="sf-input" style={{ display: "block" }} value={pedidoForm.proveedor} onChange={e => setPedidoForm({ ...pedidoForm, proveedor: e.target.value })} /></label>
                <label style={{ fontSize: "0.75rem", flex: 1, minWidth: 160 }}>Nota<input className="sf-input" style={{ display: "block", width: "100%" }} value={pedidoForm.nota} onChange={e => setPedidoForm({ ...pedidoForm, nota: e.target.value })} placeholder="Opcional" /></label>
              </div>
              <div style={{ fontSize: "0.8rem", fontWeight: 600 }}>Productos</div>
              <datalist id="skus-abs">{datos?.stock.map(s => <option key={s.sku} value={s.sku}>{s.nombre}</option>)}</datalist>
              {pedidoForm.lineas.map((l, i) => (
                <div key={i} style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                  <input className="sf-input" list="skus-abs" placeholder="SKU" style={{ flex: 2 }} value={l.sku}
                    onChange={e => setPedidoForm({ ...pedidoForm, lineas: pedidoForm.lineas.map((x, k) => k === i ? { ...x, sku: e.target.value.toUpperCase() } : x) })} />
                  <input className="sf-input" type="number" min={1} placeholder="Cantidad" style={{ flex: 1 }} value={l.cantidad}
                    onChange={e => setPedidoForm({ ...pedidoForm, lineas: pedidoForm.lineas.map((x, k) => k === i ? { ...x, cantidad: e.target.value } : x) })} />
                  <input className="sf-input" type="number" min={0} step="0.01" placeholder="USD c/u" style={{ flex: 1 }} value={l.precio}
                    onChange={e => setPedidoForm({ ...pedidoForm, lineas: pedidoForm.lineas.map((x, k) => k === i ? { ...x, precio: e.target.value } : x) })} />
                  <button className="sf-btn sf-btn-secondary" disabled={pedidoForm.lineas.length === 1} onClick={() => setPedidoForm({ ...pedidoForm, lineas: pedidoForm.lineas.filter((_, k) => k !== i) })}><i className="fas fa-times" /></button>
                </div>
              ))}
              <div><button className="sf-btn sf-btn-secondary" onClick={() => setPedidoForm({ ...pedidoForm, lineas: [...pedidoForm.lineas, { sku: "", cantidad: "", precio: "" }] })}><i className="fas fa-plus" /> Agregar producto</button></div>
              {errorForm && <div className="sf-alert sf-alert-warning"><i className="fas fa-circle-exclamation" /><span>{errorForm}</span></div>}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
                <button className="sf-btn sf-btn-secondary" onClick={() => setPedidoForm(null)}>Cancelar</button>
                <button className="sf-btn" disabled={guardando} onClick={guardarPedido}><i className={`fas ${guardando ? "fa-spinner fa-spin" : "fa-check"}`} /> Guardar</button>
              </div>
            </div>
          </div>
        </>
      )}

      {envioForm && datos && (
        <>
          <div className="sf-modal-backdrop" onClick={() => setEnvioForm(null)} />
          <div className="sf-modal" role="dialog" style={{ width: "min(720px, calc(100vw - 2rem))", maxHeight: "90vh", overflowY: "auto" }}>
            <div className="sf-modal-header"><h3 className="sf-modal-title"><i className="fas fa-box" /> {envioForm.id ? `Envío #${envioForm.id}` : "Nuevo envío"}</h3>
              <button className="sf-close-btn" onClick={() => setEnvioForm(null)}><i className="fas fa-times" /></button></div>
            <div className="sf-modal-body" style={{ display: "flex", flexDirection: "column", gap: "0.8rem" }}>
              <div style={{ display: "flex", gap: "0.7rem", flexWrap: "wrap" }}>
                <label style={{ fontSize: "0.75rem" }}>Tracking<input className="sf-input" style={{ display: "block" }} value={envioForm.tracking} onChange={e => setEnvioForm({ ...envioForm, tracking: e.target.value })} placeholder="Opcional" /></label>
                <label style={{ fontSize: "0.75rem" }}>Transportista<input className="sf-input" style={{ display: "block", width: 110 }} value={envioForm.transportista} onChange={e => setEnvioForm({ ...envioForm, transportista: e.target.value })} /></label>
                <label style={{ fontSize: "0.75rem" }}>Estado
                  <select className="sf-input" style={{ display: "block" }} value={envioForm.estado} onChange={e => setEnvioForm({ ...envioForm, estado: e.target.value as EstadoEnvio })}>
                    <option value="preparando">Preparando</option><option value="en_transito">En tránsito</option></select></label>
                <label style={{ fontSize: "0.75rem" }}>Salió el<input type="date" className="sf-input" style={{ display: "block" }} value={envioForm.fechaSalida} onChange={e => setEnvioForm({ ...envioForm, fechaSalida: e.target.value })} /></label>
                <label style={{ fontSize: "0.75rem" }}>Llega aprox.<input type="date" className="sf-input" style={{ display: "block" }} value={envioForm.eta} onChange={e => setEnvioForm({ ...envioForm, eta: e.target.value })} /></label>
              </div>
              <label style={{ fontSize: "0.75rem" }}>Nota<input className="sf-input" style={{ display: "block", width: "100%" }} value={envioForm.nota} onChange={e => setEnvioForm({ ...envioForm, nota: e.target.value })} placeholder="Opcional" /></label>
              <div style={{ fontSize: "0.8rem", fontWeight: 600 }}>Qué lleva este envío <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>(poné la cantidad de cada producto; vacío = no va)</span></div>
              {datos.pedidos.filter(p => !p.cancelado).map(p => {
                const filas = p.lineas.map(l => ({ l, max: l.sinEnviar + Number(datos.envios.find(e => e.id === envioForm.id)?.lineas.find(x => x.pedidoLineaId === l.id)?.cantidad ?? 0) })).filter(x => x.max > 0);
                if (filas.length === 0) return null;
                return (
                  <div key={p.id} style={{ border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.6rem 0.8rem" }}>
                    <div style={{ fontSize: "0.8rem", fontWeight: 700, marginBottom: "0.4rem" }}>Pedido #{p.id} <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>· {fmtFecha(p.fecha)} · {p.proveedor}</span></div>
                    {filas.map(({ l, max }) => (
                      <div key={l.id} style={{ display: "flex", alignItems: "center", gap: "0.7rem", marginBottom: "0.3rem" }}>
                        <span style={{ fontFamily: "monospace", fontWeight: 600, flex: 1 }}>{l.sku}</span>
                        <span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>pendiente {max}</span>
                        <input className="sf-input" type="number" min={0} max={max} style={{ width: 90 }} value={envioForm.cantidades[l.id] ?? ""}
                          onChange={e => setEnvioForm({ ...envioForm, cantidades: { ...envioForm.cantidades, [l.id]: e.target.value } })} />
                        <button className="sf-btn sf-btn-secondary" onClick={() => setEnvioForm({ ...envioForm, cantidades: { ...envioForm.cantidades, [l.id]: String(max) } })}>Todo</button>
                      </div>
                    ))}
                  </div>
                );
              })}
              {errorForm && <div className="sf-alert sf-alert-warning"><i className="fas fa-circle-exclamation" /><span>{errorForm}</span></div>}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
                <button className="sf-btn sf-btn-secondary" onClick={() => setEnvioForm(null)}>Cancelar</button>
                <button className="sf-btn" disabled={guardando} onClick={guardarEnvio}><i className={`fas ${guardando ? "fa-spinner fa-spin" : "fa-check"}`} /> Guardar</button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function TarjetaEnvio({ e, onEditar, onBorrar }: { e: Envio; onEditar: () => void; onBorrar: () => void }) {
  return (
    <div style={{ border: `1px solid ${e.diasAtraso > 0 ? "rgba(239,68,68,0.5)" : "var(--border-color)"}`, borderRadius: "var(--radius)", padding: "0.9rem 1.1rem" }}>
      <div style={{ display: "flex", gap: "0.7rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.5rem" }}>
        <span style={{ fontWeight: 700 }}>Envío #{e.id}</span>
        <Etiqueta {...ETIQUETA_ENVIO[e.estado]} />
        {e.diasAtraso > 0 && <Etiqueta texto={`${e.diasAtraso} día${e.diasAtraso !== 1 ? "s" : ""} de atraso`} color="#ef4444" />}
        <span style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>
          {e.transportista}{e.tracking ? ` · ${e.tracking}` : " · sin tracking"} · salió {fmtFecha(e.fechaSalida)} · llega {fmtFecha(e.eta)} · {e.unidades} u.
        </span>
        {e.estado !== "recibido" && (
          <span style={{ marginLeft: "auto", display: "flex", gap: "0.4rem" }}>
            <button className="sf-btn sf-btn-secondary" onClick={onEditar}><i className="fas fa-pen" /> Editar</button>
            <button className="sf-btn sf-btn-secondary" onClick={onBorrar}><i className="fas fa-trash" /></button>
          </span>
        )}
      </div>
      {e.nota && <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.4rem" }}>{e.nota}</div>}
      <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
        {e.lineas.map(l => (
          <span key={l.id} style={{ fontSize: "0.8rem", border: "1px solid var(--border-color)", borderRadius: 999, padding: "0.15rem 0.65rem" }}>
            <b style={{ fontFamily: "monospace" }}>{l.sku}</b> ×{l.cantidad} <span style={{ color: "var(--text-muted)" }}>(pedido #{l.pedidoId})</span>
          </span>
        ))}
      </div>
    </div>
  );
}
