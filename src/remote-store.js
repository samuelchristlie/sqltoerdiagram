// Phase 1 "shared org" client. When the self-hosted server (server/) is
// reachable it is the source of truth for the diagram set:
//
//   boot   fetch /api/state → hydrate the localStorage keys the app already
//          reads (dbdiga-docs, dbdiga-doc-<id>, working keys) BEFORE boot
//   edits  write behind: PUT /api/doc/:id, debounced ~2 s idle and flushed on
//          visibilitychange / pagehide / blur — never per keystroke
//   name   first visit asks for a display name (stored in this browser) and
//          sends it with saves so the server can attribute changes
//
// With no server (plain `npm run dev`, or the server down) every call is a
// no-op and the app behaves exactly as before: localStorage only.
// `window.__DBDIGA_API` or VITE_API_BASE can point at a server on another
// origin (dev); same-origin deployments need neither.

const API = String(
  (typeof window !== 'undefined' && window.__DBDIGA_API) || import.meta.env.VITE_API_BASE || ''
).replace(/\/+$/, '');
const NAME_KEY = 'dbdiga-user-name';

let active = false;      // the server answered at boot
let getBody = null;      // () => PUT body for the open diagram (registered by main.js)
let saveTimer = null;
let saveInFlight = null; // Pass F8: the pending PUT, so delete can await it
const pendingDeletes = new Set();   // Pass G3: deletes issued during an outage, retried on reconnect
let lastKey = '';        // dedupe: skip identical consecutive saves
let codes = new Map();   // doc id → short URL code (from /api/state, PUT/GET responses)
const deletedDocs = new Set();   // ids this tab deleted — the write-behind skips them (A2)

export function remoteActive() { return active; }

// The short URL code of a diagram (/d/<code>), or '' when unknown/unservered.
export function docCode(id) { return codes.get(id) || ''; }

// Remember a code learned outside the usual channels (the /d/<code> boot
// path reads it straight from the GET /api/doc response).
export function rememberDocCode(id, code) { if (id && code) codes.set(id, code); }

