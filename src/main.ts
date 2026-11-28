import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { buildApp, buildOpsApp } from './api/app.js';
import { HttpHighLevelClient } from './highlevel/http.js';
import { SandboxClient } from './highlevel/sandbox.js';
import type { HighLevelClient } from './highlevel/types.js';
import { buildHandlers } from './jobs/handlers.js';
import { logPublisher, relayOutbox, startOutboxRelay } from './jobs/outbox.js';
import { JobQueue } from './jobs/queue.js';
import { Worker } from './jobs/worker.js';
import { logger } from './obs/logger.js';
import { initTracing, shutdownTracing } from './obs/tracing.js';

const config = loadConfig();
initTracing(config.OTEL_EXPORTER_OTLP_ENDPOINT);
const db = createDb(config.DATABASE_URL);
const applied = await migrate(db);
if (applied.length) logger.info({ applied }, 'migrations applied');

const hl: HighLevelClient = config.HIGHLEVEL_MODE === 'live'
  ? new HttpHighLevelClient({ baseUrl: config.HIGHLEVEL_BASE_URL, token: config.HIGHLEVEL_TOKEN!, version: config.HIGHLEVEL_API_VERSION, rps: config.HIGHLEVEL_RPS })
  : new SandboxClient(db, { rate: config.SANDBOX_FAULT_RATE });
const queue = new JobQueue(db, { leaseSeconds: config.JOB_LEASE_SECONDS, maxAttempts: config.JOB_MAX_ATTEMPTS });

let stopping = false;
const publish = logPublisher(logger);
let worker: Worker | undefined;
let stopRelay = () => {};

if (config.ROLE !== 'api') {
  worker = new Worker(queue, buildHandlers({ db, hl, log: logger, matchThreshold: config.MATCH_THRESHOLD }), logger, { concurrency: config.WORKER_CONCURRENCY, leaseSeconds: config.JOB_LEASE_SECONDS });
  worker.start();
  stopRelay = startOutboxRelay(db, publish, logger);
}
// The API role serves the public API; a worker serves only health and metrics on the same port.
const isShuttingDown = () => stopping;
const app = config.ROLE === 'worker'
  ? buildOpsApp({ db, queue, log: logger, isShuttingDown })
  : buildApp({ db, hl, queue, log: logger, config, isShuttingDown });
await app.listen({ host: '0.0.0.0', port: config.PORT });
logger.info({ role: config.ROLE, mode: config.HIGHLEVEL_MODE }, 'started');

/**
 * Order: flip readiness, stop taking HTTP requests (in-flight ones finish), stop claiming jobs and
 * let running merges finish, flush the outbox, flush traces, close the pool. If draining exceeds
 * SHUTDOWN_TIMEOUT_MS we exit anyway: unfinished merges resume from their journal on another worker.
 */
async function shutdown(reason: string, code = 0) {
  if (stopping) return;
  stopping = true;
  logger.info({ reason }, 'shutting down');
  setTimeout(() => { logger.error({ timeoutMs: config.SHUTDOWN_TIMEOUT_MS }, 'shutdown timed out; exiting'); logger.flush(); process.exit(1); }, config.SHUTDOWN_TIMEOUT_MS).unref();
  try {
    await app.close();
    await worker?.stop();
    stopRelay();
    if (worker) await relayOutbox(db, publish).catch((err) => logger.error({ err }, 'final outbox flush failed'));
    await shutdownTracing();
    await db.close();
    logger.info('shutdown complete');
  } catch (err) {
    logger.error({ err }, 'error during shutdown');
    code = 1;
  }
  logger.flush();
  process.exit(code);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('uncaughtException', (err) => { logger.fatal({ err }, 'uncaught exception'); void shutdown('uncaughtException', 1); });
process.on('unhandledRejection', (err) => { logger.fatal({ err }, 'unhandled rejection'); void shutdown('unhandledRejection', 1); });
