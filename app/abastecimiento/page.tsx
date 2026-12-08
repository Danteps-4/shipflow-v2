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
interface Pedido { id: number; fecha: string; proveedor: string; nota: string; cancelado: boolean; lineas: LineaPedido[]; unidades: number; totalUsd: number; estado: EstadoPedido; costoUsd: number | null; pagadoUsd: number; saldoUsd: number | null }
interface LineaEnvio { id: number; pedidoLineaId: number; pedidoId: number; sku: string; nombre: string; cantidad: number; recibida: number; danada: number }
interface Envio { id: number; tracking: string | null; transportista: string; estado: EstadoEnvio; fechaSalida: string | null; eta: string | null; fechaLlegada: string | null; nota: string; lineas: LineaEnvio[]; unidades: number; diasAtraso: number; declaradoUsd: number | null; impuestosArs: number | null }
interface FilaProducto { sku: string; nombre: string; enCamino: number; conJean: number; proximaLlegada: string | null; atrasado: boolean }
interface Pago { id: number; fecha: string; montoUsd: number; comisionUsd: number; tipoCambio: number | null; nota: string; asignaciones: { pedidoId: number; montoUsd: number }[]; sinAsignarUsd: number; gastoArs: number | null }
interface Deuda { costoUsd: number; pagadoUsd: number; saldoUsd: number; comisionesUsd: number; sinAsignarUsd: number; pagadoSinCostoUsd: number; pedidosSinCosto: number; gastoPagosArs: number; impuestosArs: number; gastoTotalArs: number }
interface Datos {
  pedidos: Pedido[]; envios: Envio[]; pagos: Pago[]; deuda: Deuda; porProducto: FilaProducto[]; stock: { sku: string; nombre: string; cantidad: number }[];
  totales: { enviosEnCamino: number; unidadesEnCamino: number; unidadesConJean: number; enviosAtrasados: number };
}
type Tab = "camino" | "pedidos" | "envios" | "pagos";

