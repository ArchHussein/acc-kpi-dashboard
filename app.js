/* =========================================================================
 * NAGA Supervision — ACC KPI Dashboard
 * Static, client-only app. Auth = APS 3-legged OAuth with PKCE (no backend,
 * no client secret). All Autodesk Construction Cloud calls happen directly
 * from this page after login.
 *
 * Field-mapping note: Autodesk's Submittals/RFIs v2 API JSON shapes vary by
 * account/template. The DEFAULT_MAPPING objects below are best-effort
 * defaults — verify/adjust them against the raw sample in the Debug tab
 * after your first live fetch (see mapping-editor rendering further down).
 * ========================================================================= */

const AUTH_BASE = 'https://developer.api.autodesk.com/authentication/v2';
const DM_BASE = 'https://developer.api.autodesk.com/project/v1';
const SUBMITTALS_BASE = 'https://developer.api.autodesk.com/construction/submittals/v2';
const RFIS_BASE = 'https://developer.api.autodesk.com/construction/rfis/v2';
const ADMIN_BASE = 'https://developer.api.autodesk.com/construction/admin/v1';

const LS_KEY = 'accKpiSettings';
const SS_TOKEN_KEY = 'accKpiToken';
const SS_PKCE_KEY = 'accKpiPkce';

const DEFAULT_SETTINGS = {
  // Client ID is a public identifier for PKCE/public OAuth clients — safe to
  // ship as a default. The Client Secret is intentionally NEVER stored here;
  // see README.md / automation/ for the local-script path that needs it.
  clientId: 'pnX16Pp7AfB6UpR7gdJZPmaQObwYLVAyQMCAz9syMwptLI8a',
  // Defaults to wherever this page is actually being served from (works
  // unmodified on localhost, GitHub Pages, or any other static host) — must
  // match a callback URL registered on the APS app. Every visitor logs in
  // with their OWN Autodesk account; nothing here is shared/secret.
  redirectUri: window.location.href.split('?')[0].split('#')[0],
  scopes: 'data:read account:read',
  // Empty by default — everyone who opens this (you, a friend, anyone)
  // clicks "Choose Projects" after logging in to auto-discover and pick
  // from every ACC project THEY have access to. No IDs to type, no codes
  // to know in advance.
  projects: [],
  // 'live' = everything happens in the browser after login (works for
  // anyone, no install). 'snapshot' is an advanced/optional mode for
  // whoever owns the automation/ Python scripts locally — see Settings.
  dataSource: 'live',
  snapshotPath: 'data',
  autoRefreshMinutes: 10, // 0 disables periodic auto-refresh while the tab is open
  coreTeam: [
    'Amr Hemaida', 'Mohamed Ali', 'Lowins Marfil',
    'Sreejith Poomangalath', 'Hesham Awad', 'Ajmal Abdulsalam'
  ],
  otherReviewers: [
    'Marites Sanchez', 'Mohamed Kamal Abdelbary', 'Naga Dcone', 'Naga Engone', 'Naga PMone'
  ],
  // Matched against the submittal's TYPE NAME (resolved from typeId via the
  // item-types endpoint - see submittal-types.json), not the identifier or
  // title. Confirmed against real NAGA data: item-types literally includes
  // "(SM) Materials Submittal", "(SD) Shop Drawings", "(IR) Inspection
  // Request", "(Tdoc) Transmittal of Documents" - these prefixes are the
  // account's actual configured convention. Falls back to identifier/title
  // matching (old behavior) if no type-name is available.
  categoryRules: [
    { prefix: '(Tdoc)', label: 'Transmittals' },
    { prefix: '(SM)', label: 'Material Submittals' },
    { prefix: '(SD)', label: 'Shop Drawings' },
    { prefix: '(IR)', label: 'Inspection Requests' }
  ],
  closedStatuses: [
    '3', 'closed', 'approved', 'approved as noted', 'approved-as-noted', 'void', 'answered', 'terminated'
  ],
  fieldMapping: {
    submittal: {
      id: 'id',
      identifier: 'identifier',
      title: 'title',
      typeId: 'typeId',
      // Submittals API has no plain "status" string - statusId is the
      // numeric code (confirmed "3" = responded/closed across real data).
      status: 'statusId',
      // dueDate itself is usually null in practice - the live deadline is
      // whichever stage the item is currently at.
      dueDate: 'managerDueDate|submitterDueDate|dueDate',
      createdAt: 'createdAt',
      // ballInCourtUsers (not "reviewers", which doesn't exist on real
      // Submittals items) - confirmed to include core-team member IDs.
      reviewers: 'ballInCourtUsers[]'
    },
    rfi: {
      id: 'id',
      // RFIs use customIdentifier ("RFI-0017"), not a plain "identifier".
      identifier: 'customIdentifier',
      title: 'title',
      status: 'status',
      dueDate: 'dueDate',
      createdAt: 'createdAt',
      // reviewers[].oxygenId - confirmed more accurate than assignedTo,
      // which can point at a coordinator rather than the actual reviewer(s).
      reviewers: 'reviewers[].oxygenId'
    }
  }
};

let settings = loadSettings();
let auth = loadToken();

let state = {
  users: {},          // projectId -> [{id, name, email}]
  submittals: {},     // projectId -> [raw items]
  rfis: {},           // projectId -> [raw items]
  submittalTypes: {}, // projectId -> { typeId: "human name" }
  submittalTasks: {}, // projectId -> [{itemId, assignedTo, status, dueDate}] — see fetchSubmittalTasks
  rawSampleSubmittal: null,
  rawSampleRfi: null,
  statusValuesSeen: new Set(),
  discoveredProjects: [] // [{hubId, hubName, projectId, projectName}]
};

