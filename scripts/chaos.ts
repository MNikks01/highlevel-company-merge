/**
 * Runs many merges and undos through two workers while the sandbox fails a share of API calls,
 * then checks the data invariants a merge must never break.
 * Usage: npm run chaos -- [companies=3000] [merges=150] [faultRate=0.2]
 */
import { pino } from 'pino';
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { scanLocation } from '../src/dedupe/scan.js';
import { SandboxClient } from '../src/highlevel/sandbox.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import { requestMerge, requestUndo } from '../src/merge/service.js';
import { seedSandbox } from '../src/sandbox/seed.js';

const [companies = 3000, merges = 150, faultRate = 0.2] = process.argv.slice(2).map(Number);
const log = pino({ level: 'silent' });
const db = createDb('memory://');
await migrate(db);
const loc = 'loc_chaos';
await seedSandbox(db, { locationId: loc, companies, duplicateRate: 0.1, seed: 11 });
const clean = new SandboxClient(db);
await scanLocation(db, clean, loc, 0.6);

const flaky = new SandboxClient(db, { rate: faultRate });
const queue = new JobQueue(db, { leaseSeconds: 30, maxAttempts: 10, backoffBaseMs: 5, backoffCapMs: 50 });
const workers = [1, 2].map(() => new Worker(queue, buildHandlers({ db, hl: flaky, log, matchThreshold: 0.6 }), log, { concurrency: 2, leaseSeconds: 30, pollMs: 5 }));

// Disjoint pairs so requests don't collide on the per-company lock.
const { rows: cands } = await db.query<{ company_a: string; company_b: string }>("SELECT company_a, company_b FROM duplicate_candidates WHERE status='open' ORDER BY score DESC");
const used = new Set<string>();
const ids: string[] = [];
for (const c of cands) {
  if (ids.length >= merges) break;
  if (used.has(c.company_a) || used.has(c.company_b)) continue;
  used.add(c.company_a); used.add(c.company_b);
  ids.push((await requestMerge(db, clean, queue, { locationId: loc, survivorId: c.company_a, loserId: c.company_b, actor: 'chaos' })).merge.id);
}
const t0 = performance.now();
workers.forEach((w) => w.start());
const waitIdle = async () => { for (;;) { const d = await queue.depth(); if (!d.queued && !d.running) return d; await new Promise((r) => setTimeout(r, 50)); } };
await waitIdle();
// Undo every fifth merge, also under faults.
for (const id of ids.filter((_, i) => i % 5 === 0)) await requestUndo(db, queue, id, 'chaos', 24).catch(() => undefined);
const depth = await waitIdle();
const secs = (performance.now() - t0) / 1000;
await Promise.all(workers.map((w) => w.stop()));

const one = async (sql: string) => Number(Object.values((await db.query(sql)).rows[0]!)[0]);
const report = {
  merges: ids.length,
  undos: await one("SELECT count(*) FROM merges WHERE kind='undo'"),
  completed: await one("SELECT count(*) FROM merges WHERE status='completed'"),
  failed: await one("SELECT count(*) FROM merges WHERE status='failed'"),
  jobs: depth,
  injectedFailures: flaky.calls.length - (await one('SELECT 0')) && undefined,
  retriedJobs: await one('SELECT count(*) FROM jobs WHERE attempts > 1'),
  maxAttempts: await one('SELECT max(attempts) FROM jobs'),
  seconds: +secs.toFixed(1),
};
const invariants = {
  contactsPointingAtMissingCompany: await one('SELECT count(*) FROM sandbox_contacts c, unnest(c.business_ids) b WHERE NOT EXISTS (SELECT 1 FROM sandbox_companies s WHERE s.id=b)'),
  contactsWithDuplicateLinks: await one('SELECT count(*) FROM sandbox_contacts WHERE cardinality(business_ids) <> (SELECT count(DISTINCT x) FROM unnest(business_ids) x)'),
  opportunitiesPointingAtMissingCompany: await one('SELECT count(*) FROM sandbox_opportunities o WHERE business_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sandbox_companies s WHERE s.id=o.business_id)'),
  notesPointingAtMissingCompany: await one('SELECT count(*) FROM sandbox_notes n WHERE business_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sandbox_companies s WHERE s.id=n.business_id)'),
  locksLeft: await one('SELECT count(*) FROM merge_locks'),
  stepsLeftPending: await one("SELECT count(*) FROM merge_steps s JOIN merges m ON m.id=s.merge_id WHERE m.status='completed' AND s.status='pending'"),
};
delete (report as Record<string, unknown>).injectedFailures;
console.log(JSON.stringify({ faultRate, report, invariants }, null, 2));
const broken = Object.entries(invariants).filter(([, v]) => v !== 0);
await db.close();
if (broken.length) { console.error('INVARIANTS BROKEN', broken); process.exit(1); }
