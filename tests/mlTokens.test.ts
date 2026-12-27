// Renovación del token de Mercado Libre, sin tocar Mercado Libre.   npm run test:mltokens
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import type { Queryable } from "../lib/inventario";
import { crearLectorDeToken, type DepsToken } from "../lib/mlTokens";

let pg: PGlite;
let deps: DepsToken;
let gastados: string[];
let transacciones: number;
const fila = async () => (await pg.query<{ access_token: string; refresh_token: string; expires_at: Date }>(`SELECT * FROM ml_conexiones WHERE store_id = 'S'`)).rows[0];
const responder = (cuerpo: unknown, status = 200) => (async (_u: unknown, init?: RequestInit) => {
  gastados.push(new URLSearchParams(init?.body as URLSearchParams).get("refresh_token")!);
  return new Response(JSON.stringify(cuerpo), { status });
}) as typeof fetch;

describe("Token de Mercado Libre", () => {
  before(async () => {
    pg = new PGlite();
    await pg.exec(`CREATE TABLE ml_conexiones (store_id TEXT PRIMARY KEY, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`);
  });
  beforeEach(async () => {
    await pg.exec(`TRUNCATE ml_conexiones`);
    await pg.query(`INSERT INTO ml_conexiones VALUES ('S', 'viejo', 'r1', $1)`, [new Date(Date.now() - 1000).toISOString()]);
    gastados = [];
    transacciones = 0;
    deps = {
      leer: async id => ((await pg.query(`SELECT * FROM ml_conexiones WHERE store_id = $1`, [id])).rows[0] ?? null) as never,
      transaccion: fn => { transacciones++; return pg.transaction(tx => fn(tx as unknown as Queryable)) as never; },
      guardar: async (id, t) => {
        await pg.query(`UPDATE ml_conexiones SET access_token = $2, refresh_token = $3, expires_at = $4 WHERE store_id = $1 AND refresh_token = $5`,
          [id, t.access, t.refresh, t.expiraEn.toISOString(), t.refreshAnterior]);
      },
      fetch: responder({ access_token: "nuevo", refresh_token: "r2", expires_in: 21600 }),
    };
  });

  it("muchos pedidos a la vez: un solo refresco y una sola conexión a la base", async () => {
    const token = crearLectorDeToken(deps);
    assert.deepEqual(new Set(await Promise.all(Array.from({ length: 20 }, () => token("S")))), new Set(["nuevo"]));
    assert.deepEqual(gastados, ["r1"]);
    assert.equal(transacciones, 1);
    assert.equal((await fila()).refresh_token, "r2");
    assert.equal(await token("S"), "nuevo", "el siguiente usa el guardado");
    assert.equal(gastados.length, 1);
  });

  it("si otro proceso ya lo renovó, usa ese en vez de gastar el viejo", async () => {
    const vieja = await deps.leer("S");
    deps.leer = async () => vieja; // leyó justo antes de que el otro guardara
    await pg.query(`UPDATE ml_conexiones SET access_token = 'de-otro', refresh_token = 'r9', expires_at = $1`, [new Date(Date.now() + 3600e3).toISOString()]);
    assert.equal(await crearLectorDeToken(deps)("S"), "de-otro");
    assert.deepEqual(gastados, []);
  });

  it("si la base se corta después de renovar, el token nuevo igual queda guardado", async () => {
    const buena = deps.transaccion;
    deps.transaccion = fn => buena(async d => { await fn(d); throw new Error("se cortó la conexión"); });
    assert.equal(await crearLectorDeToken(deps)("S"), "nuevo");
    assert.equal((await fila()).refresh_token, "r2");
  });

  it("si la transacción se repite, no vuelve a gastar el refresh token", async () => {
    const buena = deps.transaccion;
    deps.transaccion = async fn => {
      await buena(async d => { await fn(d); throw new Error("deadlock"); }).catch(() => {});
      return buena(fn);
    };
    assert.equal(await crearLectorDeToken(deps)("S"), "nuevo");
    assert.deepEqual(gastados, ["r1"]);
    assert.equal((await fila()).refresh_token, "r2");
  });

  it("el guardado de emergencia no pisa una reconexión hecha mientras tanto", async () => {
    const buena = deps.transaccion;
    deps.transaccion = async fn => {
      await buena(async d => { await fn(d); throw new Error("corte"); }).catch(() => {});
      await pg.query(`UPDATE ml_conexiones SET access_token = 'reconectado', refresh_token = 'r-reconexion'`);
      throw new Error("corte");
    };
    await crearLectorDeToken(deps)("S");
    assert.equal((await fila()).refresh_token, "r-reconexion");
  });

  it("si el guardado de emergencia falla una vez, insiste", async () => {
    const buena = deps.transaccion, guardar = deps.guardar;
    let intentos = 0;
    deps.transaccion = fn => buena(async d => { await fn(d); throw new Error("corte"); });
    deps.guardar = async (...a) => { if (intentos++ === 0) throw new Error("sin red"); return guardar(...a); };
    assert.equal(await crearLectorDeToken(deps)("S"), "nuevo");
    assert.equal((await fila()).refresh_token, "r2");
  });

  it("rechazo o respuesta incompleta de Mercado Libre: devuelve null y no pisa lo guardado", async () => {
    for (const f of [responder({ error: "invalid_grant" }, 400), responder({}), responder({ access_token: "x" })]) {
      deps.fetch = f;
      assert.equal(await crearLectorDeToken(deps)("S"), null);
      assert.deepEqual([(await fila()).access_token, (await fila()).refresh_token], ["viejo", "r1"]);
    }
  });

  it("si no viene un refresh token nuevo, conserva el que había", async () => {
    deps.fetch = responder({ access_token: "nuevo", expires_in: 21600 });
    assert.equal(await crearLectorDeToken(deps)("S"), "nuevo");
    assert.equal((await fila()).refresh_token, "r1");
  });

  it("un error de red se avisa a todos y el próximo pedido vuelve a intentar", async () => {
    const bueno = deps.fetch;
    const token = crearLectorDeToken({ ...deps, fetch: ((...a: Parameters<typeof fetch>) => deps.fetch(...a)) as typeof fetch });
    deps.fetch = (async () => { throw new Error("sin red"); }) as typeof fetch;
    const r = await Promise.allSettled([token("S"), token("S")]);
    assert.deepEqual(r.map(x => x.status), ["rejected", "rejected"]);
    deps.fetch = bueno;
    assert.equal(await token("S"), "nuevo");
  });

  it("vigente no refresca; por vencer sí; sin conexión devuelve null", async () => {
    const vence = (min: number) => pg.query(`UPDATE ml_conexiones SET expires_at = $1`, [new Date(Date.now() + min * 60e3).toISOString()]);
    const token = crearLectorDeToken(deps);
    await vence(6);
    assert.equal(await token("S"), "viejo");
    await vence(4);
    assert.equal(await token("S"), "nuevo");
    assert.equal(await token("OTRA"), null);
  });
});
