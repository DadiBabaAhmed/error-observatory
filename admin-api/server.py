"""Admin API (standard library + psycopg2). P3 implementation.

GET /debug/status/<n>   -> HTTP status n (100-599), used by scripts/smoke.sh to make Caddy log a 5xx
Everything else         -> api.py (REST + auth + admin-ui static files); ingestor.py runs as a thread
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import ingestor
import api


def main():
    ingestor.start_ingestor()
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.startswith("/debug/status/"):
            code = path.rsplit("/", 1)[-1]
            if code.isdigit() and 100 <= int(code) <= 599:
                self._send(int(code), f"placeholder returned {code}")
            else:
                self._send(400, "bad status")
            return
        api.handle(self)

    def do_HEAD(self):
        api.handle(self)

    def do_POST(self):
        api.handle(self)

    def do_PATCH(self):
        api.handle(self)

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)


if __name__ == "__main__":
    main()
