// Bandeja de preguntas: guardado, bloqueo, envío único y canal de Mercado Libre.   npm run test:atencion
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import type { Queryable } from "../lib/inventario";
import type { Transaccion } from "../lib/atencion/eventos";
import {
  comprobarEnvio, Conflicto, guardarPregunta, leerConsulta, listarConsultas, MAX_RESPUESTA, migrarAtencion, ocultarContacto, responderConsulta,
  resumenPendientes, soltarConsulta, tomarConsulta, type Cuenta,
} from "../lib/atencion/consultas";
import { migrarBorradores } from "../lib/atencion/borradores";
import { importarHistorial, manejarAviso, sincronizarCuenta } from "../lib/atencion/servicio";
import { asegurarCuentas, canalActivo, canalDe, modoDemo, puedeEnviar } from "../lib/atencion/fabrica";
import { CanalFalso } from "../lib/atencion/canales/falso";
import { crearCanalMl, SinPermiso } from "../lib/atencion/canales/mercadolibre";
import { SinPublicar, type Canal } from "../lib/atencion/canales/tipos";
import { conEnvioProtegido, EnvioDesactivado } from "../lib/atencion/envio";

let pg: PGlite;
let canal: CanalFalso;
const db = () => pg as unknown as Queryable;
const tx: Transaccion = fn => pg.transaction(t => fn(t as unknown as Queryable)) as never;
const cuenta: Cuenta = { id: 1, canal: "falso", externoId: "1", nombre: "Prueba", storeId: "S" };
const ana = { id: "a", nombre: "Ana" }, beto = { id: "b", nombre: "Beto" };
const masTarde = () => new Date(Date.now() + 3 * 60_000);
const sinc = () => sincronizarCuenta(tx, canal, cuenta);
const ver = async (id = 1) => (await leerConsulta(db(), "falso", id))!;
const listar = (o: Partial<Parameters<typeof listarConsultas>[1]> = {}) => listarConsultas(db(), { canal: "falso", filtro: "pendientes", ...o });

