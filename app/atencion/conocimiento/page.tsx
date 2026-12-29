"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import StoreSwitcher from "@/components/StoreSwitcher";
import UserMenu from "@/components/UserMenu";
import Sidebar from "@/components/Sidebar";
import type { Entrada, Producto } from "@/lib/atencion/conocimiento";

// Datos por producto y preguntas frecuentes. Cualquiera propone; solo un supervisor aprueba.

interface Datos { productos: Producto[]; entradas: Entrada[]; cuentas: { id: number; nombre: string }[]; cuentaId: number | null; supervisa: boolean }
interface Movimiento { accion: string; actor: string; texto: string; fecha: string }
type Vista = "revisar" | "aprobadas" | "archivadas";
const VACIO: Record<Vista, string> = { revisar: "No hay nada para revisar.", aprobadas: "Todavía no hay datos aprobados.", archivadas: "No hay nada archivado." };
const ACCIONES: Record<string, string> = { propuesta: "Propuso", aprobada: "Aprobó", rechazada: "Rechazó", archivada: "Archivó", restaurada: "Restauró", ajustada: "Cambió el tema o la revisión" };
const fecha = (iso: string) => new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" });
const enVista = (e: Entrada, v: Vista) => (v === "archivadas" ? e.archivada : !e.archivada && (v === "revisar" ? e.propuesta !== null : !!e.contenido));

