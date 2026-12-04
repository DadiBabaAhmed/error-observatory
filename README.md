# error-observatory — Nuit de l'info 2026

"Un café, deux sucres, trois erreurs dans les logs": a general project (orders app) whose errors
are recorded at every level, plus the stack that lets an admin find and understand them.

| Folder | What | Owner |
|---|---|---|
| `backend/`, `frontend/`, `db/` | General project, instrumented (logger, request IDs, SQL comments, Faro, fault injection) | P2 |
| `docker-compose*.yml`, `proxy/`, `alloy/`, `loki/`, `grafana/` | Collection and storage: Caddy, Alloy, Loki, Grafana, app PostgreSQL | P1 |
| `admin-api/`, `obs-db/` | Ingestor (Loki → obs-db), error store, admin REST API; serves the admin-ui build | P3 |
| `admin-ui/` | Admin dashboard (LogCafé): overview, error explorer, topology, traces, analytics | P4 |

## Run it

```bash
cp .env.example .env              # then change the passwords
docker compose up -d --build
python3 scripts/check_compose.py  # static check of the stack
scripts/smoke.sh                  # P1: one test error per source reaches Loki
scripts/e2e_p2.sh                 # P2: the real app's errors reach Loki, correlated by request_id
```

| URL | What |
|---|---|
| `http://localhost/app/` | General project, with a "Demo: generate errors" panel |
| `http://localhost/app/debug/sql-fail` (also `boom`, `timeout`, `upstream-500`) | Fault injection (`ENABLE_DEBUG_ROUTES=true`) |
| `http://localhost/grafana/` | Dashboards (Loki + obs-db) |
| `http://localhost/` | Admin app — demo login `ADMIN_USER` / `ADMIN_PASSWORD` from `.env` |

Instrumentation details, file by file with line ranges: [`docs/GENERAL_PROJECT_CONFIG.md`](docs/GENERAL_PROJECT_CONFIG.md).

## Public demo (D3)

| | |
|---|---|
| Demo URL | `<https://<demo-host>>` — filled at deployment (option A: one VM running Docker Compose + a domain name; see `docs/research/demo-host.md`) |
| Login | `ADMIN_USER` from `.env` (default `admin`) |
| Password | `ADMIN_PASSWORD` from `.env` (default `changeme` — change before any public exposure) |

Credentials are **demo only** and live in `.env`, which is never committed. The admin API is served by Caddy at `http://localhost/` locally and at the demo URL publicly; `POST /auth/login` sets the session cookie.

## Admin remediation actions (P3 + P4)

Basic self-service recovery, reachable from the dashboard (Overview's Component Health cards,
System Topology's inspector, and the Error Explorer's details drawer):

| Action | Where it shows | What it does |
|---|---|---|
| Restart | Unhealthy `webserver` / `api` / `postgres` component | `docker compose restart <service>` (admin-api/ops.py `docker_restart`) |
| Rebuild | Same components | `docker compose build && up -d --no-deps <service>` (`docker_rebuild`) |
| Ping server | Error details drawer, when the event's HTTP status is 500 | HTTP GET to the component's health URL; reports latency or failure (`ping_component`) |
| Cancel query | Error details drawer, for a `postgres` event with a request ID | Finds the app-database backend running that request's SQL (matched on the `/* request_id=… */` comment, Contract B) and cancels it, falling back to terminate (`cancel_app_query`) |

These need two things not required by the rest of the stack: `admin-api` gets the Docker socket
mounted (`docker-compose.yml`) so restart/rebuild can drive the host's Docker Engine, and a new
`APP_DB_URL` so it can reach `db` (the orders app's own Postgres) to cancel a query. **Giving a
web-facing container control of the Docker socket means anyone who can act as the admin user can
affect any container on that host, not just this project's** — treat this the same as any other
item in the security checklist before a public deployment, and keep `ADMIN_PASSWORD` strong.

## Tests of the admin side (P3 + P4)

```bash
cd admin-api && python3 -m unittest discover -s tests -v      # ingestor mappers on real log fixtures
# with a running admin-api that has ingested events:
ADMIN_API_URL=http://localhost:8080 TRACE_REQUEST_ID=<id> python3 -m unittest tests/test_api_live.py -v
cd ../admin-ui && BASE_URL=http://localhost:8080 TRACE_REQUEST_ID=<id> python3 tests/e2e_dashboard.py   # Chrome + Playwright
cd admin-ui && npm install && npm run dev    # dashboard on :8443, proxies /api and /auth to admin-api :8080
```

## Develop the general project without Docker

```bash
cd backend && cp .env.example .env && npm install && npm run dev   # API on :3000
cd frontend && npm install && npm run dev                           # UI on :5173
cd backend && npm test && cd ../frontend && npm test
```