// ---------------------------------------------------------------------------
// Settings persistence
// ---------------------------------------------------------------------------
function loadSettings() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    const parsed = JSON.parse(raw);
    return Object.assign(structuredClone(DEFAULT_SETTINGS), parsed);
  } catch (e) {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

function saveSettings() {
  localStorage.setItem(LS_KEY, JSON.stringify(settings));
}

function loadToken() {
  try {
    const raw = sessionStorage.getItem(SS_TOKEN_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function saveToken(tok) {
  auth = tok;
  sessionStorage.setItem(SS_TOKEN_KEY, JSON.stringify(tok));
}

function clearToken() {
  auth = null;
  sessionStorage.removeItem(SS_TOKEN_KEY);
}

// ---------------------------------------------------------------------------
// PKCE / OAuth
// ---------------------------------------------------------------------------
function randomString(len) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => ('0' + b.toString(16)).slice(-2)).join('').slice(0, len);
}

function base64UrlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(input) {
  const enc = new TextEncoder().encode(input);
  return await crypto.subtle.digest('SHA-256', enc);
}

async function startLogin() {
  if (!settings.clientId) {
    alert('Set your APS Client ID in Settings first.');
    openSettings();
    return;
  }
  const verifier = randomString(64);
  const challenge = base64UrlEncode(await sha256(verifier));
  const state_ = randomString(24);
  sessionStorage.setItem(SS_PKCE_KEY, JSON.stringify({ verifier, state: state_ }));

  const url = new URL(AUTH_BASE + '/authorize');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('redirect_uri', settings.redirectUri);
  url.searchParams.set('scope', settings.scopes);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state_);
  window.location.href = url.toString();
}

async function handleAuthCallback() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const returnedState = params.get('state');
  if (!code) return;

  const pkceRaw = sessionStorage.getItem(SS_PKCE_KEY);
  if (!pkceRaw) return;
  const pkce = JSON.parse(pkceRaw);
  if (pkce.state !== returnedState) {
    console.warn('OAuth state mismatch — ignoring callback.');
    return;
  }

  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', code);
  body.set('client_id', settings.clientId);
  body.set('redirect_uri', settings.redirectUri);
  body.set('code_verifier', pkce.verifier);

  const res = await fetch(AUTH_BASE + '/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  // Strip the ?code=&state= query, keep whatever path/subpath this page is
  // actually served under (works at the domain root, a GitHub Pages
  // /repo-name/ subpath, or anywhere else).
  history.replaceState({}, '', window.location.pathname);

  if (!res.ok) {
    setStatusPill('Login failed — see console', 'error');
    console.error('Token exchange failed', await res.text());
    return;
  }
  const tok = await res.json();
  saveToken({
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresAt: Date.now() + (tok.expires_in * 1000) - 30000
  });
  setStatusPill('Connected', 'connected');
  updateAuthButtons();
}

async function refreshTokenIfNeeded() {
  if (!auth) return null;
  if (Date.now() < auth.expiresAt) return auth.accessToken;
  if (!auth.refreshToken) { clearToken(); return null; }

  const body = new URLSearchParams();
  body.set('grant_type', 'refresh_token');
  body.set('client_id', settings.clientId);
  body.set('refresh_token', auth.refreshToken);
  body.set('scope', settings.scopes);

  const res = await fetch(AUTH_BASE + '/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  if (!res.ok) { clearToken(); return null; }
  const tok = await res.json();
  saveToken({
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token || auth.refreshToken,
    expiresAt: Date.now() + (tok.expires_in * 1000) - 30000
  });
  return auth.accessToken;
}

function logout() {
  clearToken();
  setStatusPill('Not connected', '');
  updateAuthButtons();
}

// ---------------------------------------------------------------------------
// Generic APS fetch + pagination
// ---------------------------------------------------------------------------
async function apsFetch(url) {
  const token = await refreshTokenIfNeeded();
  if (!token) throw new Error('Not authenticated');
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Request failed (${res.status}) for ${url}: ${text}`);
  }
  return res.json();
}

// Handles both offset/limit-style and results/pagination.nextUrl-style pagination.
async function apsFetchAllPages(baseUrl, params) {
  let out = [];
  let offset = 0;
  const limit = 200;
  while (true) {
    const url = new URL(baseUrl);
    Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
    url.searchParams.set('limit', limit);
    url.searchParams.set('offset', offset);
    const page = await apsFetch(url.toString());
    const results = page.results || page.data || [];
    out = out.concat(results);
    const total = page.pagination ? page.pagination.totalResults : results.length;
    offset += results.length;
    if (results.length === 0 || offset >= total) break;
    if (results.length < limit) break; // defensive: fewer than a full page means done
  }
  return out;
}

// ---------------------------------------------------------------------------
// Path resolver for configurable field mapping
// a.b.c            -> nested lookup
// a[].b            -> obj.a is array; map each element's .b (flattened)
// a[]              -> obj.a as-is (array of primitives or objects)
// ---------------------------------------------------------------------------
function getByPath(obj, path) {
  if (!path) return undefined;
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null) return undefined;
    const part = parts[i];
    if (part.endsWith('[]')) {
      const key = part.slice(0, -2);
      const arr = key ? cur[key] : cur;
      if (!Array.isArray(arr)) return undefined;
      const rest = parts.slice(i + 1).join('.');
      if (!rest) return arr;
      return arr.map(el => getByPath(el, rest)).filter(v => v !== undefined);
    }
    cur = cur[part];
  }
  return cur;
}

// mapping value syntax on top of getByPath:
//   "a|b"  -> fallback: try a, use b only if a is empty/missing
//   "a+b"  -> union: use both a and b together (for combining reviewer lists)
function isEmptyValue(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

function resolveMappingPath(obj, expr) {
  if (!expr) return undefined;
  const unionParts = expr.split('+').map(s => s.trim());
  const results = unionParts.map(part => {
    const fallbackPaths = part.split('|').map(s => s.trim());
    for (const p of fallbackPaths) {
      const val = getByPath(obj, p);
      if (!isEmptyValue(val)) return val;
    }
    return undefined;
  }).filter(v => !isEmptyValue(v));
  if (unionParts.length === 1) return results[0];
  return results.flatMap(v => Array.isArray(v) ? v : [v]);
}

function normalizeReviewerList(raw) {
  if (raw == null) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map(v => {
    if (v == null) return null;
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    if (typeof v === 'object') return v.id || v.userId || v.autodeskId || v.oxygenId || v.email || null;
    return null;
  }).filter(Boolean);
}

function applyMapping(rawItem, mapping) {
  const status = resolveMappingPath(rawItem, mapping.status);
  return {
    id: resolveMappingPath(rawItem, mapping.id) ?? rawItem.id,
    identifier: resolveMappingPath(rawItem, mapping.identifier) || '',
    title: resolveMappingPath(rawItem, mapping.title) || '',
    typeId: mapping.typeId ? (resolveMappingPath(rawItem, mapping.typeId) || null) : null,
    status: status == null ? '' : String(status),
    dueDate: resolveMappingPath(rawItem, mapping.dueDate) || null,
    createdAt: resolveMappingPath(rawItem, mapping.createdAt) || null,
    reviewerIds: normalizeReviewerList(resolveMappingPath(rawItem, mapping.reviewers)),
    raw: rawItem
  };
}

// ---------------------------------------------------------------------------
// Data Management API — hub/project discovery (stable, well-documented API)
// ---------------------------------------------------------------------------
async function discoverHubsAndProjects() {
  const hubsRes = await apsFetch(DM_BASE + '/hubs');
  const hubs = hubsRes.data || [];
  const out = [];
  for (const hub of hubs) {
    const projRes = await apsFetch(DM_BASE + `/hubs/${hub.id}/projects`);
    const projects = projRes.data || [];
    for (const p of projects) {
      out.push({
        hubId: hub.id,
        hubName: hub.attributes ? hub.attributes.name : hub.id,
        projectId: p.id,
        projectName: p.attributes ? p.attributes.name : p.id
      });
    }
  }
  state.discoveredProjects = out;
  return out;
}

// ---------------------------------------------------------------------------
// Project picker — the main "list every project I'm a member of, pick with
// checkboxes" flow. Replaces having to know/type ACC project IDs.
// ---------------------------------------------------------------------------
async function openProjectPicker() {
  if (!auth) { alert('Log in to ACC first.'); return; }
  document.getElementById('project-picker-backdrop').classList.add('open');
  document.getElementById('project-picker-body').innerHTML = '<div class="empty-state">Loading your projects…</div>';
  document.getElementById('project-picker-search').value = '';
  // Seeded from saved settings, but lives independently of them while the
  // picker is open — checkbox toggles update this directly, so filtering
  // (which re-renders only the matching rows) never loses an in-progress,
  // not-yet-saved selection for a project currently scrolled/filtered out.
  state.pickerSelection = new Set(settings.projects.map(p => p.projectId));
  try {
    await discoverHubsAndProjects();
    renderProjectPickerBody();
  } catch (e) {
    console.error(e);
    document.getElementById('project-picker-body').innerHTML =
      `<div class="empty-state">Could not load your projects: ${e.message}</div>`;
  }
}

function closeProjectPicker() {
  document.getElementById('project-picker-backdrop').classList.remove('open');
}

function renderProjectPickerBody(filterText) {
  const el = document.getElementById('project-picker-body');
  const selected = state.pickerSelection || new Set();
  const filter = (filterText || '').trim().toLowerCase();

  if (!state.discoveredProjects.length) {
    el.innerHTML = '<div class="empty-state">No ACC projects found for this account.</div>';
    return;
  }

  const byHub = new Map();
  for (const p of state.discoveredProjects) {
    if (filter && !p.projectName.toLowerCase().includes(filter)) continue;
    if (!byHub.has(p.hubId)) byHub.set(p.hubId, { hubName: p.hubName, projects: [] });
    byHub.get(p.hubId).projects.push(p);
  }

  if (!byHub.size) {
    el.innerHTML = '<div class="empty-state">No projects match that filter.</div>';
    return;
  }

  let html = '';
  for (const { hubName, projects } of byHub.values()) {
    html += `<div class="picker-hub-group"><h4>${hubName}</h4>`;
    for (const p of projects) {
      const id = `pick-${p.projectId}`;
      html += `<div class="picker-row">
        <input type="checkbox" id="${id}" data-project-id="${p.projectId}" data-hub-id="${p.hubId}" data-project-name="${p.projectName.replace(/"/g, '&quot;')}" ${selected.has(p.projectId) ? 'checked' : ''}>
        <label for="${id}">${p.projectName}</label>
      </div>`;
    }
    html += `</div>`;
  }
  el.innerHTML = html;

  el.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.pickerSelection.add(cb.dataset.projectId);
      else state.pickerSelection.delete(cb.dataset.projectId);
    });
  });
}

function saveProjectPickerSelection() {
  const byId = {};
  state.discoveredProjects.forEach(p => { byId[p.projectId] = p; });
  settings.projects = Array.from(state.pickerSelection || [])
    .map(id => {
      const p = byId[id];
      return p ? { label: p.projectName, hubId: p.hubId, projectId: id } : null;
    })
    .filter(Boolean);
  saveSettings();
  closeProjectPicker();
  updateAuthButtons();
  if (settings.projects.length) {
    refreshAllData();
  }
}

// Construction Cloud APIs (Submittals/RFIs/Admin) expect the project GUID
// WITHOUT the "b." hub-style prefix that Data Management API returns.
function stripBPrefix(id) {
  return id && id.startsWith('b.') ? id.slice(2) : id;
}

async function fetchProjectUsers(projectId) {
  const pid = stripBPrefix(projectId);
  try {
    const results = await apsFetchAllPages(ADMIN_BASE + `/projects/${pid}/users`);
    return results.map(u => ({
      // autodeskId (Oxygen ID), not the ACC-internal id — confirmed this is
      // what Submittals/RFIs items actually reference for reviewer credit.
      id: u.autodeskId || u.id,
      name: u.name || [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email,
      email: u.email
    }));
  } catch (e) {
    console.warn('Could not fetch project users for', projectId, e);
    return [];
  }
}

async function fetchSubmittals(projectId) {
  const pid = stripBPrefix(projectId);
  return apsFetchAllPages(SUBMITTALS_BASE + `/projects/${pid}/items`);
}

async function fetchRfis(projectId) {
  const pid = stripBPrefix(projectId);
  return apsFetchAllPages(RFIS_BASE + `/projects/${pid}/rfis`);
}

async function fetchSubmittalTypes(projectId) {
  const pid = stripBPrefix(projectId);
  try {
    const results = await apsFetchAllPages(SUBMITTALS_BASE + `/projects/${pid}/item-types`);
    const byId = {};
    results.forEach(t => { byId[t.id] = t.value || t.key || t.id; });
    return byId;
  } catch (e) {
    console.warn('Could not fetch submittal item-types for', projectId, e);
    return {};
  }
}

// Per-item task fetch (one extra call per submittal — see automation's
// fetch_item_tasks docstring for why this is the only reliable source of
// per-employee reviewed/pending credit). Run with limited concurrency so a
// project with hundreds of submittals doesn't fire hundreds of requests at
// once against Autodesk's rate limits.
async function fetchSubmittalTasks(projectId, items, onProgress) {
  const pid = stripBPrefix(projectId);
  const CONCURRENCY = 6;
  const out = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      const item = items[idx];
      try {
        const steps = await apsFetchAllPages(SUBMITTALS_BASE + `/projects/${pid}/items/${item.id}/steps`);
        for (const step of steps) {
          for (const task of (step.tasks || [])) {
            out.push({
              itemId: item.id,
              assignedTo: task.assignedTo,
              status: task.status,
              isRequired: task.isRequired,
              dueDate: task.stepDueDate,
              completedAt: task.completedAt
            });
          }
        }
      } catch (e) {
        console.warn('Could not fetch steps for submittal', item.id, e);
      }
      if (onProgress) onProgress(idx + 1, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// Snapshot data source — reads JSON files written locally by
// automation/fetch_acc_data.py (same-origin fetch, no auth needed here).
// Contract: <snapshotPath>/manifest.json, <snapshotPath>/<projectId>/{submittals,rfis,users}.json
// ---------------------------------------------------------------------------
async function loadSnapshotJson(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not load ${path} (${res.status})`);
  return res.json();
}

