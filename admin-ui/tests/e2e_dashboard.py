"""Drives the real admin-ui against a running admin-api (with ingested events) in Chrome.

  pip install playwright   # uses an installed Chrome: CHROME=/usr/bin/google-chrome
  BASE_URL=http://localhost:8080 ADMIN_USER=admin ADMIN_PASSWORD=changeme \
  TRACE_REQUEST_ID=<id of a failing INSERT sent from the browser> SHOTS=/tmp/shots python3 tests/e2e_dashboard.py

Checks that every page renders API data (not mocks) and that the admin workflow of the plan's
demo script works: login, find the error, open it, copy the bug report, follow the trace.
"""
import json
import os
import re
import sys
import urllib.request
from http.cookiejar import CookieJar

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:8080")
USER, PASSWORD = os.environ.get("ADMIN_USER", "admin"), os.environ.get("ADMIN_PASSWORD", "changeme")
RID = os.environ["TRACE_REQUEST_ID"]
SHOTS = os.environ.get("SHOTS", "/tmp/shots")
CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
os.makedirs(SHOTS, exist_ok=True)

opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))


def api(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body else None,
                                 headers={"Content-Type": "application/json"})
    with opener.open(req) as r:
        return json.loads(r.read())


api("POST", "/auth/login", {"username": USER, "password": PASSWORD})
total_24h = api("GET", "/api/errors?limit=5000")["count"]
topology = api("GET", "/api/topology")

results = []


