/** Company fields, named as in the HighLevel Businesses API (GET /businesses). */
export const COMPANY_FIELDS = [
  'name', 'phone', 'email', 'website', 'address', 'city', 'state', 'postalCode', 'country', 'description',
] as const;
export type CompanyField = (typeof COMPANY_FIELDS)[number];

export type Company = {
  id: string;
  locationId: string;
  createdAt: string;
  updatedAt: string;
  name: string;
} & Partial<Record<Exclude<CompanyField, 'name'>, string | null>>;

export type CompanyInput = Omit<Company, 'id' | 'createdAt' | 'updatedAt'>;

export interface Contact { id: string; locationId: string; name: string; businessIds: string[] }
export interface Opportunity { id: string; locationId: string; name: string; businessId: string | null }
export interface Note { id: string; locationId: string; body: string; businessId: string | null }

/** Error from the HighLevel API (or sandbox). `retryable` drives the job retry policy. */
export class HighLevelError extends Error {
  constructor(message: string, readonly status: number, readonly op: string) {
    super(message);
    this.name = 'HighLevelError';
  }
  get retryable(): boolean {
    // 501 = not implemented (e.g. unverified live endpoint): retrying cannot help.
    return this.status === 429 || this.status === 0 || (this.status >= 500 && this.status !== 501);
  }
  get notFound(): boolean {
    return this.status === 404;
  }
}

/**
 * The slice of HighLevel the merge service needs. The sandbox implements all of it.
 * The live client implements the Businesses endpoints confirmed in the public docs;
 * association writes are marked unverified (see src/highlevel/http.ts).
 */
export interface HighLevelClient {
  listCompanies(locationId: string, page: { limit: number; skip: number }): Promise<Company[]>;
  getCompany(id: string): Promise<Company | null>;
  createCompany(input: CompanyInput): Promise<Company>;
  updateCompany(id: string, patch: Partial<Record<CompanyField, string | null>>): Promise<Company>;
  /** Idempotent from the caller's view: a missing company counts as already deleted. */
  deleteCompany(id: string): Promise<void>;
  listContactsByCompany(locationId: string, companyId: string): Promise<Contact[]>;
  setContactCompanies(contactId: string, businessIds: string[]): Promise<void>;
  listOpportunitiesByCompany(locationId: string, companyId: string): Promise<Opportunity[]>;
  setOpportunityCompany(opportunityId: string, businessId: string | null): Promise<void>;
  listNotesByCompany(locationId: string, companyId: string): Promise<Note[]>;
  setNoteCompany(noteId: string, businessId: string | null): Promise<void>;
}