export default function ConocimientoPage() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [datos, setDatos] = useState<Datos | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [vista, setVista] = useState<Vista>("revisar");
  const [cuenta, setCuenta] = useState("");
  const [producto, setProducto] = useState("");
  const [texto, setTexto] = useState("");
  const [editando, setEditando] = useState<Entrada | "nueva" | null>(null);
  const [editandoProducto, setEditandoProducto] = useState<Producto | "nuevo" | null>(null);
  const [ocupado, setOcupado] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const r = await fetch(`/api/atencion/conocimiento${cuenta ? `?cuenta=${cuenta}` : ""}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo cargar");
      setDatos(d);
    } catch (e) { setError(e instanceof Error ? e.message : "Error"); }
  }, [cuenta]);
  useEffect(() => { cargar(); }, [cargar]);

  const enviar = useCallback(async (ruta: string, body: Record<string, unknown>) => {
    const r = await fetch(`/api/atencion/conocimiento${ruta}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cuentaId: datos?.cuentaId, ...body }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error ?? "No se pudo guardar");
  }, [datos?.cuentaId]);

  async function decidir(e: Entrada, accion: "aprobar" | "rechazar" | "archivar" | "restaurar") {
    if (accion === "rechazar" && !confirm(e.contenido ? "¿Rechazar el cambio? Sigue valiendo lo aprobado antes." : "¿Rechazarla? Pasa a Archivadas.")) return;
    if (accion === "archivar" && !confirm(`¿Archivar "${e.tema}"? Deja de usarse para responder.`)) return;
    setOcupado(true); setError(null);
    try { await enviar(`/${e.id}`, { accion, revision: e.revision }); } catch (x) { setError(x instanceof Error ? x.message : "Error"); }
    await cargar(); setOcupado(false);
  }

  const supervisa = !!datos?.supervisa;
  const nombreDe = (id: number | null) => (id === null ? "General" : datos?.productos.find(p => p.id === id)?.nombre ?? "");
  const busca = texto.trim().toLowerCase();
  const filtradas = (datos?.entradas ?? []).filter(e =>
    (!producto || (producto === "general" ? e.productoId === null : e.productoId === Number(producto)))
    && (!busca || `${e.tema} ${e.contenido} ${e.propuesta ?? ""}`.toLowerCase().includes(busca)));
  const visibles = filtradas.filter(e => enVista(e, vista));
  const grupos = [null, ...(datos?.productos.map(p => p.id) ?? [])].map(id => ({ id, entradas: visibles.filter(e => e.productoId === id) })).filter(g => g.entradas.length);
  const elegido = datos?.productos.find(p => p.id === Number(producto));

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: "100vh" }}>
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <header className="sf-header">
        <button className="sf-menu-toggle" onClick={() => setSidebarOpen(true)}><i className="fas fa-bars" /></button>
        <Link href="/" className="sf-brand"><i className="fas fa-rocket" /> ShipFlow</Link>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "0.75rem" }}><StoreSwitcher /><UserMenu /></div>
      </header>

      <main className="sf-main">
        <div className="sf-container" style={{ maxWidth: 1000 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", marginBottom: "0.4rem" }}>
            <h1 style={{ fontSize: "1.4rem", fontWeight: 700, margin: 0 }}><i className="fas fa-book-open" style={{ color: "var(--primary-color)", marginRight: "0.5rem" }} />Conocimiento</h1>
            <button className="sf-btn" style={{ marginLeft: "auto", padding: "0.45rem 0.9rem", fontSize: "0.82rem" }} disabled={!datos?.cuentaId} onClick={() => setEditando("nueva")}><i className="fas fa-plus" /> Agregar dato</button>
          </div>
          <p style={{ margin: "0 0 1rem", fontSize: "0.85rem", color: "var(--text-muted)" }}>Para responder se usa solo lo aprobado. {supervisa ? "Vos podés aprobar." : "Lo que propongas lo aprueba un supervisor."}</p>

          {error && <div className="sf-alert sf-alert-warning" role="alert" style={{ marginBottom: "0.75rem" }}><i className="fas fa-triangle-exclamation" /> <span style={{ flex: 1 }}>{error}</span><button aria-label="Cerrar aviso" onClick={() => setError(null)} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}><i className="fas fa-xmark" /></button></div>}
          {datos && !datos.cuentaId && <div className="sf-alert sf-alert-warning"><i className="fas fa-plug" /> No hay ninguna cuenta de Mercado Libre conectada.</div>}

          <div className="sf-tabs" style={{ marginBottom: "0.9rem", overflowX: "auto", overflowY: "hidden" }}>
            {(["revisar", "aprobadas", "archivadas"] as Vista[]).map(v => (
              <button key={v} className={`sf-tab ${vista === v ? "active" : ""}`} style={{ whiteSpace: "nowrap" }} onClick={() => setVista(v)}>
                {{ revisar: "Para revisar", aprobadas: "Aprobadas", archivadas: "Archivadas" }[v]}{datos && <span className="sf-tab-badge">{datos.entradas.filter(e => enVista(e, v)).length}</span>}
              </button>
            ))}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.6rem", marginBottom: "1rem" }}>
            <input className="sf-input" style={{ flex: "1 1 220px", width: "auto" }} aria-label="Buscar" placeholder="Buscar por tema o texto" value={texto} onChange={e => setTexto(e.target.value)} />
            <select className="sf-input" style={{ width: "auto" }} aria-label="Producto" value={producto} onChange={e => setProducto(e.target.value)}>
              <option value="">Todos los productos</option><option value="general">General</option>
              {datos?.productos.map(p => <option key={p.id} value={p.id}>{p.nombre}</option>)}
            </select>
            {(datos?.cuentas.length ?? 0) > 1 && (
              <select className="sf-input" style={{ width: "auto" }} aria-label="Cuenta" value={datos!.cuentaId ?? ""} onChange={e => { setCuenta(e.target.value); setProducto(""); }}>
                {datos!.cuentas.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
              </select>
            )}
            {supervisa && datos?.cuentaId && <button className="sf-btn sf-btn-secondary" style={{ padding: "0.4rem 0.8rem", fontSize: "0.8rem" }} onClick={() => setEditandoProducto(elegido ?? "nuevo")}>{elegido ? "Editar producto" : "Agregar producto"}</button>}
          </div>

          {!datos && !error && <p style={{ color: "var(--text-muted)" }}><i className="fas fa-spinner fa-spin" /> Cargando…</p>}
          {datos?.cuentaId && visibles.length === 0 && <div className="sf-empty"><div className="sf-empty-icon"><i className="fas fa-book-open" /></div>{busca || producto ? "Nada coincide con el filtro." : VACIO[vista]}</div>}

          {grupos.map(g => (
            <section key={g.id ?? 0} style={{ marginBottom: "1.5rem" }}>
              <h2 style={{ fontSize: "0.95rem", fontWeight: 600, margin: "0 0 0.6rem" }}>{nombreDe(g.id)} <span style={{ fontWeight: 400, fontSize: "0.78rem", color: "var(--text-muted)" }}>{g.id === null ? "vale para todas las publicaciones" : `SKU con ${datos!.productos.find(p => p.id === g.id)!.codigos.join(", ")}`}</span></h2>
              {g.entradas.map(e => (
                <Tarjeta key={`${e.id}-${e.revision}`} e={e} cuentaId={datos!.cuentaId!} supervisa={supervisa} ocupado={ocupado} onEditar={() => setEditando(e)} onDecidir={a => decidir(e, a)} />
              ))}
            </section>
          ))}
        </div>
      </main>

      {editando && datos && (
        <EditarEntrada entrada={editando === "nueva" ? null : editando} productos={datos.productos} productoInicial={producto} supervisa={supervisa} enviar={enviar}
          onCerrar={() => setEditando(null)} onGuardada={() => { setEditando(null); cargar(); }} />
      )}
      {editandoProducto && (
        <EditarProducto producto={editandoProducto === "nuevo" ? null : editandoProducto} enviar={enviar} onCerrar={() => setEditandoProducto(null)} onGuardado={() => { setEditandoProducto(null); cargar(); }} />
      )}
    </div>
  );
}

