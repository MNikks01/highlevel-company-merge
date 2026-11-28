# 02. Technical Design: company merge service

A standalone TypeScript service that sits next to HighLevel and talks to it through its public API. It runs without credentials in **sandbox mode**, where a Postgres-backed fake HighLevel account stands in for the real API.

## Architecture

```mermaid
flowchart LR
  UI[Review UI<br/>web/index.html] --> API
  Client[Other clients] --> API
  subgraph Service
    API[API role<br/>Fastify + zod]
    W1[Worker role x N<br/>job runner]
    Relay[Outbox relay]
  end
  API -- "merge rows, jobs,<br/>audit (one tx)" --> PG[(Postgres)]
  W1 -- "claim: FOR UPDATE<br/>SKIP LOCKED + lease" --> PG
  W1 -- "step journal" --> PG
  W1 -- "read / write companies,<br/>contacts, deals, notes" --> HL[HighLevel API<br/>or sandbox]
  Relay -- "unpublished events" --> PG
  Relay --> Events[company.merged …<br/>log / webhook / Kafka]
  API & W1 -. "OTLP traces" .-> Jaeger
  API & W1 -. "/metrics" .-> Prom[Prometheus]
```

One image, three roles (`ROLE=api|worker|all`). The API never calls HighLevel to *write*. It records intent and enqueues a job in the same transaction. Workers do every external write.

## Components

| Module | Responsibility |
|---|---|
| `dedupe/normalize.ts`, `score.ts` | Normalize name, domain, phone and address. Block, then score pairs with reasons. |
| `dedupe/scan.ts` | Page through HighLevel companies into `company_index`, then replace the location's open candidates. |
| `merge/plan.ts` | Per-field conflict resolution and the survivor patch. Pure functions. |
| `merge/service.ts` | Accept a merge or undo request: validate, lock companies, write the row, enqueue, audit. Idempotent. |
| `merge/executor.ts` | Run or resume a merge or undo from its step journal. |
| `jobs/queue.ts`, `worker.ts` | Postgres job queue: leases, heartbeats, fencing, full-jitter backoff, dead-letter status. |
| `jobs/outbox.ts` | Publish committed events at least once. |
| `highlevel/http.ts`, `sandbox.ts` | Live client (token bucket, timeouts, error classes) and the sandbox with fault injection. |
| `obs/*` | pino JSON logs with `trace_id`, Prometheus metrics, OpenTelemetry spans. |

## Data model (Postgres)

| Table | Purpose | Key constraints |
|---|---|---|
| `company_index` | Normalized copy of companies for matching | PK `company_id` |
| `duplicate_candidates` | Scored pairs with reasons, status `open/merged/dismissed` | UNIQUE `(location_id, company_a, company_b)`, `company_a < company_b` |
| `merges` | One row per merge or undo: plan, snapshot of both records, result, actor | UNIQUE `idempotency_key` |
| `merge_steps` | Journal of every external write, with `before` and `after` state | PK `(merge_id, key)` |
| `merge_locks` | At most one in-flight merge or undo per company | PK `company_id` |
| `jobs` | Queue: `status, attempts, run_at, locked_by, lease_until` | UNIQUE `idempotency_key`, partial indexes on ready and leased |
| `outbox`, `audit_log` | Events written in the same transaction as the change; append-only audit trail | |

## API contracts

| Method and path | Purpose | Notes |
|---|---|---|
| `POST /v1/locations/:id/scans` | Start a scan job | 202 `{jobId}` |
| `GET /v1/locations/:id/duplicates?status=open` | Candidates with score and reasons | Paged |
| `POST /v1/merges/preview` | `{locationId, companyA, companyB}` or explicit survivor/loser, optional `overrides` | Returns plan and association counts |
| `POST /v1/merges` | `{locationId, survivorId, loserId, overrides}` | `Idempotency-Key` header. 202 new, 200 replay, 409 company busy |
| `GET /v1/merges/:id`, `/audit` | Status, steps, result; audit entries | |
| `POST /v1/merges/:id/undo` | Undo inside the window | 202, 409 if still running, 410 after the window |
| `GET /healthz`, `/readyz`, `/metrics` | Served by every role | |

Bodies are validated with zod at the edge. An optional bearer `API_KEY` protects `/v1/*` (constant-time compare).

## Critical workflows

**Detection.** Blocking keys are domain, phone, the first 4 letters of the name, its first token and its last token (the last one catches typos at the start). Within each block, pairs are scored additively. Agreement adds weight: domain 0.45, phone 0.25, address 0.15, and name 0.45 × trigram similarity. Disagreement on a field both records have subtracts weight: phone −0.15, address −0.10. Pairs at or above 0.6 become candidates. Blocks over 200 records (generic words) are skipped and counted.

**Merge** (`executeMerge`), each step journaled and skipped on resume:

