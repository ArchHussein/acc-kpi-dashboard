#!/usr/bin/env python3
"""
Local web server for the NAGA Supervision ACC KPI Dashboard.

Double-click "Start Dashboard.bat" instead of running this directly - it
launches this server and opens your browser automatically. Nothing here
needs Python/command-line knowledge to USE day to day; this file only needs
to exist and be double-clickable via the .bat launcher.

What it does:
  - Serves index.html / app.js / styles.css / data/ as normal web pages
    (same as `python -m http.server`, so live-mode ACC login still works).
  - Adds one extra endpoint, POST /api/fetch, which the dashboard's
    "Refresh data" button calls when Data source = "Local snapshot". That
    endpoint runs automation/fetch_acc_data.py's logic directly (using the
    Client Secret + refresh token stored in automation/.env) and writes a
    fresh JSON snapshot into data/ - this is the "button in the dashboard"
    fetch point.
  - Bound to 127.0.0.1 only (not your whole network) so nobody else on the
    same Wi-Fi/LAN can trigger a fetch or read your snapshot data.
"""

import json
import sys
from pathlib import Path
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "automation"))
import fetch_acc_data as fac  # noqa: E402

HOST = "127.0.0.1"
PORT = 8080


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        print("[server]", fmt % args)

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        bare_path = self.path.split("?", 1)[0].split("#", 1)[0]

        if bare_path.rstrip("/") == "/api/status":
            try:
                self._send_json(200, {"ok": True, **fac.config_status()})
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return

        if bare_path == "/callback":
            # OAuth redirect URI registered on the APS app. There's no real
            # file at /callback - serve index.html's content here so the
            # dashboard's own JS (reading window.location.search for
            # ?code=...&state=...) can complete the login. The browser's
            # address bar still shows /callback?code=... untouched.
            self.path = "/index.html"
            super().do_GET()
            return

        super().do_GET()

    def do_POST(self):
        if self.path.rstrip("/") == "/api/fetch":
            env = fac.load_env()
            logs = []
            try:
                manifest = fac.run_fetch(env, log=lambda msg: logs.append(msg))
                self._send_json(200, {"ok": True, "manifest": manifest, "log": logs})
            except fac.FetchError as e:
                self._send_json(400, {"ok": False, "error": str(e), "log": logs})
            except Exception as e:
                self._send_json(500, {"ok": False, "error": f"Unexpected error: {e}", "log": logs})
            return
        self._send_json(404, {"ok": False, "error": "Unknown endpoint"})


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    url = f"http://{HOST}:{PORT}/index.html"
    print(f"NAGA Supervision ACC KPI Dashboard running at {url}")
    print("Leave this window open while using the dashboard. Close it (or Ctrl+C) to stop.")
    try:
        import webbrowser
        webbrowser.open(url)
    except Exception:
        pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
