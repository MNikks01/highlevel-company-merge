import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { AppError, notFound } from '../errors.js';
import { COMPANY_FIELDS, HighLevelError, type HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import { buildPlan, defaultSurvivor } from '../merge/plan.js';
import { getMerge, loadPair, requestMerge, requestUndo } from '../merge/service.js';
import type { Logger } from '../obs/logger.js';
import { queueDepth, registry } from '../obs/metrics.js';
import { seedSandbox } from '../sandbox/seed.js';

export interface AppDeps { db: Db; hl: HighLevelClient; queue: JobQueue; log: Logger; config: Pick<Config, 'HIGHLEVEL_MODE' | 'UNDO_WINDOW_HOURS'> & { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number }; isShuttingDown?: () => boolean }

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)).replace(`${path.sep}dist${path.sep}`, path.sep), '../../web');
const choice = z.enum(['survivor', 'loser']);
const overridesSchema = z.partialRecord(z.enum(COMPANY_FIELDS), choice).default({});
const pairBody = z.object({ locationId: z.string().min(1), survivorId: z.string().min(1), loserId: z.string().min(1), overrides: overridesSchema });

/** Health and metrics, served by every role so workers are probed and scraped too. */
function registerOps(app: FastifyInstance, db: Db, queue: JobQueue, isShuttingDown: () => boolean = () => false) {
  app.get('/healthz', async () => ({ ok: true }));
  // Not ready while draining, so a load balancer stops sending traffic before the process exits.
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ok: false, reason: 'shutting_down' });
    await db.query('SELECT 1');
    return { ok: true };
  });
  app.get('/metrics', async (_req, reply) => {
    for (const [status, n] of Object.entries(await queue.depth())) queueDepth.set({ status }, n);
    return reply.type(registry.contentType).send(await registry.metrics());
  });
}

export function buildOpsApp(deps: Pick<AppDeps, 'db' | 'queue' | 'log' | 'isShuttingDown'>) {
  const app = Fastify({ loggerInstance: deps.log, disableRequestLogging: true });
  registerOps(app as unknown as FastifyInstance, deps.db, deps.queue, deps.isShuttingDown);
  return app;
}

