import { createHash } from 'node:crypto';
import type { Db, Queryable } from '../db/index.js';
import { conflict, gone, invalid, notFound } from '../errors.js';
import type { Company, HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import { buildPlan, type MergePlan, type Overrides } from './plan.js';

export interface MergeRow {
  id: string;
  kind: 'merge' | 'undo';
  parent_merge_id: string | null;
  location_id: string;
  survivor_id: string;
  loser_id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  plan: MergePlan;
  snapshot: { survivor: Company; loser: Company };
  result: Record<string, unknown> | null;
  error: string | null;
  actor: string;
  created_at: Date;
  completed_at: Date | null;
  undone_by: string | null;
}

export async function audit(q: Queryable, e: { mergeId: string | null; locationId: string; action: string; actor: string; detail?: object }) {
  await q.query('INSERT INTO audit_log (merge_id, location_id, action, actor, detail) VALUES ($1,$2,$3,$4,$5)',
    [e.mergeId, e.locationId, e.action, e.actor, JSON.stringify(e.detail ?? {})]);
}

export async function emit(q: Queryable, topic: string, key: string, payload: object) {
  await q.query('INSERT INTO outbox (topic, key, payload) VALUES ($1,$2,$3)', [topic, key, JSON.stringify(payload)]);
}

export async function getMerge(q: Queryable, id: string): Promise<MergeRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await q.query<MergeRow>('SELECT * FROM merges WHERE id=$1', [id]);
  return rows[0] ?? null;
}

async function byKey(q: Queryable, key: string): Promise<MergeRow | null> {
  const { rows } = await q.query<MergeRow>('SELECT * FROM merges WHERE idempotency_key=$1', [key]);
  return rows[0] ?? null;
}

/** Takes the per-company locks for a merge. Throws 409 if another merge or undo holds one. */
async function lockCompanies(q: Queryable, mergeId: string, ids: string[]) {
  for (const id of ids) {
    const { rows } = await q.query('INSERT INTO merge_locks (company_id, merge_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING company_id', [id, mergeId]);
    if (!rows[0]) {
      const holder = await q.query<{ merge_id: string }>('SELECT merge_id FROM merge_locks WHERE company_id=$1', [id]);
      throw conflict(`company ${id} is part of an in-flight merge`, { companyId: id, mergeId: holder.rows[0]?.merge_id });
    }
  }
}

export async function loadPair(hl: HighLevelClient, locationId: string, survivorId: string, loserId: string) {
  if (survivorId === loserId) throw invalid('survivor and loser must be different companies');
  const [survivor, loser] = await Promise.all([hl.getCompany(survivorId), hl.getCompany(loserId)]);
  if (!survivor) throw notFound(`company ${survivorId}`);
  if (!loser) throw notFound(`company ${loserId}`);
  if (survivor.locationId !== locationId || loser.locationId !== locationId) throw invalid('both companies must belong to the location');
  return { survivor, loser };
}

export interface MergeRequest {
  locationId: string;
  survivorId: string;
  loserId: string;
  overrides?: Overrides;
  actor: string;
  idempotencyKey?: string;
}

/**
 * Records a merge and enqueues it. Idempotent on the key: the same request returns the same merge.
 * The plan is computed now (what the user previewed) and re-checked by the worker before it writes.
 */
export async function requestMerge(db: Db, hl: HighLevelClient, queue: JobQueue, req: MergeRequest): Promise<{ merge: MergeRow; replayed: boolean }> {
  const key = req.idempotencyKey
    ?? createHash('sha256').update(JSON.stringify([req.locationId, req.survivorId, req.loserId, Object.entries(req.overrides ?? {}).sort()])).digest('hex');
  const prior = await byKey(db, key);
  if (prior) return { merge: prior, replayed: true };

  const { survivor, loser } = await loadPair(hl, req.locationId, req.survivorId, req.loserId);
  const plan = buildPlan(survivor, loser, req.overrides);

  return db.tx(async (q) => {
    const ins = await q.query<MergeRow>(
      `INSERT INTO merges (kind, location_id, survivor_id, loser_id, idempotency_key, plan, snapshot, actor)
       VALUES ('merge',$1,$2,$3,$4,$5,$6,$7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [req.locationId, survivor.id, loser.id, key, JSON.stringify(plan), JSON.stringify({ survivor, loser }), req.actor],
    );
    // A concurrent identical request won the insert: return its merge.
    if (!ins.rows[0]) return { merge: (await byKey(q, key))!, replayed: true };
    const merge = ins.rows[0];
    await lockCompanies(q, merge.id, [survivor.id, loser.id]);
    await queue.enqueue(q, 'merge.execute', { mergeId: merge.id }, `merge:${merge.id}`);
    await audit(q, { mergeId: merge.id, locationId: req.locationId, action: 'merge.requested', actor: req.actor, detail: { survivorId: survivor.id, loserId: loser.id, overrides: req.overrides ?? {} } });
    return { merge, replayed: false };
  });
}

/** Queues an undo of a completed (or partly applied, failed) merge inside the undo window. */
export async function requestUndo(db: Db, queue: JobQueue, mergeId: string, actor: string, undoWindowHours: number): Promise<{ merge: MergeRow; replayed: boolean }> {
  const parent = await getMerge(db, mergeId);
  if (!parent || parent.kind !== 'merge') throw notFound(`merge ${mergeId}`);
  const key = `undo:${mergeId}`;
  const prior = await byKey(db, key);
  if (prior) return { merge: prior, replayed: true };
  if (parent.status !== 'completed' && parent.status !== 'failed') throw conflict(`merge is ${parent.status}; undo after it finishes`);
  const finishedAt = parent.completed_at ?? parent.created_at;
  if (Date.now() - new Date(finishedAt).getTime() > undoWindowHours * 3600_000) throw gone(`undo window of ${undoWindowHours}h has passed`);

  return db.tx(async (q) => {
    const ins = await q.query<MergeRow>(
      `INSERT INTO merges (kind, parent_merge_id, location_id, survivor_id, loser_id, idempotency_key, plan, snapshot, actor)
       VALUES ('undo',$1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [parent.id, parent.location_id, parent.survivor_id, parent.loser_id, key, JSON.stringify(parent.plan), JSON.stringify(parent.snapshot), actor],
    );
    if (!ins.rows[0]) return { merge: (await byKey(q, key))!, replayed: true };
    const undo = ins.rows[0];
    await lockCompanies(q, undo.id, [parent.survivor_id, parent.loser_id]);
    await queue.enqueue(q, 'merge.undo', { mergeId: undo.id }, `undo:${undo.id}`);
    await audit(q, { mergeId: parent.id, locationId: parent.location_id, action: 'undo.requested', actor, detail: { undoId: undo.id } });
    return { merge: undo, replayed: false };
  });
}

/** Called when a merge/undo job is dead: mark failed, release locks, announce. Applied steps stay recorded, so a failed merge can still be undone. */
export async function markFailed(db: Db, mergeId: string, error: string) {
  await db.tx(async (q) => {
    const { rows } = await q.query<MergeRow>(
      "UPDATE merges SET status='failed', error=$2, completed_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING *", [mergeId, error.slice(0, 2000)],
    );
    const m = rows[0];
    if (!m) return;
    await q.query('DELETE FROM merge_locks WHERE merge_id=$1', [mergeId]);
    await audit(q, { mergeId: m.parent_merge_id ?? m.id, locationId: m.location_id, action: `${m.kind}.failed`, actor: 'system', detail: { id: m.id, error } });
    await emit(q, `company.${m.kind}_failed`, m.survivor_id, { id: m.id, error });
  });
}
