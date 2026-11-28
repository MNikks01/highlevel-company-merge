const LEGAL_SUFFIXES = new Set([
  'inc', 'incorporated', 'llc', 'llp', 'ltd', 'limited', 'co', 'corp', 'corporation', 'company',
  'pvt', 'private', 'plc', 'gmbh', 'pty', 'sa', 'srl', 'bv', 'ag',
]);
const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'aol.com', 'proton.me', 'protonmail.com']);

/** "ACME, Inc." -> "acme"; "Smith & Sons Pvt Ltd" -> "smith and sons". */
export function normalizeName(name: string): string {
  const tokens = name
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  // Drop trailing legal suffixes only, so "The Company Store" keeps "company".
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1]!)) tokens.pop();
  return tokens.join(' ');
}

/** Registrable-ish domain from a website or a business email. Free-mail domains are ignored. */
export function normalizeDomain(website?: string | null, email?: string | null): string | null {
  const fromSite = website?.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
  if (fromSite && fromSite.includes('.')) return fromSite;
  const fromMail = email?.trim().toLowerCase().split('@')[1];
  if (fromMail && fromMail.includes('.') && !FREE_MAIL.has(fromMail)) return fromMail;
  return null;
}

/** Last 10 digits, so "+1 (555) 010-2000" and "555.010.2000" match. Shorter numbers are ignored. */
export function normalizePhone(phone?: string | null): string | null {
  const digits = phone?.replace(/\D/g, '') ?? '';
  return digits.length >= 7 ? digits.slice(-10) : null;
}

export function addressKey(address?: string | null, postalCode?: string | null): string | null {
  if (!address || !postalCode) return null;
  const a = address.toLowerCase().replace(/\bstreet\b/g, 'st').replace(/\broad\b/g, 'rd').replace(/\bavenue\b/g, 'ave').replace(/[^a-z0-9]/g, '');
  return `${a}|${postalCode.replace(/\s/g, '').toLowerCase()}`;
}

function trigrams(s: string): Set<string> {
  const padded = `  ${s} `;
  const out = new Set<string>();
  for (let i = 0; i < padded.length - 2; i++) out.add(padded.slice(i, i + 3));
  return out;
}

/** Jaccard similarity of character trigrams, same idea as Postgres pg_trgm similarity(). */
export function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = trigrams(a);
  const tb = trigrams(b);
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / (ta.size + tb.size - shared);
}
