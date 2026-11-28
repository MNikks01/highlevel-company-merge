import { COMPANY_FIELDS, type Company, type CompanyField } from '../highlevel/types.js';

export type Choice = 'survivor' | 'loser';
export type Reason = 'override' | 'both_empty' | 'only_survivor' | 'only_loser' | 'equal' | 'newest_non_empty';

export interface FieldDecision {
  field: CompanyField;
  survivorValue: string | null;
  loserValue: string | null;
  choice: Choice;
  value: string | null;
  reason: Reason;
}

export interface MergePlan {
  survivorId: string;
  loserId: string;
  /** updatedAt of both records when the preview was built; the merge refuses to run if either changed. */
  survivorUpdatedAt: string;
  loserUpdatedAt: string;
  decisions: FieldDecision[];
}

export type Overrides = Partial<Record<CompanyField, Choice>>;

const isEmpty = (v: unknown): boolean => v === null || v === undefined || String(v).trim() === '';
const same = (a: unknown, b: unknown) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** Keep the older record by default: it usually has more history attached. */
export function defaultSurvivor(a: Company, b: Company): [Company, Company] {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? [a, b] : [b, a];
  return a.id < b.id ? [a, b] : [b, a];
}

/**
 * Per-field conflict resolution. Default rule: if only one side has a value, keep it; if both do and
 * they differ, take the value from the more recently updated record. HighLevel exposes record-level
 * updatedAt, not per-field timestamps, so "newest" is per record. Any field can be overridden.
 */
export function buildPlan(survivor: Company, loser: Company, overrides: Overrides = {}): MergePlan {
  const loserIsNewer = loser.updatedAt > survivor.updatedAt;
  const decisions = COMPANY_FIELDS.map((field): FieldDecision => {
    const s = (survivor[field] ?? null) as string | null;
    const l = (loser[field] ?? null) as string | null;
    let choice: Choice;
    let reason: Reason;
    const override = overrides[field];
    if (override) [choice, reason] = [override, 'override'];
    else if (isEmpty(s) && isEmpty(l)) [choice, reason] = ['survivor', 'both_empty'];
    else if (isEmpty(l)) [choice, reason] = ['survivor', 'only_survivor'];
    else if (isEmpty(s)) [choice, reason] = ['loser', 'only_loser'];
    else if (same(s, l)) [choice, reason] = ['survivor', 'equal'];
    else [choice, reason] = [loserIsNewer ? 'loser' : 'survivor', 'newest_non_empty'];
    // A company must keep a name, whatever the override says.
    if (field === 'name' && choice === 'loser' && isEmpty(l)) [choice, reason] = ['survivor', 'only_survivor'];
    return { field, survivorValue: s, loserValue: l, choice, value: choice === 'survivor' ? s : l, reason };
  });
  return { survivorId: survivor.id, loserId: loser.id, survivorUpdatedAt: survivor.updatedAt, loserUpdatedAt: loser.updatedAt, decisions };
}

/** The update to send to the survivor: only fields whose final value differs from what it has. */
export function survivorPatch(plan: MergePlan): Partial<Record<CompanyField, string | null>> {
  const patch: Partial<Record<CompanyField, string | null>> = {};
  for (const d of plan.decisions) if (d.choice === 'loser' && d.value !== d.survivorValue) patch[d.field] = d.value;
  return patch;
}
