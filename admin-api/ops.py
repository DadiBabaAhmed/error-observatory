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
import threading
import time
import urllib.error
import urllib.request

import psycopg2

APP_DB_URL = os.environ.get("APP_DB_URL", "postgres://app:app@db:5432/appdb")
DOCKER_BIN = os.environ.get("DOCKER_BIN", "docker")
COMPOSE_PROJECT = os.environ.get("COMPOSE_PROJECT_NAME", "error-observatory")
PING_TIMEOUT_S = float(os.environ.get("PING_TIMEOUT_S", "5"))
DOCKER_TIMEOUT_S = 60  # restart
BUILD_TIMEOUT_S = 600  # rebuild: a cold `docker build` easily exceeds a minute

# Services an admin may restart/rebuild from the dashboard (docker-compose.yml
# service names). Keep this in sync with that file. admin-api itself and
# obs-db are deliberately excluded: restarting the service answering the
# request would drop the request, and obs-db holds the error store the
# admin is currently looking at.
MANAGED_SERVICES = {"proxy", "app", "db", "alloy", "loki", "grafana"}
# Only services with a `build:` section have anything to rebuild; the others are stock images.
REBUILDABLE_SERVICES = {"app"}
# Restarting the proxy cuts the very connection that carries this request (admin UI -> Caddy ->
# admin-api), so the answer is sent first and the restart happens a moment later.
DEFERRED_RESTART_SERVICES = {"proxy"}

