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

# Stream key -> LogQL (plan section 7 mapping table).
# frontend: Alloy writes Faro exceptions as logfmt ("kind=exception ...") since P1 dropped
# log_format=json; the line filter accepts both formats so a config change cannot silently
# stop browser errors from being ingested.
QUERIES = {
    "backend": '{source="backend", level=~"(?i)error|fatal"}',
    "stderr": '{source="backend", stream="stderr"} |~ "(?i)error|exception|fatal|panic|traceback"',
    "database": '{source="database", level=~"ERROR|FATAL|PANIC"}',
    "frontend": '{source="frontend"} |~ "kind=exception|\\"kind\\":\\"exception\\""',
    "webserver": '{source="webserver"} | json | status >= 500',
}

REQUEST_ID_RE = re.compile(r"request_id=([0-9a-f-]{36})")
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)
UUID_ONLY_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def now_ns() -> int:
    return int(time.time() * 1_000_000_000)


def _parse_time_string(val: str) -> datetime | None:
    """ISO 8601 (backend), PostgreSQL jsonlog ("2026-12-03 22:52:59.986 UTC") and
    Go time.String() from Alloy's Faro lines ("2026-12-03 22:52:59.986 +0000 UTC")."""
    text = val.strip()
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        pass
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*([+-]\d{4})?\s*([A-Za-z]+)?", text)
    if not m:
        return None
    date, clock, frac, offset, zone = m.groups()
    micros = (frac or "0")[:6].ljust(6, "0")
    if offset:
        tz = datetime.strptime(offset, "%z").tzinfo
    elif zone in (None, "UTC", "GMT", "Z"):
        tz = timezone.utc
    else:
        return None  # named local zone (e.g. CET): ambiguous, use the Loki timestamp instead
    return datetime.strptime(f"{date} {clock}.{micros}", "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=tz)


def parse_ts(line_obj: dict, fallback_ns: int) -> int:
    """Event time from the line itself, else the Loki entry timestamp (never "now":
    the trace view and the probable-origin rule order events by this value)."""
    for key in ("timestamp", "ts", "@timestamp"):
        val = line_obj.get(key)
        if val in (None, ""):
            continue
        if isinstance(val, (int, float)):
            return int(float(val) * 1_000_000_000)  # unix seconds (Caddy)
        dt = _parse_time_string(str(val))
        if dt is not None:
            return int(dt.timestamp() * 1_000_000_000)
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


def top_app_frame(stack: str) -> str:
    """First stack frame that belongs to the application (plan: top_app_stack_frame)."""
    for line in (stack or "").splitlines():
        frame = line.strip()
        if frame.startswith("at ") and "node_modules" not in frame and "node:" not in frame:
            return re.sub(r":\d+(:\d+)?\)?$", "", frame)[:160]  # line numbers change on every deploy
    return ""


def fingerprint(component: str, error_type: str, message: str, stack: str) -> str:
    raw = f"{component or ''}|{error_type or ''}|{normalize_message(message)}|{top_app_frame(stack)}"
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
    out.sort(key=lambda entry: entry[0])  # several streams come back as separate lists
    return out


def extract_request_id(line_obj: dict, statement: str = "") -> str | None:
    if statement:
        m = REQUEST_ID_RE.search(statement)
        if m:
            return m.group(1)
    m = REQUEST_ID_RE.search(json.dumps(line_obj))
    return m.group(1) if m else None


def _as_int(value):
    try:
        return int(value) if value not in (None, "") else None
    except (TypeError, ValueError):
        return None


def _valid_request_id(value) -> str | None:
    return value.lower() if isinstance(value, str) and UUID_ONLY_RE.match(value) else None


def _row(**fields) -> dict:
    base = dict(error_type=None, stack=None, request_id=None, session_id=None, http_method=None,
                http_path=None, http_status=None, duration_ms=None, sqlstate=None, db_statement=None)
    base.update(fields)
    return base


def map_backend(obj: dict, line: str, ts_ns: int) -> dict:
    http = obj.get("http") if isinstance(obj.get("http"), dict) else {}
    return _row(
        occurred_at=parse_ts(obj, ts_ns), source="backend",
        component=obj.get("component") or "api", level=obj.get("level") or "error",
        error_type=obj.get("error_type"), message=obj.get("message") or line, stack=obj.get("stack"),
        request_id=_valid_request_id(obj.get("request_id")), session_id=obj.get("session_id"),
        http_method=http.get("method"), http_path=http.get("path"),
        http_status=_as_int(http.get("status")), duration_ms=_as_int(http.get("duration_ms")),
        raw=obj,
    )


def map_stderr(obj: dict, line: str, ts_ns: int) -> dict:
    return _row(occurred_at=ts_ns, source="backend", component="api", level="fatal",
                error_type="stderr", message=line, raw={"message": line})


def map_database(obj: dict, line: str, ts_ns: int) -> dict:
    statement = obj.get("statement") or ""
    sev = (obj.get("error_severity") or "ERROR").upper()
    detail = obj.get("detail")
    return _row(
        occurred_at=parse_ts(obj, ts_ns), source="database", component="postgres",
        level="fatal" if sev in ("FATAL", "PANIC") else "error",
        error_type=obj.get("state_code"),
        message=(obj.get("message") or line) + (f" | {detail}" if detail else ""),
        request_id=extract_request_id(obj, statement),
        sqlstate=obj.get("state_code"), db_statement=statement or None, raw=obj,
    )


def map_frontend(obj: dict, line: str, ts_ns: int) -> dict:
    """Alloy faro.receiver line: flat keys kind/type/value/stacktrace/context_* (logfmt or json).
    A raw Faro payload (exceptions[]) is also accepted."""
    if isinstance(obj.get("exceptions"), list) and obj["exceptions"]:
        exc = obj["exceptions"][0]
        ctx = exc.get("context") or {}
        frames = (exc.get("stacktrace") or {}).get("frames") or []
        stack = "\n".join(f"  at {f.get('function', '?')} ({f.get('filename', '?')}:{f.get('lineno', 0)}:{f.get('colno', 0)})" for f in frames)
        return _row(occurred_at=parse_ts(exc, ts_ns), source="frontend", component="web", level="error",
                    error_type=exc.get("type"), message=exc.get("value") or line, stack=stack or None,
                    request_id=_valid_request_id(ctx.get("request_id")),
                    http_status=_as_int(ctx.get("http_status")), raw=obj)
    return _row(
        occurred_at=parse_ts(obj, ts_ns), source="frontend", component="web", level="error",
        error_type=obj.get("type"), message=obj.get("value") or line, stack=obj.get("stacktrace"),
        request_id=_valid_request_id(obj.get("context_request_id")),
        session_id=obj.get("session_id"), http_status=_as_int(obj.get("context_http_status")),
        http_path=obj.get("page_url"), raw=obj,
    )


def _header(headers, name: str):
    if not isinstance(headers, dict):
        return None
    for key, value in headers.items():
        if key.lower() == name:
            return value[0] if isinstance(value, list) and value else value
    return None


def map_webserver(obj: dict, line: str, ts_ns: int) -> dict:
    """Caddy JSON access log: request.{method,uri,headers}, status, duration (seconds), resp_headers."""
    request = obj.get("request") if isinstance(obj.get("request"), dict) else {}
    method, uri, status = request.get("method"), request.get("uri"), _as_int(obj.get("status"))
    duration = obj.get("duration")
    request_id = _header(obj.get("resp_headers"), "x-request-id") or _header(request.get("headers"), "x-request-id")
    return _row(
        occurred_at=parse_ts(obj, ts_ns), source="webserver", component="webserver", level="error",
        error_type=f"HTTP {status}" if status else None,
        message=f"HTTP {status} {method or ''} {uri or ''}".strip(),
        request_id=_valid_request_id(request_id),
        http_method=method, http_path=uri, http_status=status,
        duration_ms=int(float(duration) * 1000) if isinstance(duration, (int, float)) else None,
        raw=obj,
    )


MAPPERS = {
    "backend": map_backend,
    "stderr": map_stderr,
    "database": map_database,
    "frontend": map_frontend,
    "webserver": map_webserver,
}

LOGFMT_PAIR = re.compile(r'([^\s=]+)=("(?:[^"\\]|\\.)*"|[^\s]*)')


def parse_logfmt(line: str) -> dict:
    """go-logfmt output: key=value or key="quoted \"escaped\" value" (JSON-compatible escapes)."""
    out = {}
    for key, value in LOGFMT_PAIR.findall(line):
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except json.JSONDecodeError:
                value = value[1:-1]
        out[key] = value
    return out


def parse_line(line: str) -> dict:
    try:
        obj = json.loads(line)
        if isinstance(obj, dict):
            return obj
    except (json.JSONDecodeError, TypeError):
        pass
    if re.match(r"^\s*[^\s=]+=", line or ""):
        return parse_logfmt(line)
    return {"message": line}


def upsert_group(cur, conn, row: dict) -> None:
    fp = row["fingerprint"]
    now = datetime.now(timezone.utc).isoformat()
    cur.execute(
        """
        INSERT INTO error_groups (fingerprint, component, title, first_seen, last_seen, occurrences, status)
        VALUES (%s, %s, %s, %s, %s, 1, 'new')
        ON CONFLICT (fingerprint) DO UPDATE
          SET first_seen = LEAST(error_groups.first_seen, EXCLUDED.first_seen),
              last_seen = GREATEST(error_groups.last_seen, EXCLUDED.last_seen),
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
            row_data = mapper(obj, line, ts_ns)
            row_data["occurred_at_iso"] = datetime.fromtimestamp(row_data["occurred_at"] / 1e9, tz=timezone.utc).isoformat()
            row_data["fingerprint"] = fingerprint(row_data["component"], row_data["error_type"] or "", row_data["message"] or "", row_data["stack"] or "")
            sh = source_hash(stream_key, ts_ns, line)
            try:
                # One bad line must not roll back the rows already inserted from this page.
                cur.execute("SAVEPOINT ingest_row")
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
                cur.execute("RELEASE SAVEPOINT ingest_row")
            except psycopg2.Error as exc:
                print(f"ingestor: insert failed for {stream_key}: {exc}", flush=True)
                cur.execute("ROLLBACK TO SAVEPOINT ingest_row")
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
