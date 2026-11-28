import { loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { buildApp, buildOpsApp } from './api/app.js';
import { HttpHighLevelClient } from './highlevel/http.js';
import { SandboxClient } from './highlevel/sandbox.js';
import type { HighLevelClient } from './highlevel/types.js';
import { buildHandlers } from './jobs/handlers.js';
import { logPublisher, startOutboxRelay } from './jobs/outbox.js';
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

const stops: (() => Promise<void> | void)[] = [];

if (config.ROLE !== 'api') {
  const worker = new Worker(queue, buildHandlers({ db, hl, log: logger, matchThreshold: config.MATCH_THRESHOLD }), logger, { concurrency: config.WORKER_CONCURRENCY, leaseSeconds: config.JOB_LEASE_SECONDS });
  worker.start();
  stops.push(() => worker.stop(), startOutboxRelay(db, logPublisher(logger), logger));
}
// The API role serves the public API; a worker serves only health and metrics on the same port.
const app = config.ROLE === 'worker'
  ? buildOpsApp({ db, queue, log: logger })
  : buildApp({ db, hl, queue, log: logger, config });
await app.listen({ host: '0.0.0.0', port: config.PORT });
stops.unshift(() => app.close());
logger.info({ role: config.ROLE, mode: config.HIGHLEVEL_MODE }, 'started');

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  for (const stop of stops) await stop();
  await shutdownTracing();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
