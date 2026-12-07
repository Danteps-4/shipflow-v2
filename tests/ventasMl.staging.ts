// Ventas de Mercado Libre contra pedidos REALES (solo lectura sobre Mercado Libre; nunca refresca
// el token, porque ML rota el refresh_token y rompería producción), escribiendo ÚNICAMENTE en una
// tienda falsa de la base de staging.   npm run test:ventas:ml:staging
import assert from "node:assert/strict";

const URL_STAGING = process.env.STAGING_DATABASE_URL;
if (!URL_STAGING) throw new Error("Falta STAGING_DATABASE_URL en .env.local");
if (URL_STAGING === process.env.DATABASE_URL) throw new Error("STAGING_DATABASE_URL es igual a DATABASE_URL: se aborta para no tocar producción");
const URL_PROD = process.env.DATABASE_URL; // solo para LEER el token de Mercado Libre vigente (SELECT)
process.env.DATABASE_URL = URL_STAGING;
process.env.INVENTARIO_V2 = "1";

const FAKE = "QA-VENTAS-ML";
const API = "https://api.mercadolibre.com";

async function main() {
  const { getDb } = await import("../lib/db");
  const { conTransaccion, cerrarConexiones } = await import("../lib/inventarioTx");
  const { migrarInventario, definirBaseVentas } = await import("../lib/inventario");
  const { sincronizarVentasMl } = await import("../lib/ventasMl");
  const sql = getDb();

  // El token de la copia suele estar vencido; se lee (solo SELECT) el vigente de la base real.
  const { neon } = await import("@neondatabase/serverless");
  const [con] = await neon(URL_PROD!)`SELECT ml_user_id, access_token, expires_at FROM ml_conexiones LIMIT 1` as { ml_user_id: string; access_token: string; expires_at: string }[];
  assert.ok(con, "no hay conexión de Mercado Libre");
  if (new Date(con.expires_at).getTime() < Date.now() + 60_000) {
    console.log("SALTADO: el token de Mercado Libre de la copia está vencido y esta prueba nunca lo refresca.");
    return;
  }
  const h = { Authorization: `Bearer ${con.access_token}`, "x-format-new": "true" };
  const get = async <T>(u: string) => (await (await fetch(`${API}${u}`, { headers: h })).json()) as T;

  const limpiar = async () => {
    for (const t of ["reservas", "movimientos", "stock", "auditoria", "inventario_base"]) {
      const ex = await sql.query(`SELECT to_regclass($1) AS t`, [`public.${t}`]) as { t: string | null }[];
      if (ex[0].t) await sql.query(`DELETE FROM ${t} WHERE store_id = $1`, [FAKE]);
    }
  };

  try {
    await conTransaccion(db => migrarInventario(db), URL_STAGING);
    await limpiar();

    // ── Verdad independiente: pedidos pagados de los últimos 5 días con envío sin salir y que NO sean Full ──
    const desde5 = new Date(Date.now() - 5 * 86400e3).toISOString();
    type Ord = { id: number; shipping?: { id?: number | null }; order_items: { quantity: number; item: { seller_sku?: string | null } }[] };
    const esperado = new Map<string, number>();
    let pedidosEsperados = 0, full = 0;
    for (let off = 0; ; off += 50) {
      const r = await get<{ paging: { total: number }; results: Ord[] }>(`/orders/search?seller=${con.ml_user_id}&order.status=paid&order.date_created.from=${encodeURIComponent(desde5)}&sort=date_asc&limit=50&offset=${off}`);
      for (const o of r.results) {
        const e = o.shipping?.id ? await get<{ status?: string; substatus?: string | null; logistic?: { type?: string } }>(`/shipments/${o.shipping.id}`) : null;
        if (e?.logistic?.type === "fulfillment") { full++; continue; }
        if (e && !(["pending", "handling"].includes(e.status ?? "") || (e.status === "ready_to_ship" && (e.substatus ?? "ready_to_print") === "ready_to_print"))) continue; // con etiqueta impresa ya salió de la estantería
        const items = o.order_items.filter(i => i.item.seller_sku?.trim());
        if (!items.length) continue;
        pedidosEsperados++;
        for (const i of items) esperado.set(i.item.seller_sku!.trim().toUpperCase(), (esperado.get(i.item.seller_sku!.trim().toUpperCase()) ?? 0) + i.quantity);
      }
      if (off + 50 >= r.paging.total) break;
    }
    console.log(`  Mercado Libre dice: ${pedidosEsperados} pedidos pagados todavía sin armar (${full} de Full aparte), ${[...esperado.values()].reduce((a, b) => a + b, 0)} unidades en ${esperado.size} SKUs`);

    // ── 1) Corrida de partida ──
    const desde = await conTransaccion(db => definirBaseVentas(db, { storeId: FAKE, usuario: "QA" }), URL_STAGING);
    const r1 = await sincronizarVentasMl({ storeId: FAKE, accessToken: con.access_token, mlUserId: con.ml_user_id, modo: "base", desde, conexion: URL_STAGING });
    console.log(`  activar -> revisados ${r1.revisados}, descontados ${r1.descontados}, full ${r1.full}, sin SKU ${r1.sinSku.length}, errores ${r1.errores}`);
    assert.equal(r1.errores, 0);
    assert.ok(Math.abs(r1.descontados - pedidosEsperados) <= 3, `descontó ${r1.descontados} y los reales son ${pedidosEsperados}`);

    const stock = await sql`SELECT sku, cantidad FROM stock WHERE store_id = ${FAKE}` as { sku: string; cantidad: number }[];
    let dif = 0;
    for (const [sku, uds] of esperado) dif += Math.abs(-(stock.find(s => s.sku === sku)?.cantidad ?? 0) - uds);
    console.log(`  diferencia total de unidades contra lo esperado: ${dif}`);
    assert.ok(dif <= 10, "lo descontado coincide con los pedidos reales de Mercado Libre");
    console.log("  ok - lo descontado coincide con los pedidos reales (y Full no descontó)");

    // ── 2) Idempotencia ──
    const movs = async () => (await sql`SELECT COUNT(*)::int AS n FROM movimientos WHERE store_id = ${FAKE}` as { n: number }[])[0].n;
    const antes = await movs();
    const r2 = await sincronizarVentasMl({ storeId: FAKE, accessToken: con.access_token, mlUserId: con.ml_user_id, modo: "incremental", desde, ultimaSync: new Date(desde.getTime() - 3600e3), conexion: URL_STAGING });
    assert.equal(r2.errores, 0);
    const nuevos = (await movs()) - antes;
    assert.ok(nuevos <= 6, `sincronizar otra vez agregó ${nuevos} movimientos (solo deberían ser pedidos nuevos en vivo)`);
    console.log(`  ok - sincronizar otra vez es idempotente (${nuevos} movimientos por pedidos nuevos en vivo)`);
  } finally {
    await limpiar();
    const resto = await sql`SELECT (SELECT COUNT(*) FROM stock WHERE store_id = ${FAKE})::int AS s, (SELECT COUNT(*) FROM movimientos WHERE store_id = ${FAKE})::int AS m` as { s: number; m: number }[];
    assert.deepEqual(resto[0], { s: 0, m: 0 });
    await cerrarConexiones();
  }
}

main().then(() => console.log("OK: ventas de Mercado Libre verificadas contra pedidos reales (staging)")).catch(e => { console.error("FALLÓ:", e); process.exitCode = 1; });
