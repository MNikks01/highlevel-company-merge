import type { Db } from '../db/index.js';
import type { Logger } from '../obs/logger.js';

export type Publisher = (event: { id: number; topic: string; key: string; payload: unknown }) => Promise<void>;

/**
 * Relays committed outbox rows to a publisher (a log line by default; a webhook or Kafka producer
 * in production). Delivery is at-least-once: consumers dedupe on the event id.
 */
export async function relayOutbox(db: Db, publish: Publisher, batch = 100): Promise<number> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ id: number; topic: string; key: string; payload: unknown }>(
      'SELECT id, topic, key, payload FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED', [batch],
    );
    for (const r of rows) await publish({ ...r, id: Number(r.id) });
    if (rows.length) await q.query('UPDATE outbox SET published_at=now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    return rows.length;
  });
}

export function logPublisher(log: Logger): Publisher {
  return async (e) => { log.info({ event_id: e.id, topic: e.topic, key: e.key, payload: e.payload }, 'event published'); };
}

export function startOutboxRelay(db: Db, publish: Publisher, log: Logger, everyMs = 1_000): () => void {
  const t = setInterval(() => { relayOutbox(db, publish).catch((err) => log.error({ err }, 'outbox relay failed')); }, everyMs);
  return () => clearInterval(t);
}
