#!/usr/bin/env python3
"""
Local automation logic for the NAGA Supervision ACC KPI Dashboard.

Runs on YOUR machine only, using only the Python standard library (no pip
installs needed). It holds your APS Client Secret in a local .env file that
YOU create (copy .env.example -> .env and fill it in yourself) - this script
never sends the secret anywhere except directly to Autodesk's token endpoint
over HTTPS, and it is never embedded in the browser-facing dashboard.

Used two ways:
  1. Directly from a terminal (see the commands below), or via the
     double-click .bat launchers in this folder.
  2. Imported by ../server.py, which exposes run_fetch() as a button in the
     dashboard itself ("Refresh data" when Data source = Local snapshot).

Commands:
  python fetch_acc_data.py login          One-time interactive login. Opens
                                           your browser, captures a refresh
                                           token, and saves it into .env.
  python fetch_acc_data.py list-projects  Prints your ACC hubs/projects and
                                           their IDs, to help fill in projects.json.
  python fetch_acc_data.py fetch          Fetches Submittals/RFIs/Users for
                                           every project in projects.json and
                                           writes JSON snapshots into ../data/.
"""

import json
import sys
import time
import secrets
import webbrowser
import urllib.request
import urllib.parse
import urllib.error
from pathlib import Path
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = Path(__file__).resolve().parent
ENV_PATH = HERE / ".env"
PROJECTS_PATH = HERE / "projects.json"
DATA_PATH = HERE.parent / "data"

AUTH_BASE = "https://developer.api.autodesk.com/authentication/v2"
DM_BASE = "https://developer.api.autodesk.com/project/v1"
SUBMITTALS_BASE = "https://developer.api.autodesk.com/construction/submittals/v2"
RFIS_BASE = "https://developer.api.autodesk.com/construction/rfis/v2"
ADMIN_BASE = "https://developer.api.autodesk.com/construction/admin/v1"

SCOPES = "data:read account:read"


class FetchError(Exception):
    """Raised for any recoverable problem — callers (CLI or server.py) decide how to surface it."""
    pass


def load_env():
    env = {}
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    return env


def set_env_value(key, value):
    lines = ENV_PATH.read_text(encoding="utf-8").splitlines() if ENV_PATH.exists() else []
    found = False
    for i, line in enumerate(lines):
        if line.strip().startswith(key + "="):
            lines[i] = f"{key}={value}"
            found = True
            break
    if not found:
        lines.append(f"{key}={value}")
    ENV_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")


def config_status():
    """Non-secret summary of setup completeness, safe to expose over the local API."""
    env = load_env()
    return {
        "hasClientId": bool(env.get("APS_CLIENT_ID")),
        "hasClientSecret": bool(env.get("APS_CLIENT_SECRET")),
        "hasRefreshToken": bool(env.get("APS_REFRESH_TOKEN")),
        "hasProjectsFile": PROJECTS_PATH.exists(),
        "projectCount": len(json.loads(PROJECTS_PATH.read_text(encoding="utf-8"))) if PROJECTS_PATH.exists() else 0,
    }


def require_env(env, key):
    val = env.get(key)
    if not val:
        raise FetchError(f"Missing {key} in .env - copy .env.example to .env and fill it in first "
                          f"(see automation/README.md).")
    return val


def http_post_form(url, fields):
    data = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        raise FetchError(f"Request to {url} failed ({e.code}): {body}")
    except urllib.error.URLError as e:
        raise FetchError(f"Could not reach {url}: {e}")


def http_get(url, token):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        raise FetchError(f"GET {url} failed ({e.code}): {body}")
    except urllib.error.URLError as e:
        raise FetchError(f"Could not reach {url}: {e}")


def get_access_token(env):
    client_id = require_env(env, "APS_CLIENT_ID")
    client_secret = require_env(env, "APS_CLIENT_SECRET")
    refresh_token = require_env(env, "APS_REFRESH_TOKEN")
    tok = http_post_form(f"{AUTH_BASE}/token", {
        "grant_type": "refresh_token",
        "client_id": client_id,
        "client_secret": client_secret,
        "refresh_token": refresh_token,
        "scope": SCOPES,
    })
    if tok.get("refresh_token"):
        set_env_value("APS_REFRESH_TOKEN", tok["refresh_token"])
    return tok["access_token"]


# --- one-time interactive login -------------------------------------------

class _CallbackHandler(BaseHTTPRequestHandler):
    code = None

    def do_GET(self):
        qs = urllib.parse.urlparse(self.path).query
        params = urllib.parse.parse_qs(qs)
        if "code" in params:
            _CallbackHandler.code = params["code"][0]
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<html><body>Login received. You can close this tab and return to the terminal.</body></html>")

    def log_message(self, fmt, *args):
        pass


