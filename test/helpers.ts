import { pino } from 'pino';
import { createDb, type Db } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient, type Faults } from '../src/highlevel/sandbox.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';

export const log = pino({ level: 'silent' });
export const LOC = 'loc_test';

export async function setup(faults: Faults = {}) {
  const db = createDb('memory://');
  await migrate(db);
  const hl = new SandboxClient(db, faults);
  const queue = new JobQueue(db, { leaseSeconds: 30, maxAttempts: 3, backoffBaseMs: 1, backoffCapMs: 1 });
  const worker = new Worker(queue, buildHandlers({ db, hl, log, matchThreshold: 0.6 }), log, { concurrency: 1, leaseSeconds: 30 });
  /** Run queued jobs until none are ready (retries are made due immediately). */
  const drain = async (max = 50) => {
    for (let i = 0; i < max; i++) {
      await db.query("UPDATE jobs SET run_at=now() WHERE status='queued'");
      if (!(await worker.tick())) return;
    }
    throw new Error('queue did not drain');
  };
  return { db, hl, queue, worker, drain };
}

export async function insertCompany(db: Db, c: { id: string; name: string; createdAt?: string; updatedAt?: string } & Record<string, string | null | undefined>) {
  await db.query(
    `INSERT INTO sandbox_companies (id, location_id, name, phone, email, website, address, city, postal_code, description, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [c.id, LOC, c.name, c.phone ?? null, c.email ?? null, c.website ?? null, c.address ?? null, c.city ?? null, c.postalCode ?? null, c.description ?? null,
      c.createdAt ?? '2024-01-01T00:00:00Z', c.updatedAt ?? '2024-06-01T00:00:00Z'],
  );
}

/** Two duplicate companies with contacts (one shared), a deal and a note on the loser. */
export async function seedPair(db: Db) {
  await insertCompany(db, { id: 'biz_old', name: 'Acme Plumbing', phone: '555-010-2000', website: 'https://acme.com', city: 'Austin', email: null, createdAt: '2023-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' });
  await insertCompany(db, { id: 'biz_new', name: 'ACME Plumbing, Inc.', phone: '(555) 010-2000', website: null, city: 'Round Rock', email: 'office@acme.com', createdAt: '2024-03-01T00:00:00Z', updatedAt: '2024-09-01T00:00:00Z' });
  await insertCompany(db, { id: 'biz_other', name: 'Unrelated Co' });
  const contacts: [string, string[]][] = [['ct_1', ['biz_new']], ['ct_2', ['biz_new', 'biz_old']], ['ct_3', ['biz_new', 'biz_other']], ['ct_4', ['biz_old']]];
  for (const [id, ids] of contacts) await db.query('INSERT INTO sandbox_contacts (id, location_id, name, business_ids) VALUES ($1,$2,$3,$4)', [id, LOC, id, ids]);
  await db.query("INSERT INTO sandbox_opportunities (id, location_id, name, business_id) VALUES ('op_1',$1,'Deal','biz_new')", [LOC]);
  await db.query("INSERT INTO sandbox_notes (id, location_id, body, business_id) VALUES ('nt_1',$1,'Note','biz_new')", [LOC]);
}

export async function contactLinks(db: Db) {
  const { rows } = await db.query<{ id: string; business_ids: string[] }>('SELECT id, business_ids FROM sandbox_contacts ORDER BY id');
  return Object.fromEntries(rows.map((r) => [r.id, [...r.business_ids].sort()]));
}

export async function company(db: Db, id: string) {
  return (await db.query<Record<string, unknown>>('SELECT * FROM sandbox_companies WHERE id=$1', [id])).rows[0] ?? null;
}