# Dashboard component id (as shown in /api/topology) -> health check URL,
# reached from inside the admin-api container over the compose network.
COMPONENT_HEALTH_URLS = {
    "api": "http://app:3000/healthz",
    # Caddy's admin endpoint (:2019) only listens on the proxy container's own loopback, so it cannot
    # be reached from here. proxy/Caddyfile exposes a dedicated, unpublished :8081/health instead.
    "webserver": "http://proxy:8081/health",
    "postgres": "postgres",  # not HTTP: real connection + SELECT 1 (see ping_component)
    "web": None,  # runs in the user's browser; nothing on the network to ping
}

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock_for(key: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(key, threading.Lock())



class OpsError(Exception):
    """Raised for a request the caller should see as a 4xx, not a 500."""


def _run_docker(*args: str, timeout: int = DOCKER_TIMEOUT_S) -> str:
    try:
        result = subprocess.run(
            [DOCKER_BIN, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except FileNotFoundError:
        raise OpsError("docker CLI not available in admin-api (is it installed in the image?)")
    except subprocess.TimeoutExpired:
        raise OpsError(f"docker {' '.join(args[:2])} timed out after {timeout}s")
    if result.returncode != 0:
        raise OpsError((result.stderr or result.stdout or "docker command failed").strip()[:500])
    return result.stdout.strip()


def _container_ids(service: str) -> list[str]:
    # Look the container up by the labels Compose puts on it. Unlike `docker compose ps`, this does
    # not need the compose file, which this container does not have.
    out = _run_docker(
        "ps", "-q",
        "--filter", f"label=com.docker.compose.project={COMPOSE_PROJECT}",
        "--filter", f"label=com.docker.compose.service={service}",
    )
    ids = [line.strip() for line in out.splitlines() if line.strip()]
    if not ids:
        raise OpsError(f"no running container found for service '{service}'")
    return ids


def _check_service(service: str) -> None:
    if service not in MANAGED_SERVICES:
        raise OpsError(f"'{service}' is not a service the dashboard can manage")


def _busy(service: str) -> OpsError:
    return OpsError(f"an action on '{service}' is already running; wait for it to finish")


def docker_restart(service: str) -> dict:
    """Restart the container for `service` in place (keeps the current image)."""
    _check_service(service)
    ids = _container_ids(service)  # fail early (and loudly) if nothing is running
    lock = _lock_for(service)
    if not lock.acquire(blocking=False):
        raise _busy(service)

    def restart() -> None:
        try:
            _run_docker("restart", *ids)
        finally:
            lock.release()

    if service in DEFERRED_RESTART_SERVICES:
        def later() -> None:
            time.sleep(1.0)  # let the HTTP answer leave before the proxy goes down
            try:
                restart()
            except OpsError as exc:
                print(f"deferred restart of {service} failed: {exc}", flush=True)

        threading.Thread(target=later, daemon=True).start()
        return {"service": service, "action": "restart", "ok": True, "deferred": True,
                "note": "restarting in 1 s; this page reconnects once the proxy is back"}
    restart()
    return {"service": service, "action": "restart", "ok": True}


def _inspect(container_id: str, template: str) -> str:
    return _run_docker("inspect", "-f", template, container_id)


def docker_rebuild(service: str) -> dict:
    """Rebuild the image for `service` and recreate its container.

    Equivalent to `docker compose up -d --build --no-deps <service>`, run from the project's own
    directory so it picks up code or Dockerfile changes, unlike a plain restart. Only services with
    a build section qualify.

    admin-api has neither the compose file nor the build context, and compose hands relative bind
    mounts to the HOST daemon, so running `docker compose` here would recreate containers with wrong
    paths. Instead a short-lived helper container is started from admin-api's own image (it already
    ships docker + compose) with the project directory mounted at its real host path. That path is
    read from the working_dir label Compose put on the running service, so nothing needs configuring.
    """
    _check_service(service)
    if service not in REBUILDABLE_SERVICES:
        raise OpsError(f"'{service}' uses a stock image, there is nothing to rebuild (use Restart)")
    lock = _lock_for(service)
    if not lock.acquire(blocking=False):
        raise _busy(service)
    try:
        target = _container_ids(service)[0]
        workdir = _inspect(target, '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}')
        if not workdir.startswith("/"):
            raise OpsError("cannot rebuild: the project directory is unknown (container not started by Compose?)")
        helper_image = _inspect(_container_ids("admin-api")[0], "{{ .Config.Image }}")
        _run_docker(
            "run", "--rm",
            "-v", "/var/run/docker.sock:/var/run/docker.sock",
            "-v", f"{workdir}:{workdir}:ro",
            "-w", workdir,
            "--entrypoint", "docker",
            helper_image,
            "compose", "-p", COMPOSE_PROJECT, "up", "-d", "--build", "--no-deps", service,
            timeout=BUILD_TIMEOUT_S,
        )
    finally:
        lock.release()
    return {"service": service, "action": "rebuild", "ok": True}


_ACTIVE_BY_REQUEST_SQL = """SELECT pid FROM pg_stat_activity
   WHERE datname = current_database()
     AND pid <> pg_backend_pid()
     AND state IN ('active', 'idle in transaction')
     AND query LIKE %s"""


def cancel_app_query(request_id: str) -> dict:
    """Find the app-database backend currently running this request's query and cancel it.

    Matches on the `/* request_id=<uuid> */` SQL comment every app query carries (Contract B), but
    ONLY on backends that are still running it (state 'active' / 'idle in transaction').
    pg_stat_activity.query keeps the LAST statement of an idle pooled connection too: matching on
    the text alone would terminate connections the app pool is about to hand to other requests.
    Tries pg_cancel_backend (lets the backend unwind cleanly); if that same statement is still
    running after a short grace period -- a tight loop can ignore a cancel -- falls back to
    pg_terminate_backend, which drops the connection outright.
    """
    pattern = f"%request_id={request_id}%"
    conn = psycopg2.connect(APP_DB_URL, connect_timeout=5)
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(_ACTIVE_BY_REQUEST_SQL, (pattern,))
            pids = [pid for (pid,) in cur.fetchall()]
            if not pids:
                raise OpsError(
                    f"no query is running for request {request_id} (it already finished or was cancelled)"
                )
            for pid in pids:
                cur.execute("SELECT pg_cancel_backend(%s)", (pid,))

            # Poll up to ~2 s for the cancel to land before escalating.
            still_running: list[int] = []
            for _ in range(8):
                time.sleep(0.25)
                cur.execute(_ACTIVE_BY_REQUEST_SQL, (pattern,))
                still_running = [pid for (pid,) in cur.fetchall() if pid in pids]
                if not still_running:
                    break
            terminated = []
            for pid in still_running:
                cur.execute("SELECT pg_terminate_backend(%s)", (pid,))
                terminated.append(pid)
    finally:
        conn.close()
    return {
        "request_id": request_id,
        "action": "cancel-query",
        "cancelled_pids": pids,
        "terminated_pids": terminated,
        "ok": True,
    }


def _ping_postgres() -> dict:
    start = time.monotonic()
    try:
        conn = psycopg2.connect(APP_DB_URL, connect_timeout=int(PING_TIMEOUT_S))
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
        finally:
            conn.close()
    except psycopg2.Error as exc:
        return {"component": "postgres", "ok": False, "error": str(exc).strip().splitlines()[0],
                "duration_ms": round((time.monotonic() - start) * 1000, 1)}
    return {"component": "postgres", "ok": True, "check": "connect + SELECT 1",
            "duration_ms": round((time.monotonic() - start) * 1000, 1)}


def ping_component(component: str) -> dict:
    """HTTP-ping the component's health endpoint and report latency or failure."""
    if component not in COMPONENT_HEALTH_URLS:
        raise OpsError(f"'{component}' is not a component the dashboard can ping")
    url = COMPONENT_HEALTH_URLS[component]
    if not url:
        raise OpsError(f"'{component}' runs in the user's browser, there is nothing on the network to ping")
    if url == "postgres":
        return _ping_postgres()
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
