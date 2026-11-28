import { describe, expect, it } from 'vitest';
import { addressKey, normalizeDomain, normalizeName, normalizePhone, trigramSimilarity } from '../src/dedupe/normalize.js';
import { detectDuplicates, scorePair } from '../src/dedupe/score.js';

describe('normalize', () => {
  it('strips case, punctuation, accents and trailing legal suffixes', () => {
    expect(normalizeName('ACME, Inc.')).toBe('acme');
    expect(normalizeName('Café Olé Pvt Ltd')).toBe('cafe ole');
    expect(normalizeName('Smith & Sons LLC')).toBe('smith and sons');
    expect(normalizeName('The Company Store')).toBe('the company store');
    expect(normalizeName('Inc')).toBe('inc');
  });
  it('extracts a domain from a website, or from a non-free email', () => {
    expect(normalizeDomain('https://www.Acme.com/about?x=1')).toBe('acme.com');
    expect(normalizeDomain('acme.com/')).toBe('acme.com');
    expect(normalizeDomain(null, 'Office@acme.com')).toBe('acme.com');
    expect(normalizeDomain(null, 'someone@gmail.com')).toBeNull();
    expect(normalizeDomain('not a site', null)).toBeNull();
  });
  it('compares phones on their last 10 digits', () => {
    expect(normalizePhone('+1 (555) 010-2000')).toBe(normalizePhone('555.010.2000'));
    expect(normalizePhone('12345')).toBeNull();
  });
  it('normalizes common address abbreviations', () => {
    expect(addressKey('12 Main Street', '73301')).toBe(addressKey('12 main st', '73301'));
    expect(addressKey('12 Main Street', null)).toBeNull();
  });
  it('scores trigram similarity like pg_trgm', () => {
    expect(trigramSimilarity('acme plumbing', 'acme plumbing')).toBe(1);
    expect(trigramSimilarity('acme plumbing', 'acem plumbing')).toBeGreaterThan(0.5);
    expect(trigramSimilarity('acme plumbing', 'zenith dental')).toBeLessThan(0.1);
  });
});

describe('scoring', () => {
  const base = { companyId: 'a', normName: 'acme plumbing', domain: 'acme.com', phone: '5550102000', addressKey: null };
  it('adds evidence from each matching signal and orders the pair', () => {
    const m = scorePair({ ...base, companyId: 'z' }, { ...base, companyId: 'b', normName: 'acme plumbing services' });
    expect([m.a, m.b]).toEqual(['b', 'z']);
    expect(m.reasons.map((r) => r.signal).sort()).toEqual(['domain', 'name', 'phone']);
    expect(m.score).toBeGreaterThan(0.9);
  });
  it('does not flag a name-only match', () => {
    const m = scorePair(base, { companyId: 'b', normName: 'acme plumbing', domain: 'other.com', phone: null, addressKey: null });
    expect(m.score).toBeLessThan(0.6);
  });
  it('finds pairs through blocking and skips oversized blocks', () => {
    const rows = [base, { ...base, companyId: 'b', normName: 'acme plumbin' }, { companyId: 'c', normName: 'zenith dental', domain: 'z.com', phone: null, addressKey: null }];
    const r = detectDuplicates(rows, 0.6);
    expect(r.matches.map((m) => `${m.a}|${m.b}`)).toEqual(['a|b']);
    const many = Array.from({ length: 5 }, (_, i) => ({ ...base, companyId: `x${i}` }));
    expect(detectDuplicates(many, 0.6, 3).skippedBlocks).toBeGreaterThan(0);
  });
});

describe('disagreement evidence', () => {
  it('does not flag two branches of one brand that share a website', () => {
    const a = { companyId: 'a', normName: 'bright dental austin', domain: 'brightdental.com', phone: '5550000001', addressKey: '12mainst|73301' };
    const b = { companyId: 'b', normName: 'bright dental denver', domain: 'brightdental.com', phone: '5550000002', addressKey: '9oakave|80202' };
    const m = scorePair(a, b);
    expect(m.reasons.map((r) => r.signal)).toContain('phone_differs');
    expect(m.score).toBeLessThan(0.6);
  });
});
