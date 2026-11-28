import type { Db } from '../db/index.js';
import type { HighLevelClient } from '../highlevel/types.js';
import { withSpan } from '../obs/tracing.js';
import { addressKey, normalizeDomain, normalizeName, normalizePhone } from './normalize.js';
import { detectDuplicates, type IndexedCompany } from './score.js';

const PAGE = 100;

/** Pulls every company for a location from HighLevel into company_index. Returns the count. */
export async function syncIndex(db: Db, hl: HighLevelClient, locationId: string): Promise<number> {
  const syncStart = (await db.query<{ now: Date }>('SELECT now() AS now')).rows[0]!.now;
  let total = 0;
  for (let skip = 0; ; skip += PAGE) {
    const page = await hl.listCompanies(locationId, { limit: PAGE, skip });
    for (const c of page) {
      await db.query(
        `INSERT INTO company_index (company_id, location_id, name, norm_name, domain, phone, address_key, updated_at, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
         ON CONFLICT (company_id) DO UPDATE SET name=EXCLUDED.name, norm_name=EXCLUDED.norm_name, domain=EXCLUDED.domain,
           phone=EXCLUDED.phone, address_key=EXCLUDED.address_key, updated_at=EXCLUDED.updated_at, synced_at=now()`,
        [c.id, locationId, c.name, normalizeName(c.name), normalizeDomain(c.website, c.email), normalizePhone(c.phone),
          addressKey(c.address, c.postalCode), c.updatedAt],
      );
    }
    total += page.length;
    if (page.length < PAGE) break;
  }
  // Companies deleted in HighLevel since the last sync drop out of the index.
  await db.query('DELETE FROM company_index WHERE location_id=$1 AND synced_at < $2', [locationId, syncStart]);
  return total;
}

export interface ScanResult { companies: number; candidates: number; pairsCompared: number; skippedBlocks: number }

/** Sync, detect, and replace the location's open candidates. Dismissed pairs stay dismissed. */
export async function scanLocation(db: Db, hl: HighLevelClient, locationId: string, threshold: number): Promise<ScanResult> {
  return withSpan('dedupe.scan', { 'location.id': locationId }, async (span) => {
    const companies = await syncIndex(db, hl, locationId);
    const { rows } = await db.query<{ company_id: string; norm_name: string; domain: string | null; phone: string | null; address_key: string | null }>(
      'SELECT company_id, norm_name, domain, phone, address_key FROM company_index WHERE location_id=$1', [locationId],
    );
    const indexed: IndexedCompany[] = rows.map((r) => ({ companyId: r.company_id, normName: r.norm_name, domain: r.domain, phone: r.phone, addressKey: r.address_key }));
    const result = detectDuplicates(indexed, threshold);
    await db.tx(async (q) => {
      await q.query("DELETE FROM duplicate_candidates WHERE location_id=$1 AND status='open'", [locationId]);
      for (const m of result.matches) {
        await q.query(
          `INSERT INTO duplicate_candidates (location_id, company_a, company_b, score, reasons) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (location_id, company_a, company_b) DO NOTHING`,
          [locationId, m.a, m.b, m.score, JSON.stringify(m.reasons)],
        );
      }
    });
    span.setAttributes({ 'dedupe.companies': companies, 'dedupe.candidates': result.matches.length });
    return { companies, candidates: result.matches.length, pairsCompared: result.pairsCompared, skippedBlocks: result.skippedBlocks };
  });
}