def cmd_login(env):
    client_id = require_env(env, "APS_CLIENT_ID")
    client_secret = require_env(env, "APS_CLIENT_SECRET")
    # Same URL registered as the callback on the APS app, and the same one
    # the dashboard itself uses (server.py serves /callback too) - one
    # registered URL covers both flows.
    redirect_uri = env.get("AUTOMATION_REDIRECT_URI", "http://localhost:8080/callback")
    port = int(urllib.parse.urlparse(redirect_uri).port or 8080)

    state = secrets.token_urlsafe(16)
    params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "scope": SCOPES,
        "state": state,
    }
    url = f"{AUTH_BASE}/authorize?{urllib.parse.urlencode(params)}"
    print(f"Opening browser for login. If it doesn't open, visit:\n{url}\n")
    print(f"NOTE: {redirect_uri} must be registered as a callback URL on your APS app.\n")
    webbrowser.open(url)

    try:
        server = HTTPServer(("localhost", port), _CallbackHandler)
    except OSError as e:
        raise FetchError(
            f"Could not open port {port} to catch the login callback ({e}). "
            f"If the dashboard (Start Dashboard.bat) is currently running, close it first and retry - "
            f"they share the same port."
        )
    print(f"Waiting for callback on {redirect_uri} ...")
    while _CallbackHandler.code is None:
        server.handle_request()
    code = _CallbackHandler.code

    tok = http_post_form(f"{AUTH_BASE}/token", {
        "grant_type": "authorization_code",
        "code": code,
        "client_id": client_id,
        "client_secret": client_secret,
        "redirect_uri": redirect_uri,
    })
    set_env_value("APS_REFRESH_TOKEN", tok["refresh_token"])
    print("Login complete. Refresh token saved to .env - you can now use the dashboard's Refresh button, "
          "or run 'list-projects' / 'fetch' from here.")


# --- data fetching ----------------------------------------------------------

def strip_b_prefix(project_id):
    return project_id[2:] if project_id.startswith("b.") else project_id


def fetch_all_pages(url_base, token, params=None):
    out = []
    offset = 0
    limit = 200
    while True:
        qs = dict(params or {})
        qs["limit"] = limit
        qs["offset"] = offset
        url = f"{url_base}?{urllib.parse.urlencode(qs)}"
        page = http_get(url, token)
        results = page.get("results") or page.get("data") or []
        out.extend(results)
        total = (page.get("pagination") or {}).get("totalResults", len(results))
        offset += len(results)
        if not results or offset >= total or len(results) < limit:
            break
    return out


def fetch_item_tasks(pid, item_id, token):
    """
    Confirmed against real data: a submittal item's top-level fields
    (ballInCourtUsers, manager, respondedBy...) do NOT reliably identify which
    named person reviewed it - ballInCourtUsers only holds whoever currently
    has the ball (cleared once the item moves on), and respondedBy/manager
    are consistently an admin/coordinator account entering results on behalf
    of the real reviewer. The per-item /steps sub-resource has per-TASK
    assignedTo + completion status, which is what actually identifies the
    responsible person. Returns a flat list of task dicts for this item.
    """
    steps = fetch_all_pages(f"{SUBMITTALS_BASE}/projects/{pid}/items/{item_id}/steps", token)
    out = []
    for step in steps:
        for task in (step.get("tasks") or []):
            out.append({
                "itemId": item_id,
                "assignedTo": task.get("assignedTo"),
                "status": task.get("status"),
                "isRequired": task.get("isRequired"),
                "dueDate": task.get("stepDueDate"),
                "completedAt": task.get("completedAt"),
            })
    return out


def list_projects(env):
    """Returns [{hubId, hubName, projectId, projectName}, ...]. Raises FetchError."""
    token = get_access_token(env)
    hubs = http_get(f"{DM_BASE}/hubs", token).get("data", [])
    out = []
    for hub in hubs:
        hub_name = (hub.get("attributes") or {}).get("name", hub["id"])
        projects = http_get(f"{DM_BASE}/hubs/{hub['id']}/projects", token).get("data", [])
        for p in projects:
            pname = (p.get("attributes") or {}).get("name", p["id"])
            out.append({"hubId": hub["id"], "hubName": hub_name, "projectId": p["id"], "projectName": pname})
    return out


