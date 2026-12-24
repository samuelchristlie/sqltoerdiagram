# Org server (shared storage + live multiplayer)

A small self-hosted Node/Express server that holds **one shared set of
diagrams for the whole org** — no accounts, no auth, last-write-wins — plus a
historical track of versions per diagram. It also serves the built app, so
everything is same-origin. Since phase 2 the same server also runs **live
multiplayer sync + presence** (Yjs over WebSockets): two browsers open the
same diagram and see each other's edits and carets within ~1 s.

## Run it

```sh
npm install            # once (express + better-sqlite3)
npm run build          # produces dist/
npm run server         # → http://localhost:8787
```

or both at once: `npm start` (= `npm run build && node server/index.js`).

- **Port**: `process.env.PORT`, default **8787**.
- **Database**: `storage/diagrams.db` (SQLite, relative to the repo root —
  created on first run, gitignored). WAL mode. Override with `DB_FILE=<path>` —
  e.g. run a second instance against a backup copy for non-destructive testing
  (`DB_FILE=/tmp/copy.db PORT=8788 npm run server`).
- **Seed**: an empty database gets one diagram ("Example schema", the built-in
  example SQL) so the app has something to open.
- **Static app**: serves `dist/` with an SPA fallback to `index.html` for
  non-`/api`, non-asset GET routes. Build first, or the server serves nothing.

## Client integration

The browser client (`src/remote-store.js`) fetches `/api/state` at boot and
hydrates the localStorage keys the app already reads (`dbdiga-docs`,
`dbdiga-doc-<id>`, and the working keys `dbdiga-sql` / `dbdiga-layout` /
`dbdiga-format` / `dbdiga-dialect`) **before** the app boots, so the existing
UI works unchanged. When the server is unreachable the app falls back to
localStorage exactly as before.

- **Write-behind**: the open diagram is PUT to `/api/doc/:id` ~2 s after the
  last change (debounced), and flushed on `visibilitychange` / `pagehide` /
  `blur`. Never per keystroke. Diagrams that are *parked* (not open) sync when
  they are opened again.
- **Name prompt**: on the first visit against the server (no
  `dbdiga-user-name` in localStorage) a small modal asks for a display name;
  it is stored in the browser and sent as `by` with every save. The server
  records it on version rows in the `by` column, and the client's version
  dialog tags them "server · edited by <name>". Older rows that carried the
  name inside the label (`edited by <name>`) are migrated into the column on
  boot. The prompt is skipped in embed mode (`?embed=1`) and when no server
  is reachable.
- **Dev override**: point the client at another origin with `VITE_API_BASE`
  (e.g. in `.env.local`) or `window.__DBDIGA_API` (set before boot). The
  server sends permissive CORS headers for that case.
- **Service worker**: `/api/*` is never cached (see `public/sw.js`), so a
  returning visitor always hydrates fresh data.

## API

| Method | Path                | Body / returns |
| ------ | ------------------- | -------------- |
| GET    | `/api/state`        | `{ index: { current, docs:[{id,name,updatedAt,tables,hash,code}] }, docs: { <id>: {sql,format,dialect,layout,tables} } }` |
| GET    | `/api/list`         | `{ index: { current, docs:[{id,name,updatedAt,tables,hash,code}] } }` — the index **without** content blobs; the client's refresh-on-open (doc menu / picker / show-all panel) fetches it when they open |
| GET    | `/api/doc/:id`      | that diagram's content JSON |
| PUT    | `/api/doc/:id`      | body `{sql,format,dialect,layout,hash,tables,name?,by?}` → upsert; updates `updated_at`; pushes an automatic version row when the SQL hash changed (**throttled**, see below) |
| POST   | `/api/version/:id`  | body `{label,sql,format,dialect,layout,tables?,by?}` → adds an explicit named version (does not touch the diagram). `by` (the editor's display name) is stored on the row for attribution |
| GET    | `/api/versions/:id` | version list, newest first: `[{t,label,auto,by,tables,sql,format,dialect,layout}]` — `by` may be null; the client's dialog tags server rows "server · edited by <by>" |
| DELETE | `/api/doc/:id`      | removes the diagram, its versions, its Yjs sync state **and its proposals** (H1), and marks the id in `deleted_docs` so background writers don't resurrect it |
| GET    | `/api/presence`     | `{ <diagramId>: [{ name, color, isBot }, …] }` — who is in which diagram **right now**, derived from the live y-websocket rooms' awareness states (Pass D); ids with nobody in them are omitted. `isBot` (H1) signs a bot's presence |
| GET    | `/api/proposals/:id` | a diagram's proposals (by id **or** code): `[{id,author,before,after,note,anchor,status,createdAt,updatedAt}]` — the read-only audit view (H1); an unknown id returns `[]` |

`hash` is the client's FNV-1a of the SQL (the server recomputes it with the
same function, imported from `src/store.js`); it drives change detection for
version rows. `content` is stored as JSON `{sql,format,dialect,layout,tables}`.

