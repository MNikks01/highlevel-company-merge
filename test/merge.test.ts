import { describe, expect, it } from 'vitest';
import { HighLevelError, type HighLevelClient } from '../src/highlevel/types.js';
import { executeMerge, executeUndo } from '../src/merge/executor.js';
import { requestMerge, requestUndo, getMerge } from '../src/merge/service.js';
import { company, contactLinks, LOC, log, seedPair, setup } from './helpers.js';

const req = { locationId: LOC, survivorId: 'biz_old', loserId: 'biz_new', actor: 'test' };

describe('merge', () => {
  it('re-links every association, applies field choices, deletes the loser, audits and emits', async () => {
    const { db, hl, queue, drain } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();

    expect((await getMerge(db, merge.id))!.status).toBe('completed');
    expect(await company(db, 'biz_new')).toBeNull();
    const survivor = (await company(db, 'biz_old'))!;
    expect(survivor).toMatchObject({ name: 'ACME Plumbing, Inc.', email: 'office@acme.com', website: 'https://acme.com', city: 'Round Rock' });
    // ct_2 was linked to both: deduped to one link. ct_3 keeps its unrelated company.
    expect(await contactLinks(db)).toEqual({ ct_1: ['biz_old'], ct_2: ['biz_old'], ct_3: ['biz_old', 'biz_other'], ct_4: ['biz_old'] });
    expect((await db.query("SELECT business_id FROM sandbox_opportunities WHERE id='op_1'")).rows[0]).toEqual({ business_id: 'biz_old' });
    expect((await db.query("SELECT business_id FROM sandbox_notes WHERE id='nt_1'")).rows[0]).toEqual({ business_id: 'biz_old' });

    const audit = (await db.query<{ action: string }>('SELECT action FROM audit_log WHERE merge_id=$1 ORDER BY id', [merge.id])).rows.map((r) => r.action);
    expect(audit).toEqual(['merge.requested', 'merge.completed']);
    expect((await db.query<{ topic: string }>('SELECT topic FROM outbox')).rows.map((r) => r.topic)).toEqual(['company.merged']);
    expect((await db.query('SELECT * FROM merge_locks')).rows).toHaveLength(0);
    expect((await getMerge(db, merge.id))!.result).toEqual({ relinked: { contacts: 3, opportunities: 1, notes: 1, skipped: 0 } });
  });

  it('is idempotent on request: the same request returns the same merge and one job', async () => {
    const { db, hl, queue } = await setup();
    await seedPair(db);
    const a = await requestMerge(db, hl, queue, { ...req, idempotencyKey: 'k1' });
    const b = await requestMerge(db, hl, queue, { ...req, idempotencyKey: 'k1' });
    expect(b).toMatchObject({ replayed: true, merge: { id: a.merge.id } });
    expect(await queue.depth()).toEqual({ queued: 1 });
  });

  it('rejects a second merge touching a company that is already being merged', async () => {
    const { db, hl, queue } = await setup();
    await seedPair(db);
    await requestMerge(db, hl, queue, req);
    await expect(requestMerge(db, hl, queue, { ...req, loserId: 'biz_other' })).rejects.toMatchObject({ httpStatus: 409 });
    // The rejected attempt left nothing behind.
    expect((await db.query('SELECT id FROM merges')).rows).toHaveLength(1);
  });

  it('retries through transient 429/503 errors and still finishes correctly', async () => {
    let failures = 0;
    const { db, hl, queue, drain } = await setup({ inject: (op) => (op.startsWith('set') && failures++ < 2 ? (failures % 2 ? 429 : 503) : undefined) });
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    expect((await getMerge(db, merge.id))!.status).toBe('completed');
    expect((await db.query<{ attempts: number }>('SELECT attempts FROM jobs')).rows[0]!.attempts).toBe(3);
    expect(await contactLinks(db)).toMatchObject({ ct_1: ['biz_old'], ct_2: ['biz_old'] });
  });

  it('resumes after a crash between an external write and its journal entry without double-applying', async () => {
    const { db, hl, queue } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    // The write to ct_2 lands, then the process "dies" before the step is marked done.
    const crashing: HighLevelClient = Object.create(hl);
    crashing.setContactCompanies = async (id, ids) => { await hl.setContactCompanies(id, ids); if (id === 'ct_2') throw new Error('process killed'); };
    await expect(executeMerge({ db, hl: crashing, log }, merge.id)).rejects.toThrow('process killed');
    const pending = (await db.query<{ key: string }>("SELECT key FROM merge_steps WHERE merge_id=$1 AND status='pending' ORDER BY key", [merge.id])).rows.map((r) => r.key);
    expect(pending).toEqual(['contact:ct_2', 'contact:ct_3', 'note:nt_1', 'opportunity:op_1']);

    hl.calls.length = 0;
    await executeMerge({ db, hl, log }, merge.id);
    // ct_1 was done before the crash: not touched again. ct_2's write already landed: re-run is skipped as no longer linked.
    const sets = hl.calls.filter((c) => c.op === 'setContactCompanies').map((c) => c.arg);
    expect(sets).toEqual(['ct_3']);
    expect(await contactLinks(db)).toEqual({ ct_1: ['biz_old'], ct_2: ['biz_old'], ct_3: ['biz_old', 'biz_other'], ct_4: ['biz_old'] });
    expect((await getMerge(db, merge.id))!.status).toBe('completed');
  });

  it('moves links that were added to the loser while the merge was running', async () => {
    const { db, hl, queue } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    const racing: HighLevelClient = Object.create(hl);
    let once = false;
    racing.setContactCompanies = async (id, ids) => {
      await hl.setContactCompanies(id, ids);
      if (!once) { once = true; await db.query("INSERT INTO sandbox_contacts (id, location_id, name, business_ids) VALUES ('ct_late',$1,'late','{biz_new}')", [LOC]); }
    };
    await executeMerge({ db, hl: racing, log }, merge.id);
    expect((await contactLinks(db)).ct_late).toEqual(['biz_old']);
  });

  it('refuses to run if a company changed after the preview, and releases its locks', async () => {
    const { db, hl, queue, drain } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await hl.updateCompany('biz_old', { description: 'edited by someone else' });
    await drain();
    const m = (await getMerge(db, merge.id))!;
    expect(m).toMatchObject({ status: 'failed' });
    expect(m.error).toMatch(/changed after the preview/);
    expect(await company(db, 'biz_new')).not.toBeNull();
    expect((await db.query('SELECT * FROM merge_locks')).rows).toHaveLength(0);
    expect((await db.query<{ status: string }>('SELECT status FROM jobs')).rows[0]!.status).toBe('dead');
  });

  it('marks the merge failed when the API keeps returning errors (terminal 4xx)', async () => {
    const { db, hl, queue, drain } = await setup({ inject: (op) => (op === 'deleteCompany' ? 403 : undefined) });
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    expect((await getMerge(db, merge.id))!.status).toBe('failed');
    expect(new HighLevelError('x', 403, 'op').retryable).toBe(false);
  });
});

