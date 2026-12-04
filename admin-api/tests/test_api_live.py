"""Contract test of the admin API that admin-ui consumes, against a running admin-api whose obs-db
holds ingested events. Skipped unless ADMIN_API_URL is set.

  ADMIN_API_URL=http://localhost:8080 ADMIN_USER=admin ADMIN_PASSWORD=changeme \
  TRACE_REQUEST_ID=<request id of a failing INSERT sent from the browser> \
  python3 -m unittest tests/test_api_live.py -v
"""
import json
import os
import unittest
import urllib.error
import urllib.request
from http.cookiejar import CookieJar

BASE = os.environ.get("ADMIN_API_URL")
USER = os.environ.get("ADMIN_USER", "admin")
PASSWORD = os.environ.get("ADMIN_PASSWORD", "changeme")
TRACE_RID = os.environ.get("TRACE_REQUEST_ID")


class Client:
    def __init__(self):
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))

    def call(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(BASE + path, data=data, method=method, headers={"Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=10) as resp:
                raw, status, ctype = resp.read(), resp.status, resp.headers.get("Content-Type", "")
        except urllib.error.HTTPError as err:
            raw, status, ctype = err.read(), err.code, err.headers.get("Content-Type", "")
        return status, (json.loads(raw) if "json" in ctype else raw.decode())


@unittest.skipUnless(BASE, "ADMIN_API_URL not set")
class AdminApiContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.anon = Client()
        cls.c = Client()
        status, _ = cls.c.call("POST", "/auth/login", {"username": USER, "password": PASSWORD})
        assert status == 200, "login failed"

    def test_auth(self):
        self.assertEqual(self.anon.call("POST", "/auth/login", {"username": USER, "password": "wrong"})[0], 401)
        self.assertEqual(self.anon.call("GET", "/api/errors")[0], 401)
        self.assertEqual(self.anon.call("GET", "/auth/me")[0], 401)
        self.assertEqual(self.c.call("GET", "/auth/me"), (200, {"user": USER}))

    def test_errors_list_shape(self):
        status, body = self.c.call("GET", "/api/errors?limit=500")
        self.assertEqual(status, 200)
        self.assertGreater(body["count"], 0)
        for e in body["errors"]:
            for key in ("id", "occurred_at", "source", "component", "level", "message", "status", "request_id"):
                self.assertIn(key, e)
            self.assertIn(e["level"], ("warn", "error", "fatal"))
            self.assertIn(e["status"], ("new", "ack", "resolved"))
        self.assertEqual({e["source"] for e in body["errors"]}, {"backend", "database", "frontend", "webserver"})

    def test_filters_and_validation(self):
        _, body = self.c.call("GET", "/api/errors?component=postgres&limit=500")
        self.assertTrue(body["errors"] and all(e["component"] == "postgres" for e in body["errors"]))
        _, body = self.c.call("GET", "/api/errors?level=fatal&limit=500")
        self.assertTrue(all(e["level"] == "fatal" for e in body["errors"]))
        self.assertEqual(self.c.call("GET", "/api/errors?from=yesterday")[0], 400)
        _, body = self.c.call("GET", "/api/errors?from=2000-01-01T00:00:00Z&to=2000-01-02T00:00:00Z")
        self.assertEqual(body["count"], 0)

    def test_grouped_view(self):
        _, body = self.c.call("GET", "/api/errors?group=1")
        g = body["groups"][0]
        for key in ("fingerprint", "component", "title", "occurrences", "level", "first_seen", "last_seen", "status", "latest_id"):
            self.assertIn(key, g)

    def test_detail_bug_report_and_status_round_trip(self):
        _, body = self.c.call("GET", "/api/errors?component=postgres&limit=1")
        event = body["errors"][0]
        status, detail = self.c.call("GET", f"/api/errors/{event['id']}")
        self.assertEqual(status, 200)
        self.assertTrue(detail["db_statement"].startswith("/* request_id="))
        self.assertIsInstance(detail["raw"], dict)

        status, md = self.c.call("GET", f"/api/bugreport/{event['id']}")
        self.assertEqual(status, 200)
        self.assertIn("## Error report", md)
        self.assertIn("SQLSTATE", md)
        self.assertIn(f"/traces?id={event['request_id']}", md)

        fp = event["fingerprint"]
        self.assertEqual(self.c.call("PATCH", f"/api/groups/{fp}", {"status": "resolved", "note": "fixed in v2"})[0], 200)
        _, after = self.c.call("GET", f"/api/errors/{event['id']}")
        self.assertEqual((after["status"], after["note"]), ("resolved", "fixed in v2"))
        self.assertEqual(self.c.call("PATCH", f"/api/groups/{fp}", {"status": "bogus"})[0], 400)
        self.c.call("PATCH", f"/api/groups/{fp}", {"status": "new"})

    @unittest.skipUnless(TRACE_RID, "TRACE_REQUEST_ID not set")
    def test_trace_and_probable_origin(self):
        _, body = self.c.call("GET", f"/api/trace/{TRACE_RID}")
        self.assertEqual(body["components"], ["postgres", "api", "webserver", "web"])
        self.assertEqual(body["probable_origin"], "postgres")
        self.assertTrue(all("id" in e for e in body["events"]))

    def test_topology(self):
        _, body = self.c.call("GET", "/api/topology")
        nodes = {n["id"]: n for n in body["nodes"]}
        for core in ("web", "webserver", "api", "postgres"):
            self.assertIn(core, nodes)
        self.assertIn("upstream:payments", nodes)
        for n in body["nodes"]:
            self.assertIn(n["color"], ("red", "amber", "green", "grey"))
            self.assertEqual(len(n["sparkline"]), 12)
            self.assertEqual(sum(n["sparkline"]), n["errors"] + n["fatal"])
            expected = ("red" if n["fatal"] >= 1 or n["errors"] >= 5 else "amber" if n["errors"] >= 1
                        else n["color"] if n["color"] in ("green", "grey") else "?")
            self.assertEqual(n["color"], expected, n["id"])
        edges = {e["id"]: e for e in body["edges"]}
        self.assertTrue(edges["api->postgres"]["probable_origin"])
        self.assertTrue(edges["api->upstream:payments"]["probable_origin"])
        # every failure that reached the database started there (depth tie-break on equal ms)
        self.assertEqual(nodes["postgres"]["probable_origin_count"], nodes["postgres"]["errors"])
        for e in body["edges"]:
            self.assertIn(e["source"], nodes)
            self.assertIn(e["target"], nodes)

    def test_stats(self):
        _, errors = self.c.call("GET", "/api/errors?limit=5000")
        _, body = self.c.call("GET", "/api/stats?buckets=24")
        self.assertEqual(len(body["series"]), 24)
        self.assertEqual(body["total"], errors["count"])
        self.assertEqual(sum(b["total"] for b in body["series"]), body["total"])
        self.assertGreater(body["affected_requests"], 0)


if __name__ == "__main__":
    unittest.main()
