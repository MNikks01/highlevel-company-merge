import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const mergesTotal = new client.Counter({
  name: 'merges_total',
  help: 'Merges and undos by final status',
  labelNames: ['kind', 'status'] as const,
  registers: [registry],
});

export const mergeDuration = new client.Histogram({
  name: 'merge_duration_seconds',
  help: 'Wall time of one merge or undo attempt',
  labelNames: ['kind'] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

export const jobAttempts = new client.Counter({
  name: 'job_attempts_total',
  help: 'Job attempts by kind and outcome',
  labelNames: ['kind', 'outcome'] as const,
  registers: [registry],
});

export const highlevelRequests = new client.Counter({
  name: 'highlevel_requests_total',
  help: 'Calls to the HighLevel API (or sandbox) by operation and result',
  labelNames: ['op', 'result'] as const,
  registers: [registry],
});

export const queueDepth = new client.Gauge({
  name: 'job_queue_depth',
  help: 'Jobs by status (sampled on scrape)',
  labelNames: ['status'] as const,
  registers: [registry],
});