### Version cadence, trim, and delete markers (Pass A)

- **Automatic versions are throttled**: a changed write pushes a version row
  only if the diagram's newest automatic (`auto = 1`) row is older than
  **5 minutes** (or there is none). Content still updates on every change —
  only the snapshot cadence is capped, mirroring the client's rule.
- **Trim**: every throttled write also deletes that diagram's automatic rows
  older than **7 days**, always keeping the newest one. Named (`auto = 0`)
  versions are never trimmed.
- **`deleted_docs`**: `DELETE` marks the id so background writers — the Yjs
  flush-on-leave, another tab's write-behind — skip it instead of resurrecting
  the row (the sync flush skips its `sync_states` write too). An **intentional**
  writer revives the id: a PUT upsert or a fresh live connection clears the
  marker, and the next flush re-creates the row. The deleting tab also
  remembers the id in memory (`src/remote-store.js`) so its own write-behind
  getter returns null until a reload.

## Live sync + presence (phase 2)

`server/sync.js` attaches a WebSocket endpoint to the same HTTP server
(`ws` + `yjs` + `y-protocols`; the client uses `y-websocket`'s provider):

- **Endpoint**: `ws://host/sync/<diagramId>` (the y-websocket client builds it
  from `location.origin` + the room name `sync/<id>`). `ws://host/?doc=<id>`
  is accepted as an alternative. One shared `Y.Doc` per diagram id, created on
  the first connection and torn down when the last client leaves.
- **Wire protocol** (y-websocket message types, binary frames): `0` sync
  (step1/step2/update — folded into the shared doc and relayed to the other
  clients on the same diagram), `1` awareness (name/colour/caret — relayed,
  never stored), `2` auth (ignored), `3` query-awareness (answered with the
  peers currently on the doc, so a joiner sees who is already there).
- **Persistence**: every ~1 s of quiescence — and immediately when the last
  client leaves — the merged doc is written back twice:
  1. the reconstructed SQL (`doc.getText('sql').toString()`) into `diagrams`
     with the **same rules as the phase-1 PUT** (content + `updated_at` + an
     automatic version row when the hash changed, attributed `edited by <name>`
     from awareness), so both writers converge; and
  2. the full Yjs state (`Y.encodeStateAsUpdate`) into a new **`sync_states`**
     table (`diagram_id` PK, `state` BLOB, `updated_at`), so a late joiner
     converges on the server's doc instead of seeding a duplicate copy.
  A first sync for a diagram with no stored state seeds the shared text from
  the `diagrams` row; a client whose server was unreachable seeds the shared
  text from its local copy once it syncs (the server accepts it as the first
  update — nothing is duplicated). When a delete marker swallowed the write
   (`persistSql` returned false), the `sync_states` write is skipped with it,
   so a deleted id leaves no stray rows behind.
- **Presence** is ephemeral: each client broadcasts `{ name, color, cursor,
  selEnd, cam, ptr }` via awareness (name from phase 1's `dbdiga-user-name`,
  colour stable per tab session, `cam` = the canvas viewport `{x,y,scale,vw,vh}`
  added in Pass B, `ptr` = the peer's canvas pointer in world coords added in
  Pass E — relayed generically, so the server needed no change).
  The server relays it; the client (`src/live.js`) renders remote carets +
  name flags over the SQL editor (pixel positions from a hidden mirror div
  sharing the textarea's metrics), the presence avatar tray (Pass B: clickable
  chips — one-shot jump to that peer's viewport + caret; **Pass D: the tray
  moved from the editor pane head onto the canvas, seated inside the Tables
  pill** — peers only + a trailing "and you" tag, no own avatar), and peer
  viewport rects on the minimap. Nothing about presence is persisted. Pass C
  renders the peer's selected range too: a `Range` over the mirror div's text
  node `[cursor, selEnd]` → one translucent rect per visual line fragment, in
  the peer's colour (GDocs-style), redrawn on awareness changes and when a
  backgrounded tab becomes visible again.
- **Canvas state is shared too (Pass C)** — `src/collab.js` binds four more
  Y roots next to `getText('sql')`: `getMap('positions')` (tableKey →
  `{x,y}`, written with a `'canvas'` transaction origin so local drags don't
  echo back), `getMap('colors')`, `getMap('hidden')` (per-key diff), and
  `getArray('annotations')` / `getArray('manualLinks')` (replaced wholesale
  when different — array order is z-order). The camera stays per-user (it is
  awareness-only, never in the shared doc).
- **Convergence**: the Yjs doc (persisted to `sync_states` by the ~1 s flush)
  is the **authoritative** source; `content.layout` on the `diagrams` row is
  only a mirror written by the client write-behind PUT (so it survives the
  Y-state window and is readable by the non-Y API). A joining client applies
  the doc state per key first (`applyAll`, value-by-value dedupe so applying
  never re-fires a push), then seeds the keys the doc lacks — so a fresh
  client can't undo a peer's just-synced move. Positions therefore survive
  reloads with zero re-broadcast, and the layout persists whether or not the
  flush and the PUT race.
- **Gap 1 — the server pulls the joiner's state on connect.** A client that
  seeds the canvas (or hydrates) *before* its websocket opens has its writes
  dropped — y-websocket's `broadcastMessage` sends nothing while
  `wsconnected === false` and keeps no queue — and the client's per-key dedupe
  never re-sends them, so the shared map silently loses keys and peers never
  see that client's edits. Fix: `onConn` sends the joiner a **sync step1**, and
  the client answers **step2** with everything it has that the server lacks (its
  full canvas + text), which integrates here and relays to the other clients.
  This fires on *every* connection, so a reconnect after an outage re-delivers
  edits made while the socket was down too. **pendingStructs decision: accept.**
  The client's own pull resolves its dangling structs (the chain arrives → yjs
  retries `store.pendingStructs` → integrates/merges), and the fix stops new
  accumulation (each session's state integrates cleanly), so the blob no longer
  grows with dangling clients; any pre-fix leftovers are bounded, harmless to
  the map's truth (integrated items win), and gone on the next doc rebuild.
- **Presence API (Pass D)**: `GET /api/presence` answers `{ <diagramId>:
  [{name,color},…] }` — derived on demand from the live rooms' awareness
  `user` states (a room IS a diagram: `ws /sync/<id>` → `docs` map entry), so
  nothing extra is tracked or stored. Clean leaves delete the awareness state
  at once; abrupt ones are GC'd by y-protocols' awareness timeout — either way
  the picker's ~5 s poll sees joins and leaves within seconds. Diagrams with
  nobody in them are omitted; a client with no server gets the `/api` 404 and
  simply shows no avatars. The picker row avatars (`src/main.js`,
  `fillRowAvatars`) cap at 4 initials + a "+N" chip.
- **Departure at close (P4)**: a socket close IS the departure signal — the
  server remembers which clientID rides each connection (a `cids` map fed by
  the awareness relay's `origin`), and on close removes that state from the
  room and broadcasts the removal (a missing state encodes as null; receivers
  delete the cid from their awareness and redraw — cursors, chips, minimap
  rects, presence rows) instead of everyone lingering for y-protocols' TTL GC
  (outdatedTimeout 30 s + 3 s sweep ≈ 33 s), which stays as the backstop for
  sockets whose close the server never sees. `GET /api/presence` reflects
  departures at once; a hard-killed client's kernel sends the FIN, so even a
  SIGKILL'd Chrome drops its ghosts in ~100 ms.
- **Client seam**: `src/live.js` binds the textarea to `doc.getText('sql')`
  (prefix/suffix diff on `input`, doc→textarea on remote changes) and only
  after the first server sync — with no server the app stays exactly phase 1
  (localStorage + write-behind). The chunk (yjs + y-websocket, 102.21 kB) is
  lazy-imported, so standalone builds never load it.
- **Shared meta map (P5.3)**: `Y.Map('meta')` carries `{dialect, format}` — a
  peer's dialect/format switch rides the doc, so open tabs follow within a
  second. The joiner's boot keeps its own local pref: the doc's existing meta
  is captured during the join's sync rather than applied, so a reload never
  fights a peer's choice; later live changes apply. A write made before the
  socket opens parks and flushes on the first bind (y-websocket has no queue).
- **Testing**: `npm run test:sync` runs `test/sync.test.mjs` against a running
  server (two y-websocket clients in Node: converge, live edits both ways,
  awareness relay, persistence, reconnect re-hydration, `?doc=` variant, and
  the short-code checks — flush assigns one, `/api/state` advertises it,
  `GET /api/doc/<code>` resolves it, unknown codes 404).

## Bot proposals (H1)

AI bots (any MCP-capable agent) propose line replacements Copilot-style: the
bot reads a diagram, proposes replacing a region of its SQL, **every open tab
sees the proposal highlighted live**, and nothing is applied until a human
confirms. The core lives here; the real MCP endpoint + bot sign wiring is H2.

- **The channel**: JSON **text frames** multiplexed on the same websocket as
  the y-websocket protocol (`ws://host/sync/<diagramId>`) — y-websocket speaks
  binary, so text frames are free. Clients subscribe per diagram (the room IS
  the diagram); a joiner is answered with the diagram's pending proposals
  (`{type:'proposals',list}`), so a tab opened after a proposal still sees it.
  In: `{type:'propose',author,before,after,note}` / `{type:'accept',id}` /
  `{type:'undo',id}`. Out: `{type:'proposal',proposal}` / `{type:'proposal-status',id,status}`.
  **Node clients must wrap `ws.onmessage`** — y-websocket decodes every frame
  as binary and a text frame throws (it kills a Node client outright); the
  browser client wraps the same way (see `src/live.js`).
- **The store**: a `proposals` table (id, diagram_id, author, before_text,
  after_text, note, anchor_hash, status, created_at, updated_at), created on
  boot with `IF NOT EXISTS` — the same pattern as `sync_states`/`deleted_docs`
  (the ALTER-style migration in this file is for adding *columns*; a new table
  just joins the boot-time `CREATE TABLE IF NOT EXISTS` block). Status:
  `pending | accepted | rejected | stale`. `DELETE /api/doc/:id` takes the
  diagram's proposals with it; `GET /api/proposals/:id` (id or code) is the
  read-only audit view.
- **Anchor guard**: every proposal carries `anchor_hash` = FNV-1a of its
  before lines. On accept the server re-checks it against the diagram's
  current text — the live room's Yjs doc, falling back to the write-behind
  mirror: the before lines must still be present verbatim, and the found
  region's fingerprint must match the stored anchor. Match → `accepted` +
  broadcast; mismatch (the section changed since the proposal — Copilot's
  "file changed since the edit") → `stale` + broadcast, and the chip flips to
  "section changed since proposal — re-apply or discard".
- **Accept applies client-side**: the tab that clicked applies the replacement
  into the shared Yjs doc through the same diff-and-transact path a version
  restore uses (`applyText`, origin `'local'` — P5.2), so it propagates live,
  survives reload and rides the write-behind. Undo marks the proposal
  `rejected` (a human said no) and broadcasts the removal.
- **Bot sign**: a bot's awareness `user` state carries `isBot: true`; the
  presence tray renders its chip with a robot glyph (H1 stub — H2 lights the
  full wiring), and `/api/presence` carries `isBot` through.

## Pass E — live canvas cursors + presence UI

Client-side only (the one server addition is `GET /api/list`, above):

- **E1 — Canva-style live cursors**: `src/live.js` draws one DOM cursor per
  peer over the canvas pane (`.peer-cursors`, `pointer-events: none`): an SVG
  glyph in the peer's colour + a name flag. Awareness carries the peer's
  canvas pointer as `user.ptr = {x,y}` in **world coords** — the diagram's
  window-level mousemove converts the screen position through the camera
  (`onPtr`) and only fires when the target IS the canvas (editor/minimap moves
  broadcast nothing); live.js rounds, change-detects, and coalesces at 100 ms.
  Screen position is recomputed as `world * scale + cam` — the peer's world
  position rides MY camera, so cursors stay pinned to the world through
  pan/zoom (redraw hooks: awareness change, `visibilitychange`, and
  `live.redrawCursors()` called from main.js's onZoom/onLayoutChange/onFrame).
  A cursor **snaps** on first appearance, then **lerps** (0.3/frame, ~120 ms).
- **E2 — idle fade**: each cursor keeps a `ptrAt` timestamp; a 700 ms timer
  fades the name flag after 3 s of peer idleness (the glyph stays), it
  reappears on peer motion or a local hover within 56 px (`.peek`), and the
  cursor is removed when the peer's awareness state drops. Note the timing:
  with other clients still in the room, a closed peer's state lingers until
  y-protocols' GC (`outdatedTimeout` 30 s + a 3 s sweep) — up to ~33 s.
- **Fix 1 — refresh-on-open**: menus used to show the local index only, so a
  peer's delete/rename/create stayed invisible until reload. Opening the doc
  menu (or picker/panel) now fetches `GET /api/list` (index, no blobs) and
  rebuilds: rows build synchronously from the local index first, then
  `refreshDocs()` re-renders + starts presence polling if the menu is still
  open. `store.refresh(docs)` keeps the open diagram and re-pushes the owned
  entry. Renames also schedule a write-behind PUT immediately (`endRename`),
  and the save dedupe key includes the `name` — a rename carries no content
  change, so without it the PUT would dedupe away.
- **Fix 2 — dropdown parity**: with the server active the doc menu header
  reads **"Recent Diagrams"** (standalone: "My diagrams · saved in this
  browser") and gains a **"See all diagrams…"** item opening the show-all
  panel; the panel owns its own presence polling, and every menu close path
  runs `hideDocMenu()` (unregisters row cells + stops polling).
- **Gap 1 — the tray is never empty**: once live is active the tray renders
  on connect AND after the first `'synced'` (a retarget's peer states arrive
  with the sync; a solo user sees no awareness change after). Solo shows the
  **"Only you"** tag; with peers, chips + "and you". Standalone never creates
  the tray (startLive returns null).
- **Gap 2 — dropdown row avatars**: doc-menu rows reuse the D2 presence cells
  (`.picker-avatars`/`.pav` via `registerPresenceCell`, ≤4 initials + "+N");
  `/api/presence` is polled while the menu is open (and once right after the
  refresh-on-open re-render), rows with nobody stay empty.

## Notes for future agents

- Version history now lives in **both** tracks, deliberately: the client's
  dialog shows its local rows ("this browser") merged with the server's rows
  ("server · edited by <name>") — fetched on open and after saving, deduped
  by content (label + auto + SQL hash, not timestamp: the clocks differ), and
  stored in the same `dbdiga-ver-<id>` keys with `src: 'server'` + `by`.
  Server rows restore straight from the snapshot the list endpoint carries
  (no second fetch) and have **no delete button** — the server owns that
  history (7-day trim), so a local delete would only re-arrive on the next
  open. Standalone (no server) the dialog is local-only, exactly as before.
- **Sync seam (P3)**: `attachSync` returns only `{ presence }` — everything
  the HTTP layer consumes, nothing speculative. The JSON `{type:'auth',by}`
  text-frame branch in `onConn` is kept **dormant** as the accounts-phase
  seam (nothing sends one today; saves are attributed via awareness
  `user.name`), so it documents intent without being dead weight.
- The client never deletes/creates diagrams remotely except through PUT
  upserts: `newDoc()` creates a local id, and the write-behind upserts it to
  the server on the first save.
- **Two writers touch `diagrams.content`**: the phase-1 write-behind PUT (the
  open tab, ~2 s debounce) and the Yjs sync flush (~1 s debounce). They
  converge because both store the same SQL and only push a version row when
  the hash changed. If you change one, keep the other's rules.
- **Deleting a diagram while another tab has it open** sticks (Pass A): the
  server marks the id in `deleted_docs`, so the Yjs flush-on-leave and the
  deleting tab's own write-behind skip it. A *different* tab that still has
  the diagram open revives it on its next intentional write (PUT upsert or a
  fresh live connection) — last-write-wins, as designed.
- **Short codes are identifiers, not secrets**: anyone with a `/d/<code>`
  link can read (and, with the server's no-auth model, edit) that diagram.
  Codes are 6-char base62 with no dots — keep new path segments dot-free too,
  or the SPA fallback will treat them as asset requests. If you ever need
  unguessable links, that's an access-control feature, not a code-length one.
- `storage/` holds the live DB (`diagrams.db`, plus WAL sidecars). Back it up
  by copying the file (or use `.backup`). `sync_states` blobs grow with edit
  history granularity — `VACUUM`/pruning is a possible future step.
