-- Contract C — error store schema (plan section 7).
-- Applied by Postgres on first boot via docker-entrypoint-initdb.d.
-- obs-db is a dedicated store so it survives an app-database failure.

CREATE TABLE error_events (
  id            BIGSERIAL PRIMARY KEY,
  occurred_at   TIMESTAMPTZ NOT NULL,
  ingested_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  source        TEXT NOT NULL CHECK (source IN ('backend','frontend','database','webserver')),
  component     TEXT NOT NULL,
  level         TEXT NOT NULL CHECK (level IN ('warn','error','fatal')),
  error_type    TEXT,
  message       TEXT NOT NULL,
  stack         TEXT,
  request_id    TEXT,
  session_id    TEXT,
  http_method   TEXT,
  http_path     TEXT,
  http_status   INT,
  duration_ms   INT,
  sqlstate      TEXT,
  db_statement  TEXT,
  fingerprint   TEXT NOT NULL,
  raw           JSONB NOT NULL,
  source_hash   TEXT NOT NULL UNIQUE      -- dedupe: INSERT … ON CONFLICT DO NOTHING
);
CREATE INDEX ON error_events (occurred_at DESC);
CREATE INDEX ON error_events (component, occurred_at DESC);
CREATE INDEX ON error_events (fingerprint, occurred_at DESC);
CREATE INDEX ON error_events (request_id) WHERE request_id IS NOT NULL;

CREATE TABLE error_groups (
  fingerprint  TEXT PRIMARY KEY,
  component    TEXT NOT NULL,
  title        TEXT NOT NULL,
  first_seen   TIMESTAMPTZ NOT NULL,
  last_seen    TIMESTAMPTZ NOT NULL,
  occurrences  INT NOT NULL DEFAULT 1,
  status       TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','ack','resolved')),
  note         TEXT
);

CREATE TABLE ingest_cursor (
  stream      TEXT PRIMARY KEY,
  last_ts_ns  BIGINT NOT NULL
);

-- Retention: the ingestor runs hourly
--   DELETE FROM error_events WHERE occurred_at < now() - interval '7 days'
-- and removes error_groups with no remaining events. Loki retention is 168 h.