function Tarjeta({ e, cuentaId, supervisa, ocupado, onEditar, onDecidir }: { e: Entrada; cuentaId: number; supervisa: boolean; ocupado: boolean; onEditar: () => void; onDecidir: (a: "aprobar" | "rechazar" | "archivar" | "restaurar") => void }) {
  const [historial, setHistorial] = useState<Movimiento[] | null>(null);
  const boton = { padding: "0.35rem 0.8rem", fontSize: "0.8rem" };
  const parrafo = { whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "0.2rem 0 0", fontSize: "0.9rem" } as const;
  const cambio = e.propuesta !== null && !!e.contenido;

  async function verHistorial() {
    const r = await fetch(`/api/atencion/conocimiento/${e.id}?cuenta=${cuentaId}`).catch(() => null);
    setHistorial(r?.ok ? (await r.json()).historial : []);
  }
  return (
    <article className="sf-card" style={{ padding: "1rem 1.1rem", marginBottom: "0.6rem" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" }}>
        <strong style={{ overflowWrap: "anywhere" }}>{e.tema}</strong>
        {e.siempreRevisar && <span className="sf-badge sf-badge-warning">Siempre la revisa una persona</span>}
        {e.propuesta === "" && <span className="sf-badge sf-badge-error">Falta definir</span>}
      </div>
      {cambio && <div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginTop: "0.5rem" }}>En uso ahora</div>}
      {e.contenido && <p style={{ ...parrafo, ...(cambio && { color: "var(--text-muted)" }) }}>{e.contenido}</p>}
      {cambio && <div style={{ fontSize: "0.74rem", color: "var(--warning-color)", marginTop: "0.5rem" }}>Cambio propuesto</div>}
      {e.propuesta && <p style={parrafo}>{e.propuesta}</p>}
      {e.nota && <p style={{ ...parrafo, fontSize: "0.82rem", marginTop: "0.5rem", paddingLeft: "0.7rem", borderLeft: "3px solid var(--warning-color)", color: "var(--text-muted)" }}>{e.nota}</p>}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center", marginTop: "0.8rem" }}>
        {!e.archivada && e.propuesta && supervisa && <button className="sf-btn" style={boton} disabled={ocupado} onClick={() => onDecidir("aprobar")}><i className="fas fa-check" /> Aprobar</button>}
        {!e.archivada && <button className="sf-btn sf-btn-secondary" style={boton} disabled={ocupado} onClick={onEditar}>{e.propuesta === "" ? "Completar" : "Editar"}</button>}
        {!e.archivada && supervisa && <button className="sf-btn sf-btn-secondary" style={boton} disabled={ocupado} onClick={() => onDecidir(e.propuesta !== null ? "rechazar" : "archivar")}>{e.propuesta !== null ? "Rechazar" : "Archivar"}</button>}
        {e.archivada && supervisa && <button className="sf-btn sf-btn-secondary" style={boton} disabled={ocupado} onClick={() => onDecidir("restaurar")}>Restaurar</button>}
        <span style={{ marginLeft: "auto", fontSize: "0.74rem", color: "var(--text-muted)" }}>
          {e.propuesta !== null ? e.propuestoEn && `Propuso ${e.propuestoPor} · ${fecha(e.propuestoEn)}` : e.aprobadoEn && `Aprobó ${e.aprobadoPor} · ${fecha(e.aprobadoEn)}`}
          {" · "}<button onClick={() => (historial ? setHistorial(null) : verHistorial())} style={{ background: "none", border: "none", padding: 0, color: "var(--primary-color)", cursor: "pointer", fontSize: "inherit", fontFamily: "inherit" }}>{historial ? "Ocultar historial" : "Historial"}</button>
        </span>
      </div>
      {historial && (
        <ul style={{ listStyle: "none", padding: 0, margin: "0.7rem 0 0", fontSize: "0.78rem", color: "var(--text-muted)" }}>
          {historial.map((h, i) => <li key={i} style={{ padding: "0.25rem 0", overflowWrap: "anywhere" }}>{fecha(h.fecha)} · <strong>{h.actor}</strong> · {ACCIONES[h.accion] ?? h.accion}{h.texto && `: ${h.texto}`}</li>)}
        </ul>
      )}
    </article>
  );
}

