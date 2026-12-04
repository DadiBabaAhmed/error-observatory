#!/usr/bin/env python3
"""Generates docs/GENERAL_PROJECT_CONFIG.md (plan task P2-08, deliverable D2).

Line ranges are computed from the code, so they stay exact: rerun after any change.
  python3 scripts/gen_general_project_config.py                    # local links (path#Lx-Ly)
  python3 scripts/gen_general_project_config.py --repo-url https://github.com/OWNER/REPO
      -> GitHub permalinks pinned to the current commit (push that commit first)
Standard library only.
"""
import argparse
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "docs" / "GENERAL_PROJECT_CONFIG.md"

# (file, start pattern, end pattern or None for "to end of file", role, what it logs / forwards)
# The block runs from the first line matching `start` to the first later line matching `end`.
ENTRIES = [
    # ---------------------------------------------------------------- P2-01
    ("P2-01", "backend/src/observability/logger.ts", r"^export type LogLevel", r"^export interface LogFields",
     "Contract A types: levels, components (`upstream:<name>`), byte limits, the 10-key record",
     "Defines the exact shape of every line in `app.json`"),
    ("P2-01", "backend/src/observability/logger.ts", r"^export function createLogger", r"^function sanitizeObject",
     "`createLogger()` with `warn/error/fatal`; builds the record; never throws",
     "One JSON line per call → `/var/log/app/app.json` → Alloy `source=backend`"),
    ("P2-01", "backend/src/observability/sanitize.ts", r"^export const SENSITIVE_KEY", r"^export function scrubSecrets",
     "Redaction rule `/pass|token|secret|authorization|cookie|key/i` and free-text secret patterns",
     "Replaces values with `[REDACTED]`"),
    ("P2-01", "backend/src/observability/sanitize.ts", r"^export function truncateUtf8", None,
     "UTF-8 byte truncation (message 2 KB, stack 8 KB) and recursive, non-mutating sanitize",
     "Bounded, secret-free `http` / `context` / `message` / `stack`"),
    ("P2-01", "backend/src/observability/error-info.ts", r"^export function describeError", None,
     "Anything thrown → `error_type` (class name), stack with `cause` chain, code",
     "SQLSTATE / errno into `context.error_code`"),
    ("P2-01", "backend/src/observability/file-sink.ts", r"^export function createFileSink", None,
     "Synchronous append to `LOG_FILE`, opened at startup; stderr fallback",
     "Writes `app.json`; a `fatal` line is on disk before exit"),
    ("P2-01", "backend/src/observability/index.ts", r"^export const logger", r"^\}\);",
     "The app-wide logger, wired to the request context",
     "—"),
    ("P2-01", "backend/src/config.ts", r"^function readComponent", r"^export const config",
     "Env validation: `LOG_FILE`, `LOG_COMPONENT`, timeouts, debug flag, upstream URL",
     "Bad config fails at startup (→ `stderr.log`)"),
    # ---------------------------------------------------------------- P2-02
    ("P2-02", "backend/src/observability/request-context.ts", r"^const storage", None,
     "AsyncLocalStorage store; only lowercase UUIDs accepted",
     "`request_id` for every log line and SQL comment of the request"),
    ("P2-02", "backend/src/observability/request-id.middleware.ts", r"^export function requestIdMiddleware", None,
     "Contract B 1–2: read or create `X-Request-ID`, return it, run the request in its context",
     "`X-Request-ID` response header"),
    ("P2-02", "backend/src/app.ts", r"^  // Order matters", r"^  app.use\(express.json",
     "Middleware order: request ID first, then failure capture, then body parsing",
     "—"),
    # ---------------------------------------------------------------- P2-03
    ("P2-03", "backend/src/observability/error-handler.ts", r"^export function errorHandler", None,
     "Last middleware: logs each failure once (4xx warn, 5xx error), JSON answer with `request_id`, no stack to the client",
     "`component=api` lines with `http.*`; replaces Express's stderr printing"),
    ("P2-03", "backend/src/observability/process-handlers.ts", r"^export function installProcessHandlers", None,
     "`uncaughtException` / `unhandledRejection` → `fatal` then exit 1; SIGTERM/SIGINT graceful",
     "`level=fatal` lines"),
    ("P2-03", "backend/src/server.ts", r"^// Anything thrown before", r"^installProcessHandlers",
     "Graceful shutdown and handler installation before anything else runs",
     "—"),
    ("P2-03", "backend/docker-entrypoint.sh", r"^set -eu", None,
     "Container level: app stdout/stderr appended to `/var/log/app/stderr.log`",
     "Crashes before the logger exists → Alloy `stream=stderr`"),
    ("P2-03", "backend/Dockerfile", r"^FROM node:22-alpine$", None,
     "Production image (frontend + API), runs as `node`, entrypoint above",
     "—"),
    # ---------------------------------------------------------------- P2-04
    ("P2-04", "backend/src/observability/http-failures.middleware.ts", r"^export function httpFailureMiddleware", None,
     "Every 5xx without an exception, and requests over `REQUEST_TIMEOUT_MS` (answered 504)",
     "`error_type=\"HTTP 5xx\"` or `Timeout`, with method, path (no query), status, duration"),
    ("P2-04", "backend/src/observability/http-info.ts", r"^export function httpInfo", None,
     "Contract A `http` object (path without query string)", "—"),
    ("P2-04", "backend/src/observability/upstream-client.ts", r"^export function createUpstreamClient", None,
     "Wrapper for third-party APIs: timeout, network error, 5xx; forwards `X-Request-ID`",
     "`component=upstream:<name>`, `error_type` Timeout / NetworkError / `HTTP 5xx`"),
    ("P2-04", "backend/src/observability/logged-errors.ts", r"^const logged", None,
     "Marks errors already logged so the error handler does not log them twice", "—"),
    ("P2-04", "backend/src/server.ts", r"^const payments", r"^\}\);",
     "The `payments` upstream client (`UPSTREAM_PAYMENTS_URL`)", "—"),
    # ---------------------------------------------------------------- P2-05
    ("P2-05", "backend/src/observability/sql-comment.ts", r"^export function withRequestIdComment", None,
     "`CorrelatedClient`: prefixes every query with `/* request_id=<uuid> */` (pool, clients, transactions)",
     "PostgreSQL jsonlog `statement` carries the ID → P3 regex `request_id=([0-9a-f-]{36})`"),
    ("P2-05", "backend/src/db.ts", r"^export const pool", r"^\}\);\n?$",
     "Pool with `application_name` and `CorrelatedClient`; idle-connection errors logged",
     "jsonlog `application_name=api`"),
    # ---------------------------------------------------------------- P2-06
    ("P2-06", "frontend/src/telemetry.ts", r"^let instance", None,
     "Official Grafana Faro Web SDK; errors only; `reportApiFailure()`",
     "POST `/collect` → Alloy `faro.receiver` → `source=frontend`, `context.request_id`"),
    ("P2-06", "frontend/src/api.ts", r"^export async function request", r"^export function listOrders",
     "Every call sends its own `X-Request-ID`; 5xx and network errors reported with the server's ID",
     "Faro exception `ApiError` with `context.request_id`, `context.http_status`"),
    ("P2-06", "frontend/src/request-id.ts", r"^export function newRequestId", None,
     "UUID v4 that also works on a plain-HTTP demo host", "—"),
    ("P2-06", "frontend/src/main.ts", r"^// First, so errors", r"^setFailureReporter",
     "Faro initialised before anything else; API failures wired to Faro", "—"),
    # ---------------------------------------------------------------- P2-07
    ("P2-07", "backend/src/routes/debug.ts", r"^export function createDebugRouter", None,
     "`/debug/boom`, `/debug/sql-fail`, `/debug/timeout`, `/debug/upstream-500`, mock payments API",
     "One predictable error each (see the table in section 3)"),
    ("P2-07", "backend/src/app.ts", r"^  if \(deps.enableDebugRoutes\)", None,
     "Debug routes mounted only when `ENABLE_DEBUG_ROUTES=true` (default off in production)", "—"),
    ("P2-07", "frontend/index.html", r"<fieldset>", r"</fieldset>",
     "Demo buttons: **Throw frontend error** + one per debug scenario", "—"),
    ("P2-07", "frontend/src/main.ts", r"^// P2-07 demo controls", r"^void refresh",
     "Button handlers (the throw is uncaught on purpose so Faro captures it)", "Faro `type=Error` exception"),
    # ---------------------------------------------------------------- stack wiring
    ("Stack", "docker-compose.yml", r"^  app-logs-init:", r"^volumes:",
     "`app` service (build, `app-logs` volume, env) and the volume-permission helper",
     "`app.json` + `stderr.log` in the `app-logs` volume that Alloy reads"),
    ("Stack", "docker-compose.yml", r"^      - ./db/init", r"^      - log_timezone=UTC",
     "App DB: schema on first boot; jsonlog in UTC", "PostgreSQL JSON log with UTC timestamps"),
    ("Stack", "proxy/Caddyfile", r"# General project \(P2\)", r"^\t\}",
     "`/app/*` → `app:3000`, same origin as `/collect`", "Caddy access log for app 5xx (`source=webserver`)"),
    ("Stack", "scripts/e2e_p2.sh", r"^set -uo pipefail", None,
     "End-to-end acceptance on the running stack", "—"),
]

