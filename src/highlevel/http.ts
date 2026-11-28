import { highlevelRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import { HighLevelError, type Company, type CompanyField, type CompanyInput, type HighLevelClient } from './types.js';

/** Token bucket so this client never exceeds the configured request rate. */
class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly rps: number) { this.tokens = rps; }
  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.rps, this.tokens + ((now - this.last) / 1000) * this.rps);
      this.last = now;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.rps) * 1000)));
    }
  }
}

export interface HttpOptions { baseUrl: string; token: string; version: string; rps: number; fetch?: typeof fetch }

/**
 * Live HighLevel client.
 *
 * Checked against the public docs (marketplace.gohighlevel.com/docs, 2026-11-28):
 *   GET /businesses?locationId=  ·  GET, PUT and DELETE /businesses/{id}  ·  POST /businesses
 * Response envelope shapes ({ businesses }, { business }) are assumed and should be confirmed with a real token.
 *
 * NOT verified: how to list and re-link contacts, opportunities and notes to a business through the
 * public API. Those methods throw a terminal 501, so live mode supports detection and preview and
 * refuses to execute a merge rather than guess at write endpoints.
 */
export class HttpHighLevelClient implements HighLevelClient {
  private readonly bucket: TokenBucket;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: HttpOptions) {
    this.bucket = new TokenBucket(opts.rps);
    this.fetchFn = opts.fetch ?? fetch;
  }

  private async request<T>(op: string, method: string, path: string, body?: unknown): Promise<T | null> {
    return withSpan(`highlevel.${op}`, { 'http.request.method': method, 'url.path': path.split('?')[0]! }, async () => {
      await this.bucket.take();
      let res: Response;
      try {
        res = await this.fetchFn(`${this.opts.baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.opts.token}`, Version: this.opts.version, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        highlevelRequests.inc({ op, result: 'network' });
        throw new HighLevelError(`network error: ${(err as Error).message}`, 0, op);
      }
      highlevelRequests.inc({ op, result: String(res.status) });
      if (res.status === 404) return null;
      if (!res.ok) throw new HighLevelError(`${method} ${path.split('?')[0]} -> ${res.status}`, res.status, op);
      return res.status === 204 ? null : ((await res.json()) as T);
    });
  }

  async listCompanies(locationId: string, page: { limit: number; skip: number }): Promise<Company[]> {
    const q = new URLSearchParams({ locationId, limit: String(page.limit), skip: String(page.skip) });
    const out = await this.request<{ businesses: Company[] }>('listCompanies', 'GET', `/businesses/?${q}`);
    return out?.businesses ?? [];
  }

  async getCompany(id: string): Promise<Company | null> {
    const out = await this.request<{ business: Company }>('getCompany', 'GET', `/businesses/${encodeURIComponent(id)}`);
    return out?.business ?? null;
  }

  async createCompany(input: CompanyInput): Promise<Company> {
    const out = await this.request<{ business: Company }>('createCompany', 'POST', '/businesses/', input);
    if (!out) throw new HighLevelError('empty create response', 500, 'createCompany');
    return out.business;
  }

  async updateCompany(id: string, patch: Partial<Record<CompanyField, string | null>>): Promise<Company> {
    const out = await this.request<{ business: Company }>('updateCompany', 'PUT', `/businesses/${encodeURIComponent(id)}`, patch);
    if (!out) throw new HighLevelError(`company ${id} not found`, 404, 'updateCompany');
    return out.business;
  }

  async deleteCompany(id: string): Promise<void> {
    await this.request('deleteCompany', 'DELETE', `/businesses/${encodeURIComponent(id)}`);
  }

  private unverified(op: string): never {
    throw new HighLevelError(`${op}: public endpoint not verified; live merges are disabled until it is`, 501, op);
  }
  listContactsByCompany(): never { return this.unverified('listContactsByCompany'); }
  setContactCompanies(): never { return this.unverified('setContactCompanies'); }
  listOpportunitiesByCompany(): never { return this.unverified('listOpportunitiesByCompany'); }
  setOpportunityCompany(): never { return this.unverified('setOpportunityCompany'); }
  listNotesByCompany(): never { return this.unverified('listNotesByCompany'); }
  setNoteCompany(): never { return this.unverified('setNoteCompany'); }
}
