// Lo que PGlite no puede probar (varias conexiones a la vez y cortes), contra la base de staging.
// Usa una conexión de Mercado Libre inventada y un esquema propio que borra al final. Nunca llama
// a Mercado Libre.   npm run test:atencion:staging  (con STAGING_DATABASE_URL en el entorno)
import assert from "node:assert/strict";

const URL_STAGING = process.env.STAGING_DATABASE_URL;
if (!URL_STAGING) throw new Error("Falta STAGING_DATABASE_URL");
if (URL_STAGING === process.env.DATABASE_URL) throw new Error("STAGING_DATABASE_URL es igual a DATABASE_URL: se aborta para no tocar producción");
process.env.DATABASE_URL = URL_STAGING;

const TIENDA = "QA-ATENCION";
const ESQUEMA = "qa_atencion";
const dormir = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  const { getDb } = await import("../lib/db");
  const { conTransaccion, cerrarConexiones } = await import("../lib/inventarioTx");
  const { getMlConexionByStoreId, updateMlTokens } = await import("../lib/mlDb");
  const { crearLectorDeToken } = await import("../lib/mlTokens");
  const { migrarEventos, encolar, procesarPendientes } = await import("../lib/atencion/eventos");
  type Deps = Parameters<typeof crearLectorDeToken>[0];
  const sql = getDb();
  const noCapturadas: string[] = [];
  process.on("uncaughtException", e => noCapturadas.push(e.message));

  const reiniciar = async () => {
    await sql`DELETE FROM ml_conexiones WHERE store_id = ${TIENDA}`;
    await sql`INSERT INTO ml_conexiones (store_id, ml_user_id, nickname, access_token, refresh_token, expires_at)
              VALUES (${TIENDA}, 'qa-atencion', 'QA', 'viejo', 'r1', NOW() - interval '1 minute')`;
  };
  const gastados: string[] = [];
  const deps = (antes: () => Promise<unknown> = () => dormir(1000)): Deps => ({
    leer: getMlConexionByStoreId,
    transaccion: fn => conTransaccion(fn),
    guardar: (id, t) => updateMlTokens(id, t.refreshAnterior, t.access, t.refresh, t.expiraEn),
    fetch: (async (_u: unknown, init?: RequestInit) => {
      gastados.push(new URLSearchParams(init?.body as URLSearchParams).get("refresh_token")!);
      await antes();
      return new Response(JSON.stringify({ access_token: "nuevo", refresh_token: "r2", expires_in: 21600 }));
    }) as typeof fetch,
  });
  const guardado = async () => (await getMlConexionByStoreId(TIENDA))?.refresh_token;

  try {
    // Cada lector tiene su propio "refresco en curso": tres lectores equivalen a tres procesos.
    await reiniciar();
    const r = await Promise.all([1, 2, 3].map(() => crearLectorDeToken(deps())(TIENDA)));
    assert.deepEqual(r, ["nuevo", "nuevo", "nuevo"]);
    assert.deepEqual(gastados, ["r1"]);
    console.log("ok - tres procesos a la vez renuevan una sola vez");

    await reiniciar();
    let pid = 0;
    const cortada = deps(async () => { await sql`SELECT pg_terminate_backend(${pid})`; await dormir(1000); });
    cortada.transaccion = fn => conTransaccion(async db => {
      pid = Number((await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      return fn(db);
    });
    assert.equal(await crearLectorDeToken(cortada)(TIENDA), "nuevo");
    assert.equal(await guardado(), "r2");
    assert.deepEqual(noCapturadas, []);
    console.log("ok - si se corta la conexión en plena renovación, el token nuevo se guarda igual");

    await sql.query(`DROP SCHEMA IF EXISTS ${ESQUEMA} CASCADE`);
    await sql.query(`CREATE SCHEMA ${ESQUEMA}`);
    const tx: typeof conTransaccion = fn => conTransaccion(async db => { await db.query(`SET LOCAL search_path TO ${ESQUEMA}`); return fn(db); });
    const aviso = (n: number) => ({ canal: "falso", cuentaExternaId: "1", topic: "questions", recurso: `/questions/${n}` });
    await tx(async db => { await migrarEventos(db); for (let n = 1; n <= 10; n++) await encolar(db, aviso(n)); });
    const vistos: string[] = [];
    const resultados = await Promise.all([1, 2, 3, 4].map(() => procesarPendientes(tx, async e => { vistos.push(e.recurso); await dormir(50); })));
    assert.equal(vistos.length, 10);
    assert.equal(new Set(vistos).size, 10);
    assert.equal(resultados.reduce((s, x) => s + x.hechos, 0), 10);
    console.log("ok - cuatro procesadores a la vez se reparten la cola sin repetir");
  } finally {
    await sql`DELETE FROM ml_conexiones WHERE store_id = ${TIENDA}`;
    await sql.query(`DROP SCHEMA IF EXISTS ${ESQUEMA} CASCADE`);
    await cerrarConexiones();
  }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
