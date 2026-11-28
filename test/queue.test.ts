import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

describe('job queue', () => {
  it('dedupes enqueue on the idempotency key', async () => {
    const { db, queue } = await setup();
    const a = await queue.enqueue(db, 'k', {}, 'same');
    const b = await queue.enqueue(db, 'k', {}, 'same');
    expect(a).toBe(b);
    expect(await queue.depth()).toEqual({ queued: 1 });
  });

  it('retries with backoff, then marks dead after max attempts', async () => {
    const { db, queue } = await setup();
    await queue.enqueue(db, 'k', {}, 'j1');
    for (let attempt = 1; attempt <= 3; attempt++) {
      await db.query("UPDATE jobs SET run_at=now() WHERE status='queued'");
      const job = (await queue.claim('w1'))!;
      expect(job.attempts).toBe(attempt);
      expect(await queue.fail(job, 'w1', 'boom', true)).toBe(attempt < 3 ? 'queued' : 'dead');
    }
  });

  it('does not retry terminal errors', async () => {
    const { db, queue } = await setup();
    await queue.enqueue(db, 'k', {}, 'j1');
    expect(await queue.fail((await queue.claim('w1'))!, 'w1', 'bad input', false)).toBe('dead');
  });

  it('re-queues expired leases and fences the old owner out', async () => {
    const { db, queue } = await setup();
    await queue.enqueue(db, 'k', {}, 'j1');
    const job = (await queue.claim('w1'))!;
    expect(await queue.claim('w2')).toBeNull(); // SKIP LOCKED / running: nothing else to claim
    await db.query("UPDATE jobs SET lease_until = now() - interval '1 second'");
    expect(await queue.reap()).toEqual([job.id]);
    const again = (await queue.claim('w2'))!;
    expect(again.id).toBe(job.id);
    expect(await queue.heartbeat(job.id, 'w1')).toBe(false);
    expect(await queue.complete(job.id, 'w1')).toBe(false);
    expect(await queue.complete(job.id, 'w2')).toBe(true);
  });

  it('caps full-jitter backoff', async () => {
    const { db } = await setup();
    const { JobQueue } = await import('../src/jobs/queue.js');
    const q = new JobQueue(db, { leaseSeconds: 1, maxAttempts: 1, backoffBaseMs: 100, backoffCapMs: 1000, random: () => 0.999 });
    expect(q.backoffMs(1)).toBeLessThan(200);
    expect(q.backoffMs(20)).toBeLessThan(1000);
  });
});

describe('worker shutdown', () => {
  it('finishes the running job and claims nothing new after stop()', async () => {
    const { db, queue } = await setup();
    const { Worker } = await import('../src/jobs/worker.js');
    const { log } = await import('./helpers.js');
    let release!: () => void;
    const started: number[] = [];
    const worker = new Worker(queue, {
      slow: { run: async (job) => { started.push(job.id); await new Promise<void>((r) => { release = r; }); } },
    }, log, { concurrency: 1, leaseSeconds: 30, pollMs: 5 });
    await queue.enqueue(db, 'slow', {}, 'a');
    await queue.enqueue(db, 'slow', {}, 'b');
    worker.start();
    while (started.length === 0) await new Promise((r) => setTimeout(r, 5));
    const stopped = worker.stop();
    let done = false;
    void stopped.then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false); // still waiting for the in-flight job
    release();
    await stopped;
    expect(started).toHaveLength(1);
    expect(await queue.depth()).toEqual({ done: 1, queued: 1 });
  });
});
