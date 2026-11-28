import { describe, expect, it } from 'vitest';
import { scanLocation } from '../src/dedupe/scan.js';
import { seedSandbox } from '../src/sandbox/seed.js';
import { setup } from './helpers.js';

// Regression guard on seeded data. Synthetic numbers, not a claim about real HighLevel accounts.
describe('detection quality on seeded data', () => {
  it('keeps precision >= 0.95 and recall >= 0.8 at the default threshold', async () => {
    const { db, hl } = await setup();
    const seeded = await seedSandbox(db, { locationId: 'loc_eval', companies: 3000, duplicateRate: 0.1, seed: 3, withEdges: false });
    await scanLocation(db, hl, 'loc_eval', 0.6);
    const { rows } = await db.query<{ company_a: string; company_b: string }>('SELECT company_a, company_b FROM duplicate_candidates');
    const truth = new Set(seeded.truePairs.map(([a, b]) => `${a}|${b}`));
    const tp = rows.filter((r) => truth.has(`${r.company_a}|${r.company_b}`)).length;
    expect(tp / rows.length).toBeGreaterThanOrEqual(0.95);
    expect(tp / truth.size).toBeGreaterThanOrEqual(0.8);
  });
});
