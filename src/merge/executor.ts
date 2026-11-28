import type { Db, Queryable } from '../db/index.js';
import { TerminalError } from '../errors.js';
import { HighLevelError, type Company, type CompanyField, type Contact, type HighLevelClient, type Note, type Opportunity } from '../highlevel/types.js';
import type { Logger } from '../obs/logger.js';
import { withSpan } from '../obs/tracing.js';
import { audit, emit, getMerge, type MergeRow } from './service.js';
import { survivorPatch } from './plan.js';

export interface ExecCtx {
  db: Db;
  hl: HighLevelClient;
  log: Logger;
  /** Throws LeaseLostError if the job was taken over; called between external writes. */
  checkLease?: () => Promise<void>;
}

type StepKind = 'verify' | 'snapshot_edges' | 'contact' | 'opportunity' | 'note' | 'update_survivor' | 'delete_loser' | 'recreate_loser' | 'restore_survivor';
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- before/after are free-form JSON per step kind
interface Step { key: string; kind: StepKind; target_id: string | null; status: 'pending' | 'done'; before: any; after: any }
const RELINK: StepKind[] = ['contact', 'opportunity', 'note'];

/**
 * Step journal for one merge/undo. Every external write is a row: added as 'pending' (with the
 * state it is about to change) before the call, flipped to 'done' after. A retry replays only
 * pending rows, and each write is computed so that repeating it is harmless.
 */
class Journal {
  steps = new Map<string, Step>();
  constructor(private readonly db: Db, readonly mergeId: string) {}

  async load(): Promise<this> {
    const { rows } = await this.db.query<Step>('SELECT key, kind, target_id, status, before, after FROM merge_steps WHERE merge_id=$1 ORDER BY seq', [this.mergeId]);
    this.steps = new Map(rows.map((r) => [r.key, r]));
    return this;
  }
  isDone(key: string) { return this.steps.get(key)?.status === 'done'; }
  pending(kinds: StepKind[]) { return [...this.steps.values()].filter((s) => s.status === 'pending' && kinds.includes(s.kind)); }

  async add(q: Queryable, key: string, kind: StepKind, targetId: string | null, before: unknown, status: 'pending' | 'done' = 'pending', after: unknown = null) {
    await q.query(
      `INSERT INTO merge_steps (merge_id, seq, key, kind, target_id, status, before, after, done_at)
       VALUES ($1, (SELECT coalesce(max(seq), 0) + 1 FROM merge_steps WHERE merge_id=$1), $2, $3, $4, $5, $6, $7, CASE WHEN $5='done' THEN now() END)
       ON CONFLICT (merge_id, key) DO NOTHING`,
      [this.mergeId, key, kind, targetId, status, JSON.stringify(before), JSON.stringify(after)],
    );
    if (!this.steps.has(key)) this.steps.set(key, { key, kind, target_id: targetId, status, before, after });
  }

  async done(key: string, after: unknown) {
    await this.db.query("UPDATE merge_steps SET status='done', after=$3, done_at=now() WHERE merge_id=$1 AND key=$2", [this.mergeId, key, JSON.stringify(after)]);
    const s = this.steps.get(key);
    if (s) Object.assign(s, { status: 'done', after });
  }
}

const dedupe = <T,>(xs: T[]): T[] => [...new Set(xs)];

/**
 * Reads are safe to repeat, so a transient read error is retried in place (short jittered backoff)
 * instead of failing the whole job attempt. Writes are never retried here: the job retry and the
 * journal own those.
 */
export async function retryRead<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !(err instanceof HighLevelError) || !err.retryable) throw err;
      await new Promise((r) => setTimeout(r, Math.random() * Math.min(2_000, 50 * 2 ** i)));
    }
  }
}

interface Edges { contacts: Contact[]; opportunities: Opportunity[]; notes: Note[] }

async function listEdges(hl: HighLevelClient, locationId: string, companyId: string, kinds: StepKind[] = RELINK): Promise<Edges> {
  const [contacts, opportunities, notes] = await Promise.all([
    kinds.includes('contact') ? retryRead(() => hl.listContactsByCompany(locationId, companyId)) : [],
    kinds.includes('opportunity') ? retryRead(() => hl.listOpportunitiesByCompany(locationId, companyId)) : [],
    kinds.includes('note') ? retryRead(() => hl.listNotesByCompany(locationId, companyId)) : [],
  ]);
  return { contacts, opportunities, notes };
}