SECTIONS_BEFORE = """# General project — instrumentation map (P2)

> Generated by `scripts/gen_general_project_config.py` on commit `{commit}`. Do not edit by hand:
> rerun the script after any code change{permalink_note}.

The general project (`backend/`, `frontend/`, `db/`) is a small orders app. P2 instruments it so
every error reaches the observability stack in the formats of the plan's contracts A and B.

## 1. What the app emits, and where it goes

| Output | Written by | Collected by (P1) | Loki labels | Contract |
|---|---|---|---|---|
| `/var/log/app/app.json` (one JSON object per line) | backend logger | Alloy `local.file_match "app"` | `source=backend`, `component`, `level` | A |
| `/var/log/app/stderr.log` | container entrypoint (stdout + stderr) | Alloy `local.file_match "stderr"` | `source=backend`, `stream=stderr` | — |
| PostgreSQL `pg-*.json`, statements prefixed `/* request_id=… */`, `application_name=api` | P1 `db` flags + P2 SQL comment | Alloy `local.file_match "pg"` | `source=database` | B 3–4 |
| `POST /collect` (Faro exceptions with `context.request_id`) | browser, Faro SDK | Alloy `faro.receiver` | `source=frontend`, `component=web` | B 5 |
| Caddy access log, 5xx on `/app/*` | Caddy | Alloy `local.file_match "web"` | `source=webserver` | — |

`request_id` travels browser → `X-Request-ID` header → AsyncLocalStorage → every log line and SQL
statement of the request → `X-Request-ID` response header → Faro error context.

## 2. Configuration

| Variable | Default | Role |
|---|---|---|
| `LOG_FILE` | `/var/log/app/app.json` | Contract A output; must match Alloy's `/var/log/app/app*.json` |
| `LOG_COMPONENT` | `api` | Default `component`; validated against the contract at startup |
| `REQUEST_TIMEOUT_MS` | `10000` (compose: `5000`) | Our API answers 504 and logs `Timeout` after this |
| `UPSTREAM_PAYMENTS_URL` | built-in mock `http://127.0.0.1:$PORT/debug/mock-upstream/` | Third-party API behind the upstream client |
| `UPSTREAM_TIMEOUT_MS` | `3000` | Upstream call timeout |
| `ENABLE_DEBUG_ROUTES` | `true` in development, `false` in production (compose: `true` for the demo) | Mounts `/debug/*` |
| `STATIC_DIR` | unset (image: `/app/public`) | Built frontend served by the API |
| `VITE_FARO_URL` (frontend build) | `/collect` | Faro endpoint; absolute URL only if the app is not served through Caddy |

Behind Caddy the app lives under `/app/` (`/app/api/*`, `/app/debug/*`); Faro posts to `/collect` on the same origin.

## 3. Fault injection (P2-07)

| Trigger (through Caddy) | HTTP | Expected events (same `request_id`) |
|---|---|---|
| `GET /app/debug/boom` | 500 | backend `component=api`, `error_type=DemoFailureError`; webserver 500 |
| `GET /app/debug/sql-fail` | 500 | database `42P01` with the SQL comment; backend `DatabaseError`, `context.error_code=42P01`; webserver 500 |
| `GET /app/debug/timeout` | 504 | backend `error_type=Timeout`, `http.status=504`; webserver 504 |
| `GET /app/debug/upstream-500` | 502 | backend `component=upstream:payments`, `error_type="HTTP 500"`; webserver 502 |
| `POST /app/api/orders` `{"item":"x","quantity":0}` | 500 | database `23514` (failing INSERT); backend `DatabaseError`; frontend `ApiError` when sent from the UI |
| **Throw frontend error** button | — | frontend `type=Error` with stack |
| Bad config at startup (`LOG_COMPONENT=oops`) | — | `stream=stderr` lines containing `ConfigError` |

## 4. Changed files, line ranges and role
"""

