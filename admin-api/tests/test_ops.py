"""Remediation actions (ops.py): restart / rebuild / ping / cancel-query.

Run: cd admin-api && python3 -m unittest tests.test_ops -v
Docker is faked. The cancel-query tests need a real PostgreSQL and are skipped unless one answers at
APP_DB_URL (default postgres://app:app@localhost:5432/appdb).
"""
import os
import sys
import threading
import time
import unittest
import uuid
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("APP_DB_URL", "postgres://app:app@localhost:5432/appdb")

import ops  # noqa: E402


class FakeDocker:
    """Records `docker ...` invocations and answers the few the module makes."""

    def __init__(self):
        self.calls = []

    def __call__(self, *args, timeout=60):
        self.calls.append(args)
        if args[0] == "ps":
            service = [a for a in args if a.startswith("label=com.docker.compose.service=")][0].split("=")[-1]
            return f"{service}-cid"
        if args[0] == "inspect":
            return "/srv/demo/error-observatory" if "working_dir" in args[2] else "error-observatory-admin-api"
        return ""


class Restart(unittest.TestCase):
    def test_restart_uses_labels_not_compose_file(self):
        fake = FakeDocker()
        with mock.patch.object(ops, "_run_docker", fake):
            self.assertTrue(ops.docker_restart("app")["ok"])
        self.assertEqual(fake.calls[-1], ("restart", "app-cid"))
        self.assertFalse(any(c[0] == "compose" for c in fake.calls), "restart must not need a compose file")

    def test_unknown_service_refused(self):
        for bad in ("admin-api", "obs-db", "../etc", "nope"):
            with self.assertRaises(ops.OpsError):
                ops.docker_restart(bad)

    def test_proxy_restart_is_deferred_so_the_http_answer_survives(self):
        fake = FakeDocker()
        with mock.patch.object(ops, "_run_docker", fake), mock.patch.object(ops.time, "sleep"):
            result = ops.docker_restart("proxy")
            self.assertTrue(result["deferred"])
            time.sleep(0.2)  # background thread (sleep is mocked)
        self.assertIn(("restart", "proxy-cid"), fake.calls)

    def test_concurrent_second_click_is_rejected(self):
        gate = threading.Event()

        def slow(*args, timeout=60):
            if args[0] == "ps":
                return "app-cid"
            gate.wait(2)
            return ""

        with mock.patch.object(ops, "_run_docker", slow):
            t = threading.Thread(target=ops.docker_restart, args=("app",))
            t.start()
            time.sleep(0.1)
            with self.assertRaisesRegex(ops.OpsError, "already running"):
                ops.docker_restart("app")
            gate.set()
            t.join()


class Rebuild(unittest.TestCase):
    def test_rebuild_runs_compose_in_helper_with_host_path(self):
        fake = FakeDocker()
        with mock.patch.object(ops, "_run_docker", fake):
            self.assertTrue(ops.docker_rebuild("app")["ok"])
        run = [c for c in fake.calls if c[0] == "run"][0]
        self.assertIn("/srv/demo/error-observatory:/srv/demo/error-observatory:ro", run)
        self.assertEqual(run[run.index("--entrypoint") + 1], "docker")
        self.assertEqual(run[-5:], ("up", "-d", "--build", "--no-deps", "app"))
        self.assertIn("-w", run)

    def test_stock_image_services_are_not_rebuildable(self):
        for svc in ("proxy", "db", "alloy", "loki", "grafana"):
            with self.assertRaisesRegex(ops.OpsError, "nothing to rebuild"):
                ops.docker_rebuild(svc)

    def test_build_gets_a_long_timeout(self):
        fake = FakeDocker()
        seen = {}
        orig = fake.__call__

        def spy(*args, timeout=60):
            if args[0] == "run":
                seen["t"] = timeout
            return orig(*args)

        with mock.patch.object(ops, "_run_docker", spy):
            ops.docker_rebuild("app")
        self.assertGreaterEqual(seen["t"], 300)


class Ping(unittest.TestCase):
    def test_every_pingable_component_is_wired(self):
        self.assertEqual(ops.COMPONENT_HEALTH_URLS["webserver"], "http://proxy:8081/health")
        with self.assertRaisesRegex(ops.OpsError, "browser"):
            ops.ping_component("web")
        with self.assertRaises(ops.OpsError):
            ops.ping_component("nope")

    def test_unreachable_is_reported_not_raised(self):
        with mock.patch.object(ops, "COMPONENT_HEALTH_URLS", {"api": "http://127.0.0.1:9/healthz"}):
            r = ops.ping_component("api")
        self.assertFalse(r["ok"])
        self.assertIn("error", r)


def _pg_up():
    try:
        import psycopg2
        psycopg2.connect(ops.APP_DB_URL, connect_timeout=2).close()
        return True
    except Exception:
        return False


@unittest.skipUnless(_pg_up(), "no PostgreSQL reachable at APP_DB_URL")
class CancelQuery(unittest.TestCase):
    def setUp(self):
        import psycopg2
        self.psycopg2 = psycopg2
        self.conns = []

    def tearDown(self):
        for c in self.conns:
            try:
                c.close()
            except Exception:
                pass

    def connect(self):
        c = self.psycopg2.connect(ops.APP_DB_URL)
        c.autocommit = True
        self.conns.append(c)
        return c

    def test_idle_pooled_connection_is_left_alone(self):
        rid = str(uuid.uuid4())
        pooled = self.connect()
        pooled.cursor().execute(f"/* request_id={rid} */ SELECT 1")  # finished; connection idle in the pool
        with self.assertRaisesRegex(ops.OpsError, "no query is running"):
            ops.cancel_app_query(rid)
        pooled.cursor().execute("SELECT 1")  # still usable -> was not terminated

    def test_stuck_query_is_cancelled_cooperatively(self):
        rid = str(uuid.uuid4())
        victim, outcome = self.connect(), {}

        def run():
            try:
                victim.cursor().execute(f"/* request_id={rid} */ SELECT pg_sleep(30)")
            except self.psycopg2.Error as exc:
                outcome["err"] = type(exc).__name__

        t = threading.Thread(target=run)
        t.start()
        time.sleep(0.8)
        result = ops.cancel_app_query(rid)
        t.join(5)
        self.assertEqual(outcome.get("err"), "QueryCanceled")
        self.assertEqual(result["terminated_pids"], [])  # cancel was enough, nothing was killed
        victim.cursor().execute("SELECT 1")  # connection survived

    def test_ping_postgres(self):
        r = ops.ping_component("postgres")
        self.assertTrue(r["ok"], r)


if __name__ == "__main__":
    unittest.main()