/** Adds a pending relink step for every edge not already journaled. Returns how many were new. */
async function journalEdges(db: Db, j: Journal, edges: Edges): Promise<number> {
  let added = 0;
  await db.tx(async (q) => {
    for (const c of edges.contacts) if (!j.steps.has(`contact:${c.id}`)) { await j.add(q, `contact:${c.id}`, 'contact', c.id, { businessIds: c.businessIds }); added++; }
    for (const o of edges.opportunities) if (!j.steps.has(`opportunity:${o.id}`)) { await j.add(q, `opportunity:${o.id}`, 'opportunity', o.id, { businessId: o.businessId }); added++; }
    for (const n of edges.notes) if (!j.steps.has(`note:${n.id}`)) { await j.add(q, `note:${n.id}`, 'note', n.id, { businessId: n.businessId }); added++; }
  });
  return added;
}

/**
 * Applies pending relink steps. Writes are computed from the record's CURRENT state (fetched by
 * listing the source company), not from the snapshot, so a concurrent edit to an unrelated link
 * on the same contact is kept. An edge no longer on the source company is marked done-skipped.
 */
async function applyRelinks(ctx: ExecCtx, j: Journal, locationId: string, fromId: string, toId: string, current?: Edges,
  nextLinks: (step: Step, cur: Contact) => string[] = (_s, cur) => dedupe(cur.businessIds.map((id) => (id === fromId ? toId : id)))) {
  const pending = j.pending(RELINK);
  if (pending.length === 0) return;
  const edges = current ?? await listEdges(ctx.hl, locationId, fromId, dedupe<StepKind>(pending.map((s) => s.kind)));
  const contacts = new Map(edges.contacts.map((c) => [c.id, c]));
  const opps = new Set(edges.opportunities.filter((o) => o.businessId === fromId).map((o) => o.id));
  const notes = new Set(edges.notes.filter((n) => n.businessId === fromId).map((n) => n.id));
  for (const step of pending) {
    await ctx.checkLease?.();
    const id = step.target_id!;
    if (step.kind === 'contact') {
      const cur = contacts.get(id);
      if (!cur) { await j.done(step.key, { skipped: 'not linked to source company any more' }); continue; }
      const businessIds = nextLinks(step, cur);
      await ctx.hl.setContactCompanies(id, businessIds);
      await j.done(step.key, { businessIds });
    } else {
      const linked = step.kind === 'opportunity' ? opps.has(id) : notes.has(id);
      if (!linked) { await j.done(step.key, { skipped: 'not linked to source company any more' }); continue; }
      await (step.kind === 'opportunity' ? ctx.hl.setOpportunityCompany(id, toId) : ctx.hl.setNoteCompany(id, toId));
      await j.done(step.key, { businessId: toId });
    }
  }
}

function countRelinks(j: Journal) {
  const counts = { contacts: 0, opportunities: 0, notes: 0, skipped: 0 };
  for (const s of j.steps.values()) {
    if (!RELINK.includes(s.kind) || s.status !== 'done') continue;
    if (s.after?.skipped) counts.skipped++;
    else if (s.kind === 'contact') counts.contacts++;
    else if (s.kind === 'opportunity') counts.opportunities++;
    else counts.notes++;
  }
  return counts;
}

async function startRun(ctx: ExecCtx, id: string, kind: 'merge' | 'undo'): Promise<MergeRow | null> {
  const m = await getMerge(ctx.db, id);
  if (!m || m.kind !== kind) throw new TerminalError(`${kind} ${id} not found`);
  if (m.status === 'completed' || m.status === 'failed') return null;
  await ctx.db.query("UPDATE merges SET status='running' WHERE id=$1 AND status='queued'", [id]);
  return m;
}