SECTIONS_AFTER = """
## 5. Coordination notes

**P1 (infra)**
- `app-logs` must be writable by uid 1000 (`app-logs-init` does it) and mounted read-only in Alloy (unchanged).
- `log_timezone=UTC` was added to the `db` command: without it PostgreSQL writes local-time stamps such as `CET`.
- `stderr.log` is read line by line, so one crash produces several events. Optional: Alloy `stage.multiline` with `firstline = "^\\S"`.
- Decision needed: PostgreSQL `detail` can contain row values (`Failing row contains (…)`) and Grafana is anonymous. Either `-c log_error_verbosity=terse` here or P3 leaves `detail` out.

**P3 (ingestor)**
- Backend lines always have the 10 Contract A keys (`null` when absent). Extra information lives in `context`: `error_code` (SQLSTATE / errno), `upstream`, `host`.
- `warn` lines (4xx) stay in Loki only; the `backend` stream keeps `error|fatal`, as planned.
- PostgreSQL `timestamp` format: `YYYY-MM-DD HH:MM:SS.mmm UTC`.
- Faro: the SDK sends `exceptions[].context.request_id`; Alloy v1.5.1 writes each exception as one logfmt line with flat keys (`kind=exception type value stacktrace context_request_id session_id`), confirmed in its source (`payload.go`, `Exception.KeyVal`). The ingestor parses exactly that; `scripts/e2e_p2.sh` prints a raw line to double-check.
- Probable origin works as planned: for a failing query the database event is ~1 ms earlier than the API event.

**P4 (UI)**: predictable scenarios in section 3; the app's demo panel has one button per scenario.

## 6. How to verify

```bash
cd backend && npm test                      # unit + HTTP + child-process tests
TEST_DATABASE_URL=postgres://app:…@localhost:5432/appdb TEST_PG_LOG_DIR=<pg log dir> npm run test:integration
cd ../frontend && npm test                  # real Faro SDK, payload captured over HTTP
cd .. && python3 scripts/check_compose.py   # static stack check
docker compose up -d --build && scripts/e2e_p2.sh   # full pipeline into Loki
```
"""


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True).stdout.strip()


