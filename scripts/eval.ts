/**
 * Measures duplicate detection against seeded ground truth.
 * Usage: npm run eval -- [companies=10000] [duplicateRate=0.1] [seed=42]
 */
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { syncIndex } from '../src/dedupe/scan.js';
import { detectDuplicates } from '../src/dedupe/score.js';
import { SandboxClient } from '../src/highlevel/sandbox.js';
import { seedSandbox } from '../src/sandbox/seed.js';

const [companies = 10_000, duplicateRate = 0.1, seed = 42] = process.argv.slice(2).map(Number);
const db = createDb('memory://');
await migrate(db);
const locationId = 'loc_eval';
const seeded = await seedSandbox(db, { locationId, companies, duplicateRate, seed, withEdges: false });
await syncIndex(db, new SandboxClient(db), locationId);
const { rows } = await db.query<{ company_id: string; norm_name: string; domain: string | null; phone: string | null; address_key: string | null }>(
  'SELECT company_id, norm_name, domain, phone, address_key FROM company_index');
const indexed = rows.map((r) => ({ companyId: r.company_id, normName: r.norm_name, domain: r.domain, phone: r.phone, addressKey: r.address_key }));
const truth = new Set(seeded.truePairs.map(([a, b]) => `${a}|${b}`));

console.log(`companies=${seeded.companies} injected_duplicates=${seeded.duplicates} true_pairs=${truth.size} seed=${seed}`);
console.log('threshold  predicted  tp     precision  recall  pairs_compared  ms');
for (const t of [0.5, 0.55, 0.6, 0.65, 0.7, 0.8]) {
  const start = performance.now();
  const r = detectDuplicates(indexed, t);
  const ms = performance.now() - start;
  const tp = r.matches.filter((m) => truth.has(`${m.a}|${m.b}`)).length;
  const precision = r.matches.length ? tp / r.matches.length : 1;
  const recall = tp / truth.size;
  console.log(`${t.toFixed(2).padEnd(10)} ${String(r.matches.length).padEnd(10)} ${String(tp).padEnd(6)} ${precision.toFixed(3).padEnd(10)} ${recall.toFixed(3).padEnd(7)} ${String(r.pairsCompared).padEnd(15)} ${ms.toFixed(0)}`);
}
await db.close();
