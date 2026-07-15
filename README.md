# NAGA Supervision — ACC KPI Dashboard

A dashboard that pulls data from Autodesk Construction Cloud (ACC) and
computes the same KPIs as the Excel workbooks described in
`KPI_Project_Features_and_Analytics.md`: per-project and per-employee
**Submittals** and **RFIs** totals, reviewed counts, review completion rate,
overdue items, category breakdown, and the unique-item-vs-credited-reviewer
reconciliation.

**Everyone who opens the dashboard — including people with no programming
background and no Python installed — uses three buttons, in order:**

1. **Log in to ACC** — they sign in with their *own* Autodesk account (a
   normal Autodesk login page, nothing installed).
2. **Choose Projects** — every ACC project they're a member of is listed
   automatically with checkboxes; they pick which ones to track. No typing
   IDs, no knowing project codes in advance.
3. **Fetch from ACC** — pulls fresh Submittals/RFIs/reviewer data and fills
   in every tab. Takes 1–3 minutes for larger projects (it looks up
   per-employee review detail, which needs one extra API call per item) —
   the status pill shows real progress the whole time.

Nothing is shared between people — everyone sees only the projects *they*
personally have access to in ACC, fetched with *their* own login.

## Getting this in front of people (you, once)

Because logging in needs a real web address (not a double-clicked file),
the dashboard has to be hosted somewhere. **GitHub Pages** is the
recommended way — free, permanent, no server to maintain:

1. Create a GitHub repository (or use an existing one) and add these three
   files to it: `index.html`, `app.js`, `styles.css`. (The `automation/`
   folder and `server.py` are a separate, optional, local-only feature —
   see below — leave them out of what you share, or include them, it won't
   break anything either way.)
2. In the repo, go to **Settings → Pages**, set the source to your default
   branch, save. GitHub gives you a URL like
   `https://<your-username>.github.io/<repo-name>/`.
3. Go to [aps.autodesk.com/myapps](https://aps.autodesk.com/myapps) → your
   app → callback URLs → add that exact URL (with `index.html` if that's
   how it resolves, e.g. `https://<your-username>.github.io/<repo-name>/index.html`).
   Also confirm the app has access to: **Data Management API**,
   **Authentication API**, and the **ACC Construction Cloud APIs** (Admin,
   Submittals, RFIs).
4. Share the GitHub Pages URL with anyone who needs it. That's the whole
   distribution step — they open the link and use the three buttons.

I can walk you through creating the repo and pushing these files the moment
you tell me the repo (existing or one you want me to help set up) — just
say so.

### If someone hits a login error

The most common cause is the callback URL not matching exactly (protocol,
domain, and path all have to match byte-for-byte what's registered on the
APS app) — double-check step 3 above. The second most common cause is the
ACC account not having access to the Submittals/RFIs modules on a given
project — that shows as a 403 and is visible in the Debug tab.

## If numbers look wrong: check the Debug tab first

Autodesk's Submittals/RFIs JSON field names can vary slightly by account and
template version. The **Debug / Field Mapping** tab shows:

- A raw sample item from each API, so you can see the real field names.
- The exact field-mapping paths the dashboard is using (editable in Settings
  → the defaults are best-effort guesses, not guaranteed to match your
  account's schema).
- Every distinct status value the API returned, and whether it's currently
  counted as "closed" — this is the direct fix for the old workbook's
  "Overdue = 0 across all projects" bug: if a status your project actually
  uses to mean "done" isn't in the closed-status list, add it in Settings and
  refresh.

Field mapping paths support:
- `a.b.c` — plain nested lookup
- `a[].b` — `a` is an array; take `.b` off each element
- `a[]` — the array itself (e.g. an array of reviewer ID strings)
- `a|b` — fallback: try `a`, use `b` only if `a` is empty/missing
- `a+b` — union: combine both (used for reviewer credit from multiple fields)

---

## Advanced/optional: local Python automation (for you, not for people you share this with)

Separately from the shared dashboard above, this repo also has a
Python-based local automation path (`automation/` + `server.py` +
`Start Dashboard.bat`) that runs entirely on your own machine, using a
stored APS Client Secret + refresh token instead of a login screen — useful
if you personally want a scheduled/unattended fetch, or a "no login screen"
experience just for yourself. **This needs Python installed and is not
something to send to anyone else** — it's a completely separate, optional
feature from the shared GitHub Pages dashboard above, which needs neither.

### One-time setup

1. **Register a second callback URL** on your APS app:
   `http://localhost:8080/callback`.
2. **Put your Client Secret in a local file.** In `automation`: copy
   `.env.example` to `.env`, open it in Notepad, paste your Client Secret
   after `APS_CLIENT_SECRET=`. This file never leaves your machine.
3. **Log in once.** Make sure `Start Dashboard.bat` isn't currently running
   (this step briefly needs port 8080 to itself), then double-click
   `automation\Login to ACC (one-time).bat`. Saves a refresh token into
   `.env` automatically.
4. **Find your project IDs.** Double-click `automation\List ACC Projects.bat`
   — prints every ACC hub/project you have access to with an ID next to
   each. Copy `automation\projects.example.json` to `automation\projects.json`
   and paste in the `projectId` values you want tracked.
5. **First run.** Double-click `Start Dashboard.bat`, then in the
   dashboard's Settings set **Data source** to "Advanced: local Python
   automation" and add the same projects there too.

### Day-to-day (you, with this mode on)

Double-click `Start Dashboard.bat`, click "Fetch from ACC" — no login
screen, it uses the stored refresh token. Closing the console window that
opens alongside the browser stops it; that's normal.

### Fully unattended (updates even if nobody opens the dashboard)

```
schtasks /create /tn "ACC KPI Fetch" /tr "python \"D:\Portfolio Tracker\acc-kpi-dashboard\automation\fetch_acc_data.py\" fetch" /sc daily /st 07:00
```
I can run this for you if you want it set up now — it's a standing change to
your system, so just ask and I'll do it (or run it yourself). Refresh
tokens aren't indefinite — if fetching starts failing with an auth error
after weeks/months, re-run `Login to ACC (one-time).bat` once.

## Files

| File | Purpose |
|---|---|
| `index.html` / `styles.css` / `app.js` | The dashboard — this is all you need to host/share. Login, project picker, KPI engine, rendering. |
| `server.py` | Local web server for the *advanced* automation path only — serves the dashboard plus a `/api/fetch` endpoint |
| `Start Dashboard.bat` | Double-click launcher for the advanced local path |
| `automation/fetch_acc_data.py` | Core fetch logic for the advanced local path |
| `automation/Login to ACC (one-time).bat` | Advanced path: one-time login |
| `automation/List ACC Projects.bat` | Advanced path: print your ACC project IDs |
| `automation/.env.example` | Advanced path: template for Client ID/Secret/refresh token |
| `automation/projects.example.json` | Advanced path: template for mapping project labels to ACC project IDs |
