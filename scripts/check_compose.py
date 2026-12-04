#!/usr/bin/env python3
"""Static coherence check of the stack (no Docker daemon needed).

Resolves docker-compose.yml with `docker compose config --format json` and
checks it against the plan and the config files. Standard library only.
Exit code 0 = OK, 1 = at least one problem.
"""
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXPECTED_SERVICES = {"proxy", "admin-api", "obs-db", "loki", "alloy", "grafana", "db", "app"}
OPTIONAL_SERVICES = {"pg-logs-init", "app-logs-init"}  # one-shot volume permission helpers
EXPECTED_VOLUMES = {"obs-data", "loki-data", "grafana-data", "pg-data", "pg-logs",
                    "app-logs", "caddy-logs"}
PUBLIC_PORT_SERVICES = {"proxy"}
problems = []


def fail(message):
    problems.append(message)


def compose_config():
    base = ["docker", "compose", "-f", "docker-compose.yml", "--env-file", ".env.example",
            "--profile", "app", "config", "--format", "json"]
    result = subprocess.run(base, cwd=ROOT, capture_output=True, text=True)
    if result.returncode != 0:
        sys.exit("docker compose config failed:\n" + result.stderr.strip())
    return json.loads(result.stdout)


def main():
    cfg = compose_config()
    services = cfg.get("services", {})
    volumes = set(cfg.get("volumes", {}))

    # 1. services and volumes from the plan
    missing = EXPECTED_SERVICES - set(services)
    if missing:
        fail(f"services missing from compose: {sorted(missing)}")
    unknown = set(services) - EXPECTED_SERVICES - OPTIONAL_SERVICES
    if unknown:
        fail(f"services not in the plan: {sorted(unknown)}")
    if EXPECTED_VOLUMES - volumes:
        fail(f"volumes not declared: {sorted(EXPECTED_VOLUMES - volumes)}")

    for name, svc in services.items():
        # 2. images pinned, no 'latest'
        image = svc.get("image")
        if image and (":" not in image.split("/")[-1] or image.endswith(":latest")):
            fail(f"{name}: image '{image}' is not pinned to a version")
        # 3. only the proxy publishes ports (dev ports live in the override file)
        if svc.get("ports") and name not in PUBLIC_PORT_SERVICES:
            fail(f"{name}: publishes host ports in docker-compose.yml")
        # 4. every named volume used is declared; bind-mounted files exist
        for vol in svc.get("volumes", []):
            if vol["type"] == "volume" and vol["source"] not in volumes:
                fail(f"{name}: uses undeclared volume {vol['source']}")
            if vol["type"] == "bind":
                src = Path(vol["source"])
                if not src.exists() and "obs-db/init" not in vol["source"]:
                    fail(f"{name}: bind mount source missing: {src.relative_to(ROOT)}")
        # 5. depends_on targets exist
        for dep in svc.get("depends_on", {}):
            if dep not in services:
                fail(f"{name}: depends_on unknown service {dep}")

    # 6. host-port collisions across ALL compose files that are auto-loaded
    published = {}
    full = subprocess.run(["docker", "compose", "--env-file", ".env.example", "config",
                           "--format", "json"], cwd=ROOT, capture_output=True, text=True)
    if full.returncode == 0:
        for name, svc in json.loads(full.stdout).get("services", {}).items():
            for port in svc.get("ports", []):
                key = (port.get("host_ip", ""), port.get("published"))
                if key in published:
                    fail(f"host port {key} used by {published[key]} and {name}")
                published[key] = name

    # 7. config files agree with compose
    names = set(services)
    caddy = (ROOT / "proxy/Caddyfile").read_text()
    for host, port in re.findall(r"reverse_proxy\s+([a-z0-9-]+):(\d+)", caddy):
        if host not in names:
            fail(f"Caddyfile proxies to unknown service {host}")
    if "/var/log/caddy/access.log" not in caddy:
        fail("Caddyfile does not write /var/log/caddy/access.log")

    alloy = (ROOT / "alloy/config.alloy").read_text()
    for host in re.findall(r"http://([a-z0-9-]+):\d+", alloy):
        if host not in names and host != "localhost":  # localhost = Vite dev origin
            fail(f"config.alloy targets unknown service {host}")
    mounts = {v["target"] for v in services.get("alloy", {}).get("volumes", [])}
    for path in re.findall(r'__path__\s*=\s*"(/[^"]+)"', alloy):
        if not any(path.startswith(m + "/") for m in mounts):
            fail(f"config.alloy reads {path} but alloy has no volume mounted there")
    if 'listen_address       = "0.0.0.0"' not in alloy and 'listen_address = "0.0.0.0"' not in alloy:
        fail("faro.receiver must listen on 0.0.0.0")

    ds = (ROOT / "grafana/provisioning/datasources/ds.yml").read_text()
    for host in re.findall(r"(?:url:\s*(?:http://)?)([a-z0-9-]+):\d+", ds):
        if host not in names:
            fail(f"ds.yml targets unknown service {host}")
    grafana_env = services.get("grafana", {}).get("environment", {})
    for var in re.findall(r"\$\{?([A-Z_]+)\}?", ds):
        if var not in grafana_env:
            fail(f"ds.yml uses ${var} but grafana has no such environment variable")
    for key, want in {"GF_SERVER_SERVE_FROM_SUB_PATH": "true",
                      "GF_SECURITY_ALLOW_EMBEDDING": "true",
                      "GF_AUTH_ANONYMOUS_ENABLED": "true"}.items():
        if grafana_env.get(key) != want:
            fail(f"grafana env {key} should be {want}")

    loki = (ROOT / "loki/loki-config.yml").read_text()
    for needle in ("retention_period: 168h", "retention_enabled: true",
                   "delete_request_store: filesystem", "period: 24h"):
        if needle not in loki:
            fail(f"loki-config.yml is missing '{needle}'")

    pg_cmd = " ".join(services.get("db", {}).get("command", []))
    for flag in ("logging_collector=on", "log_destination=jsonlog",
                 "log_min_error_statement=error", "log_directory=/var/log/postgresql"):
        if flag not in pg_cmd:
            fail(f"db command is missing {flag}")
    if "pg-logs-init" not in services.get("db", {}).get("depends_on", {}):
        fail("db does not wait for pg-logs-init (volume permissions)")
    if "log_timezone=UTC" not in pg_cmd:
        fail("db command should set log_timezone=UTC (ingestor parses the timestamp)")
    if not any(v["type"] == "bind" and v["target"] == "/docker-entrypoint-initdb.d"
               for v in services.get("db", {}).get("volumes", [])):
        fail("db does not mount db/init (the app schema is never created)")

    # 8. general project (P2) wiring: logs where Alloy reads them, reachable through Caddy
    app = services.get("app", {})
    app_env = app.get("environment", {})
    if not any(v["type"] == "volume" and v["source"] == "app-logs" and v["target"] == "/var/log/app"
               for v in app.get("volumes", [])):
        fail("app must mount the app-logs volume at /var/log/app")
    log_file = app_env.get("LOG_FILE", "")
    if not re.fullmatch(r"/var/log/app/app[^/]*\.json", log_file):
        fail(f"app LOG_FILE '{log_file}' is not matched by Alloy's /var/log/app/app*.json")
    if "app-logs-init" not in app.get("depends_on", {}):
        fail("app does not wait for app-logs-init (volume permissions)")
    if "reverse_proxy app:3000" not in caddy:
        fail("Caddyfile does not route to the app (expected /app/* -> app:3000)")

    if problems:
        print("STACK CHECK: FAIL")
        for p in problems:
            print("  - " + p)
        return 1
    print(f"STACK CHECK: OK ({len(services)} services, {len(volumes)} volumes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