def check(name, fn):
    try:
        fn()
        results.append((name, True, ""))
    except Exception as exc:  # report every step, keep going
        results.append((name, False, (str(exc).splitlines() or [repr(exc)])[0][:200]))


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
    context = browser.new_context(viewport={"width": 1440, "height": 1000})
    context.grant_permissions(["clipboard-read", "clipboard-write"], origin=BASE)
    page = context.new_page()
    console_errors = []
    page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: console_errors.append(str(e)))
    shot = lambda name: page.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)

    def open_row(component):
        """Opens the first error row whose Component cell is exactly `component`."""
        row = page.locator("tbody tr").filter(has=page.locator("td:nth-child(2)", has_text=re.compile(f"^{re.escape(component)}$"))).first
        row.locator("td").nth(3).locator("button").click()
        drawer = page.locator("dialog[open]")
        expect(drawer).to_contain_text(f"Component{component} (")
        return drawer

    def login_redirect():
        page.goto(BASE + "/", wait_until="networkidle")
        expect(page).to_have_url(BASE + "/login")

    def wrong_password():
        page.fill("input[name=username]", USER)
        page.fill("input[name=password]", "wrong")
        page.click("button:has-text('Sign in')")
        expect(page.get_by_role("alert")).to_have_text("Wrong username or password.")
        shot("01-login")

    def login():
        page.fill("input[name=password]", PASSWORD)
        page.click("button:has-text('Sign in')")
        expect(page).to_have_url(BASE + "/")
        expect(page.get_by_text("Live · updated")).to_be_visible()

    def overview_uses_api():
        card = page.locator("section", has_text="Total Errors").first
        expect(card).to_contain_text(f"{total_24h:,}")
        for node in topology["nodes"]:
            expect(page.locator("#service-health-title").locator("xpath=ancestor::section[1]")).to_contain_text(node["id"])
        page.wait_for_timeout(500)
        shot("02-overview")

    def topology_map():
        page.click("nav >> text=System Topology")
        page.wait_for_selector(".react-flow__node")
        expect(page.locator(".react-flow__node")).to_have_count(len(topology["nodes"]))
        expect(page.locator(".react-flow__edge")).to_have_count(len(topology["edges"]))
        expect(page.get_by_text("⚑ probable origin").first).to_be_visible()
        page.locator(".react-flow__node", has_text="Database").click()
        expect(page.get_by_text("Probable origin of")).to_be_visible()
        page.wait_for_timeout(400)
        shot("03-topology")

    def node_filters_list():
        page.click("text=Explore errors")
        expect(page).to_have_url(BASE + "/errors?service=postgres")
        rows = page.locator("tbody tr")
        expect(rows.first).to_be_visible()
        for i in range(rows.count()):
            expect(rows.nth(i).locator("td").nth(1)).to_have_text("postgres")

    def find_and_open_sql_error():
        page.goto(BASE + "/errors", wait_until="networkidle")
        page.fill("input[aria-label='Search errors']", RID)
        rows = page.locator("tbody tr")
        expect(rows.first).to_be_visible()
        drawer = open_row("api")
        expect(drawer).to_contain_text(RID)
        expect(drawer).to_contain_text("POST /api/orders → 500")
        page.wait_for_timeout(300)
        shot("04-drawer-api")
        page.click("button[aria-label='Close details']")
        expect(page.locator("dialog[open]")).to_have_count(0)
        drawer = open_row("postgres")
        expect(drawer).to_contain_text("Failing SQL")
        expect(drawer).to_contain_text(f"/* request_id={RID} */ INSERT INTO orders")
        expect(drawer).to_contain_text("SQLSTATE 23514")

    def copy_bug_report():
        page.click("text=Copy as bug report")
        expect(page.locator("dialog[open] [role=status]")).to_have_text("Bug report copied to the clipboard")
        text = page.evaluate("navigator.clipboard.readText()")
        assert text.startswith("## Error report"), text[:80]
        assert f"/traces?id={RID}" in text and "SQLSTATE 23514" in text, text
        page.wait_for_timeout(300)
        shot("05-drawer-sql")

    def status_round_trip():
        drawer = page.locator("dialog[open]")
        drawer.locator("select[aria-label=Status]").select_option("Resolved")
        expect(drawer.locator("[role=status]")).to_contain_text("Marked resolved")
        fp = api("GET", f"/api/errors?q={RID}&component=postgres")["errors"][0]["fingerprint"]
        assert api("GET", f"/api/errors?q={RID}&component=postgres")["errors"][0]["status"] == "resolved"
        drawer.locator("select[aria-label=Status]").select_option("Open")
        expect(drawer.locator("[role=status]")).to_contain_text("Marked open")
        assert api("GET", f"/api/errors?q={RID}&component=postgres")["errors"][0]["status"] == "new", fp

    def trace_view():
        page.click("text=View request trace")
        expect(page).to_have_url(BASE + f"/traces?id={RID}")
        expect(page.get_by_text("Request timeline")).to_be_visible()
        expect(page.get_by_text("Database → API → Web server → Browser", exact=False)).to_be_visible()
        expect(page.locator("text=probable origin")).to_have_count(1)
        first = page.locator("section", has_text="Request timeline").locator("strong").first
        expect(first).to_have_text("Database")
        page.wait_for_timeout(300)
        shot("06-trace")

    def grouped_and_analytics():
        page.goto(BASE + "/errors", wait_until="networkidle")
        page.click("button[aria-pressed]:has-text('Grouped')")
        expect(page.locator("th", has_text="Count")).to_be_visible()
        shot("07-explorer-grouped")
        page.click("nav >> text=Analytics")
        expect(page.get_by_text("Component Comparison")).to_be_visible()
        page.wait_for_timeout(500)
        shot("08-analytics")

    def logout():
        page.click("text=Log out")
        expect(page).to_have_url(BASE + "/login")
        page.goto(BASE + "/topology", wait_until="networkidle")
        expect(page).to_have_url(BASE + "/login")

    for name, fn in [("unauthenticated visit redirects to /login", login_redirect), ("wrong password is refused", wrong_password),
                     ("login with demo credentials", login), ("overview shows API numbers and components", overview_uses_api),
                     ("topology renders API nodes/edges, origin marker, inspector", topology_map),
                     ("clicking a node filters the error list", node_filters_list),
                     ("search by request id, open API + SQL errors", find_and_open_sql_error),
                     ("copy as bug report (clipboard)", copy_bug_report), ("status change persists through the API", status_round_trip),
                     ("trace: browser→…→database, origin marked", trace_view), ("grouped view and analytics", grouped_and_analytics),
                     ("logout ends the session", logout)]:
        check(name, fn)
    browser.close()

for name, ok, detail in results:
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'' if ok else '  -> ' + detail}")
noise = [e for e in console_errors if "401" not in e]  # the 401 before login is expected
print("browser console errors:", noise or "none")
sys.exit(0 if all(ok for _, ok, _ in results) and not noise else 1)