/** Runs (or resumes) a merge. Safe to call any number of times for the same merge. */
export function executeMerge(ctx: ExecCtx, mergeId: string): Promise<void> {
  return withSpan('merge.execute', { 'merge.id': mergeId }, async () => {
    const m = await startRun(ctx, mergeId, 'merge');
    if (!m) return;
    const { plan, location_id: loc, survivor_id: S, loser_id: L } = m;
    const j = await new Journal(ctx.db, m.id).load();

    // 1. Optimistic concurrency: refuse if either record changed since the user saw the preview.
    if (!j.isDone('verify')) {
      const [s, l] = await Promise.all([retryRead(() => ctx.hl.getCompany(S)), retryRead(() => ctx.hl.getCompany(L))]);
      if (!s) throw new TerminalError('survivor no longer exists', 'survivor_missing');
      if (!l) throw new TerminalError('loser no longer exists', 'loser_missing');
      if (s.updatedAt !== plan.survivorUpdatedAt || l.updatedAt !== plan.loserUpdatedAt) {
        throw new TerminalError('a company changed after the preview; preview again and resubmit', 'stale_preview');
      }
      await j.add(ctx.db, 'verify', 'verify', null, null, 'done', { ok: true });
    }

    // 2. Snapshot the loser's associations into the journal (this is also what undo replays).
    let edges: Edges | undefined;
    if (!j.isDone('snapshot_edges')) {
      edges = await listEdges(ctx.hl, loc, L);
      await journalEdges(ctx.db, j, edges);
      await j.add(ctx.db, 'snapshot_edges', 'snapshot_edges', null, null, 'done', { contacts: edges.contacts.length, opportunities: edges.opportunities.length, notes: edges.notes.length });
    }

    // 3. Re-point contacts, opportunities and notes from loser to survivor.
    await applyRelinks(ctx, j, loc, L, S, edges);

    // 4. Sweep: anything linked to the loser while we were working gets moved too.
    for (let round = 0; round < 3; round++) {
      const late = await listEdges(ctx.hl, loc, L);
      if ((await journalEdges(ctx.db, j, late)) === 0) break;
      ctx.log.info({ mergeId, round }, 'sweep found edges added during merge');
      await applyRelinks(ctx, j, loc, L, S, late);
    }

    // 5. Apply the chosen field values to the survivor.
    if (!j.isDone('update_survivor')) {
      await ctx.checkLease?.();
      const patch = survivorPatch(plan);
      if (Object.keys(patch).length > 0) await ctx.hl.updateCompany(S, patch);
      await j.add(ctx.db, 'update_survivor', 'update_survivor', S, null, 'done', patch);
    }

    // 6. Remove the loser. Deleting a missing company is a no-op, so this is safe to repeat.
    if (!j.isDone('delete_loser')) {
      await ctx.checkLease?.();
      await ctx.hl.deleteCompany(L);
      await j.add(ctx.db, 'delete_loser', 'delete_loser', L, null, 'done', { deleted: L });
    }

    // 7. Commit the outcome, audit entry and outbox event atomically.
    const relinked = countRelinks(j);
    await ctx.db.tx(async (q) => {
      const upd = await q.query("UPDATE merges SET status='completed', completed_at=now(), result=$2 WHERE id=$1 AND status='running' RETURNING id", [m.id, JSON.stringify({ relinked })]);
      if (!upd.rows[0]) return;
      await q.query('DELETE FROM merge_locks WHERE merge_id=$1', [m.id]);
      await q.query("UPDATE duplicate_candidates SET status='merged' WHERE location_id=$1 AND (company_a=$2 OR company_b=$2) AND status='open'", [loc, L]);
      await q.query('DELETE FROM company_index WHERE company_id=$1', [L]);
      await audit(q, { mergeId: m.id, locationId: loc, action: 'merge.completed', actor: m.actor, detail: { survivorId: S, loserId: L, relinked, fieldsChanged: Object.keys(survivorPatch(plan)) } });
      await emit(q, 'company.merged', S, { mergeId: m.id, survivorId: S, loserId: L, relinked });
    });
    ctx.log.info({ mergeId, relinked }, 'merge completed');
  });
}

/** Finds a company this undo created in an earlier attempt that crashed before journaling it. */
async function findRecreated(hl: HighLevelClient, loser: Company, since: Date): Promise<Company | null> {
  for (let skip = 0; ; skip += 100) {
    const page = await retryRead(() => hl.listCompanies(loser.locationId, { limit: 100, skip }));
    const hit = page.find((c) => c.name === loser.name && new Date(c.createdAt) >= since && c.id !== loser.id);
    if (hit) return hit;
    if (page.length < 100) return null;
  }
}