async function loadFromSnapshot() {
  const base = settings.snapshotPath.replace(/\/$/, '');
  // No manifest yet just means "no successful fetch has run" — not a fatal
  // error. Fall through so per-project files (if any exist independently)
  // still get a chance, and so a real problem surfaces via fetchWarning
  // instead of a generic thrown error.
  const manifest = await loadSnapshotJson(`${base}/manifest.json`).catch(() => ({}));
  for (const proj of settings.projects) {
    const dir = `${base}/${proj.projectId}`;
    const [users, submittals, rfis, types, tasks] = await Promise.all([
      loadSnapshotJson(`${dir}/users.json`).catch(() => []),
      loadSnapshotJson(`${dir}/submittals.json`).catch(() => []),
      loadSnapshotJson(`${dir}/rfis.json`).catch(() => []),
      loadSnapshotJson(`${dir}/submittal-types.json`).catch(() => ({})),
      loadSnapshotJson(`${dir}/submittal-tasks.json`).catch(() => [])
    ]);
    state.users[proj.projectId] = users;
    state.submittals[proj.projectId] = submittals;
    state.rfis[proj.projectId] = rfis;
    state.submittalTypes[proj.projectId] = types;
    state.submittalTasks[proj.projectId] = tasks;
    if (submittals.length && !state.rawSampleSubmittal) state.rawSampleSubmittal = submittals[0];
    if (rfis.length && !state.rawSampleRfi) state.rawSampleRfi = rfis[0];
  }
  return manifest.generatedAt || null;
}