type Enviar = (ruta: string, body: Record<string, unknown>) => Promise<void>;

function Modal({ titulo, error, guardando, onCerrar, children, pie }: { titulo: string; error: string | null; guardando: boolean; onCerrar: () => void; children: React.ReactNode; pie: React.ReactNode }) {
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if (e.key === "Escape" && !guardando) onCerrar(); };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, [guardando, onCerrar]);
  return (
    <>
      <div className="sf-modal-backdrop" />
      <div className="sf-modal" role="dialog" aria-modal="true" aria-label={titulo}>
        <div className="sf-modal-header"><h2 className="sf-modal-title">{titulo}</h2></div>
        <div className="sf-modal-body">{error && <div className="sf-alert sf-alert-warning" role="alert"><i className="fas fa-triangle-exclamation" /> {error}</div>}{children}</div>
        <div className="sf-modal-footer" style={{ flexWrap: "wrap" }}><button className="sf-btn sf-btn-secondary" disabled={guardando} onClick={onCerrar}>Cancelar</button>{pie}</div>
      </div>
    </>
  );
}

function EditarEntrada({ entrada: e, productos, productoInicial, supervisa, enviar, onCerrar, onGuardada }: { entrada: Entrada | null; productos: Producto[]; productoInicial: string; supervisa: boolean; enviar: Enviar; onCerrar: () => void; onGuardada: () => void }) {
  const [productoId, setProductoId] = useState(productoInicial || "general");
  const [tema, setTema] = useState(e?.tema ?? "");
  const [contenido, setContenido] = useState(e ? e.propuesta || e.contenido : "");
  const [nota, setNota] = useState(e?.nota ?? "");
  const [siempreRevisar, setSiempreRevisar] = useState(e?.siempreRevisar ?? false);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  async function guardar(aprobar: boolean) {
    setGuardando(true); setError(null);
    try {
      const comun = { contenido, nota, aprobar, tema, siempreRevisar };
      if (e) await enviar(`/${e.id}`, { accion: "proponer", revision: e.revision, ...comun });
      else await enviar("", { accion: "crear", productoId: productoId === "general" ? null : Number(productoId), ...comun });
      onGuardada();
    } catch (x) { setError(x instanceof Error ? x.message : "Error"); setGuardando(false); }
  }
  const incompleto = guardando || !tema.trim() || !contenido.trim();
  return (
    <Modal titulo={e ? "Editar dato" : "Agregar dato"} error={error} guardando={guardando} onCerrar={onCerrar} pie={<>
      <button className={`sf-btn ${supervisa ? "sf-btn-secondary" : ""}`} disabled={incompleto} onClick={() => guardar(false)}>{supervisa ? "Dejar para revisar" : "Proponer"}</button>
      {supervisa && <button className="sf-btn" disabled={incompleto} onClick={() => guardar(true)}><i className="fas fa-check" /> Guardar y aprobar</button>}
    </>}>
      {!e && (
        <div><label className="sf-label" htmlFor="con-producto">Producto</label>
          <select id="con-producto" className="sf-input" value={productoId} onChange={x => setProductoId(x.target.value)}>
            <option value="general">General (todas las publicaciones)</option>{productos.map(p => <option key={p.id} value={p.id}>{p.nombre}</option>)}
          </select></div>
      )}
      <div><label className="sf-label" htmlFor="con-tema">Tema o pregunta</label>
        <input id="con-tema" className="sf-input" maxLength={120} placeholder="Ej.: ¿Hacen factura A?" value={tema} disabled={!!e && !supervisa} onChange={x => setTema(x.target.value)} /></div>
      <div><label className="sf-label" htmlFor="con-texto">Qué se responde</label>
        <textarea id="con-texto" className="sf-input" style={{ minHeight: "8rem" }} maxLength={4000} value={contenido} onChange={x => setContenido(x.target.value)} /></div>
      <div><label className="sf-label" htmlFor="con-nota">Nota interna (opcional)</label>
        <textarea id="con-nota" className="sf-input" style={{ minHeight: "3.5rem" }} maxLength={1000} placeholder="De dónde sale el dato o qué falta confirmar. No se usa para responder." value={nota} onChange={x => setNota(x.target.value)} /></div>
      {supervisa && <label style={{ display: "flex", gap: "0.5rem", alignItems: "center", fontSize: "0.85rem" }}><input type="checkbox" checked={siempreRevisar} onChange={x => setSiempreRevisar(x.target.checked)} /> Tema delicado: siempre la revisa una persona</label>}
    </Modal>
  );
}

