// Self-hosted org server (phase 1): ONE shared set of diagrams for the whole
// org — no accounts, no auth, last-write-wins — plus a historical track of
// versions per diagram. Serves the built app from dist/ and the JSON API under
// /api, same origin.
//
//   npm run build && npm run server    → http://localhost:8787
//
// Storage: storage/diagrams.db (SQLite, created on first run, gitignored).
import express from 'express';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashText } from '../src/store.js';       // same FNV-1a the client uses
import { EXAMPLE_SQL } from '../src/examples.js';
import { attachSync, publicProposal } from './sync.js';   // phase 2: live Yjs sync + presence; H1: proposal wire shape

const root = path.dirname(fileURLToPath(import.meta.url));   // <repo>/server
const dbFile = process.env.DB_FILE || path.join(root, '..', 'storage', 'diagrams.db');   // DB_FILE: point a second instance at a copy (tests)
mkdirSync(path.dirname(dbFile), { recursive: true });

const db = new Database(dbFile);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS diagrams (
    id         TEXT PRIMARY KEY,
    code       TEXT,                     -- short URL code for /d/<code> (phase 3)
    name       TEXT NOT NULL DEFAULT 'Untitled diagram',
    updated_at INTEGER NOT NULL,
    content    TEXT NOT NULL             -- JSON {sql, format, dialect, layout, tables}
  );
  CREATE TABLE IF NOT EXISTS versions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    diagram_id TEXT NOT NULL,
    t          INTEGER NOT NULL,
    label      TEXT,
    auto       INTEGER NOT NULL DEFAULT 1,
    content    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS versions_by_diagram ON versions(diagram_id, t DESC);
  -- phase 2: the full Yjs state of each diagram's live doc, so a late joiner
  -- converges on the server instead of seeding a duplicate copy of the text
  CREATE TABLE IF NOT EXISTS sync_states (
    diagram_id TEXT PRIMARY KEY,
    state      BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- A2: ids deleted through DELETE /api/doc/:id. Background writers (the Yjs
  -- flush when the last client leaves, a write-behind from another tab) must
  -- not resurrect them; an intentional writer (PUT upsert or a fresh live
  -- connection) revives the id.
  CREATE TABLE IF NOT EXISTS deleted_docs (
    diagram_id TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
  );
  -- H1: line-replacement proposals from AI bots (MCP agents). A bot proposes
  -- a replacement for a region of a diagram's SQL; every open tab sees it
  -- live over the sync websocket (server/sync.js) and nothing is applied
  -- until a human accepts — the anchor_hash guards the accept against a
  -- section that changed in the meantime (Copilot's "file changed since the
  -- edit"). Created on boot for fresh AND existing DBs (IF NOT EXISTS), the
  -- same pattern as sync_states/deleted_docs above.
  CREATE TABLE IF NOT EXISTS proposals (
    id          TEXT PRIMARY KEY,
    diagram_id  TEXT NOT NULL,
    author      TEXT NOT NULL,            -- the bot's name (rides its awareness)
    before_text TEXT NOT NULL,            -- the lines being replaced
    after_text  TEXT NOT NULL,            -- the replacement
    note        TEXT,                     -- optional one-sentence reasoning
    anchor_hash TEXT NOT NULL,            -- FNV-1a of before_text (the accept-time guard)
    status      TEXT NOT NULL DEFAULT 'pending',   -- pending | accepted | rejected | stale
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proposals_by_diagram ON proposals(diagram_id, created_at);
`);

// Phase 3 migration: short URL codes (/d/<code>). SQLite has no ADD COLUMN
// IF NOT EXISTS, so check the table first (CREATE TABLE above covers fresh
// DBs; existing ones get the column here). The UNIQUE index tolerates any
// number of NULLs — they're distinct — so codeless rows never collide.
if (!db.prepare('PRAGMA table_info(diagrams)').all().some((c) => c.name === 'code'))
  db.exec('ALTER TABLE diagrams ADD COLUMN code TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS diagrams_by_code ON diagrams(code)');

// P2 migration: proper version attribution. Older automatic rows carried the
// editor's name inside the label ('edited by <name>'); move it into a `by`
// column so the client can tag rows by source + author, and free the label
// for what it means on every other row (the version's own name).
if (!db.prepare('PRAGMA table_info(versions)').all().some((c) => c.name === 'by')) {
  db.exec('ALTER TABLE versions ADD COLUMN by TEXT');
  db.exec(`UPDATE versions SET by = substr(label, 11), label = NULL WHERE label LIKE 'edited by %'`);
}

// ---- short URL codes: ~6-char base62, one per diagram ----
// Deliberately dot-free and otherwise URL-safe: the code sits in a path
// segment (/d/<code>) and must survive the SPA fallback's path.extname check.
// 62^6 ≈ 5.7e10 codes — these are identifiers, not secrets, so Math.random
// plus a uniqueness retry is plenty.
const CODE_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const codeTaken = db.prepare('SELECT 1 FROM diagrams WHERE code = ?');
const codeOf = db.prepare('SELECT code FROM diagrams WHERE id = ?');
const setCode = db.prepare('UPDATE diagrams SET code = ? WHERE id = ? AND code IS NULL');
const newCode = () => {
  let c;
  do {
    c = Array.from({ length: 6 }, () => CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]).join('');
  } while (codeTaken.get(c));
  return c;
};
// Give a diagram its short code if it lacks one; returns it (null: no such row).
const ensureCode = (id) => {
  const row = codeOf.get(id);
  if (!row) return null;
  if (row.code) return row.code;
  const c = newCode();
  setCode.run(c, id);
  return c;
};

// Seed: an empty DB gets one diagram so the app has something to open.
if (!db.prepare('SELECT id FROM diagrams LIMIT 1').get()) {
  const tables = (EXAMPLE_SQL.match(/CREATE TABLE/gi) || []).length;
  db.prepare('INSERT INTO diagrams (id, code, name, updated_at, content) VALUES (?,?,?,?,?)')
    .run('seed', newCode(), 'Example schema', Date.now(),
      JSON.stringify({ sql: EXAMPLE_SQL, format: 'auto', dialect: null, layout: null, tables }));
}

// Backfill: rows that predate the code column (the seed diagram on upgrades,
// anything created during phase 1/2 testing) get one now, so every diagram —
// old links included — has a working /d/<code>.
for (const r of db.prepare('SELECT id FROM diagrams WHERE code IS NULL').all()) ensureCode(r.id);

const getDoc = db.prepare('SELECT * FROM diagrams WHERE id = ?');
const upsertDoc = db.prepare(`
  INSERT INTO diagrams (id, name, updated_at, content) VALUES (?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at, content = excluded.content
`);
const addVersion = db.prepare('INSERT INTO versions (diagram_id, t, label, auto, content, by) VALUES (?,?,?,?,?,?)');
const listVersions = db.prepare('SELECT * FROM versions WHERE diagram_id = ? ORDER BY t DESC, id DESC');

// ---- H1: bot proposals (the live channel lives in server/sync.js) ----
// The channel stores through these; GET /api/proposals/:id reads them for the
// audit trail / tests / the H2 MCP endpoint.
const addProposalStmt = db.prepare(`
  INSERT INTO proposals (id, diagram_id, author, before_text, after_text, note, anchor_hash, status, created_at, updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?)
`);
const getProposalStmt = db.prepare('SELECT * FROM proposals WHERE id = ?');
const listProposalsStmt = db.prepare('SELECT * FROM proposals WHERE diagram_id = ? ORDER BY created_at, id');
const setProposalStatusStmt = db.prepare('UPDATE proposals SET status = ?, updated_at = ? WHERE id = ?');

// ---- automatic version cadence + trim (A4) ----
// Automatic version rows are snapshots, not keystrokes: at most one per
// VERSION_WINDOW per diagram (the client applies the same 5-minute rule), and
// rows older than VERSION_TTL get trimmed — the newest auto row always
// survives, and named versions (auto = 0) are never trimmed.
const VERSION_WINDOW = 5 * 60 * 1000;
const VERSION_TTL = 7 * 24 * 60 * 60 * 1000;
const lastAutoAt = db.prepare('SELECT t FROM versions WHERE diagram_id = ? AND auto = 1 ORDER BY t DESC, id DESC LIMIT 1');
const trimAuto = db.prepare(`
  DELETE FROM versions
  WHERE diagram_id = ? AND auto = 1 AND t < ?
    AND id NOT IN (SELECT id FROM versions WHERE diagram_id = ? AND auto = 1 ORDER BY t DESC, id DESC LIMIT 1)
`);
// Push an automatic version row unless the last one is younger than the
// window; trims expired rows either way. The editor's display name goes in
// the `by` column (P2) — automatic rows carry no label of their own, the
// dialog titles them "Auto-saved version" and tags the author. Returns true
// when a row was added.
function pushAutoVersion(id, t, by, content) {
  const last = lastAutoAt.get(id);
  let added = false;
  if (!last || t - last.t > VERSION_WINDOW) {
    addVersion.run(id, t, null, 1, content, by ? String(by).slice(0, 40) : null);
    added = true;
  }
  trimAuto.run(id, t - VERSION_TTL, id);
  return added;
}

// ---- deleted ids (A2) ----
// DELETE marks the id so background writers can't resurrect the row; a PUT
// upsert or a fresh live connection revives it (someone re-opened it on
// purpose — the "delete from another tab doesn't stick" behaviour, kept).
const markDeleted = db.prepare('INSERT OR REPLACE INTO deleted_docs (diagram_id, deleted_at) VALUES (?, ?)');
const isDeleted = db.prepare('SELECT 1 FROM deleted_docs WHERE diagram_id = ?');
const revive = db.prepare('DELETE FROM deleted_docs WHERE diagram_id = ?');

const contentOf = (row) => { try { return JSON.parse(row.content); } catch { return { sql: '' }; } };
const cleanName = (s) => String(s || '').trim().slice(0, 80);
const cleanSql = (b) => (typeof b.sql === 'string' ? b.sql : '');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

// Permissive CORS so a dev client can point VITE_API_BASE / window.__DBDIGA_API
// at this server from another origin. Same-origin deployments never need it.
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// The whole shared set in one response: index + every diagram's content.
app.get('/api/state', (req, res) => {
  const rows = db.prepare('SELECT * FROM diagrams ORDER BY updated_at DESC').all();
  const docs = {};
  const index = rows.map((r) => {
    const c = contentOf(r);
    docs[r.id] = c;
    return { id: r.id, name: r.name, updatedAt: r.updated_at, tables: c.tables || 0, hash: hashText(c.sql || ''), code: r.code || null };
  });
  res.json({ index: { current: index.length ? index[0].id : null, docs: index }, docs });
});

// The index WITHOUT the content blob (Fix 1): the doc menu / root picker /
// show-all panel re-fetch this on open (refresh-on-open), so peer deletes,
// renames and creates show up without a reload. Same shape as /api/state's
// `index`, so the client can feed it straight into the store.
app.get('/api/list', (req, res) => {
  const rows = db.prepare('SELECT * FROM diagrams ORDER BY updated_at DESC').all();
  const index = rows.map((r) => {
    const c = contentOf(r);
    return { id: r.id, name: r.name, updatedAt: r.updated_at, tables: c.tables || 0, hash: hashText(c.sql || ''), code: r.code || null };
  });
  res.json({ index: { current: index.length ? index[0].id : null, docs: index } });
});

// Resolves by diagram id OR short code — the client's /d/<code> boot path
// fetches a code here and learns the real id from the response.
const getDocOrCode = db.prepare('SELECT * FROM diagrams WHERE id = ? OR code = ?');
app.get('/api/doc/:id', (req, res) => {
  const row = getDocOrCode.get(req.params.id, req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  // id + code ride along so the caller can tie the content to a diagram
  res.json({ ...contentOf(row), id: row.id, code: row.code || null });
});

// Upsert a diagram. Pushes an automatic version row when the SQL changed
// (hash differs from what is stored), so the org keeps a history of edits.
// `by` is the editor's display name — recorded on the version for attribution.
app.put('/api/doc/:id', (req, res) => {
  const b = req.body || {};
  const sql = cleanSql(b);
  const row = getDoc.get(req.params.id);
  const hash = hashText(sql);
  const changed = !row || hashText(contentOf(row).sql || '') !== hash;
  const now = Date.now();
  const content = JSON.stringify({
    sql,
    format: b.format || 'auto',
    dialect: b.dialect || null,
    layout: b.layout || null,
    tables: Number(b.tables) || 0,
  });
  const name = cleanName(b.name) || (row ? row.name : '') || 'Untitled diagram';
  upsertDoc.run(req.params.id, name, now, content);
  revive.run(req.params.id);                       // an intentional upsert re-opens a deleted id (A2)
  if (changed)
    pushAutoVersion(req.params.id, now, b.by, content);
  // first contact assigns the short URL code (existing rows keep theirs)
  res.json({ ok: true, id: req.params.id, hash, updatedAt: now, versioned: changed, code: ensureCode(req.params.id) });
});

// Explicit named version of a diagram's current content (does not touch the
// diagram itself).
app.post('/api/version/:id', (req, res) => {
  const row = getDoc.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const content = JSON.stringify({
    sql: cleanSql(b),
    format: b.format || 'auto',
    dialect: b.dialect || null,
    layout: b.layout || null,
    tables: Number(b.tables) || 0,
  });
  const t = Date.now();
  addVersion.run(req.params.id, t, cleanName(b.label) || null, 0, content, b.by ? String(b.by).slice(0, 40) : null);
  res.json({ ok: true, t });
});

// Version list, newest first — same shape the client's versions dialog expects.
// `by` is the editor's display name (P2): the dialog tags server rows
// "server · edited by <name>"; older rows migrated from the label carry it too.
app.get('/api/versions/:id', (req, res) => {
  const rows = listVersions.all(req.params.id);
  res.json(rows.map((r) => {
    const c = contentOf(r);
    return { t: r.t, label: r.label, auto: !!r.auto, by: r.by || null, tables: c.tables || 0, sql: c.sql, format: c.format, dialect: c.dialect, layout: c.layout };
  }));
});

app.delete('/api/doc/:id', (req, res) => {
  const row = getDoc.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  db.prepare('DELETE FROM diagrams WHERE id = ?').run(req.params.id);
  db.prepare('DELETE FROM versions WHERE diagram_id = ?').run(req.params.id);
  db.prepare('DELETE FROM sync_states WHERE diagram_id = ?').run(req.params.id);
  db.prepare('DELETE FROM proposals WHERE diagram_id = ?').run(req.params.id);   // H1: the audit trail goes with it
  markDeleted.run(req.params.id, Date.now());     // A2: don't let background writers resurrect it
  res.json({ ok: true });
});

// D2: who is in which diagram right now — the picker's row avatars poll this
// (~5 s while open). Derived from the live y-websocket rooms' awareness states
// (see server/sync.js); shape: { <diagramId>: [{ name, color }, …] }, ids with
// nobody in them absent. The seam is filled in below (attachSync runs after
// the routes are registered); a request can only arrive once listen() has
// run, so the indirection is safe. A client with no server simply gets a 404
// from the catch-all below and shows no avatars.
let presenceOf = () => ({});
app.get('/api/presence', (req, res) => res.json(presenceOf()));

// H1: a diagram's proposals (by id OR short code) — the bot-edit audit trail.
// The live channel is the sync websocket (server/sync.js); this is the
// read-only view for tests, debugging and the H2 MCP endpoint. Proposals are
// keyed by diagram id and exist before the row's first flush, so an unknown
// param falls back to "that id has no proposals yet" rather than 404ing.
app.get('/api/proposals/:id', (req, res) => {
  const row = getDocOrCode.get(req.params.id, req.params.id);
  res.json(listProposalsStmt.all(row ? row.id : req.params.id).map(publicProposal));
});

// Anything else under /api is a miss.
app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

// The built app: static dist/, with an SPA fallback to index.html for
// non-/api, non-asset GET routes.
const dist = path.join(root, '..', 'dist');
app.use(express.static(dist));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api') || path.extname(req.path)) return next();
  res.sendFile(path.join(dist, 'index.html'));
});

// ---- phase 2: live multiplayer sync (see server/sync.js) ----
// Write a merged Yjs doc back into the diagram row — the same rules as the
// PUT above (content + updated_at + an automatic version row when the SQL
// hash changed), so the two writers converge. `by` is the display name of
// whoever was on the doc (from awareness).
const persistSql = (id, sql, by) => {
  if (isDeleted.get(id)) return false;   // A2: deleted this session — a flush must not resurrect the row
  const row = getDoc.get(id);
  const prev = row ? contentOf(row) : {};
  const hash = hashText(sql);
  const changed = !row || hashText(prev.sql || '') !== hash;
  const content = JSON.stringify({
    sql,
    format: prev.format || 'auto',
    dialect: prev.dialect || null,
    layout: prev.layout || null,
    tables: Number(prev.tables) || 0,
  });
  upsertDoc.run(id, (row && row.name) || 'Untitled diagram', Date.now(), content);
  if (changed) pushAutoVersion(id, Date.now(), by, content);
  ensureCode(id);   // diagrams first seen only through live sync get their /d/ code here too
  return true;      // false = the delete marker swallowed the write (A2)
};

const getState = db.prepare('SELECT state FROM sync_states WHERE diagram_id = ?');
const putState = db.prepare(`
  INSERT INTO sync_states (diagram_id, state, updated_at) VALUES (?,?,?)
  ON CONFLICT(diagram_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
`);

const port = Number(process.env.PORT) || 8787;
const httpServer = app.listen(port, () => console.log(`SQL to ER Diagram org server → http://localhost:${port}  (db: ${dbFile})`));
const syncSeam = attachSync(httpServer, {
  loadSql: (id) => { const row = getDoc.get(id); return row ? (contentOf(row).sql || '') : null; },
  loadState: (id) => { const r = getState.get(id); return r ? r.state : null; },
  saveState: (id, state) => putState.run(id, state, Date.now()),
  persistSql,
  revive: (id) => revive.run(id),   // A2: a live connection revives a deleted id on purpose
  // H1: the proposal channel (server/sync.js) stores through these — the
  // statements above, shaped for the channel's wire objects.
  addProposal: (p) => addProposalStmt.run(p.id, p.diagramId, p.author, p.before, p.after, p.note, p.anchor, p.status, p.t, p.t),
  getProposal: (id) => getProposalStmt.get(id) || null,
  listProposals: (id) => listProposalsStmt.all(id),
  setProposalStatus: (id, status) => setProposalStatusStmt.run(status, Date.now(), id),
});
presenceOf = syncSeam.presence;     // D2: GET /api/presence reads the live rooms
