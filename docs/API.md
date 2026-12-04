# Admin API reference

Target contract: nuit-info-2026 plan section 8. The admin API runs in `admin-api` (Python), served by Caddy at `http://localhost/` and reachable on one public host via `SITE_ADDRESS`.

All endpoints except `GET /healthz` require a session cookie obtained from `POST /auth/login`. Credentials come from `.env` (`ADMIN_USER` / `ADMIN_PASSWORD`) and are **demo only** — never commit `.env`.

## Authentication

### POST /auth/login

| | |
|---|---|
| Body | `{"username": "<ADMIN_USER>", "password": "<ADMIN_PASSWORD>"}` (JSON) |
| Auth | None |
| Success | `200` + sets an HTTP-only session cookie (`session_id`) |
| Failure | `401` invalid credentials |

The cookie is sent automatically by the admin UI on subsequent calls. `/healthz` is unauthenticated (used by Caddy and the demo check).

## Errors list

### GET /api/errors

| | |
|---|---|
| Query | `from` (ISO 8601), `to` (ISO 8601), `component` (`api|worker|web|postgres|webserver|upstream:*`), `level` (`warn|error|fatal`), `q` (free text on message), `group` (`0` = events, `1` = groups), `limit` (default 50), `cursor` (pagination token) |
| Default window | Last 24 h |
| Presets | 1 h / 24 h / 7 d |
| Auth | Session cookie |
| Success | `200` `{ "errors": [...], "next_cursor": "..." or null }` |
| Example row | `{ "id": 42, "occurred_at": "2026-12-03T15:45:12.123Z", "ingested_at": "...", "source": "backend", "component": "api", "level": "error", "error_type": "ConnectionError", "message": "Failed to create order: connection refused", "http": { "method": "POST", "path": "/orders", "status": 500, "duration_ms": 1203 }, "request_id": "7f3c1d9e-…", "fingerprint": "…" } |

### GET /api/errors/:id

| | |
|---|---|
| Path | `:id` = error_events primary key |
| Auth | Session cookie |
| Success | `200` full detail incl. `stack`, `raw` JSON, `db_statement`, `sqlstate`, `http` object |
| Failure | `404` unknown id |

## Grouping

### GET /api/groups

| | |
|---|---|
| Query | `from`, `to`, `status` (`new|ack|resolved`) |
| Auth | Session cookie |
| Success | `200` `[ { "fingerprint": "...", "component": "api", "title": "...", "first_seen": "...", "last_seen": "...", "occurrences": 3, "status": "new" } ]` |

### PATCH /api/groups/:fingerprint

| | |
|---|---|
| Path | `:fingerprint` = group primary key |
| Body | `{"status": "ack", "note": "…"}` (JSON) |
| Auth | Session cookie |
| Success | `200` updated group row |
| Allowed status | `new`, `ack`, `resolved` |
| Failure | `400` bad status; `404` unknown fingerprint |

## Trace and topology

### GET /api/trace/:request_id

| | |
|---|---|
| Path | `:request_id` = correlation id from Contract B |
| Auth | Session cookie |
| Success | `200` `[ { "occurred_at": "...", "source": "backend", "component": "api", "level": "error", "message": "…" } ]` ordered by time across components |
| Purpose | Reconstruct one request's journey: browser → API → database |

### GET /api/topology

| | |
|---|---|
| Query | `from`, `to` |
| Auth | Session cookie |
| Success | `200` per-component status: `red` (≥ 1 fatal or ≥ 5 errors), `amber` (1–4 errors), `green` (none), `grey` (never reported) |
| Probable origin | On a `request_id` with events in ≥ 2 components, the earliest component is marked on the edge as "probable origin" |

## Dev handover

### GET /api/bugreport/:id

| | |
|---|---|
| Path | `:id` = error_events primary key |
| Auth | Session cookie |
| Success | `200` `text/markdown` bug report matching plan section 8: when, component, level, message, request_id, trace link, HTTP, SQL (if any), occurrences since first_seen, stack |

## Health

### GET /healthz

| | |
|---|---|
| Auth | None |
| Success | `200` `ok` |
| Used by | Caddy reverse-proxy check and the demo acceptance test |

## Notes

- `request_id` is **never** a Loki label (low-cardinality only: `source`, `component`, `level`). It travels as a field inside log lines and as the `X-Request-ID` header.
- `obs-db` is a dedicated Postgres container; it stays available even if the app database fails.
- Pagination uses `source_hash`-ordered cursors; the 60 s Loki overlap plus `source_hash` dedupe makes late delivery harmless.
