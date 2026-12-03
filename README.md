# error-observatory — Nuit de l'info 2026

"Un café, deux sucres, trois erreurs dans les logs": a general project (orders app) whose errors
are recorded at every level, plus the stack that lets an admin find and understand them.

| Folder | What | Owner |
|---|---|---|
| `backend/`, `frontend/`, `db/` | General project, instrumented (logger, request IDs, SQL comments, Faro, fault injection) | P2 |
| `docker-compose*.yml`, `proxy/`, `alloy/`, `loki/`, `grafana/` | Collection and storage: Caddy, Alloy, Loki, Grafana, app PostgreSQL | P1 |
| `admin-api/`, `obs-db/` | Ingestor, error store, admin API and UI (placeholder until P3/P4 land) | P3 / P4 |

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

## Develop the general project without Docker

```bash
cd backend && cp .env.example .env && npm install && npm run dev   # API on :3000
cd frontend && npm install && npm run dev                           # UI on :5173
cd backend && npm test && cd ../frontend && npm test
```
>>>>>>> f28c81eeef610dfa9e6aecf6c10a97236960fbb0
