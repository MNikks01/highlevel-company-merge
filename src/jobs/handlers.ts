import type { Db } from '../db/index.js';
import { scanLocation } from '../dedupe/scan.js';
import type { HighLevelClient } from '../highlevel/types.js';
import { executeMerge, executeUndo } from '../merge/executor.js';
import { markFailed } from '../merge/service.js';
import type { Logger } from '../obs/logger.js';
import { mergeDuration, mergesTotal } from '../obs/metrics.js';
import type { Handler } from './worker.js';

export function buildHandlers(deps: { db: Db; hl: HighLevelClient; log: Logger; matchThreshold: number }): Record<string, Handler> {
  const { db, hl, log } = deps;
  const timed = (kind: 'merge' | 'undo', fn: (id: string, checkLease: () => Promise<void>) => Promise<void>): Handler => ({
    async run(job, checkLease) {
      const end = mergeDuration.startTimer({ kind });
      try {
        await fn(String(job.payload.mergeId), checkLease);
        mergesTotal.inc({ kind, status: 'completed' });
      } finally {
        end();
      }
    },
    async onDead(job, error) {
      await markFailed(db, String(job.payload.mergeId), error);
      mergesTotal.inc({ kind, status: 'failed' });
    },
  });

  return {
    'merge.execute': timed('merge', (id, checkLease) => executeMerge({ db, hl, log, checkLease }, id)),
    'merge.undo': timed('undo', (id, checkLease) => executeUndo({ db, hl, log, checkLease }, id)),
    'dedupe.scan': {
      async run(job) {
        const result = await scanLocation(db, hl, String(job.payload.locationId), deps.matchThreshold);
        await db.query('UPDATE jobs SET payload = payload || $2 WHERE id=$1', [job.id, JSON.stringify({ result })]);
        log.info({ ...result, locationId: job.payload.locationId }, 'scan finished');
      },
    },
  };
}