1. **verify.** Both companies still have the `updatedAt` seen at preview. If not, it fails as a terminal `stale_preview` error, and the user previews again.
2. **snapshot_edges.** List the loser's contacts, deals and notes. Write one *pending* step per link, holding its prior state.
3. **relink.** Re-list the loser's links, then write each pending one. Contacts get `businessIds` with the loser swapped for the survivor and deduped. The write is computed from the *current* links, so a concurrent unrelated link survives. A link no longer on the loser is marked done and skipped.
4. **sweep.** Re-list up to 3 times. Links added to the loser during the merge are moved too.
5. **update_survivor.** Patch only the fields where the chosen value differs.
6. **delete_loser.** A 404 counts as already deleted.
7. **finalize.** One transaction sets the merge to completed, releases locks, closes candidates, writes the audit entry and the `company.merged` outbox event.

**Undo** re-creates the loser from the snapshot. HighLevel cannot undelete, so the restored copy gets a new id. If the merge failed before deleting the loser, the original is reused. Undo restores survivor fields *only if they still hold the merged value*. Fields edited since are skipped and recorded. Then it moves each link the merge moved back to the restored copy, keeping the survivor link if the contact had it before.

## Failure handling

| Failure | Behaviour |
|---|---|
| 429, 5xx, network or timeout | Retryable. Reads retry in place (4 tries, jittered). The job retries with full-jitter backoff up to `JOB_MAX_ATTEMPTS`, then goes `dead`, and the merge is marked `failed` with its locks released. |
| 4xx, stale preview, missing company | Terminal. No retry. Failed merges keep their journal, so they can be undone. |
| Worker crash mid-merge | Lease expires, the reaper re-queues, another worker resumes from the journal. If a write landed but its step was not marked done, the re-run finds the link already moved and skips it (tested). |
| Two workers on one job | Every job update is fenced on `locked_by`. A worker whose heartbeat fails stops before its next write (`LeaseLostError`). Finalize is a guarded `UPDATE … WHERE status='running'`, so only one commit wins. |
| Duplicate HTTP request | Same idempotency key returns the same merge (200). Jobs are unique on `merge:<id>`. |
| Concurrent merges on one company | `merge_locks` insert fails, 409 with the holder's merge id. |
| Crash right after re-creating the loser | A pending `recreate_loser` step tells the retry to look for its own earlier create before creating again. |
| Event delivery | Outbox in the same transaction, at least once. Consumers dedupe on event id. |

## Security

- **Auth:** a bearer `API_KEY` on `/v1/*` (constant-time compare). It is **required in live mode**; the service refuses to start without it. Sandbox mode may run open for local demos.
- **Input:** bodies, params and headers are zod-validated, and `Idempotency-Key` and `X-Actor` are capped at 200 safe characters. SQL is parameterized everywhere.
- **Tenant scoping:** a merge only proceeds if both companies belong to the location in the request.
- **Abuse:** per-client limit on `/v1` (`RATE_LIMIT_PER_MINUTE`, default 300), and a 1 MB body cap.
- **Browser:** the UI is served with a hash-only CSP (no `unsafe-inline`), `X-Frame-Options: DENY`, `nosniff` and `no-store`. Every value is HTML-escaped before rendering.
- **Secrets and runtime:** secrets come only from env, logs redact `authorization`, and 500 errors return a request id, never a stack. Containers run as non-root.
- **Supply chain:** CI runs `npm audit` (high or critical fails the build), a CodeQL scan and a Trivy image scan. Dependabot updates npm, Actions and the base image.
- **Not done yet:** there is one shared key, so `X-Actor` in the audit log is self-reported and every key holder can reach every location. The fix is the Marketplace OAuth install flow, with one token per location and HighLevel user roles checked on each request. The rate limit is per instance, so it should move to Redis or the gateway when running several API replicas.

## Scalability

- **Queue:** `SKIP LOCKED` lets N workers claim without blocking, and work is partitioned per merge. Postgres is transactional with the domain writes, which avoids dual writes. The outbox relay is the seam to Kafka when fan-out or volume outgrows Postgres.
- **API limits:** the live client holds a token bucket (`HIGHLEVEL_RPS`, which should be set to HighLevel's documented limits; those were not verified here).
- **Detection:** in-memory blocking per location took about 0.4 s for 10,000 companies (about 150,000 scored pairs). For much larger locations, move blocking into Postgres (`pg_trgm` GIN index) and scan incrementally from `updatedAt`.

## Key trade-offs

| Decision | Why | Cost |
|---|---|---|
| Step journal (resumable saga) instead of compensating each failure | Each write is idempotent from its journal row, so retry is the only recovery path to get right | More rows per merge |
| Postgres queue, not Kafka or RabbitMQ | One store, transactional enqueue, simple to run | Throughput ceiling far above this workload, but real |
| "Newest record wins" per field | HighLevel exposes record-level `updatedAt`, not per-field timestamps | Can pick a typo'd name from a newer copy, so the preview lets users override |
| Re-create on undo | The public API has no restore | The restored copy has a new id; references held outside contacts, deals and notes are not restored |
| Disagreement weights in scoring | Brand branches share websites | A real duplicate with a changed phone scores lower |
| Live write endpoints for links left unimplemented | Not verified in public docs; guessing could corrupt data | Live mode can detect and preview, not execute |