def block(lines, start, end, where):
    start_re = re.compile(start)
    first = next((i for i, line in enumerate(lines) if start_re.search(line)), None)
    if first is None:
        sys.exit(f"pattern not found in {where}: {start}")
    if end is None:
        last = len(lines) - 1
        while last > first and not lines[last].strip():
            last -= 1
    else:
        end_re = re.compile(end)
        last = next((i for i in range(first + 1, len(lines)) if end_re.search(lines[i])), None)
        if last is None:
            sys.exit(f"end pattern not found in {where}: {end}")
    return first + 1, last + 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-url", help="https://github.com/OWNER/REPO, for permalinks")
    args = parser.parse_args()
    commit = git("rev-parse", "HEAD") or "uncommitted"

    def link(path, a, b):
        if args.repo_url:
            return f"{args.repo_url.rstrip('/')}/blob/{commit}/{path}#L{a}-L{b}"
        return f"../{path}#L{a}-L{b}"

    rows = ["| Task | File : lines | Role | Logs / forwards |", "|---|---|---|---|"]
    for task, path, start, end, role, emits in ENTRIES:
        lines = (ROOT / path).read_text().splitlines()
        a, b = block(lines, start, end, path)
        cell = lambda text: text.replace("|", "\\|")  # a raw | would split the table cell
        rows.append(f"| {task} | [`{path}:{a}-{b}`]({link(path, a, b)}) | {cell(role)} | {cell(emits)} |")

    tests = sorted(str(p.relative_to(ROOT)) for p in ROOT.glob("*/test/**/*.test.ts"))
    rows.append("")
    rows.append("Tests: " + ", ".join(f"`{t}`" for t in tests))

    note = "" if args.repo_url else ", then with `--repo-url` once pushed to get permalinks"
    header = SECTIONS_BEFORE.replace("{commit}", commit[:12]).replace("{permalink_note}", note)
    text = header + "\n".join(rows) + "\n" + SECTIONS_AFTER
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)} ({len(ENTRIES)} entries, commit {commit[:12]})")


if __name__ == "__main__":
    main()
