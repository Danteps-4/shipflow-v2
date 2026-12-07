// Sincronización de ventas contra pedidos REALES de Tienda Nube (solo lectura sobre
// Tienda Nube), escribiendo ÚNICAMENTE en una tienda falsa de la base de staging.
//   npm run test:ventas:staging
import assert from "node:assert/strict";

const URL_STAGING = process.env.STAGING_DATABASE_URL;
if (!URL_STAGING) throw new Error("Falta STAGING_DATABASE_URL en .env.local");
if (URL_STAGING === process.env.DATABASE_URL) throw new Error("STAGING_DATABASE_URL es igual a DATABASE_URL: se aborta para no tocar producción");
process.env.DATABASE_URL = URL_STAGING;
process.env.INVENTARIO_V2 = "1";

const FAKE = "QA-VENTAS-TN";
const REAL = "6524145"; // tienda de la que se LEEN pedidos (la copia de staging trae su token)
const NO_ENVIADO = ["unshipped", "unpacked", "packed"];

async function main() {
  const { getDb } = await import("../lib/db");
  const { conTransaccion, cerrarConexiones } = await import("../lib/inventarioTx");
  const { migrarInventario } = await import("../lib/inventario");
  const { aplicarVentaTnPorId } = await import("../lib/ventasTn");
  const { activarVentas, sincronizarVentas, leerBase } = await import("../lib/ventas");
  const sql = getDb();

  const [con] = await sql`SELECT access_token FROM tn_conexiones WHERE store_id = ${REAL}` as { access_token: string }[];
  assert.ok(con, "la copia de staging no trae la conexión de Tienda Nube");
  const h = { "Authentication": `bearer ${con.access_token}`, "User-Agent": "ShipFlow/1.0" };

  const limpiar = async () => {
    for (const t of ["reservas", "movimientos", "stock", "auditoria", "inventario_base"]) {
      const ex = await sql.query(`SELECT to_regclass($1) AS t`, [`public.${t}`]) as { t: string | null }[];
      if (ex[0].t) await sql.query(`DELETE FROM ${t} WHERE store_id = $1`, [FAKE]);
    }
  };

  try {
    await conTransaccion(db => migrarInventario(db), URL_STAGING);
    await limpiar();

    // ── 0) Una activación que falla (token inválido) se deshace sola ──
    await assert.rejects(activarVentas({ storeId: FAKE, canales: { tn: { accessToken: "token-invalido", tnStoreId: REAL } }, usuario: "QA", conexion: URL_STAGING }), /401/);
    assert.equal(await leerBase(FAKE, URL_STAGING), null, "no quedó un punto de partida a medias");
    console.log("  ok - una activación fallida se deshace sola (no queda el sistema 'activo' sin haber descontado nada)");

    // ── Verdad independiente: lo que dicen los pedidos reales (pagados, abiertos y sin enviar, últimos 21 días) ──
    const desde21 = new Date(Date.now() - 21 * 86400e3).toISOString();
    const esperadoPorSku = new Map<string, number>();
    let pedidosEsperados = 0;
    for (let pagina = 1; pagina <= 60; pagina++) {
      const r = await fetch(`https://api.tiendanube.com/v1/${REAL}/orders?status=open&payment_status=paid&created_at_min=${encodeURIComponent(desde21)}&per_page=200&page=${pagina}`, { headers: h });
      if (r.status === 404) break;
      const lote = await r.json() as { shipping_status: string; products: { sku: string | null; quantity: number }[] }[];
      for (const o of lote) {
        if (!NO_ENVIADO.includes(o.shipping_status)) continue;
        const items = o.products.filter(p => p.sku && p.sku.trim());
        if (!items.length) continue;
        pedidosEsperados++;
        for (const p of items) esperadoPorSku.set(p.sku!.trim().toUpperCase(), (esperadoPorSku.get(p.sku!.trim().toUpperCase()) ?? 0) + p.quantity);
      }
      if (lote.length < 200) break;
      await new Promise(res => setTimeout(res, 450));
    }
    console.log(`  Tienda Nube dice: ${pedidosEsperados} pedidos pagados sin enviar, ${[...esperadoPorSku.values()].reduce((a, b) => a + b, 0)} unidades en ${esperadoPorSku.size} SKUs`);
    assert.ok(pedidosEsperados > 0, "no hay pedidos pagados sin enviar para probar");

    // ── 1) Activar: punto de partida + pedidos pagados sin enviar ──
    const r1 = (await activarVentas({ storeId: FAKE, canales: { tn: { accessToken: con.access_token, tnStoreId: REAL } }, usuario: "QA", conexion: URL_STAGING })).tn!;
    console.log(`  activar -> revisados ${r1.revisados}, descontados ${r1.descontados}, sin SKU ${r1.sinSku.length}, errores ${r1.errores}`);
    assert.equal(r1.errores, 0);
    // Pueden aparecer pedidos nuevos mientras corre la prueba: se toleran pocos de diferencia.
    assert.ok(Math.abs(r1.descontados - pedidosEsperados) <= 3, `descontó ${r1.descontados} y los pedidos reales son ${pedidosEsperados}`);

    const stock = await sql`SELECT sku, cantidad FROM stock WHERE store_id = ${FAKE}` as { sku: string; cantidad: number }[];
    let difUnidades = 0;
    for (const [sku, uds] of esperadoPorSku) difUnidades += Math.abs((-(stock.find(s => s.sku === sku)?.cantidad ?? 0)) - uds);
    console.log(`  diferencia total de unidades contra lo esperado: ${difUnidades}`);
    assert.ok(difUnidades <= 15, "el stock descontado coincide con lo que dicen los pedidos (tolerancia por pedidos nuevos en vivo)");
    console.log("  ok - lo descontado coincide con los pedidos reales de Tienda Nube");

    const base = await leerBase(FAKE, URL_STAGING);
    assert.ok(base?.desde && base.ultimaSync, "quedó definido el punto de partida y la última sincronización");
    console.log("  ok - quedó el punto de partida y la marca de última sincronización");

    // ── 2) Idempotencia: sincronizar de nuevo no descuenta dos veces ──
    const antes = await sql`SELECT sku, cantidad FROM stock WHERE store_id = ${FAKE} ORDER BY sku` as { sku: string; cantidad: number }[];
    const movsAntes = await sql`SELECT COUNT(*)::int AS n FROM movimientos WHERE store_id = ${FAKE}` as { n: number }[];
    const r2 = (await sincronizarVentas({ storeId: FAKE, canales: { tn: { accessToken: con.access_token, tnStoreId: REAL } }, conexion: URL_STAGING })).tn!;
    const r3 = (await sincronizarVentas({ storeId: FAKE, canales: { tn: { accessToken: con.access_token, tnStoreId: REAL } }, conexion: URL_STAGING })).tn!;
    console.log(`  sincronizar x2 -> revisados ${r2.revisados}/${r3.revisados}, descontados ${r2.descontados}/${r3.descontados}, repuestos ${r2.repuestos}/${r3.repuestos}, errores ${r2.errores}/${r3.errores}`);
    assert.equal(r2.errores + r3.errores, 0);
    const despues = await sql`SELECT sku, cantidad FROM stock WHERE store_id = ${FAKE} ORDER BY sku` as { sku: string; cantidad: number }[];
    const movsDespues = await sql`SELECT COUNT(*)::int AS n FROM movimientos WHERE store_id = ${FAKE}` as { n: number }[];
    // Cualquier cambio debe venir de pedidos NUEVOS (se cuentan por movimientos), nunca de repetir los anteriores.
    const nuevos = movsDespues[0].n - movsAntes[0].n;
    assert.ok(nuevos <= 8, `sincronizar otra vez agregó ${nuevos} movimientos: debería agregar solo los de pedidos realmente nuevos`);
    if (nuevos === 0) assert.deepEqual(despues, antes);
    console.log(`  ok - sincronizar de nuevo es idempotente (${nuevos} movimientos por pedidos nuevos en vivo)`);

    // ── 3) Camino del webhook: traer un pedido por id y aplicarlo ──
    const lista = await (await fetch(`https://api.tiendanube.com/v1/${REAL}/orders?status=open&payment_status=paid&per_page=50`, { headers: h })).json() as { id: number; shipping_status: string }[];
    const candidato = lista.find(o => NO_ENVIADO.includes(o.shipping_status));
    assert.ok(candidato);
    const w = await aplicarVentaTnPorId({ storeId: FAKE, accessToken: con.access_token, tnStoreId: REAL, orderId: candidato!.id, conexion: URL_STAGING });
    assert.ok(w && ["sin_cambios", "descontado", "previo_a_la_base"].includes(w.accion), `webhook devolvió ${w?.accion}`); // un pedido pagado antes del punto de partida lo ignora el aviso en vivo a propósito
    console.log(`  ok - el camino del webhook (traer el pedido por id y aplicarlo) respondió "${w!.accion}"`);
  } finally {
    await limpiar();
    const resto = await sql`SELECT (SELECT COUNT(*) FROM stock WHERE store_id = ${FAKE})::int AS s, (SELECT COUNT(*) FROM movimientos WHERE store_id = ${FAKE})::int AS m` as { s: number; m: number }[];
    assert.deepEqual(resto[0], { s: 0, m: 0 });
    await cerrarConexiones();
  }
}

main().then(() => console.log("OK: ventas de Tienda Nube verificadas contra pedidos reales (staging)")).catch(e => { console.error("FALLÓ:", e); process.exitCode = 1; });