export function buildApp(deps: AppDeps) {
  const { db, hl, queue, config } = deps;
  const app = Fastify({ loggerInstance: deps.log, genReqId: () => randomUUID() });

  // Accept an empty body with a JSON content type (common in clients) instead of a 400.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (err) { Object.assign(err as Error, { statusCode: 400 }); done(err as Error, undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ error: 'bad_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.httpStatus).send({ error: err.code, message: err.message, details: err.details });
    if (err instanceof HighLevelError) {
      const status = err.status === 501 ? 501 : err.retryable ? 503 : 502;
      return reply.status(status).send({ error: 'highlevel_error', message: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal', requestId: req.id });
  });

  // Per-client fixed-window rate limit on /v1. In-memory per instance:
  // shortcut: limits multiply by replica count; move to Redis or the gateway when running several API pods.
  const limit = config.RATE_LIMIT_PER_MINUTE ?? 300;
  const windows = new Map<string, { count: number; resetAt: number }>();
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    const now = Date.now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    // Keyed by client IP: an Authorization header is attacker-chosen until it has been verified, so keying
    // on it would let a caller dodge the limit (and grow this map) by rotating fake values.
    const key = req.ip;
    const max = limit;
    // Fail closed rather than grow without bound under a flood of distinct addresses.
    if (!windows.has(key) && windows.size >= 10_000) { reply.header('retry-after', 60); return reply.status(429).send({ error: 'rate_limited' }); }
    const w = windows.get(key);
    if (!w || w.resetAt <= now) { windows.set(key, { count: 1, resetAt: now + 60_000 }); return; }
    if (++w.count > max) {
      reply.header('retry-after', Math.ceil((w.resetAt - now) / 1000));
      return reply.status(429).send({ error: 'rate_limited' });
    }
  });

  // Baseline security headers on every response.
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    // Only honoured over HTTPS (behind the TLS-terminating proxy); harmless on plain HTTP.
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
  });

  // Optional bearer auth for everything except health, metrics and the static UI.
  if (config.API_KEY) {
    const expected = Buffer.from(config.API_KEY);
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/v1/')) return;
      const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.status(401).send({ error: 'unauthorized' });
    });
  }

  // x-actor is self-reported by the caller (there is one shared API key, so no user identity yet).
  const headerToken = z.string().max(200).regex(/^[\w.@:+-]+$/, 'only letters, digits and . @ : + - _');
  const actorOf = (headers: Record<string, unknown>) => (headers['x-actor'] === undefined ? 'api' : headerToken.parse(headers['x-actor']));
  const idemOf = (headers: Record<string, unknown>) => (headers['idempotency-key'] === undefined ? undefined : headerToken.parse(headers['idempotency-key']));

  registerOps(app as unknown as FastifyInstance, db, queue, deps.isShuttingDown);
  // The UI's inline script and style are allowed by hash only, so injected markup cannot run scripts.
  const ui = readFile(path.join(webDir, 'index.html'), 'utf8').then((html) => {
    const hash = (re: RegExp) => `'sha256-${createHash('sha256').update(re.exec(html)?.[1] ?? '').digest('base64')}'`;
    const csp = `default-src 'none'; script-src ${hash(/<script>([\s\S]*?)<\/script>/)}; style-src ${hash(/<style>([\s\S]*?)<\/style>/)}; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    return { html, csp };
  });
  app.get('/', async (_req, reply) => {
    const { html, csp } = await ui;
    return reply.type('text/html').header('content-security-policy', csp).send(html);
  });

  app.post('/v1/locations/:locationId/scans', async (req, reply) => {
    const { locationId } = z.object({ locationId: z.string().min(1) }).parse(req.params);
    const key = `scan:${locationId}:${idemOf(req.headers) ?? randomUUID()}`;
    const jobId = await queue.enqueue(db, 'dedupe.scan', { locationId }, key);
    return reply.status(202).send({ jobId });
  });

  app.get('/v1/jobs/:id', async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    return (await queue.get(id)) ?? Promise.reject(notFound(`job ${id}`));
  });

  app.get('/v1/locations/:locationId/duplicates', async (req) => {
    const { locationId } = z.object({ locationId: z.string() }).parse(req.params);
    const { status, limit, offset } = z.object({ status: z.enum(['open', 'merged', 'dismissed']).default('open'), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const { rows } = await db.query(
      `SELECT d.id, d.score, d.reasons, d.status, d.company_a, a.name AS name_a, d.company_b, b.name AS name_b
       FROM duplicate_candidates d LEFT JOIN company_index a ON a.company_id=d.company_a LEFT JOIN company_index b ON b.company_id=d.company_b
       WHERE d.location_id=$1 AND d.status=$2 ORDER BY d.score DESC, d.id LIMIT $3 OFFSET $4`, [locationId, status, limit, offset]);
    const total = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM duplicate_candidates WHERE location_id=$1 AND status=$2', [locationId, status]);
    return { total: Number(total.rows[0]!.n), items: rows };
  });

  app.post('/v1/duplicates/:id/dismiss', async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const { rows } = await db.query("UPDATE duplicate_candidates SET status='dismissed' WHERE id=$1 AND status='open' RETURNING id, location_id", [id]);
    if (!rows[0]) throw notFound(`open candidate ${id}`);
    await db.query('INSERT INTO audit_log (location_id, action, actor, detail) VALUES ($1, $2, $3, $4)', [rows[0].location_id, 'candidate.dismissed', actorOf(req.headers), JSON.stringify({ candidateId: id })]);
    return { ok: true };
  });

  app.post('/v1/merges/preview', async (req) => {
    const body = pairBody.partial({ survivorId: true, loserId: true }).extend({ companyA: z.string().optional(), companyB: z.string().optional() }).parse(req.body);
    let survivorId = body.survivorId;
    let loserId = body.loserId;
    if (!survivorId || !loserId) {
      // Given an unordered pair, pick the default survivor (the older record).
      if (!body.companyA || !body.companyB) throw new AppError('give survivorId+loserId or companyA+companyB', 400, 'bad_request');
      const { survivor, loser } = await loadPair(hl, body.locationId, body.companyA, body.companyB);
      [survivorId, loserId] = defaultSurvivor(survivor, loser).map((c) => c.id) as [string, string];
    }
    const { survivor, loser } = await loadPair(hl, body.locationId, survivorId, loserId);
    const plan = buildPlan(survivor, loser, body.overrides);
    const counts = await Promise.all([hl.listContactsByCompany(body.locationId, loser.id), hl.listOpportunitiesByCompany(body.locationId, loser.id), hl.listNotesByCompany(body.locationId, loser.id)])
      .then(([c, o, n]) => ({ contacts: c.length, sharedContacts: c.filter((x) => x.businessIds.includes(survivor.id)).length, opportunities: o.length, notes: n.length }))
      .catch((err) => (err instanceof HighLevelError && err.status === 501 ? null : Promise.reject(err)));
    return { survivor, loser, plan, loserAssociations: counts, executable: counts !== null };
  });

  app.post('/v1/merges', async (req, reply) => {
    const body = pairBody.parse(req.body);
    const { merge, replayed } = await requestMerge(db, hl, queue, { ...body, actor: actorOf(req.headers), idempotencyKey: idemOf(req.headers) });
    return reply.status(replayed ? 200 : 202).send(merge);
  });

  app.get('/v1/locations/:locationId/merges', async (req) => {
    const { locationId } = z.object({ locationId: z.string() }).parse(req.params);
    const { rows } = await db.query(
      `SELECT id, kind, parent_merge_id, survivor_id, loser_id, status, result, error, actor, created_at, completed_at, undone_by,
              snapshot->'survivor'->>'name' AS survivor_name, snapshot->'loser'->>'name' AS loser_name
       FROM merges WHERE location_id=$1 ORDER BY created_at DESC LIMIT 50`, [locationId]);
    return { items: rows };
  });

  app.get('/v1/merges/:id', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const m = await getMerge(db, id);
    if (!m) throw notFound(`merge ${id}`);
    const steps = await db.query('SELECT seq, key, kind, target_id, status, before, after, done_at FROM merge_steps WHERE merge_id=$1 ORDER BY seq', [id]);
    return { ...m, steps: steps.rows };
  });

  app.get('/v1/merges/:id/audit', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    if (!(await getMerge(db, id))) throw notFound(`merge ${id}`);
    const { rows } = await db.query('SELECT id, action, actor, detail, at FROM audit_log WHERE merge_id=$1 ORDER BY id', [id]);
    return { items: rows };
  });

  app.post('/v1/merges/:id/undo', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { merge, replayed } = await requestUndo(db, queue, id, actorOf(req.headers), config.UNDO_WINDOW_HOURS);
    return reply.status(replayed ? 200 : 202).send(merge);
  });

  if (config.HIGHLEVEL_MODE === 'sandbox') {
    app.post('/v1/sandbox/seed', async (req) => {
      const body = z.object({ locationId: z.string().min(1), companies: z.number().int().min(2).max(50_000).default(500), duplicateRate: z.number().min(0).max(1).default(0.1), seed: z.number().int().default(42) }).parse(req.body);
      const { truePairs, ...summary } = await seedSandbox(db, body);
      return { ...summary, truePairs: truePairs.length };
    });
  }

  return app;
}