describe("Atención: bandeja", () => {
  before(async () => { pg = new PGlite(); await tx(migrarAtencion); await tx(migrarAtencion); await tx(migrarBorradores); });
  beforeEach(async () => {
    await pg.exec(`TRUNCATE atc_cuentas, atc_consultas, atc_publicaciones, atc_envios, atc_auditoria, atc_eventos RESTART IDENTITY CASCADE`);
    await pg.exec(`INSERT INTO atc_cuentas (canal, externo_id, nombre, store_id, activa) VALUES ('falso','1','Prueba','S',TRUE)`);
    canal = new CanalFalso();
    canal.publicaciones.set("MLA1", { id: "MLA1", titulo: "Lámpara 100%", descripcion: "", imagenUrl: "", permalink: "", activa: true, disponible: 3, sku: "LAMP", atributos: [], variantes: [] });
    canal.agregarPregunta("1", "MLA1", "¿Tienen stock?", new Date(Date.now() - 60_000).toISOString());
  });

  it("sincronizar dos veces no duplica y trae la publicación", async () => {
    await sinc(); await sinc();
    const { consultas } = await listar();
    assert.equal(consultas.length, 1);
    assert.equal(consultas[0].titulo, "Lámpara 100%");
    assert.deepEqual((await ver()).historial.map(h => h.accion), ["recibida"]);
  });

  it("lo respondido o borrado por fuera sale de pendientes", async () => {
    canal.agregarPregunta("2", "MLA1", "otra");
    await sinc();
    canal.responderPorFuera("1", "Sí");
    canal.preguntas.delete("2");
    await sinc();
    assert.equal((await resumenPendientes(db(), "falso")).pendientes, 0);
    assert.deepEqual([(await ver(1)).estado, (await ver(1)).origenRespuesta, (await ver(2)).estado], ["respondida", "fuera", "eliminada"]);
  });

  it("una publicación que falla no frena las preguntas", async () => {
    canal.leerPublicacion = async () => { throw new Error("500"); };
    const original = console.error; console.error = () => {};
    try { await sinc(); } finally { console.error = original; }
    assert.equal((await listar()).consultas[0].titulo, "MLA1", "muestra el código hasta tener el título");
  });

  it("con la IA prendida refresca las publicaciones viejas; si una ya no existe deja de figurar activa", async () => {
    await sinc();
    canal.responderPorFuera("1", "Sí");
    const envejecer = () => pg.exec(`UPDATE atc_publicaciones SET sincronizada_en = NOW() - INTERVAL '7 hours'`);
    const p = async () => (await pg.query<{ disponible: number; activa: boolean }>(`SELECT disponible, activa FROM atc_publicaciones`)).rows[0];
    canal.publicaciones.get("MLA1")!.disponible = 0;
    await envejecer(); await sinc();
    assert.equal((await p()).disponible, 3, "apagada no pide nada de más");
    await pg.exec(`UPDATE atc_cuentas SET ia_activa = TRUE`);
    await sinc();
    assert.equal((await p()).disponible, 0);
    canal.publicaciones.delete("MLA1");
    await envejecer(); await sinc();
    assert.equal((await p()).activa, false);
  });

  it("responde una vez y queda registrado quién fue", async () => {
    await sinc();
    assert.equal(await responderConsulta(tx, canal, 1, "  Sí, hay stock  ", ana), "enviada");
    const c = await ver();
    assert.deepEqual([c.estado, c.respuesta, c.respondidaPor, c.origenRespuesta], ["respondida", "Sí, hay stock", "Ana", "shipflow"]);
    await assert.rejects(responderConsulta(tx, canal, 1, "Otra", beto), Conflicto);
    assert.equal(canal.publicadas.length, 1);
    await sinc();
    assert.equal((await ver()).respondidaPor, "Ana", "la sincronización no le cambia el autor");
  });

  it("dos personas a la vez: sale una sola", async () => {
    await sinc();
    const r = await Promise.allSettled([responderConsulta(tx, canal, 1, "A", ana), responderConsulta(tx, canal, 1, "B", beto)]);
    assert.deepEqual(r.map(x => x.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(canal.publicadas.length, 1);
  });

  it("rechaza vacía o demasiado larga sin dejar rastro", async () => {
    await sinc();
    await assert.rejects(responderConsulta(tx, canal, 1, "   ", ana), Conflicto);
    await assert.rejects(responderConsulta(tx, canal, 1, "x".repeat(MAX_RESPUESTA + 1), ana), Conflicto);
    assert.equal((await ver()).envios.length, 0);
  });

  it("si la respondieron por fuera un segundo antes, no publica y lo refleja", async () => {
    await sinc();
    canal.responderPorFuera("1", "Desde el celular");
    await assert.rejects(responderConsulta(tx, canal, 1, "Sí", ana), /por fuera/);
    assert.equal(canal.publicadas.length, 0);
    assert.deepEqual([(await ver()).estado, (await ver()).respuesta], ["respondida", "Desde el celular"]);
  });

  it("si no puede comprobar la pregunta, no publica y deja reintentar", async () => {
    await sinc();
    const leer = canal.leerPregunta.bind(canal);
    canal.leerPregunta = async () => { throw new Error("sin red"); };
    await assert.rejects(responderConsulta(tx, canal, 1, "Sí", ana), /no se publicó nada/);
    canal.leerPregunta = leer;
    assert.equal(await responderConsulta(tx, canal, 1, "Sí", ana), "enviada");
    assert.equal(canal.publicadas.length, 1);
  });

  it("se publicó pero no llegó la confirmación: lo descubre y no la manda de nuevo", async () => {
    await sinc();
    canal.fallarLaProxima("despues_de_publicar");
    assert.equal(await responderConsulta(tx, canal, 1, "Sí", ana), "enviada");
    assert.deepEqual([(await ver()).estado, (await ver()).respondidaPor, canal.publicadas.length], ["respondida", "Ana", 1]);
  });

  it("se publicó pero falló el guardado: no lo da por fallido ni la manda de nuevo", async () => {
    await sinc();
    let publicada = false;
    const responder = canal.responder.bind(canal);
    canal.responder = async (e, t) => { await responder(e, t); publicada = true; };
    const conCorte: Transaccion = fn => (publicada ? Promise.reject(new Error("se cortó la base")) : tx(fn));
    const original = console.error; console.error = () => {};
    try { assert.equal(await responderConsulta(conCorte, canal, 1, "Sí", ana), "incierta"); } finally { console.error = original; }
    await assert.rejects(responderConsulta(tx, canal, 1, "Sí", ana), Conflicto);
    assert.equal(await comprobarEnvio(tx, canal, 1, masTarde()), "enviada");
    assert.equal(canal.publicadas.length, 1);
  });

  it("si no se sabe si salió, no deja mandar otra; pasado el plazo sí", async () => {
    await sinc();
    canal.fallarLaProxima("antes_de_publicar");
    assert.equal(await responderConsulta(tx, canal, 1, "Sí", ana), "incierta");
    await assert.rejects(responderConsulta(tx, canal, 1, "Sí", ana), /en camino/);
    assert.equal(await comprobarEnvio(tx, canal, 1), "incierta", "todavía podría aparecer");
    assert.equal(await comprobarEnvio(tx, canal, 1, masTarde()), "fallida");
    assert.equal(await responderConsulta(tx, canal, 1, "Sí", ana), "enviada");
    assert.equal(canal.publicadas.length, 1);
  });

  it("si el servidor se cayó en medio del envío, se resuelve solo", async () => {
    await sinc();
    const enviando = () => pg.exec(`INSERT INTO atc_envios (consulta_id, texto, usuario_id, usuario) VALUES (1,'Sí, hay','a','Ana')`);
    await enviando();
    assert.equal(await comprobarEnvio(tx, canal, 1), "nada", "recién empezado: no se toca");
    assert.equal(await comprobarEnvio(tx, canal, 1, masTarde()), "fallida");
    await enviando();
    canal.responderPorFuera("1", "Sí,  hay\n"); // el canal cambió los espacios
    assert.equal(await comprobarEnvio(tx, canal, 1, masTarde()), "enviada");
    assert.equal((await ver()).origenRespuesta, "shipflow");
  });

  it("un envío dudoso se cierra aunque la sincronización ya la haya visto respondida por otro", async () => {
    await sinc();
    await pg.exec(`INSERT INTO atc_envios (consulta_id, texto, usuario_id, usuario) VALUES (1,'Mía','a','Ana')`);
    canal.responderPorFuera("1", "La de otro");
    await sinc();
    await pg.exec(`UPDATE atc_envios SET estado = 'incierta'`);
    assert.equal(await comprobarEnvio(tx, canal, 1), "fallida");
    assert.equal((await ver()).respuesta, "La de otro");
  });

  it("una lectura vieja no vuelve a abrir una pregunta respondida", async () => {
    await sinc();
    const vieja = (await canal.leerPregunta("1"))!;
    await responderConsulta(tx, canal, 1, "Sí", ana);
    await tx(d => guardarPregunta(d, 1, vieja));
    assert.equal((await ver()).estado, "respondida");
  });

  it("con el envío apagado no publica nada y se puede reintentar", async () => {
    await sinc();
    await assert.rejects(responderConsulta(tx, conEnvioProtegido(canal, () => false), 1, "Sí", ana), /desactivado/);
    assert.equal(canal.publicadas.length, 0);
    assert.equal((await ver()).envios[0].estado, "fallida");
  });

  it("el bloqueo frena a otro, se renueva, vence, se suelta y un supervisor lo puede quitar", async () => {
    await sinc();
    assert.equal(await tx(d => tomarConsulta(d, 1, ana)), null);
    assert.equal(await tx(d => tomarConsulta(d, 1, ana)), null, "renovar");
    assert.equal(await tx(d => tomarConsulta(d, 1, beto)), "Ana");
    await assert.rejects(responderConsulta(tx, canal, 1, "Sí", beto), /Ana/);
    await tx(d => soltarConsulta(d, 1, beto));
    assert.equal((await ver()).tomadaPor, "Ana", "nadie suelta lo ajeno");
    assert.equal(await tx(d => tomarConsulta(d, 1, beto, { ahora: new Date(Date.now() + 4 * 60_000) })), null, "venció");
    assert.equal(await tx(d => tomarConsulta(d, 1, ana, { quitar: true })), null);
    assert.equal((await ver()).historial[0].accion, "tomada_a_otro");
    await tx(d => soltarConsulta(d, 1, ana));
    assert.equal((await ver()).tomadaPor, null);
  });

  it("busca sin interpretar comodines, filtra por fecha y pagina", async () => {
    canal.agregarPregunta("2", "MLA2", "Consulta vieja", new Date(Date.now() - 10 * 86400e3).toISOString());
    await sinc();
    assert.deepEqual((await listar()).consultas.map(c => c.texto), ["Consulta vieja", "¿Tienen stock?"], "primero la que más espera");
    assert.equal((await listar({ buscar: "100%" })).consultas.length, 1);
    assert.equal((await listar({ buscar: "%" })).consultas.length, 1);
    assert.equal((await listar({ buscar: "lamp" })).consultas.length, 1);
    assert.equal((await listar({ dias: 7 })).consultas.length, 1);
    const p = await listar({ porPagina: 1 });
    assert.deepEqual([p.consultas.length, p.hayMas], [1, true]);
    assert.deepEqual([(await listar({ porPagina: 1, pagina: 1 })).hayMas], [false]);
  });

  it("no muestra consultas de un canal que no es el activo", async () => {
    await sinc();
    assert.equal(await leerConsulta(db(), "mercadolibre", 1), null);
    assert.equal((await listarConsultas(db(), { canal: "mercadolibre", filtro: "pendientes" })).consultas.length, 0);
  });

  it("importa el historial de a tandas, retoma tras un corte y no duplica ni pisa nada", async () => {
    await sinc();
    await responderConsulta(tx, canal, 1, "Desde ShipFlow", ana);
    for (let n = 2; n <= 8; n++) {
      canal.agregarPregunta(String(n), n === 8 ? "MLA-BORRADA" : "MLA1", `vieja ${n}`, new Date(Date.now() - n * 3_600_000).toISOString());
      if (n !== 5) canal.responderPorFuera(String(n), `r${n}`); // la 5 sigue sin responder
    }
    canal.porPagina = 3;
    await importarHistorial(tx, canal, cuenta, 1);
    assert.equal((await listar({ filtro: "respondidas" })).consultas.length, 3);

    // Entra una pregunta nueva (corre las páginas) y la siguiente lectura falla: retoma donde iba.
    canal.agregarPregunta("9", "MLA1", "nueva");
    const original = canal.listarHistorial.bind(canal);
    canal.listarHistorial = async () => { throw new Error("500"); };
    await assert.rejects(importarHistorial(tx, canal, cuenta), /500/);
    canal.listarHistorial = original;
    await importarHistorial(tx, canal, cuenta);
    await importarHistorial(tx, canal, cuenta); // ya completo: no hace nada

    const { consultas } = await listar({ filtro: "respondidas" });
    assert.equal(consultas.length, 7); // 1 a 8 menos la 5
    assert.deepEqual([(await ver(1)).respondidaPor, (await ver(1)).origenRespuesta], ["Ana", "shipflow"]);
    assert.equal((await resumenPendientes(db(), "falso")).pendientes, 0); // las pendientes son cosa de la sincronización
    assert.equal(Number((await pg.query<{ historial_pagina: number }>(`SELECT historial_pagina FROM atc_cuentas`)).rows[0].historial_pagina), -1);
    await sinc();
    assert.equal((await resumenPendientes(db(), "falso")).pendientes, 2);
  });

  it("al importar oculta mails, teléfonos y DNI, y deja medidas y precios", () => {
    assert.equal(ocultarContacto("soy juan.p@mail.com.ar, cel +54 9 11 5555-0000, dni 30.123.456"), "soy [dato oculto], cel [dato oculto], dni [dato oculto]");
    for (const t of ["mido 1.70 y 110 cm de cintura", "$ 45.999 o 12 cuotas", "talle 3-4 (90-120 cm)"]) assert.equal(ocultarContacto(t), t);
  });

  it("un aviso trae la pregunta; uno de cuenta ajena o mal formado no hace nada", async () => {
    canal.agregarPregunta("77", "MLA1", "nueva");
    const aviso = { id: 1, intentos: 1, canal: "falso", cuentaExternaId: "1", topic: "questions", recurso: "/questions/77" };
    await manejarAviso(tx, { ...aviso, cuentaExternaId: "9" }, () => canal);
    await manejarAviso(tx, { ...aviso, recurso: "/questions/77/../x" }, () => canal);
    assert.equal((await listar()).consultas.length, 0);
    await manejarAviso(tx, aviso, () => canal);
    await manejarAviso(tx, aviso, () => canal);
    assert.deepEqual((await listar()).consultas.map(c => c.texto), ["nueva"]);
  });

  it("solo la primera cuenta conectada queda activa", async () => {
    await pg.exec(`CREATE TABLE IF NOT EXISTS ml_conexiones (store_id TEXT, ml_user_id TEXT, nickname TEXT, connected_at TIMESTAMPTZ); TRUNCATE ml_conexiones;
      INSERT INTO ml_conexiones VALUES ('S2','200','SEGUNDA','2026-02-01'), ('S1','100','PRIMERA','2026-01-01')`);
    await tx(asegurarCuentas);
    await pg.exec(`INSERT INTO ml_conexiones VALUES ('S3','300','TERCERA','2026-03-01'); UPDATE ml_conexiones SET nickname = 'RENOMBRADA' WHERE ml_user_id = '100'`);
    await tx(asegurarCuentas);
    const { rows } = await db().query(`SELECT nombre, activa FROM atc_cuentas WHERE canal = 'mercadolibre' ORDER BY externo_id`);
    assert.deepEqual(rows, [{ nombre: "RENOMBRADA", activa: true }, { nombre: "SEGUNDA", activa: false }, { nombre: "TERCERA", activa: false }]);
  });
});

describe("Atención: qué canal se usa en cada entorno", () => {
  const claves = ["NODE_ENV", "ATENCION_DEMO", "DATABASE_URL", "STAGING_DATABASE_URL", "ATENCION_ENVIO_ACTIVO"];
  const env = process.env as Record<string, string | undefined>;
  let previo: (string | undefined)[];
  const poner = (o: Record<string, string>) => { for (const k of claves) delete env[k]; Object.assign(env, o); };
  beforeEach(() => { previo = claves.map(k => env[k]); });
  afterEach(() => claves.forEach((k, i) => { if (previo[i] === undefined) delete env[k]; else env[k] = previo[i]; }));
  const ml = { canal: "mercadolibre", externoId: "1", storeId: "S" }, falso = { ...ml, canal: "falso" };

  it("el modo de prueba solo existe contra staging y fuera de producción", () => {
    poner({ NODE_ENV: "development", ATENCION_DEMO: "1", DATABASE_URL: "s", STAGING_DATABASE_URL: "s" });
    assert.deepEqual([modoDemo(), canalActivo(), puedeEnviar()], [true, "falso", true]);
    assert.ok(canalDe(falso));
    assert.equal(canalDe(ml), null, "nunca habla con Mercado Libre desde staging");
    poner({ NODE_ENV: "development", ATENCION_DEMO: "1", DATABASE_URL: "prod", STAGING_DATABASE_URL: "s" });
    assert.equal(modoDemo(), false);
    poner({ NODE_ENV: "development", ATENCION_DEMO: "1" });
    assert.equal(modoDemo(), false);
    poner({ NODE_ENV: "production", ATENCION_DEMO: "1", DATABASE_URL: "s", STAGING_DATABASE_URL: "s" });
    assert.deepEqual([modoDemo(), canalDe(falso)], [false, null]);
  });

  it("en producción, el canal real sale siempre con el envío apagado por defecto", async () => {
    poner({ NODE_ENV: "production", DATABASE_URL: "x" });
    assert.equal(puedeEnviar(), false);
    await assert.rejects(canalDe(ml)!.responder("1", "Sí"), EnvioDesactivado);
  });
});

describe("Atención: canal de Mercado Libre", () => {
  let pedidos: { url: string; init?: RequestInit }[];
  const crear = (respuestas: (url: string) => [number, unknown], token: string | null = "T"): Canal => {
    pedidos = [];
    return crearCanalMl({ mlUserId: "100", token: async () => token, fetch: (async (url: string, init?: RequestInit) => {
      pedidos.push({ url, init });
      const [status, cuerpo] = respuestas(url);
      return new Response(JSON.stringify(cuerpo), { status });
    }) as typeof fetch });
  };
  const q = (id: number, extra = {}) => ({ id, seller_id: 100, item_id: "MLA1", text: "Hola", status: "UNANSWERED", date_created: "2026-12-27T10:00:00.000-03:00", from: { id: 555, nickname: "COMPRADOR" }, ...extra });

  it("recorre todas las páginas y no se lleva datos del comprador", async () => {
    const c = crear(u => { const off = Number(new URL(u).searchParams.get("offset")); return [200, { questions: Array.from({ length: off === 0 ? 50 : 3 }, (_, i) => q(off + i + 1)) }]; });
    const lista = await c.listarSinResponder();
    assert.equal(lista.length, 53);
    assert.equal(lista[0].creadaEn, "2026-12-27T13:00:00.000Z");
    assert.ok(!JSON.stringify(lista).match(/555|COMPRADOR/));
  });

  it("el historial avanza por páginas llenas, sin creerle al total, y sin datos del comprador", async () => {
    const vistas: string[] = [];
    const c = crear(u => {
      vistas.push(u);
      const off = Number(new URL(u).searchParams.get("offset"));
      return [200, { total: 7, questions: Array.from({ length: off === 0 ? 50 : 34 }, (_, i) => q(off + i + 1, { status: "ANSWERED", answer: { text: "Sí", date_created: "2026-12-27T11:00:00Z" } })) }];
    });
    const [p0, p1] = [await c.listarHistorial(0), await c.listarHistorial(1)];
    assert.deepEqual([p0.preguntas.length, p0.hayMas, p1.preguntas.length, p1.hayMas], [50, true, 34, false]);
    assert.ok(vistas.every(u => u.includes("sort_types=DESC") && !u.includes("status=")));
    assert.ok(!JSON.stringify([p0, p1]).match(/555|COMPRADOR/));
  });

  it("traduce estados, ignora preguntas de otro vendedor y trata el 404 como inexistente", async () => {
    assert.equal((await crear(() => [200, q(1, { status: "ANSWERED", answer: { text: "Sí", date_created: "2026-12-27T11:00:00Z" } })]).leerPregunta("1"))?.respuesta?.texto, "Sí");
    assert.equal((await crear(() => [200, q(1, { status: "ALGO_NUEVO" })]).leerPregunta("1"))?.estado, "moderada");
    assert.equal(await crear(() => [200, q(1, { seller_id: 999 })]).leerPregunta("1"), null);
    assert.equal(await crear(() => [404, {}]).leerPregunta("1"), null);
  });

  it("distingue lo que seguro no se publicó de lo que queda en duda", async () => {
    const con = (s: number, token?: null) => crear(() => [s, { message: "x" }], token === null ? null : "T").responder("1", "Sí");
    await assert.rejects(con(403), SinPermiso);
    await assert.rejects(con(400), SinPublicar);
    await assert.rejects(con(200, null), SinPublicar);
    await assert.rejects(con(502), (e: Error) => !(e instanceof SinPublicar));
    await con(200);
    assert.deepEqual(JSON.parse(pedidos[0].init!.body as string), { question_id: 1, text: "Sí" });
  });

  it("sin permiso para leer preguntas, lo dice", async () => {
    await assert.rejects(crear(() => [403, {}]).listarSinResponder(), SinPermiso);
  });

  it("arma la ficha con SKU, variantes y foto segura", async () => {
    const c = crear(u => u.endsWith("/description") ? [404, {}] : [200, {
      id: "MLA1", title: "Lámpara", status: "active", available_quantity: 4, thumbnail: "http://x/y.jpg",
      attributes: [{ id: "BRAND", name: "Marca", value_name: "Nuveo" }, { id: "SELLER_SKU", name: "SKU", value_name: "lamp-1" }, { id: "X", name: "Vacío", value_name: null }],
      variations: [{ available_quantity: 4, attribute_combinations: [{ name: "Color", value_name: "Negro" }], attributes: [{ id: "SELLER_SKU", value_name: "lamp-n" }] }],
    }]);
    assert.deepEqual(await c.leerPublicacion("MLA1"), {
      id: "MLA1", titulo: "Lámpara", descripcion: "", imagenUrl: "https://x/y.jpg", permalink: "", activa: true, disponible: 4, sku: "LAMP-1",
      atributos: [{ nombre: "Marca", valor: "Nuveo" }], variantes: [{ nombre: "Negro", disponible: 4, sku: "LAMP-N" }],
    });
  });
});
