import { trigramSimilarity } from './normalize.js';

/** The normalized view of a company that matching works on (one row of company_index). */
export interface IndexedCompany {
  companyId: string;
  normName: string;
  domain: string | null;
  phone: string | null;
  addressKey: string | null;
}

export interface MatchReason { signal: 'domain' | 'phone' | 'address' | 'name' | 'phone_differs' | 'address_differs'; weight: number; detail?: string }
export interface Match { a: string; b: string; score: number; reasons: MatchReason[] }

export const WEIGHTS = { domain: 0.45, phone: 0.25, address: 0.15, name: 0.45, phoneDiffers: -0.15, addressDiffers: -0.1 } as const;

/**
 * Additive evidence score in [0, 1]. Agreement adds weight (name adds weight x similarity).
 * Disagreement on a field both records have subtracts weight: two branches of one brand share a
 * website but not a phone or address, and should not be merged.
 */
export function scorePair(x: IndexedCompany, y: IndexedCompany): Match {
  const reasons: MatchReason[] = [];
  if (x.domain && x.domain === y.domain) reasons.push({ signal: 'domain', weight: WEIGHTS.domain, detail: x.domain });
  if (x.phone && x.phone === y.phone) reasons.push({ signal: 'phone', weight: WEIGHTS.phone });
  if (x.addressKey && x.addressKey === y.addressKey) reasons.push({ signal: 'address', weight: WEIGHTS.address });
  if (x.phone && y.phone && x.phone !== y.phone) reasons.push({ signal: 'phone_differs', weight: WEIGHTS.phoneDiffers });
  if (x.addressKey && y.addressKey && x.addressKey !== y.addressKey) reasons.push({ signal: 'address_differs', weight: WEIGHTS.addressDiffers });
  const sim = trigramSimilarity(x.normName, y.normName);
  if (sim > 0.3) reasons.push({ signal: 'name', weight: +(WEIGHTS.name * sim).toFixed(3), detail: `similarity ${sim.toFixed(2)}` });
  const score = Math.max(0, Math.min(1, reasons.reduce((s, r) => s + r.weight, 0)));
  const [a, b] = x.companyId < y.companyId ? [x.companyId, y.companyId] : [y.companyId, x.companyId];
  return { a, b, score: +score.toFixed(3), reasons };
}

/** Keys that put likely duplicates in the same bucket, so we never compare all n^2 pairs. */
export function blockingKeys(c: IndexedCompany): string[] {
  const keys: string[] = [];
  if (c.domain) keys.push(`d:${c.domain}`);
  if (c.phone) keys.push(`p:${c.phone}`);
  const compact = c.normName.replace(/ /g, '');
  if (compact.length >= 3) keys.push(`n:${compact.slice(0, 4)}`);
  const first = c.normName.split(' ')[0];
  if (first && first.length >= 3) keys.push(`t:${first}`);
  // Last token catches typos at the start of the name ("Acme Plumbing" / "Acne Plumbing").
  const last = c.normName.split(' ').at(-1);
  if (last && last !== first && last.length >= 4) keys.push(`l:${last}`);
  return keys;
}

export interface DetectResult { matches: Match[]; pairsCompared: number; skippedBlocks: number }

/** Blocking + pairwise scoring. Oversized blocks (generic tokens like "services") are skipped. */
export function detectDuplicates(rows: IndexedCompany[], threshold: number, maxBlock = 200): DetectResult {
  const blocks = new Map<string, IndexedCompany[]>();
  for (const r of rows) for (const k of blockingKeys(r)) (blocks.get(k) ?? blocks.set(k, []).get(k)!).push(r);
  const seen = new Set<string>();
  const matches: Match[] = [];
  let skippedBlocks = 0;
  for (const block of blocks.values()) {
    if (block.length < 2) continue;
    if (block.length > maxBlock) { skippedBlocks++; continue; }
    for (let i = 0; i < block.length; i++) {
      for (let j = i + 1; j < block.length; j++) {
        const x = block[i]!;
        const y = block[j]!;
        const key = x.companyId < y.companyId ? `${x.companyId}|${y.companyId}` : `${y.companyId}|${x.companyId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const m = scorePair(x, y);
        if (m.score >= threshold) matches.push(m);
      }
    }
  }
  matches.sort((p, q) => q.score - p.score);
  return { matches, pairsCompared: seen.size, skippedBlocks };
}