// Calls server.py's POST /api/fetch — this is the actual "button in the
// dashboard" trigger for a fresh ACC pull using the locally-stored refresh
// token/secret (see automation/). Not available if the page is served by a
// plain static server (no server.py) — degrades gracefully to "load whatever
// snapshot already exists" in that case, with a visible warning.
async function triggerLocalFetch() {
  let res;
  try {
    res = await fetch('/api/fetch', { method: 'POST' });
  } catch (e) {
    return { ok: false, unavailable: true, error: 'Could not reach the local server.' };
  }
  if (res.status === 404) {
    return { ok: false, unavailable: true, error: 'This page isn\'t being served by server.py.' };
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    return { ok: false, unavailable: false, error: body.error || `Server returned ${res.status}` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Category classification
// ---------------------------------------------------------------------------
// Priority: resolved type name (from typeId via item-types, e.g. "(SM)
// Materials Submittal") > identifier prefix (older accounts / RFIs) > title
// substring (free-text fallback). Whichever actually carries the Tdoc/SM/SD/IR
// convention on a given account wins - see the Debug tab to check which one applies.
function classify(typeName, identifier, title) {
  // identifier can be a plain number in real data (e.g. Submittals API) -
  // coerce to string before comparing.
  const candidates = [typeName, identifier, title].filter(v => v !== null && v !== undefined && v !== '');
  for (const candidate of candidates) {
    const upper = String(candidate).toUpperCase();
    const rule = settings.categoryRules.find(r => {
      const p = r.prefix.toUpperCase();
      return upper.startsWith(p) || upper.includes(p);
    });
    if (rule) return rule.label;
  }
  return 'Uncategorized';
}

function isClosedStatus(status) {
  const s = (status || '').toLowerCase().trim();
  return settings.closedStatuses.some(c => s === c.toLowerCase().trim());
}

function isOverdue(item) {
  if (!item.dueDate) return false;
  if (isClosedStatus(item.status)) return false;
  const due = new Date(item.dueDate);
  if (isNaN(due.getTime())) return false;
  return due.getTime() < Date.now();
}

// ---------------------------------------------------------------------------
// Metrics engine
// Mirrors the workbook's own methodology: an item can credit multiple
// reviewers (matches the .md's "KPI Summary totals can exceed unique item
// counts" note), reconciled separately via unique-item counts.
// ---------------------------------------------------------------------------
function resolvePersonName(reviewerId, usersById) {
  const u = usersById[reviewerId];
  return u ? u.name : reviewerId;
}

function classifyPerson(name) {
  if (!name) return 'Unmapped';
  const lower = name.toLowerCase();
  if (settings.coreTeam.some(n => lower.includes(n.toLowerCase()) || n.toLowerCase().includes(lower))) return 'core';
  if (settings.otherReviewers.some(n => lower.includes(n.toLowerCase()) || n.toLowerCase().includes(lower))) return 'other';
  return 'unmapped';
}

function creditPerson(perPerson, name, proj, assigned, reviewed, overdue) {
  if (!perPerson[name]) perPerson[name] = { bucket: classifyPerson(name) };
  if (!perPerson[name][proj.label]) perPerson[name][proj.label] = { assigned: 0, reviewed: 0, overdue: 0 };
  const cell = perPerson[name][proj.label];
  cell.assigned += assigned;
  cell.reviewed += reviewed;
  cell.overdue += overdue;
}

function buildMetrics(itemsByProject, usersByProject, mapping, typesByProject, tasksByProject) {
  const perProject = {}; // projectLabel -> { total, reviewed, overdue, pending }
  const perPerson = {};  // personName -> { [projectLabel]: {assigned, reviewed, overdue} }
  const categoryByProject = {}; // projectLabel -> { categoryLabel: count }
  const uniqueVsCredited = {}; // projectLabel -> { uniqueItems, creditedSum }
  const statusSeen = new Set();

  for (const proj of settings.projects) {
    const rawItems = itemsByProject[proj.projectId] || [];
    const usersById = {};
    (usersByProject[proj.projectId] || []).forEach(u => { usersById[u.id] = u; });
    const typeNamesById = (typesByProject && typesByProject[proj.projectId]) || {};
    const tasks = tasksByProject && tasksByProject[proj.projectId];

    const items = rawItems.map(r => applyMapping(r, mapping));
    items.forEach(it => statusSeen.add(it.status || '(blank)'));

    perProject[proj.label] = { total: items.length, reviewed: 0, overdue: 0, pending: 0 };
    categoryByProject[proj.label] = {};

    for (const item of items) {
      const closed = isClosedStatus(item.status);
      const overdue = isOverdue(item);
      if (closed) perProject[proj.label].reviewed++;
      else perProject[proj.label].pending++;
      if (overdue) perProject[proj.label].overdue++;

      const typeName = item.typeId ? typeNamesById[item.typeId] : null;
      const cat = classify(typeName, item.identifier, item.title);
      categoryByProject[proj.label][cat] = (categoryByProject[proj.label][cat] || 0) + 1;
    }

    // Per-employee crediting. Prefer task-level data when available (see
    // fetchSubmittalTasks / automation's fetch_item_tasks) - item-level
    // fields like ballInCourtUsers only show whoever CURRENTLY has the ball
    // and go empty once an item moves past them, so they systematically
    // undercount "reviewed" for closed items. Task.assignedTo + task.status
    // is per-person, per-task, and doesn't get cleared on completion.
    let creditedSum = 0;
    if (tasks && tasks.length) {
      for (const task of tasks) {
        if (!task.assignedTo) continue;
        const name = resolvePersonName(task.assignedTo, usersById);
        const taskClosed = task.status === 'completed';
        const taskOverdue = !taskClosed && task.dueDate && new Date(task.dueDate).getTime() < Date.now();
        creditPerson(perPerson, name, proj, 1, taskClosed ? 1 : 0, taskOverdue ? 1 : 0);
        creditedSum++;
      }
    } else {
      for (const item of items) {
        const closed = isClosedStatus(item.status);
        const overdue = isOverdue(item);
        const reviewerNames = item.reviewerIds.length
          ? item.reviewerIds.map(id => resolvePersonName(id, usersById))
          : ['(unassigned)'];
        for (const name of reviewerNames) {
          creditPerson(perPerson, name, proj, 1, closed ? 1 : 0, overdue ? 1 : 0);
          creditedSum++;
        }
      }
    }
    uniqueVsCredited[proj.label] = { uniqueItems: items.length, creditedSum };
  }

  return { perProject, perPerson, categoryByProject, uniqueVsCredited, statusSeen };
}

// ---------------------------------------------------------------------------
// Fetch pipeline
// ---------------------------------------------------------------------------
let autoRefreshTimer = null;

async function refreshAllData(opts) {
  const silent = opts && opts.silent;
  if (!settings.projects.length) {
    if (!silent) alert('Add at least one project mapping in Settings first.');
    return;
  }
  if (settings.dataSource === 'live' && !auth) {
    if (!silent) alert('Connect to ACC first (or switch Data source to "Local snapshot" in Settings).');
    return;
  }
  // "silent" only suppresses alert() popups for background/auto runs — the
  // status pill always shows real progress. A full fetch now takes 1-3
  // minutes (per-employee detail needs one extra call per submittal), so a
  // truly silent run would look identical to a frozen/broken button.
  setStatusPill('Fetching from ACC… (this can take a couple of minutes)', '');
  document.getElementById('btn-refresh').disabled = true;
  let fetchWarning = null;
  try {
    let generatedAt = null;
    if (settings.dataSource === 'snapshot') {
      const trigger = await triggerLocalFetch();
      if (!trigger.ok) {
        fetchWarning = trigger.unavailable
          ? `Live fetch unavailable (${trigger.error}) — run via "Start Dashboard.bat". Showing last saved snapshot.`
          : `ACC fetch failed: ${trigger.error}`;
        console.warn(fetchWarning);
      }
      generatedAt = await loadFromSnapshot();
    } else {
      for (const [i, proj] of settings.projects.entries()) {
        setStatusPill(`Fetching ${proj.label} (${i + 1}/${settings.projects.length})…`, '');
        const [users, submittals, rfis, types] = await Promise.all([
          fetchProjectUsers(proj.projectId),
          fetchSubmittals(proj.projectId),
          fetchRfis(proj.projectId),
          fetchSubmittalTypes(proj.projectId)
        ]);
        state.users[proj.projectId] = users;
        state.submittals[proj.projectId] = submittals;
        state.rfis[proj.projectId] = rfis;
        state.submittalTypes[proj.projectId] = types;
        setStatusPill(`Fetching per-employee detail for ${proj.label} (${i + 1}/${settings.projects.length})…`, '');
        state.submittalTasks[proj.projectId] = await fetchSubmittalTasks(proj.projectId, submittals, (done, total) => {
          setStatusPill(`Fetching per-employee detail for ${proj.label}: ${done}/${total}…`, '');
        });
        if (submittals.length && !state.rawSampleSubmittal) state.rawSampleSubmittal = submittals[0];
        if (rfis.length && !state.rawSampleRfi) state.rawSampleRfi = rfis[0];
      }
      generatedAt = new Date().toISOString();
    }
    renderAll();
    const stamp = generatedAt ? new Date(generatedAt).toLocaleString() : new Date().toLocaleString();
    if (fetchWarning) {
      setStatusPill(`⚠ ${fetchWarning}`, 'error');
      if (!silent) alert(fetchWarning);
    } else {
      setStatusPill(`${auth ? 'Connected · ' : ''}updated ${stamp}`, 'connected');
    }
  } catch (e) {
    console.error(e);
    setStatusPill('Fetch error — see console', 'error');
    if (!silent) alert('Error fetching data: ' + e.message);
  } finally {
    document.getElementById('btn-refresh').disabled = false;
  }
}

function setupAutoRefresh() {
  if (autoRefreshTimer) { clearInterval(autoRefreshTimer); autoRefreshTimer = null; }
  const minutes = Number(settings.autoRefreshMinutes) || 0;
  if (minutes <= 0) return;
  autoRefreshTimer = setInterval(() => {
    const ready = settings.dataSource === 'snapshot' || !!auth;
    if (ready && settings.projects.length) refreshAllData({ silent: true });
  }, minutes * 60 * 1000);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function setStatusPill(text, cls) {
  const el = document.getElementById('status-pill');
  el.textContent = text;
  el.className = cls || '';
}

function updateAuthButtons() {
  const connected = !!auth;
  const isSnapshot = settings.dataSource === 'snapshot';
  document.getElementById('btn-login').style.display = (connected || isSnapshot) ? 'none' : '';
  document.getElementById('btn-logout').style.display = (connected && !isSnapshot) ? '' : 'none';

  const chooseBtn = document.getElementById('btn-choose-projects');
  chooseBtn.disabled = !connected;
  chooseBtn.title = connected ? 'Pick which ACC projects to track' : 'Log in first';

  const fetchBtn = document.getElementById('btn-refresh');
  fetchBtn.disabled = !settings.projects.length || (!isSnapshot && !connected);
  fetchBtn.title = !settings.projects.length ? 'Choose at least one project first'
    : (!isSnapshot && !connected) ? 'Log in first'
    : 'Pulls fresh data from ACC';
}

function completionRateClass(rate) {
  if (rate >= 90) return 'good';
  if (rate >= 70) return 'warning';
  return 'critical';
}

function statTile(label, value, cls, sub) {
  return `<div class="stat-tile">
    <div class="label">${label}</div>
    <div class="value ${cls || ''}">${value}</div>
    ${sub ? `<div class="sub">${sub}</div>` : ''}
  </div>`;
}

function renderAll() {
  const hasData = settings.projects.some(p => (state.submittals[p.projectId] || []).length || (state.rfis[p.projectId] || []).length);
  document.getElementById('overview-empty').style.display = hasData ? 'none' : '';
  document.getElementById('overview-content').style.display = hasData ? '' : 'none';
  if (!hasData) return;

  const submittalMetrics = buildMetrics(state.submittals, state.users, settings.fieldMapping.submittal, state.submittalTypes, state.submittalTasks);
  const rfiMetrics = buildMetrics(state.rfis, state.users, settings.fieldMapping.rfi);

  renderOverview(submittalMetrics, rfiMetrics);
  renderRegisterTab('submittals-content', 'Submittals', submittalMetrics);
  renderRegisterTab('rfis-content', 'RFIs', rfiMetrics);
  renderReconciliation(submittalMetrics, rfiMetrics);
  renderDebug(submittalMetrics, rfiMetrics);
}

function renderOverview(sub, rfi) {
  let html = '';

  html += `<div class="card"><h2>Projects at a glance</h2><div class="stat-grid">`;
  for (const proj of settings.projects) {
    const s = sub.perProject[proj.label] || { total: 0, reviewed: 0 };
    const r = rfi.perProject[proj.label] || { total: 0, reviewed: 0 };
    const sRate = s.total ? Math.round((s.reviewed / s.total) * 100) : 0;
    const rRate = r.total ? Math.round((r.reviewed / r.total) * 100) : 0;
    html += `<div class="stat-tile">
      <div class="label">${proj.label}</div>
      <div class="value">${s.total} submittals</div>
      <div class="sub">${s.reviewed} reviewed · ${sRate}% complete · ${s.overdue} overdue</div>
      <div class="sub">${r.total} RFIs · ${r.reviewed} reviewed · ${rRate}% complete · ${r.overdue} overdue</div>
    </div>`;
  }
  html += `</div></div>`;

  html += `<div class="grid-2">`;
  html += renderCompletionBars('Submittals — review completion by employee', sub);
  html += renderCompletionBars('RFIs — review completion by employee', rfi);
  html += `</div>`;

  document.getElementById('overview-content').innerHTML = html;
}

function renderCompletionBars(title, metrics) {
  const rows = Object.entries(metrics.perPerson)
    .filter(([name, d]) => d.bucket === 'core')
    .map(([name, d]) => {
      let assigned = 0, reviewed = 0;
      settings.projects.forEach(p => {
        if (d[p.label]) { assigned += d[p.label].assigned; reviewed += d[p.label].reviewed; }
      });
      return { name, assigned, reviewed, rate: assigned ? Math.round((reviewed / assigned) * 100) : 0 };
    })
    .sort((a, b) => b.rate - a.rate);

  let html = `<div class="card"><h2>${title}</h2>`;
  if (!rows.length) {
    html += `<div class="empty-state">No core-team attribution found yet — check Debug tab field mapping.</div>`;
  } else {
    for (const r of rows) {
      const color = r.rate >= 90 ? 'var(--status-good)' : r.rate >= 70 ? 'var(--status-warning)' : 'var(--status-critical)';
      html += `<div class="hbar-row">
        <div class="name">${r.name}</div>
        <div class="track"><div class="fill" style="width:${r.rate}%;background:${color}"></div></div>
        <div class="val">${r.rate}%</div>
      </div>`;
    }
  }
  html += `</div>`;
  return html;
}

function renderRegisterTab(containerId, kind, metrics) {
  let html = '';

  html += `<div class="card"><h2>${kind} by project</h2><div class="tablist-scroll"><table>
    <thead><tr><th>Project</th><th class="num">Total</th><th class="num">Reviewed</th><th class="num">Pending</th><th class="num">Overdue</th><th class="num">Completion</th></tr></thead><tbody>`;
  for (const proj of settings.projects) {
    const s = metrics.perProject[proj.label] || { total: 0, reviewed: 0, pending: 0, overdue: 0 };
    const rate = s.total ? Math.round((s.reviewed / s.total) * 100) : 0;
    html += `<tr>
      <td>${proj.label}</td>
      <td class="num">${s.total}</td>
      <td class="num">${s.reviewed}</td>
      <td class="num">${s.pending}</td>
      <td class="num">${s.overdue}</td>
      <td class="num"><span class="badge ${completionRateClass(rate)}">${rate}%</span></td>
    </tr>`;
  }
  html += `</tbody></table></div></div>`;

  html += `<div class="card"><h2>${kind} — employee × project matrix</h2><div class="tablist-scroll"><table>
    <thead><tr><th>Employee</th><th>Group</th>${settings.projects.map(p => `<th class="num">${p.label}<br><span style="font-weight:400;color:var(--text-muted)">assigned / reviewed</span></th>`).join('')}<th class="num">Overall %</th></tr></thead><tbody>`;
  const people = Object.entries(metrics.perPerson).sort((a, b) => {
    const order = { core: 0, other: 1, unmapped: 2 };
    return order[a[1].bucket] - order[b[1].bucket] || a[0].localeCompare(b[0]);
  });
  for (const [name, d] of people) {
    let totalAssigned = 0, totalReviewed = 0;
    const cells = settings.projects.map(p => {
      const cell = d[p.label];
      if (!cell) return `<td class="num">–</td>`;
      totalAssigned += cell.assigned; totalReviewed += cell.reviewed;
      return `<td class="num">${cell.assigned} / ${cell.reviewed}</td>`;
    }).join('');
    const rate = totalAssigned ? Math.round((totalReviewed / totalAssigned) * 100) : 0;
    html += `<tr>
      <td>${name}</td>
      <td>${d.bucket === 'core' ? 'Core team' : d.bucket === 'other' ? 'Other reviewer' : 'Unmapped'}</td>
      ${cells}
      <td class="num"><span class="badge ${completionRateClass(rate)}">${rate}%</span></td>
    </tr>`;
  }
  html += `</tbody></table></div></div>`;

  html += `<div class="card"><h2>${kind} — category breakdown by project</h2><div class="tablist-scroll"><table><thead><tr><th>Project</th><th>Category</th><th class="num">Count</th></tr></thead><tbody>`;
  for (const proj of settings.projects) {
    const cats = metrics.categoryByProject[proj.label] || {};
    for (const [cat, count] of Object.entries(cats)) {
      html += `<tr><td>${proj.label}</td><td>${cat}</td><td class="num">${count}</td></tr>`;
    }
  }
  html += `</tbody></table></div></div>`;

  document.getElementById(containerId).innerHTML = html;
}

function renderReconciliation(sub, rfi) {
  let html = '';
  for (const [kind, metrics] of [['Submittals', sub], ['RFIs', rfi]]) {
    html += `<div class="card"><h2>${kind} — unique item coverage reconciliation</h2>
      <div class="callout">"Credited sum" can exceed "unique items" when an item has more than one reviewer/assignee — same behavior as the workbook's reconciliation sheet, kept separate from headline totals on purpose.</div>
      <table><thead><tr><th>Project</th><th class="num">Unique items</th><th class="num">Credited sum (all reviewers)</th><th class="num">Avg reviewers/item</th></tr></thead><tbody>`;
    for (const proj of settings.projects) {
      const rec = metrics.uniqueVsCredited[proj.label] || { uniqueItems: 0, creditedSum: 0 };
      const avg = rec.uniqueItems ? (rec.creditedSum / rec.uniqueItems).toFixed(2) : '0.00';
      html += `<tr><td>${proj.label}</td><td class="num">${rec.uniqueItems}</td><td class="num">${rec.creditedSum}</td><td class="num">${avg}</td></tr>`;
    }
    html += `</tbody></table></div>`;
  }

  html += `<div class="card"><h2>Other reviewers breakdown</h2><table><thead><tr><th>Reviewer</th>${settings.projects.map(p => `<th class="num">${p.label}</th>`).join('')}</tr></thead><tbody>`;
  const otherNames = new Set();
  [sub, rfi].forEach(m => Object.entries(m.perPerson).forEach(([name, d]) => { if (d.bucket === 'other') otherNames.add(name); }));
  for (const name of otherNames) {
    const cells = settings.projects.map(p => {
      const s = (sub.perPerson[name] && sub.perPerson[name][p.label]) ? sub.perPerson[name][p.label].assigned : 0;
      const r = (rfi.perPerson[name] && rfi.perPerson[name][p.label]) ? rfi.perPerson[name][p.label].assigned : 0;
      return `<td class="num">${s} sub / ${r} rfi</td>`;
    }).join('');
    html += `<tr><td>${name}</td>${cells}</tr>`;
  }
  html += `</tbody></table></div>`;

  document.getElementById('reconciliation-content').innerHTML = html;
}

function renderDebug(sub, rfi) {
  document.getElementById('raw-submittal').textContent = state.rawSampleSubmittal
    ? JSON.stringify(state.rawSampleSubmittal, null, 2)
    : 'No data fetched yet.';
  document.getElementById('raw-rfi').textContent = state.rawSampleRfi
    ? JSON.stringify(state.rawSampleRfi, null, 2)
    : 'No data fetched yet.';

  const allStatuses = new Set([...sub.statusSeen, ...rfi.statusSeen]);
  const el = document.getElementById('status-values-seen');
  if (!allStatuses.size) {
    el.innerHTML = '<div class="empty-state">Fetch data to see distinct status values here.</div>';
  } else {
    el.innerHTML = '<div class="legend-row">' + Array.from(allStatuses).map(s => {
      const closed = isClosedStatus(s);
      return `<span class="badge ${closed ? 'good' : 'warning'}">${s} — ${closed ? 'counted as closed' : 'counted as open/pending'}</span>`;
    }).join('') + '</div>';
  }
}

// ---------------------------------------------------------------------------
// Static content: carried-over issues + improvement suggestions
// ---------------------------------------------------------------------------
function renderStaticSuggestions() {
  document.getElementById('carried-issues').innerHTML = `
    <li><b>"Overdue = 0 across all projects" bug from the old workbook.</b> This dashboard makes the closed/open status list explicit and editable (Settings → "What counts as reviewed/closed"), and the Debug tab shows every distinct status value the API actually returns so a missed status can't silently zero out the overdue count again.</li>
    <li><b>Excel/PDF export drift (1–2 items between exports).</b> Solved structurally: this dashboard reads the live API on demand instead of two exports taken minutes apart, so there's nothing to drift between.</li>
    <li><b>Reviewer double-counting.</b> Same model as the workbook: an item can credit more than one reviewer, reconciled separately in the Reconciliation tab (unique items vs. credited sum) rather than adjusted into the headline totals.</li>
  `;

  document.getElementById('improvement-suggestions').innerHTML = `
    <li><b>Add trend history.</b> ACC's API only reflects current state — it has no memory of last week's numbers. Snapshot this dashboard's computed metrics (a small JSON blob) on a schedule (e.g. a nightly Claude Code scheduled task or GitHub Action with a stored refresh token) to unlock week-over-week trend charts and catch backsliding before the next presentation.</li>
    <li><b>Move from static-page login to a small backend if you want unattended automation.</b> The PKCE flow here is zero-backend but still needs a human to click "Connect" when the refresh token expires (Autodesk refresh tokens are not indefinite). A minimal backend holding a service account's token would enable a true "always fresh, nobody has to open the page" dashboard.</li>
    <li><b>Track cycle time, not just completion rate.</b> Completion % hides how long items sit before review. Adding "average days to first response" per employee (submittal/RFI createdAt → first status change) surfaces slow reviewers even when their completion rate looks fine.</li>
    <li><b>Push the category convention (Tdoc/SM/SD/IR) into the ACC template itself</b> if it isn't already, rather than relying on string-prefix parsing here and in the old workbook — a typo'd prefix silently lands in "Uncategorized" in both places.</li>
    <li><b>Alert on overdue crossings instead of discovering them at presentation time.</b> A scheduled run of this dashboard's metrics that posts a digest (Slack/email) when an employee's overdue count increases would catch slippage mid-week.</li>
    <li><b>Confirm whether Transmittals and Inspection Requests are truly sub-types inside the Submittals module or separate ACC modules with their own APIs.</b> If they're separate, this dashboard's Submittals fetch will only capture SM/SD-style items and you'll need to add the relevant module's endpoint.</li>
    <li><b>Formalize "Other reviewers" via ACC project roles/permissions</b> instead of a hand-maintained name list kept in two places (this dashboard's settings + the workbook) — reduces drift when contractor-side staff change.</li>
  `;
}

// ---------------------------------------------------------------------------
// Settings modal UI
// ---------------------------------------------------------------------------
function openSettings() {
  document.getElementById('cfg-client-id').value = settings.clientId;
  document.getElementById('cfg-redirect-uri').value = settings.redirectUri;
  document.getElementById('cfg-scopes').value = settings.scopes;
  document.getElementById('cfg-data-source').value = settings.dataSource;
  document.getElementById('cfg-snapshot-path').value = settings.snapshotPath;
  document.getElementById('cfg-auto-refresh').value = settings.autoRefreshMinutes;
  document.getElementById('cfg-core-team').value = settings.coreTeam.join('\n');
  document.getElementById('cfg-other-reviewers').value = settings.otherReviewers.join('\n');
  document.getElementById('cfg-closed-statuses').value = settings.closedStatuses.join('\n');
  renderCategoryEditor();
  renderProjectPicker();
  renderMappingEditor();
  document.getElementById('settings-backdrop').classList.add('open');
}

function closeSettings() {
  document.getElementById('settings-backdrop').classList.remove('open');
}

function renderCategoryEditor() {
  const el = document.getElementById('category-editor');
  el.innerHTML = `<table class="mapping-table"><thead><tr><th>Prefix</th><th>Category label</th><th></th></tr></thead><tbody id="category-rows"></tbody></table>`;
  const rows = document.getElementById('category-rows');
  settings.categoryRules.forEach((rule, i) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input data-i="${i}" data-f="prefix" value="${rule.prefix}"></td>
      <td><input data-i="${i}" data-f="label" value="${rule.label}"></td>
      <td><button data-remove="${i}">×</button></td>`;
    rows.appendChild(tr);
  });
  rows.querySelectorAll('input').forEach(inp => inp.addEventListener('input', e => {
    const i = +e.target.dataset.i, f = e.target.dataset.f;
    settings.categoryRules[i][f] = e.target.value;
  }));
  rows.querySelectorAll('button[data-remove]').forEach(btn => btn.addEventListener('click', e => {
    settings.categoryRules.splice(+e.target.dataset.remove, 1);
    renderCategoryEditor();
  }));
}

function renderProjectPicker() {
  const el = document.getElementById('project-picker');
  if (!settings.projects.length && !state.discoveredProjects.length) {
    el.innerHTML = '<div class="empty-state">No projects yet. Connect, then click "Discover ACC hubs & projects".</div>';
    return;
  }
  const options = state.discoveredProjects.length
    ? state.discoveredProjects
    : settings.projects.map(p => ({ hubId: p.hubId, projectId: p.projectId, projectName: p.label }));

  let html = '';
  const rows = settings.projects.length ? settings.projects : [{ label: '', hubId: '', projectId: '' }];
  rows.forEach((row, i) => {
    html += `<div class="project-pick-row">
      <label>Tracked label</label>
      <input data-proj-i="${i}" data-proj-f="label" value="${row.label || ''}" placeholder="e.g. Wasl (24-038)" style="max-width:220px">
      <select data-proj-i="${i}" data-proj-f="projectId">
        <option value="">— select ACC project —</option>
        ${options.map(o => `<option value="${o.projectId}" data-hub="${o.hubId}" ${o.projectId === row.projectId ? 'selected' : ''}>${o.projectName}</option>`).join('')}
      </select>
      <button data-proj-remove="${i}">×</button>
    </div>`;
  });
  html += `<button id="btn-add-project" style="margin-top:8px">+ Add project</button>`;
  el.innerHTML = html;

  el.querySelectorAll('input[data-proj-f], select[data-proj-f]').forEach(inp => {
    inp.addEventListener('input', () => syncProjectRowsFromDom());
    inp.addEventListener('change', () => syncProjectRowsFromDom());
  });
  el.querySelectorAll('button[data-proj-remove]').forEach(btn => btn.addEventListener('click', e => {
    settings.projects.splice(+e.target.dataset.projRemove, 1);
    renderProjectPicker();
  }));
  const addBtn = document.getElementById('btn-add-project');
  if (addBtn) addBtn.addEventListener('click', () => {
    settings.projects.push({ label: '', hubId: '', projectId: '' });
    renderProjectPicker();
  });

  function syncProjectRowsFromDom() {
    const rowsEls = el.querySelectorAll('.project-pick-row');
    const next = [];
    rowsEls.forEach(rowEl => {
      const label = rowEl.querySelector('[data-proj-f="label"]').value;
      const select = rowEl.querySelector('[data-proj-f="projectId"]');
      const projectId = select.value;
      const hubId = select.selectedOptions[0] ? select.selectedOptions[0].dataset.hub : '';
      next.push({ label, projectId, hubId });
    });
    settings.projects = next;
  }
}

function renderMappingEditor() {
  const el = document.getElementById('mapping-editor');
  const fieldsByKind = {
    submittal: ['id', 'identifier', 'title', 'typeId', 'status', 'dueDate', 'createdAt', 'reviewers'],
    rfi: ['id', 'identifier', 'title', 'status', 'dueDate', 'createdAt', 'reviewers']
  };
  let html = '';
  for (const kind of ['submittal', 'rfi']) {
    html += `<h3 style="margin-top:14px;font-size:12px;color:var(--text-muted);text-transform:uppercase">${kind === 'submittal' ? 'Submittals' : 'RFIs'}</h3>
      <table class="mapping-table"><tbody>`;
    for (const f of fieldsByKind[kind]) {
      html += `<tr><td style="width:110px;color:var(--text-secondary)">${f}</td>
        <td><input data-kind="${kind}" data-field="${f}" value="${settings.fieldMapping[kind][f] || ''}"></td></tr>`;
    }
    html += `</tbody></table>`;
  }
  el.innerHTML = html;
  el.querySelectorAll('input').forEach(inp => inp.addEventListener('input', e => {
    settings.fieldMapping[e.target.dataset.kind][e.target.dataset.field] = e.target.value;
  }));
}

function persistSettingsFromModal() {
  settings.clientId = document.getElementById('cfg-client-id').value.trim();
  settings.redirectUri = document.getElementById('cfg-redirect-uri').value.trim();
  settings.scopes = document.getElementById('cfg-scopes').value.trim();
  settings.dataSource = document.getElementById('cfg-data-source').value;
  settings.snapshotPath = document.getElementById('cfg-snapshot-path').value.trim() || 'data';
  settings.autoRefreshMinutes = Number(document.getElementById('cfg-auto-refresh').value) || 0;
  settings.coreTeam = document.getElementById('cfg-core-team').value.split('\n').map(s => s.trim()).filter(Boolean);
  settings.otherReviewers = document.getElementById('cfg-other-reviewers').value.split('\n').map(s => s.trim()).filter(Boolean);
  settings.closedStatuses = document.getElementById('cfg-closed-statuses').value.split('\n').map(s => s.trim()).filter(Boolean);
  saveSettings();
  closeSettings();
  updateAuthButtons();
  setupAutoRefresh();
  if (settings.projects.length && (settings.dataSource === 'snapshot' || auth)) {
    refreshAllData({ silent: true });
  }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
function initTabs() {
  document.querySelectorAll('nav.tabs button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('nav.tabs button').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
    });
  });
}

function initButtons() {
  document.getElementById('btn-login').addEventListener('click', startLogin);
  document.getElementById('btn-logout').addEventListener('click', logout);
  document.getElementById('btn-refresh').addEventListener('click', refreshAllData);
  document.getElementById('btn-settings').addEventListener('click', openSettings);
  document.getElementById('btn-close-settings').addEventListener('click', closeSettings);
  document.getElementById('btn-save-settings').addEventListener('click', persistSettingsFromModal);
  document.getElementById('btn-add-category').addEventListener('click', () => {
    settings.categoryRules.push({ prefix: '', label: '' });
    renderCategoryEditor();
  });
  document.getElementById('btn-discover-projects').addEventListener('click', async () => {
    if (!auth) { alert('Connect to ACC first.'); return; }
    document.getElementById('discover-hint').textContent = 'Discovering…';
    try {
      await discoverHubsAndProjects();
      document.getElementById('discover-hint').textContent = `Found ${state.discoveredProjects.length} project(s).`;
      renderProjectPicker();
    } catch (e) {
      document.getElementById('discover-hint').textContent = 'Discovery failed — see console.';
      console.error(e);
    }
  });

  document.getElementById('btn-choose-projects').addEventListener('click', openProjectPicker);
  document.getElementById('btn-close-project-picker').addEventListener('click', closeProjectPicker);
  document.getElementById('btn-rescan-projects').addEventListener('click', openProjectPicker);
  document.getElementById('btn-save-project-picker').addEventListener('click', saveProjectPickerSelection);
  document.getElementById('project-picker-search').addEventListener('input', e => {
    renderProjectPickerBody(e.target.value);
  });
}

async function init() {
  initTabs();
  initButtons();
  renderStaticSuggestions();
  await handleAuthCallback();
  setStatusPill(auth ? 'Connected' : 'Not connected', auth ? 'connected' : '');
  updateAuthButtons();

  // First time logged in with nothing tracked yet - open the project picker
  // automatically instead of waiting for someone to notice the button.
  if (auth && settings.projects.length === 0) {
    openProjectPicker();
  }

  // Show whatever was already fetched, instantly - a live pull now takes
  // 1-3 minutes (per-employee detail needs one extra call per submittal),
  // so silently triggering one on every page load would leave the "Fetch
  // from ACC" button looking frozen the whole time with no explanation.
  // Click the button (or wait for the auto-refresh timer) for a fresh pull.
  if (settings.projects.length) {
    if (settings.dataSource === 'snapshot') {
      try {
        await loadFromSnapshot();
        renderAll();
        setStatusPill('Showing last saved data — click "Fetch from ACC" to refresh', '');
      } catch (e) {
        console.warn('No existing snapshot to show yet — click "Fetch from ACC".', e);
      }
    } else if (auth) {
      refreshAllData({ silent: true });
    }
  }
  setupAutoRefresh();
}

init();
