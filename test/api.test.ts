import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { log, seedPair, setup } from './helpers.js';

async function makeApp(apiKey?: string) {
  const ctx = await setup();
  const app = buildApp({ db: ctx.db, hl: ctx.hl, queue: ctx.queue, log, config: { HIGHLEVEL_MODE: 'sandbox', UNDO_WINDOW_HOURS: 24, API_KEY: apiKey } });
  return { ...ctx, app };
}

describe('HTTP API', () => {
  it('runs scan -> review -> preview -> merge -> audit -> undo end to end', async () => {
    const { app, db, drain } = await makeApp();
    await seedPair(db);

    const scan = await app.inject({ method: 'POST', url: '/v1/locations/loc_test/scans' });
    expect(scan.statusCode).toBe(202);
    await drain();
    const job = await app.inject({ url: `/v1/jobs/${scan.json().jobId}` });
    expect(job.json()).toMatchObject({ status: 'done', payload: { result: { companies: 3, candidates: 1 } } });

    const dups = (await app.inject({ url: '/v1/locations/loc_test/duplicates' })).json();
    expect(dups.total).toBe(1);
    expect(dups.items[0]).toMatchObject({ company_a: 'biz_new', company_b: 'biz_old' });

    const preview = await app.inject({ method: 'POST', url: '/v1/merges/preview', payload: { locationId: 'loc_test', companyA: 'biz_new', companyB: 'biz_old' } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ survivor: { id: 'biz_old' }, loser: { id: 'biz_new' }, loserAssociations: { contacts: 3, sharedContacts: 1, opportunities: 1, notes: 1 }, executable: true });

    const body = { locationId: 'loc_test', survivorId: 'biz_old', loserId: 'biz_new', overrides: { city: 'survivor' } };
    const created = await app.inject({ method: 'POST', url: '/v1/merges', payload: body, headers: { 'idempotency-key': 'abc', 'x-actor': 'dana@agency.test' } });
    expect(created.statusCode).toBe(202);
    const replay = await app.inject({ method: 'POST', url: '/v1/merges', payload: body, headers: { 'idempotency-key': 'abc' } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(created.json().id);

    await drain();
    const merge = (await app.inject({ url: `/v1/merges/${created.json().id}` })).json();
    expect(merge).toMatchObject({ status: 'completed', actor: 'dana@agency.test' });
    expect(merge.steps.map((s: { key: string }) => s.key)).toContain('delete_loser');
    expect((await app.inject({ url: '/v1/locations/loc_test/duplicates' })).json().total).toBe(0);

    const undo = await app.inject({ method: 'POST', url: `/v1/merges/${merge.id}/undo` });
    expect(undo.statusCode).toBe(202);
    await drain();
    const audit = (await app.inject({ url: `/v1/merges/${merge.id}/audit` })).json();
    expect(audit.items.map((a: { action: string }) => a.action)).toEqual(['merge.requested', 'merge.completed', 'undo.requested', 'undo.completed']);
  });

  it('returns clear errors', async () => {
    const { app, db } = await makeApp();
    await seedPair(db);
    expect((await app.inject({ method: 'POST', url: '/v1/merges', payload: { locationId: 'loc_test' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/merges', payload: { locationId: 'loc_test', survivorId: 'biz_old', loserId: 'biz_old' } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: '/v1/merges', payload: { locationId: 'loc_test', survivorId: 'biz_old', loserId: 'nope' } })).statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/v1/merges', payload: { locationId: 'loc_test', survivorId: 'biz_old', loserId: 'biz_new' } });
    const busy = await app.inject({ method: 'POST', url: '/v1/merges', payload: { locationId: 'loc_test', survivorId: 'biz_other', loserId: 'biz_new' } });
    expect(busy.statusCode).toBe(409);
    expect((await app.inject({ url: '/v1/merges/not-a-uuid' })).statusCode).toBe(404);
  });

  it('requires the API key on /v1 when one is configured, but not on health and metrics', async () => {
    const { app } = await makeApp('s3cret');
    expect((await app.inject({ url: '/v1/locations/x/duplicates' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/v1/locations/x/duplicates', headers: { authorization: 'Bearer s3cret' } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    const metrics = await app.inject({ url: '/metrics' });
    expect(metrics.body).toContain('job_queue_depth');
  });
});

describe('security', () => {
  it('sends security headers and a hash-based CSP for the UI', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ url: '/' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(String(res.headers['content-security-policy'])).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(String(res.headers['content-security-policy'])).not.toContain('unsafe-inline');
  });

  it('rejects malformed actor and idempotency headers', async () => {
    const { app, db } = await makeApp();
    await seedPair(db);
    const payload = { locationId: 'loc_test', survivorId: 'biz_old', loserId: 'biz_new' };
    expect((await app.inject({ method: 'POST', url: '/v1/merges', payload, headers: { 'x-actor': '<script>' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/merges', payload, headers: { 'idempotency-key': 'x'.repeat(201) } })).statusCode).toBe(400);
  });

  it('rate limits /v1 per client but not health checks', async () => {
    const ctx = await setup();
    const app = buildApp({ db: ctx.db, hl: ctx.hl, queue: ctx.queue, log, config: { HIGHLEVEL_MODE: 'sandbox', UNDO_WINDOW_HOURS: 24, RATE_LIMIT_PER_MINUTE: 2 } });
    const codes = [];
    // A different (fake) Authorization header on each call must not open a fresh bucket.
    for (let i = 0; i < 3; i++) codes.push((await app.inject({ url: '/v1/locations/x/duplicates', headers: { authorization: `Bearer fake-${i}` } })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
  });

  it('refuses to start live mode without an API key', async () => {
    const { loadConfig } = await import('../src/config.js');
    expect(() => loadConfig({ HIGHLEVEL_MODE: 'live', HIGHLEVEL_TOKEN: 't' })).toThrow(/API_KEY is required/);
    expect(() => loadConfig({ HIGHLEVEL_MODE: 'live', HIGHLEVEL_TOKEN: 't', ROLE: 'worker' })).not.toThrow();
  });
});

describe('readiness during shutdown', () => {
  it('reports not ready once shutdown starts, while health stays up', async () => {
    const ctx = await setup();
    let stopping = false;
    const app = buildApp({ db: ctx.db, hl: ctx.hl, queue: ctx.queue, log, config: { HIGHLEVEL_MODE: 'sandbox', UNDO_WINDOW_HOURS: 24 }, isShuttingDown: () => stopping });
    expect((await app.inject({ url: '/readyz' })).statusCode).toBe(200);
    stopping = true;
    expect((await app.inject({ url: '/readyz' })).statusCode).toBe(503);
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
  });
});