describe('undo', () => {
  it('brings the loser back, restores survivor fields and moves every link back', async () => {
    const { db, hl, queue, drain } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    const { merge: undo } = await requestUndo(db, queue, merge.id, 'test', 24);
    await drain();

    const u = (await getMerge(db, undo.id))!;
    expect(u.status).toBe('completed');
    const newLoser = String(u.result!.restoredLoserId);
    expect(newLoser).not.toBe('biz_new'); // HighLevel cannot undelete, so the loser gets a new id
    expect(await company(db, newLoser)).toMatchObject({ name: 'ACME Plumbing, Inc.', email: 'office@acme.com', city: 'Round Rock' });
    expect(await company(db, 'biz_old')).toMatchObject({ name: 'Acme Plumbing', email: null, city: 'Austin' });
    expect(await contactLinks(db)).toEqual({
      ct_1: [newLoser], ct_2: ['biz_old', newLoser].sort(), ct_3: ['biz_other', newLoser].sort(), ct_4: ['biz_old'],
    });
    expect((await db.query("SELECT business_id FROM sandbox_opportunities WHERE id='op_1'")).rows[0]).toEqual({ business_id: newLoser });
    expect((await getMerge(db, merge.id))!.undone_by).toBe(undo.id);
    const actions = (await db.query<{ action: string }>('SELECT action FROM audit_log WHERE merge_id=$1 ORDER BY id', [merge.id])).rows.map((r) => r.action);
    expect(actions).toEqual(['merge.requested', 'merge.completed', 'undo.requested', 'undo.completed']);
  });

  it('does not overwrite survivor fields edited after the merge', async () => {
    const { db, hl, queue, drain } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    await hl.updateCompany('biz_old', { city: 'Houston' });
    const { merge: undo } = await requestUndo(db, queue, merge.id, 'test', 24);
    await drain();
    expect(await company(db, 'biz_old')).toMatchObject({ city: 'Houston', name: 'Acme Plumbing', email: null });
    const step = (await db.query<{ after: { skippedChangedSinceMerge: string[] } }>("SELECT after FROM merge_steps WHERE merge_id=$1 AND key='restore_survivor'", [undo.id])).rows[0]!;
    expect(step.after.skippedChangedSinceMerge).toEqual(['city']);
  });

  it('re-uses a loser it already created if the undo crashed right after creating it', async () => {
    const { db, hl, queue, drain } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    const { merge: undo } = await requestUndo(db, queue, merge.id, 'test', 24);
    const crashing: HighLevelClient = Object.create(hl);
    crashing.createCompany = async (input) => { await hl.createCompany(input); throw new Error('process killed'); };
    await expect(executeUndo({ db, hl: crashing, log }, undo.id)).rejects.toThrow('process killed');
    await executeUndo({ db, hl, log }, undo.id);
    expect((await db.query("SELECT id FROM sandbox_companies WHERE name='ACME Plumbing, Inc.'")).rows).toHaveLength(1);
  });

  it('is idempotent and enforces the undo window', async () => {
    const { db, hl, queue, drain } = await setup();
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    await expect(requestUndo(db, queue, merge.id, 'test', 0.0000001)).rejects.toMatchObject({ httpStatus: 410 });
    const a = await requestUndo(db, queue, merge.id, 'test', 24);
    const b = await requestUndo(db, queue, merge.id, 'test', 24);
    expect(b).toMatchObject({ replayed: true, merge: { id: a.merge.id } });
  });

  it('can undo a merge that failed half way', async () => {
    const { db, hl, queue, drain } = await setup({ inject: (op) => (op === 'deleteCompany' ? 403 : undefined) });
    await seedPair(db);
    const { merge } = await requestMerge(db, hl, queue, req);
    await drain();
    expect((await getMerge(db, merge.id))!.status).toBe('failed');
    const { merge: undo } = await requestUndo(db, queue, merge.id, 'test', 24);
    await drain();
    // The loser was never deleted, so it is reused and links go back to the original id.
    expect((await getMerge(db, undo.id))!.result).toMatchObject({ restoredLoserId: 'biz_new' });
    expect(await contactLinks(db)).toEqual({ ct_1: ['biz_new'], ct_2: ['biz_new', 'biz_old'], ct_3: ['biz_new', 'biz_other'], ct_4: ['biz_old'] });
  });
});
