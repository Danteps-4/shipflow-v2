// Cola de avisos de los canales (webhooks). El webhook solo guarda el aviso y contesta; el detalle
// se pide después. Así un corte o un error no pierde nada: se reintenta.
//
// La entrega es "al menos una vez": un aviso puede procesarse de nuevo, así que quien lo maneja
// tiene que leer el estado actual del recurso y poder repetirse sin efectos dobles.
import type { Queryable } from "../inventario";

export const MAX_INTENTOS = 8;
const TOMA_MS = 5 * 60_000; // si quien lo tomó no termina en este tiempo, otro lo retoma

export interface Aviso { canal: string; cuentaExternaId: string; topic: string; recurso: string }
export interface Evento extends Aviso { id: number; intentos: number }
// Ejecuta en una transacción corta (en la app, conTransaccion).
export type Transaccion = <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;

export async function migrarEventos(db: Queryable): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS atc_eventos (
    id                SERIAL PRIMARY KEY,
    canal             TEXT NOT NULL,
    cuenta_externa_id TEXT NOT NULL,
    topic             TEXT NOT NULL,
    recurso           TEXT NOT NULL,
    estado            TEXT NOT NULL DEFAULT 'pendiente'
                      CHECK (estado IN ('pendiente','procesando','hecho','reemplazado','error')),
    intentos          INTEGER NOT NULL DEFAULT 0,
    proximo_intento   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    tomado_hasta      TIMESTAMPTZ,
    error             TEXT NOT NULL DEFAULT '',
    recibido_en       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_en    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // Un solo pendiente por recurso de cada cuenta: los avisos repetidos no se acumulan. Si llega uno
  // mientras el anterior se está procesando, sí se guarda (puede traer un cambio que el otro no vio).
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS atc_eventos_pendiente ON atc_eventos (canal, cuenta_externa_id, recurso) WHERE estado = 'pendiente'`);
  await db.query(`CREATE INDEX IF NOT EXISTS atc_eventos_cola ON atc_eventos (estado, proximo_intento)`);
}

// Devuelve false si ya había un aviso pendiente igual.
export async function encolar(db: Queryable, a: Aviso, ahora = new Date()): Promise<boolean> {
  const { rows } = await db.query(
    `INSERT INTO atc_eventos (canal, cuenta_externa_id, topic, recurso, proximo_intento)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (canal, cuenta_externa_id, recurso) WHERE estado = 'pendiente' DO NOTHING
     RETURNING id`,
    [a.canal, a.cuentaExternaId, a.topic, a.recurso, ahora.toISOString()],
  );
  return rows.length > 0;
}

// Toma el próximo aviso listo, o null. De a uno: el plazo de la toma corre desde que se empieza.
export async function tomar(db: Queryable, ahora = new Date()): Promise<Evento | null> {
  // Uno que siempre voltea al proceso nunca llega a fallar(): se corta acá.
  await db.query(
    `UPDATE atc_eventos SET estado = 'error', error = 'Se agotaron los intentos sin terminar', actualizado_en = $1
     WHERE estado = 'procesando' AND tomado_hasta < $1 AND intentos >= $2`,
    [ahora.toISOString(), MAX_INTENTOS],
  );
  const { rows } = await db.query(
    `WITH elegido AS MATERIALIZED (
       SELECT id FROM atc_eventos e
       WHERE (estado = 'procesando' AND tomado_hasta < $1)
          OR (estado = 'pendiente' AND proximo_intento <= $1
              -- nunca dos a la vez sobre el mismo recurso: el más lento podría pisar al más nuevo
              AND NOT EXISTS (SELECT 1 FROM atc_eventos o WHERE o.estado = 'procesando'
                AND o.canal = e.canal AND o.cuenta_externa_id = e.cuenta_externa_id AND o.recurso = e.recurso))
       ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE atc_eventos t SET estado = 'procesando', intentos = t.intentos + 1, tomado_hasta = $2, actualizado_en = $1
     FROM elegido WHERE t.id = elegido.id
     RETURNING t.id, t.canal, t.cuenta_externa_id, t.topic, t.recurso, t.intentos`,
    [ahora.toISOString(), new Date(ahora.getTime() + TOMA_MS).toISOString()],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: Number(r.id), intentos: Number(r.intentos), canal: String(r.canal),
    cuentaExternaId: String(r.cuenta_externa_id), topic: String(r.topic), recurso: String(r.recurso),
  };
}

// `intentos` identifica la toma: un proceso que se demoró de más no pisa al que lo retomó.
export async function completar(db: Queryable, e: Evento, ahora = new Date()): Promise<void> {
  await db.query(
    `UPDATE atc_eventos SET estado = 'hecho', error = '', actualizado_en = $3 WHERE id = $1 AND intentos = $2 AND estado = 'procesando'`,
    [e.id, e.intentos, ahora.toISOString()],
  );
}

export async function fallar(db: Queryable, e: Evento, error: string, ahora = new Date()): Promise<void> {
  const espera = Math.min(60_000 * 2 ** (e.intentos - 1), 60 * 60_000);
  await db.query(
    `UPDATE atc_eventos t SET
       estado = CASE
         WHEN EXISTS (SELECT 1 FROM atc_eventos o WHERE o.canal = t.canal AND o.cuenta_externa_id = t.cuenta_externa_id
                        AND o.recurso = t.recurso AND o.estado = 'pendiente') THEN 'reemplazado'
         WHEN t.intentos >= $5 THEN 'error'
         ELSE 'pendiente' END,
       error = $3, proximo_intento = $4, actualizado_en = $6
     WHERE t.id = $1 AND t.intentos = $2 AND t.estado = 'procesando'`,
    [e.id, e.intentos, error.slice(0, 500), new Date(ahora.getTime() + espera).toISOString(), MAX_INTENTOS, ahora.toISOString()],
  );
}

// Recibe un ejecutor de transacciones y no una transacción abierta: cada paso se guarda por separado,
// sin tener la base tomada mientras `manejar` consulta al canal o a la IA.
export async function procesarPendientes(
  tx: Transaccion,
  manejar: (e: Evento) => Promise<void>,
  { limite = 20, reloj = () => new Date() } = {},
): Promise<{ hechos: number; fallidos: number }> {
  const res = { hechos: 0, fallidos: 0 };
  for (let i = 0; i < limite; i++) {
    const e = await tx(db => tomar(db, reloj()));
    if (!e) break;
    try {
      await manejar(e);
    } catch (err) {
      res.fallidos++;
      const motivo = err instanceof Error ? err.message : String(err);
      try {
        await tx(db => fallar(db, e, motivo, reloj()));
      } catch (e2) {
        // Entró un aviso igual justo en el medio: al repetir, este queda reemplazado por aquel.
        if ((e2 as { code?: string }).code !== "23505") throw e2;
        await tx(db => fallar(db, e, motivo, reloj()));
      }
      continue;
    }
    await tx(db => completar(db, e, reloj()));
    res.hechos++;
  }
  return res;
}
