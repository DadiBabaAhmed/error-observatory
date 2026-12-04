<<<<<<< HEAD
"""Admin API (standard library only). P3 implementation.

GET /debug/status/<n>   -> HTTP status n (100-599), used to make Caddy log a 5xx
Everything else         -> delegated to api.py (REST + auth + ingestor)
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import ingestor
import api


def main():
    ingestor.start_ingestor()
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()

=======
"""Placeholder admin-api (standard library only). Replaced by P3.

GET /healthz            -> 200 "ok"
GET /debug/status/<n>   -> HTTP status n (100-599), used to make Caddy log a 5xx
anything else           -> 200 placeholder text
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

>>>>>>> origin/main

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
<<<<<<< HEAD
        if path.startswith("/debug/status/"):
=======
        if path == "/healthz":
            self._send(200, "ok")
        elif path.startswith("/debug/status/"):
>>>>>>> origin/main
            code = path.rsplit("/", 1)[-1]
            if code.isdigit() and 100 <= int(code) <= 599:
                self._send(int(code), f"placeholder returned {code}")
            else:
                self._send(400, "bad status")
<<<<<<< HEAD
            return
        api.handle(self)

    def do_POST(self):
        api.handle(self)

    def do_PATCH(self):
        api.handle(self)
=======
        else:
            self._send(200, "admin-api placeholder: replaced by P3")
>>>>>>> origin/main

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)


if __name__ == "__main__":
<<<<<<< HEAD
    main()
=======
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
>>>>>>> origin/main
