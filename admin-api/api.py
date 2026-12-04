"""Admin API endpoints + auth (plan section 8), consumed by admin-ui (P4).

Reads/writes obs-db (error_events, error_groups). Every /api route needs the session cookie set by
POST /auth/login. Times are ISO 8601; every list accepts from/to and defaults to the last 24 h.
Any other GET serves the admin-ui build (single-page app) from STATIC_DIR.
"""
from __future__ import annotations

import hmac
import json
import mimetypes
import os
import re
import secrets
import threading
import time
import traceback
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import psycopg2
from psycopg2.extras import RealDictCursor

import ops

OBS_DB_URL = os.environ.get("OBS_DB_URL", "postgres://obs:obs@obs-db:5432/obs")
ADMIN_USER = os.environ.get("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "changeme")
STATIC_DIR = Path(os.environ.get("STATIC_DIR", "/app/static"))
SESSION_TTL_S = 8 * 3600
COOKIE = "session_id"

# Topology (plan section 8): red if >= 1 fatal or >= RED_ERRORS errors in the window, amber if
# 1..RED_ERRORS-1 errors, green if none, grey if the component never reported anything.
RED_ERRORS = 5
SPARKLINE_BUCKETS = 12
CORE_NODES = [
    ("web", "Browser", "frontend"),
    ("webserver", "Web server", "webserver"),
    ("api", "API", "backend"),
    ("postgres", "Database", "database"),
]
SEVERITY_ORDER = {"fatal": 3, "error": 2, "warn": 1}

_sessions: dict[str, float] = {}
_sessions_lock = threading.Lock()


class BadRequest(Exception):
    pass


# --------------------------------------------------------------------------- helpers

def db():
    return closing(psycopg2.connect(OBS_DB_URL))


def query(sql: str, args=()) -> list[dict]:
    with db() as conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute(sql, args)
        return [dict(r) for r in cur.fetchall()]


def to_json(value):
    if isinstance(value, datetime):
        return value.isoformat()
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


def send(handler, code: int, body: bytes, content_type: str, extra_headers=()) -> None:
    handler.send_response(code)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    for name, value in extra_headers:
        handler.send_header(name, value)
    handler.end_headers()
    if handler.command != "HEAD":
        handler.wfile.write(body)


def json_response(handler, code: int, obj, extra_headers=()) -> None:
    send(handler, code, json.dumps(obj, default=to_json).encode(), "application/json", extra_headers)


def params(handler) -> dict:
    return {k: v[0] for k, v in parse_qs(urlparse(handler.path).query).items() if v}


def read_body(handler) -> dict:
    length = int(handler.headers.get("Content-Length", 0) or 0)
    if length > 64 * 1024:
        raise BadRequest("body too large")
    raw = handler.rfile.read(length) if length else b""
    try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise BadRequest("body must be JSON")
    if not isinstance(body, dict):
        raise BadRequest("body must be a JSON object")
    return body


def parse_time(value: str | None, name: str) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise BadRequest(f"{name} must be an ISO 8601 date-time")
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def window(p: dict) -> tuple[datetime, datetime]:
    """from/to with the plan's default of the last 24 hours."""
    to = parse_time(p.get("to"), "to") or datetime.now(timezone.utc)
    frm = parse_time(p.get("from"), "from") or to - timedelta(hours=24)
    if frm >= to:
        raise BadRequest("from must be before to")
    return frm, to


def int_param(p: dict, name: str, default: int, lo: int, hi: int) -> int:
    try:
        value = int(p.get(name, default))
    except (TypeError, ValueError):
        raise BadRequest(f"{name} must be an integer")
    return max(lo, min(hi, value))


def depth(component: str) -> int:
    """Position on the request path, deepest first. PostgreSQL logs with millisecond precision, so
    its event often shares a timestamp with the API's; in a tie the deeper component failed first."""
    if component == "postgres" or component.startswith("upstream:"):
        return 0
    return {"worker": 1, "api": 1, "webserver": 2, "web": 3}.get(component, 1)


def causal_order(event: dict):
    return (event["occurred_at"], depth(event["component"]))


def probable_origins(rows: list[dict]) -> list[dict]:
    """Plan section 8: for a request_id with events in >= 2 components, the component with the
    earliest event is the probable origin. `rows`: request_id, component, occurred_at."""
    traces: dict[str, list[dict]] = {}
    for r in rows:
        traces.setdefault(r["request_id"], []).append(r)
    out = []
    for rid, events in traces.items():
        events.sort(key=causal_order)
        components = list(dict.fromkeys(e["component"] for e in events))
        if len(components) >= 2:
            out.append({"request_id": rid, "origin": components[0], "components": components,
                        "at": events[0]["occurred_at"]})
    out.sort(key=lambda o: o["at"], reverse=True)
    return out


# --------------------------------------------------------------------------- sessions

def _cookie(handler) -> str:
    for part in handler.headers.get("Cookie", "").split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE:
            return value
    return ""


def has_session(handler) -> bool:
    sid = _cookie(handler)
    with _sessions_lock:
        exp = _sessions.get(sid)
        if sid and exp and exp > time.time():
            _sessions[sid] = time.time() + SESSION_TTL_S
            return True
        _sessions.pop(sid, None)
    return False


def session_cookie(sid: str, max_age: int) -> tuple[str, str]:
    return ("Set-Cookie", f"{COOKIE}={sid}; Path=/; HttpOnly; Max-Age={max_age}; SameSite=Lax")


# --------------------------------------------------------------------------- routes

def login(handler):
    body = read_body(handler)
    user_ok = hmac.compare_digest(str(body.get("username", "")), ADMIN_USER)
    pass_ok = hmac.compare_digest(str(body.get("password", "")), ADMIN_PASSWORD)
    if not (user_ok and pass_ok):
        return json_response(handler, 401, {"error": "invalid credentials"})
    sid = secrets.token_hex(32)
    with _sessions_lock:
        _sessions[sid] = time.time() + SESSION_TTL_S
    json_response(handler, 200, {"user": ADMIN_USER}, [session_cookie(sid, SESSION_TTL_S)])


def logout(handler):
    with _sessions_lock:
        _sessions.pop(_cookie(handler), None)
    json_response(handler, 200, {"ok": True}, [session_cookie("", 0)])


EVENT_COLUMNS = ("e.id, e.occurred_at, e.source, e.component, e.level, e.error_type, e.message, "
                 "e.request_id, e.http_method, e.http_path, e.http_status, e.duration_ms, e.sqlstate, "
                 "e.fingerprint, COALESCE(g.status, 'new') AS status")


def list_errors(handler):
    p = params(handler)
    frm, to = window(p)
    limit = int_param(p, "limit", 100, 1, 5000)
    where, args = ["e.occurred_at >= %s", "e.occurred_at <= %s"], [frm, to]
    if p.get("component"):
        where.append("e.component = %s"); args.append(p["component"])
    if p.get("level"):
        where.append("e.level = %s"); args.append(p["level"])
    if p.get("q"):
        where.append("(e.message ILIKE %s OR e.request_id = %s OR e.error_type ILIKE %s)")
        args += [f"%{p['q']}%", p["q"], f"%{p['q']}%"]

    if p.get("group") == "1":
        rows = query(f"""
            SELECT e.fingerprint, e.component, MAX(g.title) AS title, COUNT(*) AS occurrences,
                   MAX(CASE e.level WHEN 'fatal' THEN 3 WHEN 'error' THEN 2 ELSE 1 END) AS severity,
                   MIN(e.occurred_at) AS first_seen, MAX(e.occurred_at) AS last_seen,
                   MAX(e.id) AS latest_id, COALESCE(MAX(g.status), 'new') AS status, MAX(g.note) AS note
            FROM error_events e LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint
            WHERE {' AND '.join(where)}
            GROUP BY e.fingerprint, e.component
            ORDER BY last_seen DESC LIMIT %s""", args + [limit])
        level_of = {v: k for k, v in SEVERITY_ORDER.items()}
        for r in rows:
            r["level"] = level_of[r.pop("severity")]
        return json_response(handler, 200, {"groups": rows, "count": len(rows), "from": frm, "to": to})

    if p.get("cursor"):  # keyset pagination: "<occurred_at ISO>|<id>" of the last row received
        ts, _, last_id = p["cursor"].rpartition("|")
        if not last_id.isdigit():
            raise BadRequest("bad cursor")
        where.append("(e.occurred_at, e.id) < (%s, %s)"); args += [parse_time(ts, "cursor"), int(last_id)]
    rows = query(f"""
        SELECT {EVENT_COLUMNS}
        FROM error_events e LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint
        WHERE {' AND '.join(where)}
        ORDER BY e.occurred_at DESC, e.id DESC LIMIT %s""", args + [limit])
    next_cursor = f"{rows[-1]['occurred_at'].isoformat()}|{rows[-1]['id']}" if len(rows) == limit else None
    json_response(handler, 200, {"errors": rows, "count": len(rows), "next_cursor": next_cursor,
                                 "from": frm, "to": to})


def get_error(handler, eid: str):
    rows = query("""
        SELECT e.*, COALESCE(g.status, 'new') AS status, g.note, g.occurrences, g.first_seen
        FROM error_events e LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint
        WHERE e.id = %s""", (int(eid),))
    if not rows:
        return json_response(handler, 404, {"error": "not found"})
    json_response(handler, 200, rows[0])


def get_trace(handler, rid: str):
    rows = query("""
        SELECT id, occurred_at, source, component, level, error_type, message, request_id,
               http_method, http_path, http_status, duration_ms, sqlstate, db_statement
        FROM error_events WHERE request_id = %s""", (rid,))
    rows.sort(key=causal_order)
    origin = probable_origins(rows)
    span_ms = (rows[-1]["occurred_at"] - rows[0]["occurred_at"]).total_seconds() * 1000 if rows else 0
    json_response(handler, 200, {
        "request_id": rid, "events": rows,
        "components": list(dict.fromkeys(r["component"] for r in rows)),
        "probable_origin": origin[0]["origin"] if origin else (rows[0]["component"] if rows else None),
        "span_ms": round(span_ms, 1),
    })


def list_groups(handler):
    p = params(handler)
    frm, to = window(p)
    where, args = ["last_seen >= %s", "first_seen <= %s"], [frm, to]
    if p.get("status"):
        where.append("status = %s"); args.append(p["status"])
    rows = query(f"""SELECT fingerprint, component, title, first_seen, last_seen, occurrences, status, note
                     FROM error_groups WHERE {' AND '.join(where)} ORDER BY last_seen DESC""", args)
    json_response(handler, 200, rows)


def patch_group(handler, fp: str):
    body = read_body(handler)
    status, note = body.get("status"), body.get("note")
    if status not in ("new", "ack", "resolved"):
        raise BadRequest("status must be new, ack or resolved")
    if note is not None and (not isinstance(note, str) or len(note) > 2000):
        raise BadRequest("note must be a string of at most 2000 characters")
    with db() as conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute("""UPDATE error_groups SET status = %s, note = COALESCE(%s, note)
                       WHERE fingerprint = %s RETURNING fingerprint, status, note""", (status, note, fp))
        row = cur.fetchone()
        conn.commit()
    if row is None:
        return json_response(handler, 404, {"error": "not found"})
    json_response(handler, 200, dict(row))


def topology(handler):
    p = params(handler)
    frm, to = window(p)
    bucket_s = max(1.0, (to - frm).total_seconds() / SPARKLINE_BUCKETS)
    counts = query("""
        SELECT component, level, COUNT(*) AS n, MAX(occurred_at) AS last_seen,
               FLOOR(EXTRACT(EPOCH FROM (occurred_at - %s)) / %s)::int AS bucket
        FROM error_events WHERE occurred_at >= %s AND occurred_at <= %s
        GROUP BY component, level, bucket""", (frm, bucket_s, frm, to))
    ever = {r["component"] for r in query("SELECT DISTINCT component FROM error_events")}
    correlated = query("""
        SELECT request_id, component, MIN(occurred_at) AS occurred_at FROM error_events
        WHERE request_id IS NOT NULL AND occurred_at >= %s AND occurred_at <= %s
        GROUP BY request_id, component""", (frm, to))

    stats: dict[str, dict] = {}
    for r in counts:
        s = stats.setdefault(r["component"], {"errors": 0, "fatal": 0, "warn": 0, "last_seen": None,
                                              "sparkline": [0] * SPARKLINE_BUCKETS})
        key = {"error": "errors", "fatal": "fatal", "warn": "warn"}[r["level"]]
        s[key] += r["n"]
        if r["level"] != "warn":
            s["sparkline"][min(max(r["bucket"], 0), SPARKLINE_BUCKETS - 1)] += r["n"]
        s["last_seen"] = max(filter(None, [s["last_seen"], r["last_seen"]]))

    origins = probable_origins(correlated)
    origin_count: dict[str, int] = {}
    for o in origins:
        origin_count[o["origin"]] = origin_count.get(o["origin"], 0) + 1

    # Node set: the request path, plus every upstream / worker that ever reported.
    node_defs = list(CORE_NODES)
    extras = sorted(c for c in ever | set(stats) if c.startswith("upstream:") or c == "worker")
    node_defs += [(c, c.split(":", 1)[1] if ":" in c else "Worker", "upstream" if ":" in c else "worker") for c in extras]

    def color(component: str) -> str:
        s = stats.get(component)
        if s and (s["fatal"] >= 1 or s["errors"] >= RED_ERRORS):
            return "red"
        if s and s["errors"] >= 1:
            return "amber"
        return "green" if component in ever else "grey"

    nodes = []
    for component, label, kind in node_defs:
        s = stats.get(component, {"errors": 0, "fatal": 0, "warn": 0, "last_seen": None,
                                  "sparkline": [0] * SPARKLINE_BUCKETS})
        nodes.append({"id": component, "component": component, "label": label, "kind": kind,
                      "color": color(component), "errors": s["errors"], "fatal": s["fatal"], "warn": s["warn"],
                      "last_seen": s["last_seen"], "sparkline": s["sparkline"],
                      "probable_origin_count": origin_count.get(component, 0)})

    # Edges follow the request flow. An edge counts the correlated failures that reached its target,
    # and is marked as the probable origin when its target is where at least one of them started
    # (the upstream case has no api event: P2 logs that failure once, as upstream:<name>).
    flow = [("web", "webserver"), ("webserver", "api"), ("api", "postgres")]
    flow += [("api", c) for c, _, kind in node_defs if kind == "upstream"]
    flow += [("worker", "postgres")] if any(k == "worker" for _, _, k in node_defs) else []
    by_request: dict[str, set] = {}
    for r in correlated:
        by_request.setdefault(r["request_id"], set()).add(r["component"])
    edges = []
    for source, target in flow:
        shared = sum(1 for comps in by_request.values() if target in comps and len(comps) >= 2)
        origin_here = sum(1 for o in origins if o["origin"] == target)
        edges.append({"id": f"{source}->{target}", "source": source, "target": target,
                      "failed_requests": shared, "probable_origin": origin_here > 0,
                      "status": "red" if origin_here else ("amber" if shared else "ok")})

    json_response(handler, 200, {"from": frm, "to": to, "nodes": nodes, "edges": edges,
                                 "probable_origins": origins[:20],
                                 "thresholds": {"red_errors": RED_ERRORS, "red_fatal": 1}})


def stats(handler):
    p = params(handler)
    frm, to = window(p)
    buckets = int_param(p, "buckets", 24, 1, 200)
    bucket_s = max(1.0, (to - frm).total_seconds() / buckets)
    rows = query("""
        SELECT FLOOR(EXTRACT(EPOCH FROM (occurred_at - %s)) / %s)::int AS bucket, level, component, COUNT(*) AS n
        FROM error_events WHERE occurred_at >= %s AND occurred_at <= %s
        GROUP BY bucket, level, component""", (frm, bucket_s, frm, to))
    series = [{"t": frm + timedelta(seconds=i * bucket_s), "total": 0, "fatal": 0, "error": 0, "warn": 0}
              for i in range(buckets)]
    by_level = {"fatal": 0, "error": 0, "warn": 0}
    by_component: dict[str, int] = {}
    for r in rows:
        b = series[min(max(r["bucket"], 0), buckets - 1)]
        b[r["level"]] += r["n"]
        b["total"] += r["n"]
        by_level[r["level"]] += r["n"]
        by_component[r["component"]] = by_component.get(r["component"], 0) + r["n"]
    extra = query("""
        SELECT COUNT(DISTINCT e.request_id) AS affected_requests,
               COUNT(DISTINCT e.fingerprint) FILTER (WHERE COALESCE(g.status, 'new') <> 'resolved') AS open_groups
        FROM error_events e LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint
        WHERE e.occurred_at >= %s AND e.occurred_at <= %s""", (frm, to))[0]
    json_response(handler, 200, {"from": frm, "to": to, "bucket_seconds": bucket_s, "series": series,
                                 "total": sum(by_level.values()), "by_level": by_level,
                                 "by_component": by_component, **extra})


def bug_report(handler, eid: str):
    rows = query("""SELECT e.*, g.occurrences, g.first_seen FROM error_events e
                    LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint WHERE e.id = %s""", (int(eid),))
    if not rows:
        return json_response(handler, 404, {"error": "not found"})
    r = rows[0]
    rid = r["request_id"]
    lines = [
        "## Error report",
        f"- When: {r['occurred_at'].isoformat()}   - Component: {r['component']}   - Level: {r['level']}",
        f"- Message: {r['message']}",
        f"- Request ID: {rid or '-'}   - Trace: {'/traces?id=' + rid if rid else '-'}",
        f"- HTTP: {r['http_method'] or '-'} {r['http_path'] or '-'} → {r['http_status'] or '-'} ({r['duration_ms'] if r['duration_ms'] is not None else '-'} ms)",
    ]
    if r["db_statement"]:
        lines.append(f"- SQL (if any): {r['db_statement']}  (SQLSTATE {r['sqlstate'] or '-'})")
    first = r["first_seen"].isoformat() if r["first_seen"] else "-"
    lines += [f"- Occurrences: {r['occurrences'] or 1} since {first} (group {r['fingerprint']})", "", "### Stack",
              r["stack"] or "(no stack)"]
    send(handler, 200, "\n".join(lines).encode(), "text/markdown; charset=utf-8")


# --------------------------------------------------------------------------- remediation (ops.py)
# "Give the admin a hand with basic errors": restart/rebuild a component, cancel a stuck app
# query, ping a component behind a 500. See ops.py for what each action actually does.

def ops_restart(handler, service: str):
    try:
        json_response(handler, 200, ops.docker_restart(service))
    except ops.OpsError as exc:
        json_response(handler, 400, {"error": str(exc)})


def ops_rebuild(handler, service: str):
    try:
        json_response(handler, 200, ops.docker_rebuild(service))
    except ops.OpsError as exc:
        json_response(handler, 400, {"error": str(exc)})


def ops_cancel_query(handler, request_id: str):
    try:
        json_response(handler, 200, ops.cancel_app_query(request_id))
    except ops.OpsError as exc:
        json_response(handler, 404, {"error": str(exc)})


def ops_ping(handler, component: str):
    try:
        json_response(handler, 200, ops.ping_component(component))
    except ops.OpsError as exc:
        json_response(handler, 400, {"error": str(exc)})


def serve_static(handler, path: str):
    """admin-ui build. Unknown paths get index.html so client-side routes (/errors, /topology…) load."""
    root = STATIC_DIR.resolve()
    target = (root / path.lstrip("/")).resolve()
    if not str(target).startswith(str(root)) or not target.is_file():
        target = root / "index.html"
    if not target.is_file():
        return json_response(handler, 404, {"error": "admin-ui is not built (STATIC_DIR missing)"})
    content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    cache = "public, max-age=31536000, immutable" if "/assets/" in str(target) else "no-cache"
    send(handler, 200, target.read_bytes(), content_type, [("Cache-Control", cache)])


ROUTES = [
    ("GET", r"/api/errors", list_errors),
    ("GET", r"/api/errors/(\d+)", get_error),
    ("GET", r"/api/trace/([0-9A-Za-z-]{1,64})", get_trace),
    ("GET", r"/api/groups", list_groups),
    ("PATCH", r"/api/groups/([0-9a-f]{32})", patch_group),
    ("GET", r"/api/topology", topology),
    ("GET", r"/api/stats", stats),
    ("GET", r"/api/bugreport/(\d+)", bug_report),
    ("POST", r"/api/ops/restart/([a-z0-9-]{1,64})", ops_restart),
    ("POST", r"/api/ops/rebuild/([a-z0-9-]{1,64})", ops_rebuild),
    ("POST", r"/api/ops/cancel-query/([0-9A-Za-z-]{1,64})", ops_cancel_query),
    ("POST", r"/api/ops/ping/([a-z0-9:_-]{1,64})", ops_ping),
]


def handle(handler) -> None:
    method = handler.command
    path = unquote(urlparse(handler.path).path)
    try:
        if path == "/healthz":
            return json_response(handler, 200, {"status": "ok"})
        if path == "/auth/login" and method == "POST":
            return login(handler)
        if path == "/auth/logout" and method == "POST":
            return logout(handler)
        if path == "/auth/me" and method == "GET":
            if not has_session(handler):
                return json_response(handler, 401, {"error": "unauthorized"})
            return json_response(handler, 200, {"user": ADMIN_USER})
        if path.startswith("/api/"):
            if not has_session(handler):
                return json_response(handler, 401, {"error": "unauthorized"})
            for route_method, pattern, fn in ROUTES:
                m = re.fullmatch(pattern, path)
                if m and route_method == method:
                    return fn(handler, *m.groups())
            return json_response(handler, 404, {"error": "not found"})
        if method in ("GET", "HEAD"):
            return serve_static(handler, path)
        return json_response(handler, 405, {"error": "method not allowed"})
    except BadRequest as exc:
        json_response(handler, 400, {"error": str(exc)})
    except Exception:
        traceback.print_exc()
        json_response(handler, 500, {"error": "internal error"})