/** Runs (or resumes) an undo: bring back the loser, restore survivor fields, move links back. */
export function executeUndo(ctx: ExecCtx, undoId: string): Promise<void> {
  return withSpan('merge.undo', { 'merge.id': undoId }, async () => {
    const u = await startRun(ctx, undoId, 'undo');
    if (!u) return;
    const parent = (await getMerge(ctx.db, u.parent_merge_id!))!;
    const pj = await new Journal(ctx.db, parent.id).load();
    const j = await new Journal(ctx.db, u.id).load();
    const { location_id: loc, survivor_id: S, loser_id: L } = parent;
    const snapLoser = parent.snapshot.loser;

    // 1. Bring the loser back. HighLevel cannot restore a deleted record, so it is re-created with a new id.
    if (!j.isDone('recreate_loser')) {
      let loserId: string | null = null;
      let recreated = false;
      if (!pj.isDone('delete_loser') && (await retryRead(() => ctx.hl.getCompany(L)))) loserId = L;
      if (!loserId) {
        // Create is the one non-idempotent call. A pending row means an earlier attempt may have
        // created the company before failing, so only then do we search for it before creating.
        const prior = j.steps.has('recreate_loser') ? await findRecreated(ctx.hl, snapLoser, new Date(u.created_at)) : null;
        if (!j.steps.has('recreate_loser')) await j.add(ctx.db, 'recreate_loser', 'recreate_loser', L, null);
        const { id: _id, createdAt: _c, updatedAt: _u, ...fields } = snapLoser;
        loserId = prior?.id ?? (await ctx.hl.createCompany(fields)).id;
        recreated = true;
      }
      if (j.steps.has('recreate_loser')) await j.done('recreate_loser', { loserId, recreated });
      else await j.add(ctx.db, 'recreate_loser', 'recreate_loser', L, null, 'done', { loserId, recreated });
    }
    const newL: string = j.steps.get('recreate_loser')!.after.loserId;

    // 2. Restore survivor fields the merge overwrote, unless someone has edited them since.
    if (!j.isDone('restore_survivor')) {
      const applied = (pj.isDone('update_survivor') ? pj.steps.get('update_survivor')!.after : {}) as Record<CompanyField, string | null>;
      const restore: Partial<Record<CompanyField, string | null>> = {};
      const skipped: string[] = [];
      if (Object.keys(applied).length > 0) {
        const cur = await retryRead(() => ctx.hl.getCompany(S));
        if (!cur) throw new TerminalError('survivor no longer exists', 'survivor_missing');
        for (const [f, v] of Object.entries(applied) as [CompanyField, string | null][]) {
          if ((cur[f] ?? null) === v) restore[f] = parent.plan.decisions.find((d) => d.field === f)!.survivorValue;
          else skipped.push(f);
        }
        if (Object.keys(restore).length > 0) await ctx.hl.updateCompany(S, restore);
      }
      await j.add(ctx.db, 'restore_survivor', 'restore_survivor', S, null, 'done', { restored: restore, skippedChangedSinceMerge: skipped });
    }

    // 3. Move links back: one pending step per link the merge actually moved.
    if (!j.isDone('snapshot_edges')) {
      await ctx.db.tx(async (q) => {
        for (const s of pj.steps.values()) {
          if (RELINK.includes(s.kind) && s.status === 'done' && !s.after?.skipped) await j.add(q, s.key, s.kind, s.target_id, s.before);
        }
        await j.add(q, 'snapshot_edges', 'snapshot_edges', null, null, 'done', {});
      });
    }
    await applyRelinks(ctx, j, loc, S, newL, undefined, (step, cur) => {
      const original: string[] = step.before.businessIds;
      // Keep the survivor only if the contact had it before the merge; put the loser back if it had that.
      const next = cur.businessIds.filter((id) => id !== S || original.includes(S));
      if (original.includes(L)) next.push(newL);
      return dedupe(next);
    });

    // 4. Commit.
    const relinked = countRelinks(j);
    await ctx.db.tx(async (q) => {
      const upd = await q.query("UPDATE merges SET status='completed', completed_at=now(), result=$2 WHERE id=$1 AND status='running' RETURNING id", [u.id, JSON.stringify({ restoredLoserId: newL, relinked })]);
      if (!upd.rows[0]) return;
      await q.query('UPDATE merges SET undone_by=$2 WHERE id=$1', [parent.id, u.id]);
      await q.query('DELETE FROM merge_locks WHERE merge_id=$1', [u.id]);
      await audit(q, { mergeId: parent.id, locationId: loc, action: 'undo.completed', actor: u.actor, detail: { undoId: u.id, restoredLoserId: newL, relinked, restore: j.steps.get('restore_survivor')!.after } });
      await emit(q, 'company.merge_undone', S, { mergeId: parent.id, undoId: u.id, survivorId: S, restoredLoserId: newL });
    });
    ctx.log.info({ undoId, restoredLoserId: newL }, 'undo completed');
  });
}
