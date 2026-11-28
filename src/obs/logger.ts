import { pino } from 'pino';
import { trace } from '@opentelemetry/api';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'highlevel-company-merge' },
  redact: ['req.headers.authorization', 'token'],
  // Correlate every log line with the active trace, if any.
  mixin() {
    const ctx = trace.getActiveSpan()?.spanContext();
    return ctx ? { trace_id: ctx.traceId, span_id: ctx.spanId } : {};
  },
});

export type Logger = typeof logger;
