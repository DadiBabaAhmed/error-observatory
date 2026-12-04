"""Admin remediation actions: restart/rebuild a component, cancel a stuck app
query, ping a component that answered 500 (P3 addition, "give the admin a
hand with basic errors").

Three independent capabilities, each reached through api.py's /api/ops/*
routes:

  - docker_restart / docker_rebuild: shells out to the `docker` CLI against
    the host's Docker Engine (socket mounted read/write into this
    container -- see docker-compose.yml). Only the services listed in
    MANAGED_SERVICES can be targeted; the route layer also re-checks this,
    but it is enforced here too so this module is safe to call directly.

  - cancel_app_query: every query the orders app sends carries
    `/* request_id=<uuid> */` as a SQL comment (backend/src/observability/
    sql-comment.ts). A stuck or looping query is still visible with that
    comment in pg_stat_activity.query on the app's own database, so the
    admin can find the backend PID by request ID and cancel it -- no
    access to query parameters is needed or used (Contract A never logs
    request bodies, and this does not either). pg_cancel_backend first
    (cooperative), pg_terminate_backend if it is still running shortly
    after (the backend may be ignoring the cancel, e.g. stuck in a tight
    loop rather than waiting on I/O).

  - ping_component: for a 500 shown in the dashboard, hit that component's
    health endpoint and report whether/how fast it answers. Best-effort:
    components with no known health URL say so rather than failing.
"""
from __future__ import annotations

import os
import subprocess
import time
import urllib.error
import urllib.request

import psycopg2

APP_DB_URL = os.environ.get("APP_DB_URL", "postgres://app:app@db:5432/appdb")
DOCKER_BIN = os.environ.get("DOCKER_BIN", "docker")
COMPOSE_PROJECT = os.environ.get("COMPOSE_PROJECT_NAME", "error-observatory")
PING_TIMEOUT_S = float(os.environ.get("PING_TIMEOUT_S", "5"))
DOCKER_TIMEOUT_S = 60

# Services an admin may restart/rebuild from the dashboard (docker-compose.yml
# service names). Keep this in sync with that file. admin-api itself and
# obs-db are deliberately excluded: restarting the service answering the
# request would drop the request, and obs-db holds the error store the
# admin is currently looking at.
MANAGED_SERVICES = {"proxy", "app", "db", "alloy", "loki", "grafana"}

# Dashboard component id (as shown in /api/topology) -> health check URL,
# reached from inside the admin-api container over the compose network.
COMPONENT_HEALTH_URLS = {
    "api": "http://app:3000/healthz",
    "webserver": "http://proxy:2019/config/",
    "postgres": None,  # checked via cancel_app_query's own connection instead
    "web": None,  # runs in the user's browser; nothing on the network to ping
}


class OpsError(Exception):
    """Raised for a request the caller should see as a 4xx, not a 500."""


def _run_docker(*args: str) -> str:
    try:
        result = subprocess.run(
            [DOCKER_BIN, *args],
            capture_output=True,
            text=True,
            timeout=DOCKER_TIMEOUT_S,
        )
    except FileNotFoundError:
        raise OpsError("docker CLI not available in admin-api (is it installed in the image?)")
    except subprocess.TimeoutExpired:
        raise OpsError(f"docker {' '.join(args)} timed out after {DOCKER_TIMEOUT_S}s")
    if result.returncode != 0:
        raise OpsError((result.stderr or result.stdout or "docker command failed").strip()[:500])
    return result.stdout.strip()


def _container_name(service: str) -> str:
    # docker compose names containers "<project>-<service>-1" (or "_1" with the
    # legacy separator); ask Compose to resolve it instead of guessing.
    out = _run_docker("compose", "-p", COMPOSE_PROJECT, "ps", "-q", service)
    container_id = out.splitlines()[0].strip() if out else ""
    if not container_id:
        raise OpsError(f"no running container found for service '{service}'")
    return container_id


def _check_service(service: str) -> None:
    if service not in MANAGED_SERVICES:
        raise OpsError(f"'{service}' is not a service the dashboard can manage")


def docker_restart(service: str) -> dict:
    """Restart the container for `service` in place (keeps the current image)."""
    _check_service(service)
    _run_docker("compose", "-p", COMPOSE_PROJECT, "restart", service)
    return {"service": service, "action": "restart", "ok": True}


def docker_rebuild(service: str) -> dict:
    """Rebuild the image for `service` and recreate its container.

    Equivalent to `docker compose up -d --build <service>`: picks up code or
    Dockerfile changes, unlike a plain restart. Takes longer (a full build).
    """
    _check_service(service)
    _run_docker("compose", "-p", COMPOSE_PROJECT, "build", service)
    _run_docker("compose", "-p", COMPOSE_PROJECT, "up", "-d", "--no-deps", service)
    return {"service": service, "action": "rebuild", "ok": True}


def cancel_app_query(request_id: str) -> dict:
    """Find the app-database backend running this request's query and cancel it.

    Matches on the `/* request_id=<uuid> */` SQL comment every app query
    carries (Contract B). Tries pg_cancel_backend (lets the backend unwind
    cleanly); if it is still running after a short grace period -- a tight
    client-side loop can ignore a cancel -- falls back to
    pg_terminate_backend, which drops the connection outright.
    """
    conn = psycopg2.connect(APP_DB_URL)
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                """SELECT pid, state, query FROM pg_stat_activity
                   WHERE query LIKE %s AND pid <> pg_backend_pid()""",
                (f"%request_id={request_id}%",),
            )
            rows = cur.fetchall()
            if not rows:
                raise OpsError(f"no running query found for request {request_id}")
            cancelled = []
            for pid, state, _query in rows:
                cur.execute("SELECT pg_cancel_backend(%s)", (pid,))
                cancelled.append(pid)

            time.sleep(0.5)
            cur.execute(
                """SELECT pid FROM pg_stat_activity
                   WHERE query LIKE %s AND pid <> pg_backend_pid()""",
                (f"%request_id={request_id}%",),
            )
            still_running = [pid for (pid,) in cur.fetchall()]
            terminated = []
            for pid in still_running:
                cur.execute("SELECT pg_terminate_backend(%s)", (pid,))
                terminated.append(pid)
    finally:
        conn.close()
    return {
        "request_id": request_id,
        "action": "cancel-query",
        "cancelled_pids": cancelled,
        "terminated_pids": terminated,
        "ok": True,
    }


def ping_component(component: str) -> dict:
    """HTTP-ping the component's health endpoint and report latency or failure."""
    if component not in COMPONENT_HEALTH_URLS:
        raise OpsError(f"'{component}' is not a component the dashboard can ping")
    url = COMPONENT_HEALTH_URLS[component]
    if not url:
        raise OpsError(f"'{component}' has no network health check from admin-api")
    start = time.monotonic()
    try:
        with urllib.request.urlopen(url, timeout=PING_TIMEOUT_S) as resp:
            status = resp.status
            ok = 200 <= status < 400
    except urllib.error.HTTPError as exc:
        status, ok = exc.code, False
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return {
            "component": component, "url": url, "ok": False,
            "error": str(exc.reason) if isinstance(exc, urllib.error.URLError) else str(exc),
            "duration_ms": round((time.monotonic() - start) * 1000, 1),
        }
    return {
        "component": component, "url": url, "ok": ok, "status": status,
        "duration_ms": round((time.monotonic() - start) * 1000, 1),
    }
