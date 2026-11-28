import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';

/** Small deterministic PRNG (mulberry32) so seeds and evals are reproducible. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  };
}
type Rng = ReturnType<typeof rng>;

const ADJ = ['Bright', 'Summit', 'Blue Ridge', 'Evergreen', 'Apex', 'Golden', 'Pioneer', 'Harbor', 'Maple', 'Silver', 'Northern', 'Urban', 'Prime', 'Coastal', 'Liberty', 'Redwood', 'Lakeside', 'Ironwood', 'Sunrise', 'Granite', 'Cedar', 'Horizon', 'Riverbend', 'Oakmont', 'Crescent'];
const TRADE = ['Dental', 'Plumbing', 'Roofing', 'Fitness', 'Realty', 'Law Group', 'Auto Repair', 'Landscaping', 'Bakery', 'Chiropractic', 'Insurance', 'Marketing', 'HVAC', 'Salon', 'Veterinary', 'Cleaning', 'Construction', 'Med Spa', 'Accounting', 'Photography'];
const TAIL = ['', '', 'Care', 'Studio', 'Partners', 'Solutions', 'Services', 'Pros'];
const SUFFIX = ['', '', '', 'Inc', 'LLC', 'Co'];
const CITY: [string, string, string][] = [['Austin', 'TX', '73301'], ['Denver', 'CO', '80202'], ['Tampa', 'FL', '33602'], ['Phoenix', 'AZ', '85004'], ['Columbus', 'OH', '43215'], ['Raleigh', 'NC', '27601'], ['Boise', 'ID', '83702'], ['Omaha', 'NE', '68102']];
const STREET = ['Main Street', 'Oak Avenue', 'Pine Road', 'Market Street', 'Lake Avenue', 'Hill Road'];
const TLD = ['.com', '.com', '.com', '.co', '.io', '.net'];

interface Seeded {
  id: string; name: string; phone: string | null; email: string | null; website: string | null;
  address: string | null; city: string; state: string; postalCode: string; description: string | null; createdAt: Date; updatedAt: Date;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const fmtPhone = (r: Rng, d: string) => r.pick([`(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`, `+1 ${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`, `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`, d]);

function variantName(r: Rng, name: string): string {
  switch (r.int(6)) {
    case 0: return name.toUpperCase();
    case 1: return /\b(Inc|LLC|Co)$/.test(name) ? name.replace(/,?\s*(Inc|LLC|Co)$/, '') : `${name}, Inc.`;
    case 2: return name.includes(' and ') ? name.replace(' and ', ' & ') : `The ${name}`;
    case 3: { // one adjacent-character swap, never in the first word's first letter
      const i = 2 + r.int(Math.max(1, name.length - 3));
      return name.slice(0, i) + (name[i + 1] ?? '') + (name[i] ?? '') + name.slice(i + 2);
    }
    case 4: return name.toLowerCase();
    default: return name.replace(/\s+/g, ' ').replace(/ (\w+)$/, '  $1');
  }
}

function makeDuplicate(r: Rng, base: Seeded, id: string, domain: string, digits: string): Seeded {
  const d: Seeded = { ...base, id };
  const created = base.createdAt.getTime() + r.int(300) * 86_400_000;
  d.createdAt = new Date(created);
  d.updatedAt = new Date(created + r.int(60) * 86_400_000);
  // Two or three independent edits, like a second import or a sales rep re-typing the company.
  // Hard positive: re-typed from a business card, so only the name (and maybe the address) survives.
  if (r.chance(0.1)) {
    Object.assign(d, { name: variantName(r, d.name), website: null, email: null, phone: null, description: 'Added from business card' });
    if (r.chance(0.5)) d.address = null;
    return d;
  }
  const edits = 2 + r.int(2);
  for (let e = 0; e < edits; e++) {
    switch (r.int(6)) {
      case 0: d.name = variantName(r, d.name); break;
      case 1: d.website = r.pick([`https://www.${domain}/`, `http://${domain}`, `${domain}/`, null]); break;
      case 2: d.phone = r.chance(0.8) ? fmtPhone(r, digits) : null; break;
      case 3: d.address = d.address ? d.address.replace('Street', 'St').replace('Avenue', 'Ave').replace('Road', 'Rd') : null; break;
      case 4: d.email = r.pick([`hello@${domain}`, `office@${domain}`, null]); break;
      default: d.description = r.pick(['Imported from spreadsheet', 'Added by sales', null]);
    }
  }
  return d;
}

export interface SeedOptions { locationId: string; companies: number; duplicateRate?: number; seed?: number; withEdges?: boolean }
export interface SeedResult { companies: number; duplicates: number; truePairs: [string, string][]; contacts: number; opportunities: number; notes: number }

/** Writes a synthetic HighLevel account with known duplicates into the sandbox tables. */
export async function seedSandbox(db: Db, opts: SeedOptions): Promise<SeedResult> {
  const r = rng(opts.seed ?? 42);
  const rate = opts.duplicateRate ?? 0.1;
  const baseCount = Math.round(opts.companies / (1 + rate));
  const prefix = `biz_${createHash('sha1').update(opts.locationId).digest('hex').slice(0, 4)}_`;
  const now = Date.now();
  const all: Seeded[] = [];
  const meta: { domain: string; digits: string }[] = [];
  const usedDomains = new Set<string>();
  for (let i = 0; i < baseCount; i++) {
    const name = [r.pick(ADJ), r.pick(TRADE), r.pick(TAIL), r.pick(SUFFIX)].filter(Boolean).join(' ');
    let domain = slug(name.replace(/ (Inc|LLC|Co)$/, '')) + r.pick(TLD);
    for (let n = 2; usedDomains.has(domain); n++) domain = domain.replace(/(\d*)(\.\w+)$/, `${n}$2`);
    usedDomains.add(domain);
    const digits = String(2_000_000_000 + r.int(7_999_999_999)).slice(0, 10);
    const [city, state, postalCode] = r.pick(CITY);
    const createdAt = new Date(now - r.int(3 * 365) * 86_400_000);
    all.push({
      id: `${prefix}${String(i).padStart(6, '0')}`, name, phone: fmtPhone(r, digits), email: r.chance(0.6) ? `info@${domain}` : null,
      website: r.chance(0.85) ? `https://${domain}` : null, address: `${100 + r.int(9000)} ${r.pick(STREET)}`, city, state, postalCode,
      description: null, createdAt, updatedAt: new Date(createdAt.getTime() + r.int(200) * 86_400_000),
    });
    meta.push({ domain, digits });
    // Hard negative: another branch of the same brand. Same website, different phone and city. Not a duplicate.
    if (r.chance(0.03) && i + 1 < baseCount) {
      const b = all[all.length - 1]!;
      const [bc, bs, bp] = r.pick(CITY.filter(([c]) => c !== b.city));
      const bd = String(2_000_000_000 + r.int(7_999_999_999)).slice(0, 10);
      i++;
      all.push({ ...b, id: `${prefix}${String(i).padStart(6, '0')}`, name: `${b.name} ${bc}`, phone: fmtPhone(r, bd), city: bc, state: bs, postalCode: bp, address: `${100 + r.int(9000)} ${r.pick(STREET)}` });
      meta.push({ domain, digits: bd });
    }
  }
  const clusters = new Map<number, string[]>();
  for (let k = 0; k < opts.companies - baseCount; k++) {
    const bi = r.int(baseCount);
    const dup = makeDuplicate(r, all[bi]!, `${prefix}${String(baseCount + k).padStart(6, '0')}`, meta[bi]!.domain, meta[bi]!.digits);
    all.push(dup);
    clusters.set(bi, [...(clusters.get(bi) ?? [all[bi]!.id]), dup.id]);
  }
  const truePairs: [string, string][] = [];
  for (const ids of clusters.values()) for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    truePairs.push(ids[i]! < ids[j]! ? [ids[i]!, ids[j]!] : [ids[j]!, ids[i]!]);
  }

  for (let off = 0; off < all.length; off += 1000) {
    const chunk = all.slice(off, off + 1000);
    const col = <K extends keyof Seeded>(k: K) => chunk.map((c) => c[k]);
    await db.query(
      `INSERT INTO sandbox_companies (id, location_id, name, phone, email, website, address, city, state, postal_code, description, created_at, updated_at)
       SELECT u.id, $1, u.name, u.phone, u.email, u.website, u.address, u.city, u.state, u.postal_code, u.description, u.created_at, u.updated_at
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::timestamptz[], $13::timestamptz[])
         AS u(id, name, phone, email, website, address, city, state, postal_code, description, created_at, updated_at)
       ON CONFLICT (id) DO NOTHING`,
      [opts.locationId, col('id'), col('name'), col('phone'), col('email'), col('website'), col('address'), col('city'), col('state'), col('postalCode'), col('description'),
        col('createdAt').map((d) => d.toISOString()), col('updatedAt').map((d) => d.toISOString())],
    );
  }

  let contacts = 0; let opportunities = 0; let notes = 0;
  if (opts.withEdges ?? true) {
    const c: { id: string; name: string; ids: string }[] = [];
    const o: { id: string; name: string; biz: string }[] = [];
    const n: { id: string; body: string; biz: string }[] = [];
    for (const comp of all) {
      for (let i = r.int(4); i > 0; i--) {
        const links = [comp.id];
        // Some contacts are linked to two companies (HighLevel Labs: multi-company contacts).
        if (r.chance(0.08)) links.push(all[r.int(all.length)]!.id);
        c.push({ id: `${comp.id}_ct${i}`, name: `Contact ${i} of ${comp.name}`, ids: `{${[...new Set(links)].join(',')}}` });
      }
      for (let i = r.int(3); i > 0; i--) o.push({ id: `${comp.id}_op${i}`, name: `Deal ${i}`, biz: comp.id });
      for (let i = r.int(3); i > 0; i--) n.push({ id: `${comp.id}_nt${i}`, body: `Note ${i}`, biz: comp.id });
    }
    for (let off = 0; off < c.length; off += 2000) {
      const ch = c.slice(off, off + 2000);
      await db.query(`INSERT INTO sandbox_contacts (id, location_id, name, business_ids) SELECT u.id, $1, u.name, u.ids::text[] FROM unnest($2::text[], $3::text[], $4::text[]) AS u(id, name, ids) ON CONFLICT DO NOTHING`,
        [opts.locationId, ch.map((x) => x.id), ch.map((x) => x.name), ch.map((x) => x.ids)]);
    }
    for (let off = 0; off < o.length; off += 2000) {
      const ch = o.slice(off, off + 2000);
      await db.query(`INSERT INTO sandbox_opportunities (id, location_id, name, business_id) SELECT u.id, $1, u.name, u.biz FROM unnest($2::text[], $3::text[], $4::text[]) AS u(id, name, biz) ON CONFLICT DO NOTHING`,
        [opts.locationId, ch.map((x) => x.id), ch.map((x) => x.name), ch.map((x) => x.biz)]);
    }
    for (let off = 0; off < n.length; off += 2000) {
      const ch = n.slice(off, off + 2000);
      await db.query(`INSERT INTO sandbox_notes (id, location_id, body, business_id) SELECT u.id, $1, u.body, u.biz FROM unnest($2::text[], $3::text[], $4::text[]) AS u(id, body, biz) ON CONFLICT DO NOTHING`,
        [opts.locationId, ch.map((x) => x.id), ch.map((x) => x.body), ch.map((x) => x.biz)]);
    }
    [contacts, opportunities, notes] = [c.length, o.length, n.length];
  }
  return { companies: all.length, duplicates: all.length - baseCount, truePairs, contacts, opportunities, notes };
}
