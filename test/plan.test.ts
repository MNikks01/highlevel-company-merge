import { describe, expect, it } from 'vitest';
import type { Company } from '../src/highlevel/types.js';
import { buildPlan, defaultSurvivor, survivorPatch } from '../src/merge/plan.js';

const s: Company = { id: 's', locationId: 'l', name: 'Acme', phone: '1', email: null, website: 'acme.com', city: 'Austin', createdAt: '2023-01-01', updatedAt: '2024-01-01' };
const l: Company = { id: 'l', locationId: 'l', name: 'ACME Inc', phone: '1', email: 'o@acme.com', website: null, city: 'Dallas', createdAt: '2024-01-01', updatedAt: '2024-06-01' };
const pick = (plan: ReturnType<typeof buildPlan>, f: string) => plan.decisions.find((d) => d.field === f)!;

describe('merge plan', () => {
  it('keeps the only non-empty value and the newest on conflict', () => {
    const plan = buildPlan(s, l);
    expect(pick(plan, 'email')).toMatchObject({ choice: 'loser', reason: 'only_loser', value: 'o@acme.com' });
    expect(pick(plan, 'website')).toMatchObject({ choice: 'survivor', reason: 'only_survivor' });
    expect(pick(plan, 'phone')).toMatchObject({ choice: 'survivor', reason: 'equal' });
    expect(pick(plan, 'city')).toMatchObject({ choice: 'loser', reason: 'newest_non_empty', value: 'Dallas' });
    expect(pick(plan, 'state')).toMatchObject({ reason: 'both_empty' });
  });
  it('lets the user override any field but never blanks the name', () => {
    const plan = buildPlan(s, { ...l, name: '' }, { city: 'survivor', name: 'loser' });
    expect(pick(plan, 'city')).toMatchObject({ choice: 'survivor', reason: 'override', value: 'Austin' });
    expect(pick(plan, 'name')).toMatchObject({ choice: 'survivor', value: 'Acme' });
  });
  it('patches only fields that change on the survivor', () => {
    expect(survivorPatch(buildPlan(s, l))).toEqual({ name: 'ACME Inc', email: 'o@acme.com', city: 'Dallas' });
  });
  it('defaults the survivor to the older record', () => {
    expect(defaultSurvivor(l, s).map((c) => c.id)).toEqual(['s', 'l']);
  });
});