function EditarProducto({ producto: p, enviar, onCerrar, onGuardado }: { producto: Producto | null; enviar: Enviar; onCerrar: () => void; onGuardado: () => void }) {
  const [nombre, setNombre] = useState(p?.nombre ?? "");
  const [codigos, setCodigos] = useState(p?.codigos.join(", ") ?? "");
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  async function guardar() {
    setGuardando(true); setError(null);
    try { await enviar("", { accion: "producto", id: p?.id, nombre, codigos }); onGuardado(); }
    catch (x) { setError(x instanceof Error ? x.message : "Error"); setGuardando(false); }
  }
  return (
    <Modal titulo={p ? "Editar producto" : "Agregar producto"} error={error} guardando={guardando} onCerrar={onCerrar} pie={<button className="sf-btn" disabled={guardando || !nombre.trim() || !codigos.trim()} onClick={guardar}>Guardar</button>}>
      <div><label className="sf-label" htmlFor="pro-nombre">Nombre</label><input id="pro-nombre" className="sf-input" maxLength={80} value={nombre} onChange={x => setNombre(x.target.value)} /></div>
      <div><label className="sf-label" htmlFor="pro-codigos">Códigos de SKU</label><input id="pro-codigos" className="sf-input" maxLength={200} placeholder="ABDOMEN, BRAZOS" value={codigos} onChange={x => setCodigos(x.target.value)} />
        <p style={{ margin: "0.4rem 0 0", fontSize: "0.78rem", color: "var(--text-muted)" }}>Sus datos se usan en toda publicación cuyo SKU incluya alguno de estos códigos. Un combo ABDOMEN-BRAZOS toma los de los dos.</p></div>
    </Modal>
  );
}
