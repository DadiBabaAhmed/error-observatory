"""Ingestor mapping tests on real log lines (plan section 7).

Fixtures: backend.jsonl, stderr.txt and postgres.jsonl come from a real run of the instrumented
app against PostgreSQL 16; faro.logfmt follows Alloy v1.5.1's Exception.KeyVal() + go-logfmt
exactly; caddy.jsonl follows Caddy 2.8's JSON access log.
Run: cd admin-api && python3 -m unittest discover -s tests -v
"""
import json
import re
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ingestor  # noqa: E402

FIXTURES = Path(__file__).parent / "fixtures"
RID_SQL = "e1cedfaf-5756-4c41-a004-547896104bdc"
LOKI_TS = 1_900_000_000_000_000_000  # arbitrary Loki entry time, far from the events


def lines(name):
    return [l for l in (FIXTURES / name).read_text().splitlines() if l.strip()]


def iso(ns):
    return datetime.fromtimestamp(ns / 1e9, tz=timezone.utc).isoformat(timespec="milliseconds")


def mapped(stream, line):
    return ingestor.MAPPERS[stream](ingestor.parse_line(line), line, LOKI_TS)


class BackendStream(unittest.TestCase):
    def test_contract_a_lines_map_one_to_one(self):
        rows = [mapped("backend", l) for l in lines("backend.jsonl")]
        sql = next(r for r in rows if r["request_id"] == RID_SQL)
        self.assertEqual(sql["component"], "api")
        self.assertEqual(sql["error_type"], "DatabaseError")
        self.assertEqual(sql["http_method"], "POST")
        self.assertEqual(sql["http_status"], 500)
        self.assertEqual(iso(sql["occurred_at"]), "2026-12-03T22:52:59.987+00:00")
        upstream = next(r for r in rows if r["component"] == "upstream:payments")
        self.assertEqual(upstream["error_type"], "HTTP 500")


class DatabaseStream(unittest.TestCase):
    def test_utc_jsonlog_timestamp_and_request_id_from_sql_comment(self):
        row = mapped("database", lines("postgres.jsonl")[0])
        self.assertEqual(row["request_id"], RID_SQL)
        self.assertEqual(row["sqlstate"], "23514")
        self.assertEqual(row["level"], "error")
        self.assertTrue(row["db_statement"].startswith(f"/* request_id={RID_SQL} */ INSERT INTO orders"))
        self.assertEqual(iso(row["occurred_at"]), "2026-12-03T22:52:59.986+00:00")

    def test_named_local_zone_falls_back_to_loki_time_not_now(self):
        row = mapped("database", lines("postgres.jsonl")[-1])  # "... CET"
        self.assertEqual(row["occurred_at"], LOKI_TS)


class FrontendStream(unittest.TestCase):
    def test_logql_filter_matches_alloy_logfmt_and_json(self):
        logql_regex = re.search(r'\|~ "(.*)"$', ingestor.QUERIES["frontend"]).group(1).replace('\\"', '"')
        self.assertRegex(lines("faro.logfmt")[0], logql_regex)
        self.assertRegex('{"kind":"exception","type":"Error"}', logql_regex)

    def test_faro_exception_with_request_id(self):
        row = mapped("frontend", lines("faro.logfmt")[0])
        self.assertEqual(row["component"], "web")
        self.assertEqual(row["error_type"], "ApiError")
        self.assertEqual(row["message"], "POST api/orders failed with HTTP 500")
        self.assertEqual(row["request_id"], RID_SQL)
        self.assertEqual(row["http_status"], 500)
        self.assertEqual(row["session_id"], "Kp3x9QmZ2a")
        self.assertIsInstance(row["stack"], str)
        self.assertIn("\n  at request (http://localhost/app/assets/", row["stack"])
        self.assertEqual(iso(row["occurred_at"]), "2026-12-03T22:53:00.012+00:00")

    def test_uncaught_browser_error_without_request_id(self):
        row = mapped("frontend", lines("faro.logfmt")[1])
        self.assertEqual(row["error_type"], "Error")
        self.assertEqual(row["message"], 'Deliberate frontend error from the "Throw frontend error" button')
        self.assertIsNone(row["request_id"])


class WebserverStream(unittest.TestCase):
    def test_caddy_access_log(self):
        row = mapped("webserver", lines("caddy.jsonl")[0])
        self.assertEqual(row["http_status"], 500)
        self.assertEqual(row["http_path"], "/app/api/orders")
        self.assertEqual(row["request_id"], RID_SQL, "X-Request-ID from the response headers links Caddy to the trace")
        self.assertEqual(row["duration_ms"], 4)
        self.assertEqual(row["message"], "HTTP 500 POST /app/api/orders")
        self.assertEqual(iso(row["occurred_at"]), "2026-12-03T22:53:00.006+00:00")


class StderrStream(unittest.TestCase):
    def test_stderr_line_uses_loki_time(self):
        row = mapped("stderr", next(l for l in lines("stderr.txt") if l.startswith("ConfigError")))
        self.assertEqual(row["level"], "fatal")
        self.assertEqual(row["occurred_at"], LOKI_TS)


class Fingerprint(unittest.TestCase):
    def test_same_error_different_numbers_and_ids_share_a_fingerprint(self):
        a = ingestor.fingerprint("api", "DatabaseError", "row 12 failed for 7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90",
                                 "Error: x\n    at handler (/app/dist/routes/orders.js:31:9)")
        b = ingestor.fingerprint("api", "DatabaseError", "row 99 failed for 0b5c1f0e-2d7a-4c47-9a5e-3c1d2b4a5f60",
                                 "Error: y\n    at handler (/app/dist/routes/orders.js:33:2)")
        self.assertEqual(a, b)

    def test_top_app_frame_skips_dependencies(self):
        stack = ("error: boom\n    at /app/node_modules/pg-pool/index.js:45:11\n"
                 "    at async createOrder (/app/dist/routes/orders.js:31:9)")
        self.assertEqual(ingestor.top_app_frame(stack), "at async createOrder (/app/dist/routes/orders.js")


class Parsing(unittest.TestCase):
    def test_logfmt_with_escapes(self):
        obj = ingestor.parse_logfmt('a=1 msg="say \\"hi\\"\\nnext" empty= z=x=y')
        self.assertEqual(obj["a"], "1")
        self.assertEqual(obj["msg"], 'say "hi"\nnext')
        self.assertEqual(obj["empty"], "")

    def test_one_trace_spans_four_components(self):
        events = [mapped("backend", l) for l in lines("backend.jsonl")]
        events += [mapped("database", l) for l in lines("postgres.jsonl")]
        events += [mapped("frontend", l) for l in lines("faro.logfmt")]
        events += [mapped("webserver", l) for l in lines("caddy.jsonl")]
        trace = sorted((e for e in events if e["request_id"] == RID_SQL), key=lambda e: e["occurred_at"])
        self.assertEqual([e["component"] for e in trace], ["postgres", "api", "webserver", "web"])
        json.dumps([e["raw"] for e in trace])  # raw stays JSON-serialisable for the JSONB column


if __name__ == "__main__":
    unittest.main()
