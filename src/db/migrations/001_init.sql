-- Local index of companies pulled from HighLevel, used for duplicate detection.
CREATE TABLE company_index (
  company_id   text PRIMARY KEY,
  location_id  text NOT NULL,
  name         text NOT NULL,
  norm_name    text NOT NULL,
  domain       text,
  phone        text,
  address_key  text,
  updated_at   timestamptz NOT NULL,
  synced_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX company_index_location ON company_index (location_id);

CREATE TABLE duplicate_candidates (
  id           bigserial PRIMARY KEY,
  location_id  text NOT NULL,
  company_a    text NOT NULL,
  company_b    text NOT NULL,
  score        double precision NOT NULL,
  reasons      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'merged', 'dismissed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, company_a, company_b),
  CHECK (company_a < company_b)
);

-- One row per merge or undo. The plan and snapshot make it auditable and reversible.
CREATE TABLE merges (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN ('merge', 'undo')),
  parent_merge_id  uuid REFERENCES merges (id),
  location_id      text NOT NULL,
  survivor_id      text NOT NULL,
  loser_id         text NOT NULL,
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  idempotency_key  text NOT NULL UNIQUE,
  plan             jsonb NOT NULL,
  snapshot         jsonb,
  result           jsonb,
  error            text,
  actor            text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  undone_by        uuid REFERENCES merges (id)
);
CREATE INDEX merges_location ON merges (location_id, created_at DESC);

-- Step journal: every external side effect is a row. Retries skip rows already 'done'.
CREATE TABLE merge_steps (
  merge_id   uuid NOT NULL REFERENCES merges (id),
  seq        int NOT NULL,
  key        text NOT NULL,
  kind       text NOT NULL,
  target_id  text,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  before     jsonb,
  after      jsonb,
  done_at    timestamptz,
  PRIMARY KEY (merge_id, key)
);

-- At most one in-flight merge/undo may touch a company.
CREATE TABLE merge_locks (
  company_id  text PRIMARY KEY,
  merge_id    uuid NOT NULL REFERENCES merges (id),
  locked_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE jobs (
  id               bigserial PRIMARY KEY,
  kind             text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
  attempts         int NOT NULL DEFAULT 0,
  max_attempts     int NOT NULL DEFAULT 8,
  run_at           timestamptz NOT NULL DEFAULT now(),
  locked_by        text,
  lease_until      timestamptz,
  idempotency_key  text NOT NULL UNIQUE,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at) WHERE status = 'queued';
CREATE INDEX jobs_leases ON jobs (lease_until) WHERE status = 'running';

-- Transactional outbox: written in the same transaction as the state change it announces.
CREATE TABLE outbox (
  id            bigserial PRIMARY KEY,
  topic         text NOT NULL,
  key           text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

-- Append-only audit trail.
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  merge_id     uuid REFERENCES merges (id),
  location_id  text NOT NULL,
  action       text NOT NULL,
  actor        text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}',
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_merge ON audit_log (merge_id, id);

-- Sandbox: a fake HighLevel account so the service runs without credentials.
-- Shapes follow the public Businesses API fields; contacts may link to several companies.
CREATE TABLE sandbox_companies (
  id           text PRIMARY KEY,
  location_id  text NOT NULL,
  name         text NOT NULL,
  phone        text,
  email        text,
  website      text,
  address      text,
  city         text,
  state        text,
  postal_code  text,
  country      text,
  description  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sandbox_companies_location ON sandbox_companies (location_id);

CREATE TABLE sandbox_contacts (
  id            text PRIMARY KEY,
  location_id   text NOT NULL,
  name          text NOT NULL,
  business_ids  text[] NOT NULL DEFAULT '{}',
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sandbox_contacts_business ON sandbox_contacts USING gin (business_ids);

CREATE TABLE sandbox_opportunities (
  id           text PRIMARY KEY,
  location_id  text NOT NULL,
  name         text NOT NULL,
  business_id  text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sandbox_opportunities_business ON sandbox_opportunities (business_id);

CREATE TABLE sandbox_notes (
  id           text PRIMARY KEY,
  location_id  text NOT NULL,
  body         text NOT NULL,
  business_id  text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sandbox_notes_business ON sandbox_notes (business_id);