// Return the short URL code of a diagram, contacting the server if needed:
// the PUT upsert assigns one on first contact, so this doubles as "make sure
// the server knows about this diagram". null when the server is unreachable —
// callers fall back to the encoded #s= share links.
export async function ensureDocCode(id) {
  if (!active || !id || !getBody) return null;
  const cached = codes.get(id);
  if (cached) return cached;
  try {
    const cur = getBody();
    if (!cur || !cur.id) return null;          // deleted / unknown id → Share falls back to #s=
    const { id: _drop, ...rest } = cur;
    const res = await fetch(API + '/api/doc/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rest),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (j && j.code) { codes.set(id, j.code); return j.code; }
  } catch { /* server down → caller falls back to #s= */ }
  return null;
}

// Absolute origin the client talks to (same-origin when no override is set).
// The live-sync provider (src/live.js) builds its ws:// URL from this — the
// browser's WebSocket constructor upgrades http(s) URLs automatically.
export function apiBase() {
  if (API) return API;
  return typeof location !== 'undefined' ? location.origin : '';
}

// Fetch the org's diagram set and hydrate localStorage. Returns true when the
// server answered with at least one diagram; false means "stay local".
export async function hydrateRemote() {
  try {
    const res = await fetch(API + '/api/state', {
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(2000) : undefined,
    });
    if (!res.ok) return false;
    const { index, docs } = await res.json();
    if (!index || !Array.isArray(index.docs) || !index.docs.length || !docs) return false;
    codes.clear();                            // the index below is authoritative
    for (const d of index.docs) {
      if (docs[d.id]) localStorage.setItem('dbdiga-doc-' + d.id, JSON.stringify(docs[d.id]));
      if (d.code) codes.set(d.id, d.code);   // short links (/d/<code>) — phase 3
    }
    localStorage.setItem('dbdiga-docs', JSON.stringify(index));
    // working keys: the open diagram's content, so the existing boot finds it
    const cur = docs[index.current] ? index.current : index.docs[0].id;
    const c = docs[cur];
    if (c) {
      localStorage.setItem('dbdiga-sql', c.sql || '');
      localStorage.setItem('dbdiga-layout', JSON.stringify(c.layout || {}));
      if (c.format) localStorage.setItem('dbdiga-format', c.format);
      if (c.dialect) localStorage.setItem('dbdiga-dialect', c.dialect);
    }
    active = true;
    return true;
  } catch { return false; }   // server down / offline → localStorage as before
}

// Fix 1: refresh-on-open — re-fetch just the index (GET /api/list, no content
// blob) so the doc menu / picker / show-all panel show peer deletes, renames
// and creates without a reload. Only the codes map is touched here; the store
// adopts the list via store.refresh() (which keeps this tab's open diagram
// selected). Returns the fresh docs array, or null when the server is
// unreachable — callers then simply keep the list they have (graceful).
export async function refreshIndex() {
  if (!active) return null;
  try {
    const res = await fetch(API + '/api/list', {
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
    });
    if (!res.ok) return null;
    const j = await res.json();
    const docs = j && j.index && Array.isArray(j.index.docs) ? j.index.docs : null;
    if (!docs) return null;
    for (const d of docs) if (d.code) codes.set(d.id, d.code);   // the index is authoritative
    return docs;
  } catch { return null; }
}

// Delete a diagram server-side (the server also marks the id so the Yjs sync
// flush can't resurrect it). The id is remembered either way: the write-behind
// getter returns null for deleted ids, so a flush from this tab can never
// re-upsert the row right after the DELETE.
export function deleteRemoteDoc(id) {
  if (!id) return Promise.resolve(false);
  deletedDocs.add(id);
  if (!active) return Promise.resolve(false);
  // Pass F8: a PUT already in flight would upsert the row back AFTER the
  // DELETE — await it first, then delete. The marker makes any timer that
  // fires meanwhile skip too (the getter returns null for deleted ids).
  clearTimeout(saveTimer); saveTimer = null;
  pendingDeletes.add(id);            // Pass G3: settles on success / 404 / a reconnect retry
  return Promise.resolve(saveInFlight).catch(() => {}).then(() =>
    fetch(API + '/api/doc/' + encodeURIComponent(id), { method: 'DELETE' })
  ).then((res) => {
    if (res.ok || res.status === 404) pendingDeletes.delete(id);   // gone = settled
    return res.ok;
  }).catch(() => false);
}

// Pass G3: settle deletes issued during an outage — the DELETE failed while the
// server was unreachable (the marker still blocks write-behind meanwhile).
// Called from the reconnect hook; each id retries until it lands (a 404 counts
// as settled — the row is already gone, e.g. another tab deleted it).
export function retryDeletes() {
  for (const id of [...pendingDeletes]) deleteRemoteDoc(id);
}

// True when this tab deleted the diagram — checked by the write-behind getter.
export function isDocDeleted(id) { return deletedDocs.has(id); }

// Pass F3: fetch one diagram's content from the server — for a peer-created
// diagram this tab has never seen (the refreshed index lists it, localStorage
// doesn't). Caches the short code like the other responses do. null when the
// server is unreachable or the row is gone; callers then open it empty.
export async function fetchDocContent(id) {
  if (!active || !id) return null;
  try {
    const res = await fetch(API + '/api/doc/' + encodeURIComponent(id), {
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (j && j.code) codes.set(id, j.code);
    return j || null;
  } catch { return null; }
}

// Pass F8: this tab deleted the id and then reopened it (picker row, /d/ link,
// file open) — the marker's job is done; the write-behind should flow again.
// Intentional writers revive on their side too (PUT upsert, fresh live
// connection), so the server row comes back with the first save.
export function reviveDoc(id) { deletedDocs.delete(id); }

export function userName() {
  try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; }
}

// First visit against the server: ask for a display name (kept in this browser
// and sent with saves so the team can attribute changes). A small inline
// modal reusing the app's existing .modal / .dlg-* styles.
export function ensureUserName() {
  const existing = userName();
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.className = 'modal';
    root.innerHTML =
      '<div class="modal-card dlg-card" role="dialog" aria-modal="true" aria-label="Your name">' +
      '<div class="modal-head"><span class="modal-title">Who’s editing?</span></div>' +
      '<div class="dlg-body">' +
      '<input class="dlg-input" type="text" maxlength="40" placeholder="Your name — sent with saves so the team knows what changed" />' +
      '<div class="dlg-actions"><button class="btn primary">Save</button></div></div></div>';
    document.body.appendChild(root);
    const input = root.querySelector('input');
    const finish = (save) => {
      const name = save ? input.value.trim().slice(0, 40) : '';
      if (name) {
        try { localStorage.setItem(NAME_KEY, name); } catch { /* private mode */ }
        // live presence (src/live.js) may have connected before the name existed
        window.dispatchEvent(new CustomEvent('dbdiga-user-name', { detail: name }));
      }
      root.remove();
      resolve(name);
    };
    root.querySelector('button').addEventListener('click', () => finish(true));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); });
    document.addEventListener('keydown', function onEsc(e) {
      if (e.key === 'Escape') { document.removeEventListener('keydown', onEsc); finish(false); }
    });
    input.focus();
  });
}

