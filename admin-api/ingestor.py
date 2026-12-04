"""Loki → obs-db ingestor (plan section 7).

Polls the five log streams every ~10 s, upserts rows into obs-db with
source_hash dedupe, fingerprint grouping, cursor-based pagination and an
hourly 7-day purge. Runs as a daemon thread inside admin-api/server.py.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import psycopg2

LOKI_URL = os.environ.get("LOKI_URL", "http://loki:3100")
OBS_DB_URL = os.environ.get("OBS_DB_URL", "postgres://obs:obs@obs-db:5432/obs")

POLL_INTERVAL_S = 10
PAGE_LIMIT = 1000
OVERLAP_S = 60
PURGE_INTERVAL_S = 3600

# Stream key -> LogQL (plan section 7 mapping table)
QUERIES = {
    "backend": '{source="backend", level=~"(?i)error|fatal"}',
    "stderr": '{source="backend", stream="stderr"} |~ "(?i)error|exception|fatal|panic|traceback"',
    "database": '{source="database", level=~"ERROR|FATAL|PANIC"}',
    "frontend": '{source="frontend"} | json | kind="exception"',
    "webserver": '{source="webserver"} | json | status >= 500',
}

REQUEST_ID_RE = re.compile(r"request_id=([0-9a-f-]{36})")
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)


def now_ns() -> int:
    return int(time.time() * 1_000_000_000)


def parse_ts(line_obj: dict, fallback_ns: int) -> int:
    """Best-effort RFC3339/unix timestamp from a parsed log line, ns epoch."""
    for key in ("timestamp", "ts", "@timestamp"):
        val = line_obj.get(key)
        if not val:
            continue
        try:
            if isinstance(val, (int, float)):
                # unix seconds (possibly fractional)
                return int(float(val) * 1_000_000_000)
            dt = datetime.fromisoformat(str(val).replace("Z", "+00:00"))
            return int(dt.timestamp() * 1_000_000_000)
        except (ValueError, AttributeError):
            continue
    return fallback_ns


def normalize_message(message: str) -> str:
    """Strip digits, UUIDs, hex and quoted values for fingerprinting."""
    text = message or ""
    text = UUID_RE.sub("", text)
    text = re.sub(r"0x[0-9a-fA-F]+", "", text)
    text = re.sub(r"\b\d+\b", "", text)
    text = re.sub(r"'[^']*'|\"[^\"]*\"", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def fingerprint(component: str, error_type: str, message: str, stack: str) -> str:
    top_frame = ""
    if stack:
        first = stack.splitlines()[0] if stack.splitlines() else ""
        top_frame = first.strip()[:120]
    raw = f"{component or ''}|{error_type or ''}|{normalize_message(message)}|{top_frame}"
    return hashlib.md5(raw.encode("utf-8")).hexdigest()


def source_hash(stream_key: str, ts_ns: int, line: str) -> str:
    raw = f"{stream_key}|{ts_ns}|{line}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def loki_query_range(query: str, start_ns: int, end_ns: int, limit: int, direction: str = "forward"):
    params = {
        "query": query,
        "start": str(start_ns),
        "end": str(end_ns),
        "limit": str(limit),
        "direction": direction,
    }
    url = LOKI_URL.rstrip("/") + "/loki/api/v1/query_range?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(url, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    result = data.get("data", {}).get("result", [])
    out = []
    for stream in result:
        for ts_ns, line in stream.get("values", []):
            out.append((int(ts_ns), line))
    return out


def extract_request_id(line_obj: dict, statement: str = "") -> str:
    if statement:
        m = REQUEST_ID_RE.search(statement)
        if m:
            return m.group(1)
    # search any string field for a uuid-looking request id
    text = json.dumps(line_obj)
    m = REQUEST_ID_RE.search(text)
    if m:
        return m.group(1)
    return None


def map_backend(obj: dict, line: str) -> dict:
    http = obj.get("http") or {}
    context = obj.get("context") or {}
    return {
        "occurred_at": parse_ts(obj, now_ns()),
        "source": "backend",
        "component": obj.get("component") or "api",
        "level": obj.get("level") or "error",
        "error_type": obj.get("error_type"),
        "message": obj.get("message") or line,
        "stack": obj.get("stack"),
        "request_id": obj.get("request_id"),
        "session_id": obj.get("session_id"),
        "http_method": (http or {}).get("method") if isinstance(http, dict) else None,
        "http_path": (http or {}).get("path") if isinstance(http, dict) else None,
        "http_status": (http or {}).get("status") if isinstance(http, dict) else None,
        "duration_ms": (http or {}).get("duration_ms") if isinstance(http, dict) else None,
        "sqlstate": None,
        "db_statement": None,
        "raw": obj,
    }


def map_stderr(line: str) -> dict:
    return {
        "occurred_at": now_ns(),
        "source": "backend",
        "component": "api",
        "level": "fatal",
        "error_type": "stderr",
        "message": line,
        "stack": None,
        "request_id": None,
        "session_id": None,
        "http_method": None,
        "http_path": None,
        "http_status": None,
        "duration_ms": None,
        "sqlstate": None,
        "db_statement": None,
        "raw": {"message": line},
    }


def map_database(obj: dict, line: str) -> dict:
    statement = obj.get("statement") or ""
    sev = (obj.get("error_severity") or "ERROR").upper()
    if sev in ("FATAL", "PANIC"):
        level = "fatal"
    else:
        level = "error"
    return {
        "occurred_at": parse_ts(obj, now_ns()),
        "source": "database",
        "component": "postgres",
        "level": level,
        "error_type": obj.get("state_code"),
        "message": (obj.get("message") or "") + ((" | " + obj.get("detail")) if obj.get("detail") else ""),
        "stack": None,
        "request_id": extract_request_id(obj, statement),
        "session_id": obj.get("user"),
        "http_method": None,
        "http_path": None,
        "http_status": None,
        "duration_ms": None,
        "sqlstate": obj.get("state_code"),
        "db_statement": statement,
        "raw": obj,
    }


def map_frontend(obj: dict, line: str) -> dict:
    exc = (obj.get("exceptions") or [{}])[0] if isinstance(obj.get("exceptions"), list) else {}
    context = exc.get("context") or obj.get("context") or {}
    return {
        "occurred_at": parse_ts(obj, now_ns()),
        "source": "frontend",
        "component": "web",
        "level": "error",
        "error_type": exc.get("type"),
        "message": exc.get("value") or line,
        "stack": (exc.get("stacktrace") or {}).get("frames") if exc.get("stacktrace") else None,
        "request_id": context.get("request_id"),
        "session_id": None,
        "http_method": None,
        "http_path": None,
        "http_status": (context or {}).get("http_status") if isinstance(context, dict) else None,
        "duration_ms": None,
        "sqlstate": None,
        "db_statement": None,
        "raw": obj,
    }


def map_webserver(obj: dict, line: str) -> dict:
    if not isinstance(obj, dict):
        obj = {}
    method = obj.get("method") or obj.get("request", {}).get("method") if isinstance(obj.get("request"), dict) else None
    uri = obj.get("uri") or (obj.get("request") or {}).get("uri") if isinstance(obj.get("request"), dict) else None
    status = obj.get("status")
    return {
        "occurred_at": parse_ts(obj, now_ns()),
        "source": "webserver",
        "component": "webserver",
        "level": "error",
        "error_type": f"HTTP {status}" if status else None,
        "message": f"HTTP {status} {method or ''} {uri or ''}".strip(),
        "stack": None,
        "request_id": None,
        "session_id": None,
        "http_method": method,
        "http_path": uri,
        "http_status": status,
        "duration_ms": obj.get("duration_ms") or obj.get("request_time"),
        "sqlstate": None,
        "db_statement": None,
        "raw": obj,
    }


MAPPERS = {
    "backend": map_backend,
    "stderr": lambda obj, line: map_stderr(line),
    "database": map_database,
    "frontend": map_frontend,
    "webserver": map_webserver,
}


def parse_line(line: str) -> dict:
    try:
        return json.loads(line)
    except (json.JSONDecodeError, TypeError):
        return {"message": line}


def upsert_group(cur, conn, row: dict) -> None:
    fp = row["fingerprint"]
    now = datetime.now(timezone.utc).isoformat()
    cur.execute(
        """
        INSERT INTO error_groups (fingerprint, component, title, first_seen, last_seen, occurrences, status)
        VALUES (%s, %s, %s, %s, %s, 1, 'new')
        ON CONFLICT (fingerprint) DO UPDATE
          SET last_seen = GREATEST(error_groups.last_seen, EXCLUDED.last_seen),
              occurrences = error_groups.occurrences + 1
        """,
        (fp, row["component"], row["message"][:200], row["occurred_at_iso"], row["occurred_at_iso"]),
    )


def purge_old(cur) -> None:
    cur.execute("DELETE FROM error_events WHERE occurred_at < now() - interval '7 days'")
    cur.execute(
        "DELETE FROM error_groups g WHERE NOT EXISTS (SELECT 1 FROM error_events e WHERE e.fingerprint = g.fingerprint)"
    )


def poll_stream(cur, conn, stream_key: str) -> int:
    """Poll one Loki stream once. Returns number of new rows inserted."""
    query = QUERIES[stream_key]
    mapper = MAPPERS[stream_key]
    cur.execute("SELECT last_ts_ns FROM ingest_cursor WHERE stream = %s", (stream_key,))
    row = cur.fetchone()
    last_ns = row[0] if row else now_ns() - 2 * 60 * 1_000_000_000  # default: last 2 min
    start_ns = last_ns - OVERLAP_S * 1_000_000_000
    end_ns = now_ns()

    inserted = 0
    max_ns = last_ns
    try:
        entries = loki_query_range(query, start_ns, end_ns, PAGE_LIMIT)
    except (urllib.error.URLError, OSError, json.JSONDecodeError) as exc:
        print(f"ingestor: Loki query failed for {stream_key}: {exc}", flush=True)
        return 0

    while entries:
        for ts_ns, line in entries:
            max_ns = max(max_ns, ts_ns)
            obj = parse_line(line)
            row_data = mapper(obj, line)
            row_data["occurred_at_iso"] = datetime.fromtimestamp(row_data["occurred_at"] / 1e9, tz=timezone.utc).isoformat()
            row_data["fingerprint"] = fingerprint(row_data["component"], row_data["error_type"] or "", row_data["message"] or "", row_data["stack"] or "")
            sh = source_hash(stream_key, ts_ns, line)
            try:
                cur.execute(
                    """
                    INSERT INTO error_events (occurred_at, source, component, level, error_type, message, stack,
                                              request_id, session_id, http_method, http_path, http_status,
                                              duration_ms, sqlstate, db_statement, fingerprint, raw, source_hash)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                    ON CONFLICT (source_hash) DO NOTHING
                    """,
                    (
                        row_data["occurred_at_iso"], row_data["source"], row_data["component"], row_data["level"],
                        row_data["error_type"], row_data["message"], row_data["stack"],
                        row_data["request_id"], row_data["session_id"], row_data["http_method"],
                        row_data["http_path"], row_data["http_status"], row_data["duration_ms"],
                        row_data["sqlstate"], row_data["db_statement"], row_data["fingerprint"],
                        json.dumps(row_data["raw"]), sh,
                    ),
                )
                if cur.rowcount == 1:
                    inserted += 1
                    upsert_group(cur, conn, row_data)
            except psycopg2.Error as exc:
                print(f"ingestor: insert failed for {stream_key}: {exc}", flush=True)
                conn.rollback()
                continue
        if len(entries) < PAGE_LIMIT:
            break
        # continue from the last timestamp seen
        start_ns = max_ns + 1
        try:
            entries = loki_query_range(query, start_ns, end_ns, PAGE_LIMIT)
        except (urllib.error.URLError, OSError, json.JSONDecodeError) as exc:
            print(f"ingestor: Loki pagination failed for {stream_key}: {exc}", flush=True)
            break

    conn.commit()
    if max_ns > last_ns:
        cur.execute(
            "INSERT INTO ingest_cursor (stream, last_ts_ns) VALUES (%s,%s) "
            "ON CONFLICT (stream) DO UPDATE SET last_ts_ns = EXCLUDED.last_ts_ns",
            (stream_key, max_ns),
        )
        conn.commit()
    return inserted


def run_ingestor_loop() -> None:
    """Entry point: start the ingestor as a daemon thread target."""
    conn = None
    last_purge = 0
    while True:
        try:
            if conn is None or conn.closed:
                conn = psycopg2.connect(OBS_DB_URL)
                conn.autocommit = False
                with conn.cursor() as cur:
                    for stream_key in QUERIES:
                        cur.execute(
                            "INSERT INTO ingest_cursor (stream, last_ts_ns) VALUES (%s,%s) "
                            "ON CONFLICT (stream) DO NOTHING",
                            (stream_key, now_ns() - 2 * 60 * 1_000_000_000),
                        )
                    conn.commit()

            total = 0
            with conn.cursor() as cur:
                for stream_key in QUERIES:
                    total += poll_stream(cur, conn, stream_key)

            now = time.time()
            if now - last_purge >= PURGE_INTERVAL_S:
                with conn.cursor() as cur:
                    purge_old(cur)
                    conn.commit()
                last_purge = now

            if total:
                print(f"ingestor: inserted {total} new error rows", flush=True)
        except Exception as exc:  # never kill the ingestor thread
            print(f"ingestor: loop error: {exc}", flush=True)
            try:
                if conn is not None:
                    conn.rollback()
            except Exception:
                pass
            conn = None
        time.sleep(POLL_INTERVAL_S)


def start_ingestor() -> threading.Thread:
    t = threading.Thread(target=run_ingestor_loop, name="ingestor", daemon=True)
    t.start()
    return t
