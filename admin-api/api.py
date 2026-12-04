"""Admin API endpoints + auth (plan section 8).

Reads/writes obs-db (error_events, error_groups, ingest_cursor). All endpoints
except GET /healthz require a session cookie from POST /auth/login.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
from datetime import datetime, timezone, timedelta
from urllib.parse import urlparse, parse_qs

import psycopg2
from psycopg2.extras import DictCursor

OBS_DB_URL = os.environ.get("OBS_DB_URL", "postgres://obs:obs@obs-db:5432/obs")
ADMIN_USER = os.environ.get("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "changeme")
SESSION_TTL_S = 8 * 3600

SESSIONS = {}  # session_id -> expiry epoch


def db():
    return psycopg2.connect(OBS_DB_URL)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def session_id_for(handler) -> str:
    cookie = handler.headers.get("Cookie", "")
    for part in cookie.split(";"):
        part = part.strip()
        if part.startswith("session_id="):
            return part.split("=", 1)[1]
    return ""


def require_session(handler) -> bool:
    sid = session_id_for(handler)
    exp = SESSIONS.get(sid)
    if sid and exp and exp > time.time():
        SESSIONS[sid] = time.time() + SESSION_TTL_S
        return True
    handler.send_response(401)
    handler.send_header("Content-Type", "application/json")
    handler.end_headers()
    handler.wfile.write(json.dumps({"error": "unauthorized"}).encode())
    return False


def json_response(handler, code: int, obj) -> None:
    body = json.dumps(obj).encode()
    handler.send_response(code)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def set_session_cookie(handler, sid: str) -> None:
    exp = datetime.now(timezone.utc) + timedelta(seconds=SESSION_TTL_S)
    handler.send_header("Set-Cookie", f"session_id={sid}; Path=/; HttpOnly; Max-Age={SESSION_TTL_S}; SameSite=Lax")


def parse_params(handler) -> dict:
    qs = parse_qs(urlparse(handler.path).query)
    return {k: v[0] if v else None for k, v in qs.items()}


def path_segments(handler) -> list:
    return [s for s in urlparse(handler.path).path.strip("/").split("/") if s]


def read_body(handler) -> dict:
    length = int(handler.headers.get("Content-Length", 0) or 0)
    raw = handler.rfile.read(length) if length else b""
    try:
        return json.loads(raw.decode("utf-8")) if raw else {}
    except json.JSONDecodeError:
        return {}


def handle(handler) -> bool:
    """Route one request. Returns True if handled (response sent)."""
    method = handler.command
    path = urlparse(handler.path).path
    segs = path_segments(handler)

    # ---- unauthenticated ----
    if path == "/healthz" and method == "GET":
        json_response(handler, 200, {"status": "ok"})
        return True

    if path == "/auth/login" and method == "POST":
        body = read_body(handler)
        if body.get("username") == ADMIN_USER and body.get("password") == ADMIN_PASSWORD:
            sid = hashlib.sha256(os.urandom(32)).hexdigest()
            SESSIONS[sid] = time.time() + SESSION_TTL_S
            handler.send_response(200)
            handler.send_header("Content-Type", "application/json")
            set_session_cookie(handler, sid)
            handler.end_headers()
            handler.wfile.write(json.dumps({"ok": True}).encode())
            return True
        handler.send_response(401)
        handler.send_header("Content-Type", "application/json")
        handler.end_headers()
        handler.wfile.write(json.dumps({"error": "invalid credentials"}).encode())
        return True

    # ---- everything else needs a session ----
    if not require_session(handler):
        return True

    # ---- /api/errors ----
    if segs == ["api", "errors"] and method == "GET":
        p = parse_params(handler)
        where = ["1=1"]
        args = []
        if p.get("from"):
            where.append("occurred_at >= %s"); args.append(p["from"])
        if p.get("to"):
            where.append("occurred_at <= %s"); args.append(p["to"])
        if p.get("component"):
            where.append("component = %s"); args.append(p["component"])
        if p.get("level"):
            where.append("level = %s"); args.append(p["level"])
        if p.get("q"):
            where.append("message ILIKE %s"); args.append(f"%{p['q']}%")
        group = p.get("group") == "1"
        limit = int(p.get("limit") or 50)
        cursor = p.get("cursor")

        if group:
            sql = f"""
                SELECT fingerprint AS id, component, MAX(level) AS level,
                       COUNT(*) AS occurrences, MAX(message) AS message,
                       MIN(first_seen) AS occurred_at, MAX(last_seen) AS ingested_at,
                       MAX(status) AS status
                FROM error_groups
                WHERE {' AND '.join(where.replace('occurred_at','first_seen') if False else 'first_seen >= %s' if False else '1=1')}
            """
            # simpler: query error_events aggregated
            sql = f"""
                SELECT fingerprint AS id, component, MAX(level) AS level,
                       COUNT(*) AS occurrences, MAX(message) AS message,
                       MIN(occurred_at) AS occurred_at, MAX(occurred_at) AS ingested_at,
                       'new' AS status
                FROM error_events
                WHERE {' AND '.join(where)}
                GROUP BY fingerprint, component
                ORDER BY occurred_at DESC
                LIMIT %s
            """
            args.append(limit)
        else:
            sql = f"""
                SELECT id, occurred_at, source, component, level, error_type, message,
                       stack, request_id, session_id, http_method, http_path,
                       http_status, duration_ms, sqlstate, db_statement, fingerprint, raw
                FROM error_events
                WHERE {' AND '.join(where)}
                ORDER BY occurred_at DESC
                LIMIT %s
            """
            args.append(limit)
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute(sql, args)
            rows = [dict(r) for r in cur.fetchall()]
            for r in rows:
                for k in ("occurred_at", "ingested_at"):
                    if r.get(k) and hasattr(r[k], "isoformat"):
                        r[k] = r[k].isoformat()
                if r.get("raw") and isinstance(r["raw"], str):
                    try:
                        r["raw"] = json.loads(r["raw"])
                    except json.JSONDecodeError:
                        pass
        json_response(handler, 200, {"errors": rows, "count": len(rows)})
        return True

    # ---- /api/errors/:id ----
    if segs == ["api", "errors", segs[-1]] and len(segs) == 3 and method == "GET":
        eid = segs[2]
        if not re.fullmatch(r"\d+", eid):
            json_response(handler, 404, {"error": "not found"})
            return True
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute(
                "SELECT * FROM error_events WHERE id = %s", (eid,)
            )
            r = cur.fetchone()
        if not r:
            json_response(handler, 404, {"error": "not found"})
            return True
        row = dict(r)
        for k in ("occurred_at", "ingested_at"):
            if row.get(k) and hasattr(row[k], "isoformat"):
                row[k] = row[k].isoformat()
        if row.get("raw") and isinstance(row["raw"], str):
            try:
                row["raw"] = json.loads(row["raw"])
            except json.JSONDecodeError:
                pass
        json_response(handler, 200, row)
        return True

    # ---- /api/trace/:request_id ----
    if segs == ["api", "trace", segs[-1]] and len(segs) == 3 and method == "GET":
        rid = segs[2]
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute(
                "SELECT occurred_at, source, component, level, error_type, message, request_id, http_status, db_statement, sqlstate "
                "FROM error_events WHERE request_id = %s ORDER BY occurred_at ASC",
                (rid,),
            )
            rows = [dict(r) for r in cur.fetchall()]
            for r in rows:
                if r.get("occurred_at") and hasattr(r["occurred_at"], "isoformat"):
                    r["occurred_at"] = r["occurred_at"].isoformat()
        json_response(handler, 200, {"request_id": rid, "events": rows})
        return True

    # ---- /api/groups ----
    if segs == ["api", "groups"] and method == "GET":
        p = parse_params(handler)
        where = ["1=1"]
        args = []
        if p.get("from"):
            where.append("first_seen >= %s"); args.append(p["from"])
        if p.get("to"):
            where.append("first_seen <= %s"); args.append(p["to"])
        if p.get("status"):
            where.append("status = %s"); args.append(p["status"])
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute(
                f"SELECT fingerprint, component, title, first_seen, last_seen, occurrences, status, note "
                f"FROM error_groups WHERE {' AND '.join(where)} ORDER BY last_seen DESC",
                args,
            )
            rows = [dict(r) for r in cur.fetchall()]
            for r in rows:
                for k in ("first_seen", "last_seen"):
                    if r.get(k) and hasattr(r[k], "isoformat"):
                        r[k] = r[k].isoformat()
        json_response(handler, 200, rows)
        return True

    # ---- PATCH /api/groups/:fingerprint ----
    if segs == ["api", "groups", segs[-1]] and len(segs) == 3 and method == "PATCH":
        fingerprint = segs[2]
        body = read_body(handler)
        status = body.get("status")
        note = body.get("note")
        if status not in ("new", "ack", "resolved"):
            json_response(handler, 400, {"error": "bad status"})
            return True
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute(
                "UPDATE error_groups SET status = %s, note = COALESCE(%s, note) WHERE fingerprint = %s RETURNING fingerprint",
                (status, note, fingerprint),
            )
            if cur.fetchone() is None:
                conn.rollback()
                json_response(handler, 404, {"error": "not found"})
                return True
            conn.commit()
        json_response(handler, 200, {"fingerprint": fingerprint, "status": status, "note": note})
        return True

    # ---- /api/topology ----
    if segs == ["api", "topology"] and method == "GET":
        p = parse_params(handler)
        where = ["1=1"]
        args = []
        if p.get("from"):
            where.append("occurred_at >= %s"); args.append(p["from"])
        if p.get("to"):
            where.append("occurred_at <= %s"); args.append(p["to"])
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute(
                f"SELECT component, level, COUNT(*) AS n "
                f"FROM error_events WHERE {' AND '.join(where)} GROUP BY component, level",
                args,
            )
            agg = {}
            for r in cur.fetchall():
                comp = r["component"]; level = r["level"]; n = r["n"]
                agg.setdefault(comp, {"errors": 0, "fatal": 0})
                if level == "error":
                    agg[comp]["errors"] += n
                elif level == "fatal":
                    agg[comp]["fatal"] += n
        components = ["browser", "webserver", "api", "postgres", "worker"]
        nodes = []
        for comp in components:
            a = agg.get(comp, {"errors": 0, "fatal": 0})
            if a["fatal"] >= 1 or a["errors"] >= 5:
                color = "red"
            elif a["errors"] >= 1:
                color = "amber"
            elif comp in agg:
                color = "green"
            else:
                color = "grey"
            nodes.append({"component": comp, "color": color, "errors": a["errors"], "fatal": a["fatal"]})
        json_response(handler, 200, {"nodes": nodes})
        return True

    # ---- GET /api/bugreport/:id ----
    if segs == ["api", "bugreport", segs[-1]] and len(segs) == 3 and method == "GET":
        eid = segs[2]
        if not re.fullmatch(r"\d+", eid):
            json_response(handler, 404, {"error": "not found"})
            return True
        with db() as conn, conn.cursor(cursor_factory=DictCursor) as cur:
            cur.execute("SELECT * FROM error_events WHERE id = %s", (eid,))
            r = cur.fetchone()
            if not r:
                json_response(handler, 404, {"error": "not found"})
                return True
            row = dict(r)
            cur.execute(
                "SELECT occurrences, first_seen FROM error_groups WHERE fingerprint = %s",
                (row["fingerprint"],),
            )
            g = cur.fetchone()
        lines = [
            "## Error report",
            f"- When: {row['occurred_at'].isoformat() if hasattr(row['occurred_at'], 'isoformat') else row['occurred_at']}   - Component: {row['component']}   - Level: {row['level']}",
            f"- Message: {row['message']}",
            f"- Request ID: {row['request_id'] or '-'}   - Trace: /trace/{row['request_id'] if row['request_id'] else '-'}",
            f"- HTTP: {row['http_method'] or '-'} {row['http_path'] or '-'} → {row['http_status'] or '-'} ({row['duration_ms'] or '-'} ms)",
        ]
        if row["db_statement"]:
            lines.append(f"- SQL (if any): {row['db_statement']}  (SQLSTATE {row['sqlstate'] or '-'})")
        occ = g["occurrences"] if g else 1
        first = g["first_seen"].isoformat() if g and g["first_seen"] and hasattr(g["first_seen"], "isoformat") else "-"
        lines.append(f"- Occurrences: {occ} since {first} (group {row['fingerprint']})")
        lines.append("")
        lines.append("### Stack")
        lines.append(row["stack"] or "")
        md = "\n".join(lines)
        handler.send_response(200)
        handler.send_header("Content-Type", "text/markdown; charset=utf-8")
        handler.send_header("Content-Length", str(len(md.encode())))
        handler.end_headers()
        handler.wfile.write(md.encode())
        return True

    json_response(handler, 404, {"error": "not found"})
    return True
