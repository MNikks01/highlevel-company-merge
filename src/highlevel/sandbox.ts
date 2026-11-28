import { randomUUID } from 'node:crypto';
import type { Queryable } from '../db/index.js';
import { highlevelRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import {
  HighLevelError, type Company, type CompanyField, type CompanyInput, type Contact, type HighLevelClient, type Note, type Opportunity,
} from './types.js';

const COLS: Record<CompanyField, string> = {
  name: 'name', phone: 'phone', email: 'email', website: 'website', address: 'address', city: 'city',
  state: 'state', postalCode: 'postal_code', country: 'country', description: 'description',
};

export interface Faults {
  /** Probability that a call fails with a retryable error (429 or 503). */
  rate?: number;
  /** Deterministic hook: return a status code to fail this call with, or undefined to pass. */
  inject?: (op: string, arg: string) => number | undefined;
  random?: () => number;
}

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));

function toCompany(r: Row): Company {
  const c: Row = { id: r.id, locationId: r.location_id, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) };
  for (const [f, col] of Object.entries(COLS)) c[f] = r[col] ?? null;
  return c as Company;
}

/**
 * A fake HighLevel account stored in Postgres. It is deliberately NOT transactional with the
 * merge journal: each call commits on its own, like a remote API, so crash/retry tests are honest.
 */
export class SandboxClient implements HighLevelClient {
  readonly calls: { op: string; arg: string }[] = [];

  constructor(private readonly db: Queryable, private readonly faults: Faults = {}) {}

  private call<T>(op: string, arg: string, fn: () => Promise<T>): Promise<T> {
    return withSpan(`highlevel.${op}`, { 'highlevel.mode': 'sandbox', 'highlevel.target': arg }, () => this.callInner(op, arg, fn));
  }

  private async callInner<T>(op: string, arg: string, fn: () => Promise<T>): Promise<T> {
    this.calls.push({ op, arg });
    const random = this.faults.random ?? Math.random;
    const status = this.faults.inject?.(op, arg)
      ?? (this.faults.rate && random() < this.faults.rate ? (random() < 0.5 ? 429 : 503) : undefined);
    if (status) {
      highlevelRequests.inc({ op, result: String(status) });
      throw new HighLevelError(`sandbox injected ${status} on ${op}`, status, op);
    }
    try {
      const out = await fn();
      highlevelRequests.inc({ op, result: 'ok' });
      return out;
    } catch (err) {
      highlevelRequests.inc({ op, result: err instanceof HighLevelError ? String(err.status) : 'error' });
      throw err;
    }
  }

  listCompanies(locationId: string, page: { limit: number; skip: number }) {
    return this.call('listCompanies', locationId, async () => {
      const { rows } = await this.db.query('SELECT * FROM sandbox_companies WHERE location_id=$1 ORDER BY id LIMIT $2 OFFSET $3', [locationId, page.limit, page.skip]);
      return rows.map(toCompany);
    });
  }

  getCompany(id: string) {
    return this.call('getCompany', id, async () => {
      const { rows } = await this.db.query('SELECT * FROM sandbox_companies WHERE id=$1', [id]);
      return rows[0] ? toCompany(rows[0]) : null;
    });
  }

  createCompany(input: CompanyInput) {
    return this.call('createCompany', input.name, async () => {
      const id = `biz_${randomUUID().slice(0, 12)}`;
      const fields = Object.keys(COLS) as CompanyField[];
      const { rows } = await this.db.query(
        `INSERT INTO sandbox_companies (id, location_id, ${fields.map((f) => COLS[f]).join(',')})
         VALUES ($1, $2, ${fields.map((_, i) => `$${i + 3}`).join(',')}) RETURNING *`,
        [id, input.locationId, ...fields.map((f) => input[f] ?? null)],
      );
      return toCompany(rows[0]!);
    });
  }

  updateCompany(id: string, patch: Partial<Record<CompanyField, string | null>>) {
    return this.call('updateCompany', id, async () => {
      const entries = Object.entries(patch).filter(([f]) => f in COLS) as [CompanyField, string | null][];
      const sets = entries.map(([f], i) => `${COLS[f]}=$${i + 2}`);
      const { rows } = await this.db.query(
        `UPDATE sandbox_companies SET ${[...sets, 'updated_at=clock_timestamp()'].join(',')} WHERE id=$1 RETURNING *`,
        [id, ...entries.map(([, v]) => v)],
      );
      if (!rows[0]) throw new HighLevelError(`company ${id} not found`, 404, 'updateCompany');
      return toCompany(rows[0]);
    });
  }

  deleteCompany(id: string) {
    return this.call('deleteCompany', id, async () => {
      await this.db.query('DELETE FROM sandbox_companies WHERE id=$1', [id]);
    });
  }

  listContactsByCompany(locationId: string, companyId: string) {
    return this.call('listContactsByCompany', companyId, async () => {
      const { rows } = await this.db.query<Row>('SELECT * FROM sandbox_contacts WHERE location_id=$1 AND $2 = ANY(business_ids) ORDER BY id', [locationId, companyId]);
      return rows.map((r): Contact => ({ id: String(r.id), locationId: String(r.location_id), name: String(r.name), businessIds: r.business_ids as string[] }));
    });
  }

  setContactCompanies(contactId: string, businessIds: string[]) {
    return this.call('setContactCompanies', contactId, async () => {
      await this.db.query('UPDATE sandbox_contacts SET business_ids=$2, updated_at=now() WHERE id=$1', [contactId, businessIds]);
    });
  }

  listOpportunitiesByCompany(locationId: string, companyId: string) {
    return this.call('listOpportunitiesByCompany', companyId, async () => {
      const { rows } = await this.db.query<Row>('SELECT * FROM sandbox_opportunities WHERE location_id=$1 AND business_id=$2 ORDER BY id', [locationId, companyId]);
      return rows.map((r): Opportunity => ({ id: String(r.id), locationId: String(r.location_id), name: String(r.name), businessId: r.business_id as string | null }));
    });
  }

  setOpportunityCompany(opportunityId: string, businessId: string | null) {
    return this.call('setOpportunityCompany', opportunityId, async () => {
      await this.db.query('UPDATE sandbox_opportunities SET business_id=$2, updated_at=now() WHERE id=$1', [opportunityId, businessId]);
    });
  }

  listNotesByCompany(locationId: string, companyId: string) {
    return this.call('listNotesByCompany', companyId, async () => {
      const { rows } = await this.db.query<Row>('SELECT * FROM sandbox_notes WHERE location_id=$1 AND business_id=$2 ORDER BY id', [locationId, companyId]);
      return rows.map((r): Note => ({ id: String(r.id), locationId: String(r.location_id), body: String(r.body), businessId: r.business_id as string | null }));
    });
  }

  setNoteCompany(noteId: string, businessId: string | null) {
    return this.call('setNoteCompany', noteId, async () => {
      await this.db.query('UPDATE sandbox_notes SET business_id=$2, updated_at=now() WHERE id=$1', [noteId, businessId]);
    });
  }
}
