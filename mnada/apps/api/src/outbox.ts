import type { Db, Queryable } from './db.js';

export interface OutboxMessage {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  attempts: number;
}

/** Writes a message in the caller's transaction, so it exists if and only if the state change committed. */
export async function enqueue(tx: Queryable, topic: string, payload: Record<string, unknown>, dedupeKey: string): Promise<void> {
  await tx.query('INSERT INTO outbox (topic, payload, dedupe_key) VALUES ($1,$2,$3) ON CONFLICT (dedupe_key) DO NOTHING', [topic, JSON.stringify(payload), dedupeKey]);
}

export interface ClaimOptions { limit?: number; lockSeconds?: number }

/**
 * Claims due messages with SKIP LOCKED. A claim is a time-limited lock: if the worker dies before
 * acking, the lock lapses and another worker re-claims it (at-least-once delivery; handlers must be
 * idempotent and may use `dedupeKey`).
 */
export async function claim(db: Db, { limit = 10, lockSeconds = 30 }: ClaimOptions = {}): Promise<OutboxMessage[]> {
  const res = await db.query<{ id: string; topic: string; payload: Record<string, unknown>; dedupe_key: string; attempts: number }>(
    `UPDATE outbox SET locked_until = now() + make_interval(secs => $2), attempts = attempts + 1
      WHERE id IN (SELECT id FROM outbox
                    WHERE processed_at IS NULL AND dead_at IS NULL AND available_at <= now()
                      AND (locked_until IS NULL OR locked_until < now())
                    ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING id, topic, payload, dedupe_key, attempts`,
    [limit, lockSeconds],
  );
  return res.rows.sort((a, b) => Number(a.id) - Number(b.id)).map((r) => ({ id: r.id, topic: r.topic, payload: r.payload, dedupeKey: r.dedupe_key, attempts: r.attempts }));
}

export const ack = (db: Db, id: string) =>
  db.query('UPDATE outbox SET processed_at = now(), locked_until = NULL, last_error = NULL WHERE id = $1', [id]);

export const MAX_ATTEMPTS = 8;

/** Failure: retry with exponential backoff (2^attempts seconds, capped at 15 min), then dead-letter. */
export const nack = (db: Db, msg: OutboxMessage, error: string) =>
  db.query(
    `UPDATE outbox SET locked_until = NULL, last_error = $2,
       available_at = now() + make_interval(secs => LEAST(900, power(2, $3::int))),
       dead_at = CASE WHEN $3::int >= $4::int THEN now() END
     WHERE id = $1`,
    [msg.id, error.slice(0, 500), msg.attempts, MAX_ATTEMPTS],
  );

export type Handler = (msg: OutboxMessage) => Promise<void>;

/** One polling pass. Unknown topics are failed (and eventually dead-lettered), never silently dropped. */
export async function processBatch(db: Db, handlers: Record<string, Handler>, opts?: ClaimOptions & { concurrency?: number }): Promise<{ done: number; failed: number }> {
  const concurrency = Math.max(1, opts?.concurrency ?? 1);
  let done = 0, failed = 0;
  const one = async (msg: OutboxMessage) => {
    try {
      const h = handlers[msg.topic];
      if (!h) throw new Error(`no handler for topic ${msg.topic}`);
      await h(msg);
      await ack(db, msg.id);
      done++;
    } catch (err) {
      await nack(db, msg, err instanceof Error ? err.message : String(err));
      failed++;
    }
  };
  // Concurrency 1 keeps strict order (tests, simple deployments). More runs a batch side by side: safe because every handler is
  // idempotent and re-checks state under a row lock, so two messages for the same payment cannot do the same step twice.
  const batch = await claim(db, { ...(opts?.limit ? { limit: opts.limit } : {}), ...(opts?.lockSeconds ? { lockSeconds: opts.lockSeconds } : {}), ...(concurrency > 1 && !opts?.limit ? { limit: concurrency * 2 } : {}) });
  if (concurrency === 1) for (const m of batch) await one(m);
  else for (let i = 0; i < batch.length; i += concurrency) await Promise.all(batch.slice(i, i + concurrency).map(one));
  return { done, failed };
}