def cmd_list_projects(env):
    projects = list_projects(env)
    if not projects:
        print("No hubs/projects visible to this account/token.")
        return
    current_hub = None
    for p in projects:
        if p["hubId"] != current_hub:
            current_hub = p["hubId"]
            print(f"Hub: {p['hubName']}  ({p['hubId']})")
        print(f"    {p['projectName']}   projectId={p['projectId']}")
    print("\nCopy the projectId values you need into projects.json (see projects.example.json).")


def run_fetch(env, log=print):
    """
    Core fetch used by both the CLI 'fetch' command and server.py's /api/fetch
    endpoint. Raises FetchError on any problem. Returns the manifest dict.
    """
    if not PROJECTS_PATH.exists():
        raise FetchError("projects.json not found - copy projects.example.json to projects.json and fill in "
                          "projectId values (run 'list-projects' first to find them).")
    projects = json.loads(PROJECTS_PATH.read_text(encoding="utf-8"))
    token = get_access_token(env)
    DATA_PATH.mkdir(exist_ok=True)

    manifest_projects = []
    for proj in projects:
        pid = proj.get("projectId")
        label = proj.get("label", pid)
        if not pid:
            log(f"Skipping '{label}' - no projectId set yet.")
            continue
        clean_pid = strip_b_prefix(pid)
        proj_dir = DATA_PATH / pid
        proj_dir.mkdir(parents=True, exist_ok=True)

        log(f"Fetching {label} ({pid}) ...")
        users_raw = fetch_all_pages(f"{ADMIN_BASE}/projects/{clean_pid}/users", token)
        users = [{
            # autodeskId (the "Oxygen ID") - not the ACC-internal id - is what
            # Submittals/RFIs items actually reference in manager/
            # ballInCourtUsers/reviewers/assignedTo. Confirmed against real
            # data: the ACC-internal id never matches those fields.
            "id": u.get("autodeskId") or u.get("id"),
            "name": u.get("name") or " ".join(filter(None, [u.get("firstName"), u.get("lastName")])) or u.get("email"),
            "email": u.get("email"),
        } for u in users_raw]

        submittals = fetch_all_pages(f"{SUBMITTALS_BASE}/projects/{clean_pid}/items", token)
        rfis = fetch_all_pages(f"{RFIS_BASE}/projects/{clean_pid}/rfis", token)

        # typeId -> human label (e.g. "(SM) Materials Submittal"). This is
        # where the Tdoc/SM/SD/IR category convention actually lives for
        # Submittals - not on the item's own identifier/title fields.
        item_types_raw = fetch_all_pages(f"{SUBMITTALS_BASE}/projects/{clean_pid}/item-types", token)
        submittal_types = {t["id"]: t.get("value", t.get("key", t["id"])) for t in item_types_raw}

        # Per-item task fetch - one extra call per submittal, this is what
        # gives accurate per-employee reviewed/pending credit (see
        # fetch_item_tasks docstring for why the item-level fields alone
        # aren't reliable for this).
        tasks = []
        for i, item in enumerate(submittals):
            tasks.extend(fetch_item_tasks(clean_pid, item["id"], token))
            if (i + 1) % 25 == 0:
                log(f"  ...tasks fetched for {i + 1}/{len(submittals)} submittals")

        (proj_dir / "users.json").write_text(json.dumps(users, indent=2), encoding="utf-8")
        (proj_dir / "submittals.json").write_text(json.dumps(submittals, indent=2), encoding="utf-8")
        (proj_dir / "rfis.json").write_text(json.dumps(rfis, indent=2), encoding="utf-8")
        (proj_dir / "submittal-types.json").write_text(json.dumps(submittal_types, indent=2), encoding="utf-8")
        (proj_dir / "submittal-tasks.json").write_text(json.dumps(tasks, indent=2), encoding="utf-8")
        log(f"  {len(submittals)} submittals, {len(rfis)} rfis, {len(users)} users, "
            f"{len(submittal_types)} submittal types, {len(tasks)} submittal tasks")
        manifest_projects.append({"projectId": pid, "label": label})

    manifest = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z",
        "projects": manifest_projects,
    }
    (DATA_PATH / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    log(f"Done. Wrote snapshot to {DATA_PATH}")
    return manifest


def cmd_fetch(env):
    run_fetch(env)


def main():
    env = load_env()
    cmd = sys.argv[1] if len(sys.argv) > 1 else "fetch"
    try:
        if cmd == "login":
            cmd_login(env)
        elif cmd == "list-projects":
            cmd_list_projects(env)
        elif cmd == "fetch":
            cmd_fetch(env)
        else:
            sys.exit(f"Unknown command: {cmd}. Use login | list-projects | fetch")
    except FetchError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
