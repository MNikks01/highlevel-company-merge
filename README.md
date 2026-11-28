# 03. Implementation & Demo Guide: HighLevel company merge

Finds duplicate companies in a HighLevel account, previews a field-by-field merge, re-links contacts, deals and notes to the surviving company, and can undo it. Built as a standalone add-on, because HighLevel is closed source. **Docs:** [01 Product Opportunity Brief](docs/01-product-opportunity-brief.md) · [02 Technical Design](docs/02-technical-design.md) · this page.

## What is implemented

- **Detection:** normalization, blocking and an explainable score with disagreement weights. Scans run as background jobs.
- **Merge:** preview with per-field override, idempotent requests, per-company locks, a resumable step journal, a sweep for links added mid-merge, and dedupe of multi-company contact links.
- **Undo:** restores the loser, survivor fields (unless edited since) and links, inside a configurable window. A half-failed merge can be undone too.
- **Platform:** Postgres job queue (leases, fencing, backoff, dead-letter), transactional outbox, audit log, JSON logs with trace ids, Prometheus `/metrics`, OpenTelemetry traces, optional API key. Every role serves health checks.
- **Runs without credentials:** sandbox mode is a fake HighLevel account in Postgres, with fault injection. Seed data has known duplicates plus hard cases (brand branches sharing a website, name-only copies).
- **Minimal UI** (`/`): scan, review, preview, merge, undo.

**What does not work yet:** live mode can scan and preview against the real API (Businesses endpoints, from the public docs), but it **refuses to run merges**. The public endpoints for listing and re-linking contacts, opportunities and notes by company were not verified, and guessing write endpoints could corrupt data.

## Run it locally

No Docker, no database install. This uses embedded Postgres (PGlite):

```bash
npm ci
npm run dev            # http://localhost:3000, then click "Seed sandbox" and "Scan for duplicates"
```

Full stack (Postgres 16, API, 2 workers, Jaeger at :16686):

```bash
docker compose up --build -d          # API_PORT=3088 if 3000 is taken
BASE=http://localhost:3000 scripts/smoke.sh   # seed → scan → merge → undo → audit
```

Checks: `npm run check` (lint, typecheck, tests), `npm run eval -- 10000` (detection quality), `npm run chaos -- 3000 150 0.2` (merges under injected failures). Settings are in [.env.example](.env.example).

## Demo

No hosted demo yet. Screenshots from the sandbox:

| Review and preview | Merge, then undo |
|---|---|
| ![Preview](docs/img/review-and-preview.jpg) | ![Merge and undo](docs/img/merge-and-undo.jpg) |

## Test results (2026-11-28, local machine)

| Check | Result |
|---|---|
| Unit, integration and API tests (Vitest, embedded Postgres) | **39 passed**. Covers crash between write and journal, retries through 429/503, stale preview, link added mid-merge, concurrent merge (409), undo that keeps later edits, undo after a half-failed merge, lease fencing, rate limiting, CSP and header validation |
| Detection eval, 10,000 seeded companies, threshold 0.6, 3 seeds | precision **0.994 to 0.998**, recall **0.883 to 0.894**. Misses are mostly name-only copies, which the seed creates on purpose |
| Chaos: 150 merges + 30 undos, 2 workers, **20%** of API calls failing | 180 of 180 completed. 118 jobs needed retries, at most 7 attempts. **0** broken invariants (no dangling or duplicate links, no leftover locks) |
| Docker Compose on Postgres 16, API + 2 workers | `scripts/smoke.sh` passed. Traces show one span per HighLevel call in Jaeger |
| Scan of 10,000 companies through the API | about 2 s on a laptop |

All detection numbers come from **synthetic data**. They show the method works and guard against regressions. They say nothing yet about real HighLevel accounts.

## Known limitations and next steps

1. **Live merges are disabled** until the association endpoints are confirmed with a real Marketplace app and token. Next: build an OAuth install flow per location and wire those endpoints.
2. **Undo re-creates the copy with a new id.** Anything outside contacts, deals and notes that pointed at the old id is not restored (tasks, appointments, workflow references, custom fields).
3. **Custom fields, tags and owners are not merged.** Only the standard business fields are.
4. **Field choice uses record-level recency** because per-field timestamps are not available. The preview shows this, and users can override it.
5. **Link writes are read-then-write**, without conditional updates. There is a small race window if someone edits the same contact during a merge.
6. **Detection runs in memory per location.** That is fine at 10k companies. Beyond that, move to `pg_trgm` and incremental scans.
7. **Not deployed, and no load test with production-like latency.** The outbox publisher only logs.
8. **Auth is one shared API key** (required in live mode). There are no per-user identities yet, so the audit log's actor is self-reported. The fix is per-location OAuth.
