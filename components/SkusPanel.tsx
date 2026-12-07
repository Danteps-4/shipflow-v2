"use client";

import { useState } from "react";

// Conciliación de SKUs (dentro de la pestaña Inventario): los SKUs que usan Tienda Nube y Mercado
// Libre y que el stock no conoce, con una sugerencia para resolver cada uno.

type Sugerencia =
  | { tipo: "producto" }
  | { tipo: "alias"; sku: string; motivo: string }
  | { tipo: "combo"; componentes: { sku: string; cantidad: number }[]; motivo: string };
interface SinResolver { sku: string; nombre: string; fuentes: ("tn" | "ml")[]; sugerencia: Sugerencia }
interface SinUso { sku: string; cantidad: number; sugerencia: Sugerencia | null }
interface Analisis { sinResolver: SinResolver[]; sinUso: SinUso[]; resueltos: number; skusDeStock: string[]; mercadoLibre: boolean }

const textoCombo = (c: { sku: string; cantidad: number }[]) => c.map(x => `${x.cantidad > 1 ? `${x.cantidad}× ` : ""}${x.sku}`).join(" + ");

export default function SkusPanel({ onCambio }: { onCambio: () => void }) {
  const [datos, setDatos] = useState<Analisis | null>(null);
  const [revisando, setRevisando] = useState(false);
  const [trabajando, setTrabajando] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function revisar() {
    setRevisando(true); setError(null);
    try {
      const r = await fetch("/api/stock/skus");
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudieron revisar los SKUs");
      setDatos(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setRevisando(false);
    }
  }

  async function aplicar(clave: string, body: Record<string, unknown>, confirmar?: string) {
    if (confirmar && !confirm(confirmar)) return;
    setTrabajando(clave); setError(null);
    try {
      const r = await fetch("/api/stock/skus", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "No se pudo guardar");
      await revisar();
      onCambio();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setTrabajando(null);
    }
  }

  const aceptar = (f: SinResolver) => {
    const s = f.sugerencia;
    if (s.tipo === "alias") return aplicar(f.sku, { accion: "alias", alias: f.sku, sku: s.sku }, `${f.sku} pasa a contarse como ${s.sku}. Si ${f.sku} tenía unidades cargadas, se suman a ${s.sku}. ¿Seguir?`);
    if (s.tipo === "combo") return aplicar(f.sku, { accion: "combo", sku: f.sku, componentes: s.componentes }, `${f.sku} pasa a ser un combo de ${textoCombo(s.componentes)}: cada venta descuenta esos productos. ¿Seguir?`);
    return aplicar(f.sku, { accion: "producto", sku: f.sku, nombre: f.nombre });
  };

  const hayProblemas = !!datos && (datos.sinResolver.length > 0 || datos.sinUso.length > 0);

  return (
    <div style={{ border: "1px solid var(--border-color)", borderRadius: "var(--radius)", padding: "0.9rem 1rem", marginBottom: "1.25rem" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "0.8rem", flexWrap: "wrap" }}>
        <div style={{ fontWeight: 700 }}><i className="fas fa-link" style={{ color: "#38bdf8" }} /> SKUs de las tiendas</div>
        <span style={{ fontSize: "0.8rem", color: "var(--text-muted)", flex: 1, minWidth: 220 }}>
          Revisa que cada producto de Tienda Nube y Mercado Libre exista en el stock. Si no, la venta crea una fila propia con saldo negativo en vez de descontar lo correcto.
        </span>
        <button className="sf-btn sf-btn-secondary" disabled={revisando} onClick={revisar}>
          <i className={`fas ${revisando ? "fa-spinner fa-spin" : "fa-magnifying-glass"}`} /> {datos ? "Volver a revisar" : "Revisar SKUs"}
        </button>
      </div>

      {error && <div className="sf-alert sf-alert-warning" style={{ marginTop: "0.7rem" }}><i className="fas fa-circle-exclamation" /><span>{error}</span></div>}

      {datos && !hayProblemas && (
        <div style={{ marginTop: "0.7rem", fontSize: "0.85rem", color: "var(--success-color)" }}>
          <i className="fas fa-circle-check" /> Los {datos.resueltos} SKUs de las tiendas coinciden con el stock.
        </div>
      )}
      {datos && !datos.mercadoLibre && (
        <div style={{ marginTop: "0.5rem", fontSize: "0.78rem", color: "#f59e0b" }}>Mercado Libre no está conectado: solo se revisó Tienda Nube.</div>
      )}

      {datos && datos.sinResolver.length > 0 && (
        <div style={{ marginTop: "0.9rem" }}>
          <div style={{ fontSize: "0.85rem", fontWeight: 600, marginBottom: "0.5rem" }}>
            Sin resolver ({datos.sinResolver.length}) <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>— {datos.resueltos} ya coinciden</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.6rem" }}>
            {datos.sinResolver.map(f => (
              <div key={f.sku} style={{ display: "flex", gap: "0.7rem", flexWrap: "wrap", alignItems: "center", fontSize: "0.85rem", borderTop: "1px solid var(--border-color)", paddingTop: "0.6rem" }}>
                <span style={{ fontFamily: "monospace", fontWeight: 700 }}>{f.sku}</span>
                <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>{f.fuentes.map(x => x === "tn" ? "Tienda Nube" : "Mercado Libre").join(" + ")}</span>
                <span style={{ flex: 1, minWidth: 200 }}>
                  {f.sugerencia.tipo === "alias" && <>Sugerencia: es <b>{f.sugerencia.sku}</b> <span style={{ color: "var(--text-muted)" }}>({f.sugerencia.motivo})</span></>}
                  {f.sugerencia.tipo === "combo" && <>Sugerencia: combo de <b>{textoCombo(f.sugerencia.componentes)}</b> <span style={{ color: "var(--text-muted)" }}>({f.sugerencia.motivo})</span></>}
                  {f.sugerencia.tipo === "producto" && <>Sugerencia: producto nuevo</>}
                </span>
                <button className="sf-btn" disabled={trabajando === f.sku} onClick={() => aceptar(f)}>
                  <i className={`fas ${trabajando === f.sku ? "fa-spinner fa-spin" : "fa-check"}`} /> {f.sugerencia.tipo === "producto" ? "Crear producto" : "Aceptar"}
                </button>
                {f.sugerencia.tipo !== "producto" && (
                  <button className="sf-btn sf-btn-secondary" disabled={trabajando === f.sku} onClick={() => aplicar(f.sku, { accion: "producto", sku: f.sku, nombre: f.nombre })}>Es un producto</button>
                )}
                <select className="sf-input" style={{ maxWidth: 170 }} value="" disabled={trabajando === f.sku}
                  onChange={e => e.target.value && aplicar(f.sku, { accion: "alias", alias: f.sku, sku: e.target.value }, `${f.sku} pasa a contarse como ${e.target.value}. ¿Seguir?`)}>
                  <option value="">Es alias de…</option>
                  {datos.skusDeStock.filter(s => s !== f.sku).map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>
      )}

      {datos && datos.sinUso.length > 0 && (
        <div style={{ marginTop: "0.9rem" }}>
          <div style={{ fontSize: "0.85rem", fontWeight: 600, marginBottom: "0.2rem" }}>En el stock pero sin uso en ninguna tienda ({datos.sinUso.length})</div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.5rem" }}>
            Pueden ser productos viejos o nombres mal escritos. Si tienen saldo, conviene fusionarlos con el SKU correcto o ajustarlos con un recuento.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
            {datos.sinUso.map(f => (
              <div key={f.sku} style={{ display: "flex", gap: "0.7rem", flexWrap: "wrap", alignItems: "center", fontSize: "0.85rem" }}>
                <span style={{ fontFamily: "monospace", fontWeight: 600 }}>{f.sku}</span>
                <span style={{ color: f.cantidad < 0 ? "var(--error-color)" : "var(--text-muted)" }}>{f.cantidad} u.</span>
                {f.sugerencia?.tipo === "alias" && (
                  <button className="sf-btn sf-btn-secondary" disabled={trabajando === f.sku}
                    onClick={() => aplicar(f.sku, { accion: "alias", alias: f.sku, sku: (f.sugerencia as { sku: string }).sku }, `Fusionar ${f.sku} (${f.cantidad} u.) en ${(f.sugerencia as { sku: string }).sku}: sus unidades se suman al SKU correcto y las ventas futuras con ese nombre se descuentan de ahí. ¿Seguir?`)}>
                    <i className="fas fa-code-merge" /> Fusionar en {f.sugerencia.sku}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
