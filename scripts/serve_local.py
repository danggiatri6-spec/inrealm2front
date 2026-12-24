#!/usr/bin/env python3
"""Zero-dependency local static server for InRealm2 Scene Viewer (default port 3000)."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys

WEB_ROOT = Path(__file__).resolve().parents[1] / "web"


class ViewerHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/preview/"):
            self.path = "/viewer/index.html"
        return super().do_GET()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
    handler = partial(ViewerHandler, directory=str(WEB_ROOT))
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    print(f"InRealm2 Scene Viewer serving at http://127.0.0.1:{port}/viewer/?ticket=<ticket>")
    print(f"Mobile watch page: http://127.0.0.1:{port}/watch/#t=<ticket>")
    server.serve_forever()