interface FormPedido { id?: number; fecha: string; proveedor: string; nota: string; costo: string; lineas: { id?: number; sku: string; cantidad: string; precio: string }[] }
interface FormCostos { id: number; titulo: string; declarado: string; impuestos: string }
interface FormPago { id?: number; fecha: string; monto: string; comision: string; tc: string; nota: string; asig: Record<number, string> }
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
const ars = (n: number) => n.toLocaleString("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 0 });
const num = (t: string) => (t.trim() === "" ? 0 : Number(t));
const redondear = (x: number) => Math.round(x * 100) / 100;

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
  const [pagoForm, setPagoForm] = useState<FormPago | null>(null);
  const [costosForm, setCostosForm] = useState<FormCostos | null>(null);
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
    setPedidoForm({ fecha: hoyISO(), proveedor: "Jean", nota: "", costo: "", lineas: [{ sku: "", cantidad: "", precio: "" }] });
  }
  function editarPedido(p: Pedido) {
    setErrorForm(null);
    setPedidoForm({ id: p.id, fecha: p.fecha, proveedor: p.proveedor, nota: p.nota, costo: p.costoUsd == null ? "" : String(p.costoUsd), lineas: p.lineas.map(l => ({ id: l.id, sku: l.sku, cantidad: String(l.cantidad), precio: l.precioUsd == null ? "" : String(l.precioUsd) })) });
  }
  async function guardarPedido() {
    if (!pedidoForm) return;
    const nombre = (sku: string) => datos?.stock.find(s => s.sku === sku.trim().toUpperCase())?.nombre ?? "";
    setErrorForm(null);
    const fallo = await enviar({
      accion: pedidoForm.id ? "editar_pedido" : "crear_pedido", id: pedidoForm.id, fecha: pedidoForm.fecha, proveedor: pedidoForm.proveedor, nota: pedidoForm.nota, costoUsd: pedidoForm.costo.trim() === "" ? null : Number(pedidoForm.costo),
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

  // ── Costos de aduana de un envío ──
  function abrirCostos(e: Envio) {
    setErrorForm(null);
    setCostosForm({ id: e.id, titulo: `Envío #${e.id}${e.tracking ? ` · ${e.tracking}` : ""}`, declarado: e.declaradoUsd == null ? "" : String(e.declaradoUsd), impuestos: e.impuestosArs == null ? "" : String(e.impuestosArs) });
  }
  async function guardarCostos() {
    if (!costosForm) return;
    setErrorForm(null);
    const fallo = await enviar({
      accion: "editar_costos_envio", id: costosForm.id,
      declaradoUsd: costosForm.declarado.trim() === "" ? null : Number(costosForm.declarado), impuestosArs: costosForm.impuestos.trim() === "" ? null : Number(costosForm.impuestos),
    });
    if (fallo) setErrorForm(fallo); else setCostosForm(null);
  }

  // ── Pagos ──
  function nuevoPago(pedidoId?: number) {
    setErrorForm(null);
    const ped = pedidoId ? datos?.pedidos.find(p => p.id === pedidoId) : undefined;
    const saldo = ped?.saldoUsd && ped.saldoUsd > 0 ? ped.saldoUsd : null;
    setPagoForm({ fecha: hoyISO(), monto: saldo ? String(saldo) : "", comision: "", tc: "", nota: "", asig: pedidoId && saldo ? { [pedidoId]: String(saldo) } : {} });
  }
  function editarPago(g: Pago) {
    setErrorForm(null);
    setPagoForm({ id: g.id, fecha: g.fecha, monto: String(g.montoUsd), comision: g.comisionUsd ? String(g.comisionUsd) : "", tc: g.tipoCambio == null ? "" : String(g.tipoCambio), nota: g.nota, asig: Object.fromEntries(g.asignaciones.map(a => [a.pedidoId, String(a.montoUsd)])) });
  }
  async function guardarPago() {
    if (!pagoForm) return;
    setErrorForm(null);
    const fallo = await enviar({
      accion: pagoForm.id ? "editar_pago" : "crear_pago", id: pagoForm.id, fecha: pagoForm.fecha, montoUsd: Number(pagoForm.monto), comisionUsd: num(pagoForm.comision),
      tipoCambio: pagoForm.tc.trim() === "" ? null : Number(pagoForm.tc), nota: pagoForm.nota,
      asignaciones: Object.entries(pagoForm.asig).filter(([, m]) => Number(m) > 0).map(([id, m]) => ({ pedidoId: Number(id), montoUsd: Number(m) })),
    });
    if (fallo) setErrorForm(fallo); else setPagoForm(null);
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
            <button className={`sf-tab ${tab === "pagos" ? "active" : ""}`} onClick={() => setTab("pagos")}><i className="fas fa-hand-holding-dollar" /> Pagos y deuda</button>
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
                : <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>{abiertos.map(e => <TarjetaEnvio key={e.id} e={e} onCostos={() => abrirCostos(e)} onEditar={() => editarEnvio(e)} onBorrar={() => accionDirecta({ accion: "borrar_envio", id: e.id }, "¿Borrar este envío? Sus productos vuelven a quedar pendientes con Jean.")} />)}</div>}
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
                      <span style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>{fmtFecha(p.fecha)} · {p.proveedor} · {p.unidades} u.{p.costoUsd != null ? ` · cuesta ${usd(p.costoUsd)} (saldo ${usd(p.saldoUsd ?? 0)})` : " · sin costo cargado"}</span>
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
                {datos.envios.map(e => <TarjetaEnvio key={e.id} e={e} onCostos={() => abrirCostos(e)} onEditar={() => editarEnvio(e)} onBorrar={() => accionDirecta({ accion: "borrar_envio", id: e.id }, "¿Borrar este envío? Sus productos vuelven a quedar pendientes con Jean.")} />)}
              </div>
            </>
          )}

          {datos && tab === "pagos" && (() => {
            const d = datos.deuda;
            const vigentes = datos.pedidos.filter(p => !p.cancelado);
            const conSaldo = vigentes.filter(p => p.costoUsd === null || (p.saldoUsd ?? 0) !== 0);
            return (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "0.75rem", marginBottom: "1rem" }}>
                  <TarjetaMonto titulo="Deuda con Jean" valor={usd(d.saldoUsd)} color={d.saldoUsd > 0 ? "#f59e0b" : "#10b981"} icono="fas fa-scale-balanced" detalle={`${usd(d.pagadoUsd)} pagados de ${usd(d.costoUsd)}`} />
                  <TarjetaMonto titulo="Comisiones pagadas" valor={usd(d.comisionesUsd)} color="#a78bfa" icono="fas fa-percent" detalle="no abonan deuda" />
                  <TarjetaMonto titulo="Gasto en pesos" valor={ars(d.gastoTotalArs)} color="#38bdf8" icono="fas fa-coins" detalle={`${ars(d.gastoPagosArs)} en transferencias + ${ars(d.impuestosArs)} de impuestos`} />
                </div>
                {d.pedidosSinCosto > 0 && <div className="sf-alert sf-alert-warning" style={{ marginBottom: "0.6rem" }}><i className="fas fa-circle-exclamation" /><span>{d.pedidosSinCosto} pedido{d.pedidosSinCosto !== 1 ? "s" : ""} sin costo cargado: la deuda no los incluye todavía. Editá el pedido y poné lo que cobra Jean.</span></div>}
                {d.sinAsignarUsd > 0.004 && <div className="sf-alert sf-alert-warning" style={{ marginBottom: "0.6rem" }}><i className="fas fa-circle-exclamation" /><span>{usd(d.sinAsignarUsd)} de lo transferido todavía no está repartido entre pedidos (editá el pago).</span></div>}
                {d.pagadoSinCostoUsd > 0.004 && <div className="sf-alert sf-alert-warning" style={{ marginBottom: "0.6rem" }}><i className="fas fa-circle-info" /><span>{usd(d.pagadoSinCostoUsd)} ya pagados están en pedidos cancelados o sin costo cargado y no se descuentan de la deuda.</span></div>}

                <div style={{ display: "flex", alignItems: "center", margin: "1.25rem 0 0.6rem", gap: "0.7rem" }}>
                  <h2 style={{ fontSize: "0.95rem", fontWeight: 700, margin: 0 }}>Saldo por pedido</h2>
                  <button className="sf-btn" style={{ marginLeft: "auto" }} onClick={() => nuevoPago()}><i className="fas fa-plus" /> Registrar pago</button>
                </div>
                {conSaldo.length === 0 ? <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>No hay pedidos con saldo pendiente.</p> : (
                  <div className="sf-table-wrap">
                    <table className="sf-table">
                      <thead><tr><th>Pedido</th><th>Fecha</th><th style={{ textAlign: "right" }}>Costo</th><th style={{ textAlign: "right" }}>Pagado</th><th style={{ textAlign: "right" }}>Saldo</th><th /></tr></thead>
                      <tbody>
                        {conSaldo.map((p, i) => (
                          <tr key={p.id} className={i % 2 === 0 ? "row-even" : "row-odd"}>
                            <td><b>#{p.id}</b> <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>{p.unidades} u. · {ETIQUETA_PEDIDO[p.estado].texto}</span></td>
                            <td>{fmtFecha(p.fecha)}</td>
                            <td style={{ textAlign: "right" }}>{p.costoUsd == null ? <button className="sf-btn sf-btn-secondary" onClick={() => editarPedido(p)}>Cargar costo</button> : usd(p.costoUsd)}</td>
                            <td style={{ textAlign: "right" }}>{usd(p.pagadoUsd)}</td>
                            <td style={{ textAlign: "right", fontWeight: 700, color: (p.saldoUsd ?? 0) > 0 ? "#f59e0b" : "#10b981" }}>{p.saldoUsd == null ? "—" : usd(p.saldoUsd)}</td>
                            <td style={{ textAlign: "right" }}><button className="sf-btn sf-btn-secondary" onClick={() => nuevoPago(p.id)}>Pagar</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <h2 style={{ fontSize: "0.95rem", fontWeight: 700, margin: "1.5rem 0 0.6rem" }}>Transferencias a Jean</h2>
                {datos.pagos.length === 0 ? <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>Todavía no registraste ningún pago.</p> : (
                  <div className="sf-table-wrap">
                    <table className="sf-table">
                      <thead><tr><th>Fecha</th><th style={{ textAlign: "right" }}>Transferido</th><th style={{ textAlign: "right" }}>Comisión</th><th style={{ textAlign: "right" }}>TC</th><th style={{ textAlign: "right" }}>En pesos</th><th>Repartido en</th><th /></tr></thead>
                      <tbody>
                        {datos.pagos.map((g, i) => (
                          <tr key={g.id} className={i % 2 === 0 ? "row-even" : "row-odd"}>
                            <td>{fmtFecha(g.fecha)}</td>
                            <td style={{ textAlign: "right", fontWeight: 700 }}>{usd(g.montoUsd)}</td>
                            <td style={{ textAlign: "right" }}>{g.comisionUsd ? `${usd(g.comisionUsd)} (${(g.comisionUsd / (g.montoUsd - g.comisionUsd) * 100).toFixed(2)}%)` : "—"}</td>
                            <td style={{ textAlign: "right" }}>{g.tipoCambio ?? "—"}</td>
                            <td style={{ textAlign: "right" }}>{g.gastoArs == null ? "—" : ars(g.gastoArs)}</td>
                            <td style={{ fontSize: "0.8rem" }}>{g.asignaciones.map(a => `#${a.pedidoId}: ${usd(a.montoUsd)}`).join(" · ") || "—"}{g.sinAsignarUsd > 0.004 && <span style={{ color: "#f59e0b" }}> · sin repartir {usd(g.sinAsignarUsd)}</span>}{g.nota && <span style={{ color: "var(--text-muted)" }}> · {g.nota}</span>}</td>
                            <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                              <button className="sf-btn sf-btn-secondary" onClick={() => editarPago(g)}><i className="fas fa-pen" /></button>{" "}
                              <button className="sf-btn sf-btn-secondary" onClick={() => accionDirecta({ accion: "borrar_pago", id: g.id }, "¿Borrar este pago? Los pedidos vuelven a figurar con ese saldo.")}><i className="fas fa-trash" /></button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            );
          })()}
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
                <label style={{ fontSize: "0.75rem" }}>Lo que cobra Jean (USD)<input type="number" min={0} step="0.01" className="sf-input" style={{ display: "block", width: 150 }} value={pedidoForm.costo} onChange={e => setPedidoForm({ ...pedidoForm, costo: e.target.value })} placeholder="DAP del pedido" /></label>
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

      {costosForm && (
        <>
          <div className="sf-modal-backdrop" onClick={() => setCostosForm(null)} />
          <div className="sf-modal" role="dialog" style={{ width: "min(460px, calc(100vw - 2rem))" }}>
            <div className="sf-modal-header"><h3 className="sf-modal-title"><i className="fas fa-file-invoice-dollar" /> Aduana · {costosForm.titulo}</h3>
              <button className="sf-close-btn" onClick={() => setCostosForm(null)}><i className="fas fa-times" /></button></div>
            <div className="sf-modal-body" style={{ display: "flex", flexDirection: "column", gap: "0.8rem" }}>
              <label style={{ fontSize: "0.75rem" }}>Valor declarado (USD)<input type="number" min={0} step="0.01" className="sf-input" style={{ display: "block", width: "100%" }} value={costosForm.declarado} onChange={e => setCostosForm({ ...costosForm, declarado: e.target.value })} /></label>
              <label style={{ fontSize: "0.75rem" }}>Impuestos pagados (ARS)<input type="number" min={0} step="0.01" className="sf-input" style={{ display: "block", width: "100%" }} value={costosForm.impuestos} onChange={e => setCostosForm({ ...costosForm, impuestos: e.target.value })} /></label>
              {errorForm && <div className="sf-alert sf-alert-warning"><i className="fas fa-circle-exclamation" /><span>{errorForm}</span></div>}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
                <button className="sf-btn sf-btn-secondary" onClick={() => setCostosForm(null)}>Cancelar</button>
                <button className="sf-btn" disabled={guardando} onClick={guardarCostos}><i className={`fas ${guardando ? "fa-spinner fa-spin" : "fa-check"}`} /> Guardar</button>
              </div>
            </div>
          </div>
        </>
      )}

      {pagoForm && datos && (() => {
        const aplicable = redondear(num(pagoForm.monto) - num(pagoForm.comision));
        const repartido = redondear(Object.values(pagoForm.asig).reduce((t, m) => t + num(m), 0));
        const resto = redondear(aplicable - repartido);
        // La comisión se mide sobre lo que llega a Jean (así la ves en la planilla: 11.163,47 / 10.787 = 1,0349).
        const comisionPct = aplicable > 0 ? (num(pagoForm.comision) / aplicable * 100).toFixed(2) : "0";
        // Pedidos a los que se puede abonar: sin cancelar y con saldo, o que ya tengan reparto en este pago.
        const filas = datos.pedidos.filter(p => !p.cancelado && (p.costoUsd === null || (p.saldoUsd ?? 0) > 0.004 || pagoForm.asig[p.id] !== undefined));
        const previo = (id: number) => datos.pagos.find(g => g.id === pagoForm.id)?.asignaciones.find(a => a.pedidoId === id)?.montoUsd ?? 0;
        return (
          <>
            <div className="sf-modal-backdrop" onClick={() => setPagoForm(null)} />
            <div className="sf-modal" role="dialog" style={{ width: "min(720px, calc(100vw - 2rem))", maxHeight: "90vh", overflowY: "auto" }}>
              <div className="sf-modal-header"><h3 className="sf-modal-title"><i className="fas fa-hand-holding-dollar" /> {pagoForm.id ? `Pago #${pagoForm.id}` : "Registrar pago a Jean"}</h3>
                <button className="sf-close-btn" onClick={() => setPagoForm(null)}><i className="fas fa-times" /></button></div>
              <div className="sf-modal-body" style={{ display: "flex", flexDirection: "column", gap: "0.8rem" }}>
                <div style={{ display: "flex", gap: "0.7rem", flexWrap: "wrap" }}>
                  <label style={{ fontSize: "0.75rem" }}>Fecha<input type="date" className="sf-input" style={{ display: "block" }} value={pagoForm.fecha} onChange={e => setPagoForm({ ...pagoForm, fecha: e.target.value })} /></label>
                  <label style={{ fontSize: "0.75rem" }}>Transferido (USD, con comisión)<input type="number" min={0} step="0.01" className="sf-input" style={{ display: "block", width: 170 }} value={pagoForm.monto} onChange={e => setPagoForm({ ...pagoForm, monto: e.target.value })} /></label>
                  <label style={{ fontSize: "0.75rem" }}>Comisión (USD){num(pagoForm.comision) > 0 && <span style={{ color: "var(--text-muted)" }}> · {comisionPct}%</span>}<input type="number" min={0} step="0.01" className="sf-input" style={{ display: "block", width: 120 }} value={pagoForm.comision} onChange={e => setPagoForm({ ...pagoForm, comision: e.target.value })} placeholder="0" /></label>
                  <label style={{ fontSize: "0.75rem" }}>Tipo de cambio<input type="number" min={0} step="0.01" className="sf-input" style={{ display: "block", width: 120 }} value={pagoForm.tc} onChange={e => setPagoForm({ ...pagoForm, tc: e.target.value })} placeholder="ARS por USD" /></label>
                </div>
                <label style={{ fontSize: "0.75rem" }}>Nota<input className="sf-input" style={{ display: "block", width: "100%" }} value={pagoForm.nota} onChange={e => setPagoForm({ ...pagoForm, nota: e.target.value })} placeholder="Opcional (ej: 50% de anticipo)" /></label>
                <div style={{ fontSize: "0.8rem", fontWeight: 600 }}>¿A qué pedidos corresponde? <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>(se reparte lo transferido sin la comisión: {usd(Math.max(0, aplicable))})</span></div>
                {filas.length === 0 && <p style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>No hay pedidos con saldo. Cargá primero el pedido a Jean.</p>}
                {filas.map(p => {
                  const maxSaldo = p.saldoUsd == null ? null : redondear(p.saldoUsd + previo(p.id));
                  return (
                    <div key={p.id} style={{ display: "flex", alignItems: "center", gap: "0.7rem" }}>
                      <span style={{ flex: 1, fontSize: "0.85rem" }}><b>Pedido #{p.id}</b> <span style={{ color: "var(--text-muted)" }}>· {fmtFecha(p.fecha)} · {p.unidades} u. · {maxSaldo == null ? "sin costo cargado" : `saldo ${usd(maxSaldo)}`}</span></span>
                      <input className="sf-input" type="number" min={0} step="0.01" style={{ width: 120 }} value={pagoForm.asig[p.id] ?? ""} onChange={e => setPagoForm({ ...pagoForm, asig: { ...pagoForm.asig, [p.id]: e.target.value } })} />
                      <button className="sf-btn sf-btn-secondary" disabled={maxSaldo == null} title="Pagar todo el saldo de este pedido" onClick={() => maxSaldo != null && setPagoForm({ ...pagoForm, asig: { ...pagoForm.asig, [p.id]: String(maxSaldo) } })}>Saldo</button>
                    </div>
                  );
                })}
                <div style={{ fontSize: "0.82rem", color: resto < -0.004 ? "var(--error-color)" : "var(--text-muted)" }}>
                  Repartido {usd(repartido)} de {usd(Math.max(0, aplicable))}{resto > 0.004 ? ` · quedan ${usd(resto)} sin repartir` : resto < -0.004 ? ` · te pasaste por ${usd(-resto)}` : ""}
                </div>
                {errorForm && <div className="sf-alert sf-alert-warning"><i className="fas fa-circle-exclamation" /><span>{errorForm}</span></div>}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
                  <button className="sf-btn sf-btn-secondary" onClick={() => setPagoForm(null)}>Cancelar</button>
                  <button className="sf-btn" disabled={guardando} onClick={guardarPago}><i className={`fas ${guardando ? "fa-spinner fa-spin" : "fa-check"}`} /> Guardar</button>
                </div>
              </div>
            </div>
          </>
        );
      })()}
    </div>
  );
}

function TarjetaMonto({ titulo, valor, icono, color, detalle }: { titulo: string; valor: string; icono: string; color: string; detalle?: string }) {
  return (
    <div style={{ border: "1px solid var(--border-color)", borderLeft: `3px solid ${color}`, borderRadius: "var(--radius)", padding: "0.8rem 1rem", background: "rgba(15,23,42,0.4)" }}>
      <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.4px" }}><i className={icono} style={{ color, marginRight: "0.35rem" }} />{titulo}</div>
      <div style={{ fontSize: "1.4rem", fontWeight: 700, color }}>{valor}</div>
      {detalle && <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "0.15rem" }}>{detalle}</div>}
    </div>
  );
}

function TarjetaEnvio({ e, onCostos, onEditar, onBorrar }: { e: Envio; onCostos: () => void; onEditar: () => void; onBorrar: () => void }) {
  return (
    <div style={{ border: `1px solid ${e.diasAtraso > 0 ? "rgba(239,68,68,0.5)" : "var(--border-color)"}`, borderRadius: "var(--radius)", padding: "0.9rem 1.1rem" }}>
      <div style={{ display: "flex", gap: "0.7rem", alignItems: "center", flexWrap: "wrap", marginBottom: "0.5rem" }}>
        <span style={{ fontWeight: 700 }}>Envío #{e.id}</span>
        <Etiqueta {...ETIQUETA_ENVIO[e.estado]} />
        {e.diasAtraso > 0 && <Etiqueta texto={`${e.diasAtraso} día${e.diasAtraso !== 1 ? "s" : ""} de atraso`} color="#ef4444" />}
        <span style={{ color: "var(--text-muted)", fontSize: "0.82rem" }}>
          {e.transportista}{e.tracking ? ` · ${e.tracking}` : " · sin tracking"} · salió {fmtFecha(e.fechaSalida)} · llega {fmtFecha(e.eta)} · {e.unidades} u.
        </span>
        <span style={{ marginLeft: "auto", display: "flex", gap: "0.4rem" }}>
          <button className="sf-btn sf-btn-secondary" onClick={onCostos} title="Valor declarado e impuestos de aduana"><i className="fas fa-file-invoice-dollar" /> Aduana</button>
          {e.estado !== "recibido" && <button className="sf-btn sf-btn-secondary" onClick={onEditar}><i className="fas fa-pen" /> Editar</button>}
          {e.estado !== "recibido" && <button className="sf-btn sf-btn-secondary" onClick={onBorrar}><i className="fas fa-trash" /></button>}
        </span>
      </div>
      {e.nota && <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.4rem", whiteSpace: "pre-line" }}>{e.nota}</div>}
      {(e.declaradoUsd != null || e.impuestosArs != null) && (
        <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.4rem" }}>
          Aduana: declarado {e.declaradoUsd == null ? "—" : usd(e.declaradoUsd)} · impuestos {e.impuestosArs == null ? "—" : ars(e.impuestosArs)}
        </div>
      )}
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
