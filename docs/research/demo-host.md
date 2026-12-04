# Spike: where to host the public demo

The challenge asks for "un lien (avec login/mdp) pour utiliser l'application du défi". The jury must reach it from outside our network, and it must still hold yesterday's errors when they open it.

## What the stack needs from a host

| Need | Why |
|---|---|
| **One Docker host running Compose** | Alloy reads `app-logs`, `pg-logs` and `caddy-logs` as shared volumes (log files, not network calls). Platforms that run each container as an isolated service cannot share those volumes. |
| Ports 80 and 443 open | Caddy is the only public entry point and gets its HTTPS certificate on 443/80. |
| A DNS name pointing at the host | Caddy needs a real domain for automatic HTTPS: `SITE_ADDRESS=demo.example.org`. Fallback with no domain of our own: a wildcard-IP name such as `<ip>.sslip.io` also gets a certificate (shared Let's Encrypt rate limits). |
| Persistent disk | Named volumes hold Loki, `obs-db` and Grafana data, so a restart does not erase history. |
| Memory | Loki + Grafana + Alloy + two Postgres + Caddy + the API. Plan for about 2 GB; this is an estimate, measure it with `docker stats` on the first run. |

## Options

| Option | Fits? | Notes |
|---|---|---|
| A VM/VPS with Docker (school hub, a teammate's cloud account or free-tier VM, any cheap VPS) | **Yes** | Cheapest and simplest. Check current free-tier terms yourself before relying on them. |
| Container PaaS (one service per container) | No | No shared log volumes, so Alloy cannot read the logs. |
| A laptop exposed with a tunnel | Backup only | Dies when the laptop sleeps; acceptable only for a short live rehearsal. |

## Recommendation

Use **one VM with Docker Compose and a domain name** (option A).

1. Install Docker + the Compose plugin; open 80 and 443.
2. `git clone` the annex repo, `cp .env.example .env`.
3. In `.env`: strong `ADMIN_PASSWORD`, `OBS_DB_PASSWORD`, `APP_DB_PASSWORD`, `GRAFANA_ADMIN_PASSWORD`; `SITE_ADDRESS=<domain>`; `DEMO_ORIGIN=https://<domain>`.
4. `docker compose up -d --build`. Containers use `restart: unless-stopped`, and the Docker service starts at boot, so a reboot before the demo is safe.
5. `scripts/smoke.sh`, then run the demo script of the plan (section 11) on the public URL.
6. Put the URL and the demo login/password in `README.md` (demo credentials only).

The default `docker-compose.override.yml` only binds extra ports on `127.0.0.1`, so it is safe to leave in place on the VM.

## Decision needed from the team

- Which VM/provider and which domain (record it in the README).
- Who owns the account and the DNS record.

Task T008 stays blocked until that is decided.