// Register how to build the PUT body for the open diagram, and flush pending
// changes when the tab goes away. Call once at boot.
export function registerRemoteSave(bodyFn) {
  getBody = bodyFn;
  const flush = () => { if (document.visibilityState === 'hidden') saveNow(); };
  document.addEventListener('visibilitychange', flush);
  window.addEventListener('pagehide', saveNow);
  window.addEventListener('blur', saveNow);
}

// Pass F6: flush the open diagram's pending write-behind right now — e.g.
// before switchDoc parks it. Without this the last ≤2 s of edits sit in
// localStorage while the debounced PUT fires against the NEW currentId.
export function flushRemoteSave() { if (active) saveNow(); }

// Schedule a write behind (~2 s idle). Called after every autosave; the
// debounce coalesces typing and dragging into one PUT per idle period.
export function queueRemoteSave() {
  if (!active) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 2000);
}

function saveNow() {
  if (!active || !getBody) return;
  clearTimeout(saveTimer); saveTimer = null;
  const body = getBody();
  if (!body || !body.id) return;
  // the name rides in the key too (Fix 1): a rename carries no content change,
  // so without it the PUT would dedupe away and peers would never see it.
  // Pass F7: format and dialect ride in the key as well — switching either
  // with identical SQL otherwise dedupes away and the server never learns.
  const key = (body.hash || '') + '\n' + (body.name || '') + '\n'
    + (body.format || '') + '\n' + (body.dialect || '') + '\n'
    + JSON.stringify(body.layout || null);
  if (key === lastKey) return;            // nothing changed since the last save
  lastKey = key;
  const { id, ...rest } = body;
  saveInFlight = fetch(API + '/api/doc/' + encodeURIComponent(id), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(rest),
    keepalive: true,                      // completes even on pagehide
  }).then((res) => {
    // the response carries the diagram's short URL code (assigned on first
    // contact) — cache it so Share can build /d/<code> links from then on
    if (res.ok) res.json().then((j) => { if (j && j.code) codes.set(id, j.code); }).catch(() => {});
  }).catch(() => { lastKey = ''; });     // failed: retry on the next change
}

// P2: the org server's version rows for the open diagram. The list endpoint
// carries each row's full snapshot (sql/format/dialect/layout), so a server
// version restores straight from it — no second fetch. [] when no server is
// active or the fetch fails; the versions dialog then just shows local rows.
export async function fetchServerVersions() {
  if (!active || !getBody) return [];
  const body = getBody();
  if (!body || !body.id) return [];
  try {
    const res = await fetch(API + '/api/versions/' + encodeURIComponent(body.id), {
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
    });
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

// Explicit named version (the app's "Save a version now"): records the open
// diagram's current content server-side under `label`.
export function pushVersion(label) {
  if (!active || !getBody) return;
  const body = getBody();
  if (!body || !body.id) return;
  const { id, ...rest } = body;
  fetch(API + '/api/version/' + encodeURIComponent(id), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...rest, label: label || '' }),
  }).catch(() => { /* history is best-effort */ });
}
