// Phase 2: live multiplayer sync + presence on top of the phase-1 org server.
//
// One shared Y.Doc per diagram, keyed by its id. The browser client
// (src/live.js) connects with y-websocket's provider to
//
//     ws://host/sync/<diagramId>        (or  ws://host/?doc=<diagramId>)
//
// Wire protocol (the y-websocket message types, binary frames):
//
//   0  y-protocols/sync      step1 / step2 / update — folded into the shared doc
//   1  y-protocols/awareness name + colour + caret; relayed to the other clients
//   2  auth                  accepted, ignored (no accounts yet)
//   3  query-awareness       answered with the peers currently on this diagram
//
// Persistence — every ~1 s of quiescence, and when the last client leaves:
//   * the merged SQL is written back into `diagrams` (content + updated_at +
//     an automatic version row when the hash changed — same rules as the
//     phase-1 PUT /api/doc/:id, so both writers converge), and
//   * the full Yjs state goes into `sync_states`, so a late joiner converges
//     on the server's doc instead of seeding a duplicate copy of the text.
//
// Awareness (who is editing, where their caret is) is ephemeral: it is only
// relayed between sockets, never stored.

import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';

const messageSync = 0;
const messageAwareness = 1;
const messageQueryAwareness = 3;

/**
 * Attach the live-sync endpoint to an HTTP(S) server.
 *
 * @param {import('node:http').Server} server
 * @param {{
 *   loadSql:   (id: string) => string | null,          // current SQL of a diagram (seeds a first sync)
 *   loadState: (id: string) => Uint8Array | null,      // stored Yjs state, if any
 *   saveState: (id: string, state: Uint8Array) => void,
 *   persistSql:(id: string, sql: string, by: string) => boolean, // merge into `diagrams` + version row; false when a delete marker swallowed it (A2)
 *   revive:    (id: string) => void,          // A2: clear the delete marker when a client connects on purpose
 * }} store
 */
export function attachSync(server, store) {
  const docs = new Map();   // diagram id → { ydoc, awareness, conns:Set, timer, by, cids:Map<ws,cid> }

  const entryFor = (id) => {
    let e = docs.get(id);
    if (e) return e;
    const ydoc = new Y.Doc();
    const state = store.loadState(id);
    if (state) Y.applyUpdate(ydoc, new Uint8Array(state));
    else {
      // first sync for this diagram: seed the shared text from the stored SQL
      // so clients that never seed locally still converge on the org's content
      const sql = store.loadSql(id);
      if (sql) ydoc.getText('sql').insert(0, sql);
    }
    const awareness = new Awareness(ydoc);
    e = { ydoc, awareness, conns: new Set(), timer: null, by: '', cids: new Map() };
    docs.set(id, e);

    // every change — a client's edit, or our own seed — is relayed to the
    // other clients on this diagram (origin = the socket it came from), and
    // schedules a debounced write-back
    ydoc.on('update', (update, origin) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageSync);
      syncProtocol.writeUpdate(encoder, update);
      const msg = encoding.toUint8Array(encoder);
      try { for (const c of e.conns) if (c !== origin) c.send(msg); } catch { /* socket went away */ }
      clearTimeout(e.timer);
      e.timer = setTimeout(() => { e.timer = null; flush(e, id); }, 1000);
    });

    // awareness is ephemeral: whatever a client says about itself is relayed
    // to everyone else on the same diagram (removals and GC included)
    awareness.on('update', ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated).concat(removed);
      if (!changed.length) return;
      // P4: remember which clientID rides this socket (origin = the ws a frame
      // came from), so its close can drop it from the room at once
      if (added.length && e.conns.has(origin)) e.cids.set(origin, added[added.length - 1]);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageAwareness);
      encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(awareness, changed));
      const msg = encoding.toUint8Array(encoder);
      try { for (const c of e.conns) if (c !== origin) c.send(msg); } catch { /* socket went away */ }
    });
    return e;
  };

  // write the merged doc back: full Yjs state + the reconstructed SQL
  const flush = (e, id) => {
    clearTimeout(e.timer); e.timer = null;
    try {
      // attribute the save to whoever is on the doc right now (phase-1 style)
      for (const s of e.awareness.states.values())
        if (s && s.user && s.user.name) { e.by = String(s.user.name).slice(0, 40); break; }
      // A2: persistSql returns false when a delete marker swallowed the write —
      // skip the Yjs state with it, so a deleted id leaves no stray row behind.
      if (store.persistSql(id, e.ydoc.getText('sql').toString(), e.by))
        store.saveState(id, Y.encodeStateAsUpdate(e.ydoc));
    } catch (err) {
      console.error('sync: persist failed for', id, err.message);
    }
  };

  const sendAwareness = (ws, e, clients) => {
    if (!clients.length) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageAwareness);
    encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(e.awareness, clients));
    ws.send(encoding.toUint8Array(encoder));
  };
  // peers that actually announced themselves (a user field) — the server's own
  // empty awareness state and stale entries are skipped
  const peerClients = (e) => [...e.awareness.states.keys()].filter((cid) => {
    const s = e.awareness.states.get(cid);
    return s && s.user;
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const m = u.pathname.match(/^\/sync\/([^/]+)\/?$/);
    let id = null;
    if (m) {
      // Pass F5: a malformed %-escape (e.g. /sync/%') makes decodeURIComponent
      // throw URIError — inside an 'upgrade' handler that would take the whole
      // process down. Bad input gets the same 400 as a missing id.
      try { id = decodeURIComponent(m[1]); } catch { id = null; }
    } else {
      id = u.searchParams.get('doc');
    }
    if (!id) { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => onConn(ws, id));
  });

  const onConn = (ws, id) => {
    const e = entryFor(id);
    e.conns.add(ws);
    // A2: connecting on purpose revives a deleted id — the next flush re-creates
    // the row (an intentional write, not a background resurrection)
    if (store.revive) store.revive(id);
    // a joiner should see who is already here — send the current peers' states
    sendAwareness(ws, e, peerClients(e));

    // Gap 1: pull the joiner's state. A client that hydrates (or seeds the
    // canvas) before the socket opens has its writes dropped by y-websocket
    // (broadcastMessage sends nothing while wsconnected=false, no queue), and
    // its per-key dedupe never re-sends them — the server's map loses keys and
    // peers never see that client's edits. Asking for the state closes the loop:
    // step1 → the client answers step2 with everything it has that we lack (its
    // full canvas + text), which integrates here and relays to the other
    // clients. This is the documented client-server sync model — the server
    // answers the client's step1 with step2, then asks for the client's state
    // in turn — and it fires on every connection, so a reconnect (after an
    // outage that dropped edits) re-delivers them too.
    {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, messageSync);
      syncProtocol.writeSyncStep1(enc, e.ydoc);
      ws.send(encoding.toUint8Array(enc));
    }

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        // Accounts phase (kept, dormant): a JSON text frame could carry
        // {type:'auth',by} to attribute a room to a named user. Nothing sends
        // one today — y-websocket speaks binary, and the flush attributes
        // saves via awareness `user.name` — so the branch waits for the
        // accounts phase rather than being dead weight.
        try {
          const m = JSON.parse(String(data));
          if (m && m.type === 'auth') e.by = String(m.by || '').slice(0, 40);
        } catch { /* ignore stray text frames */ }
        return;
      }
      try {
        const decoder = decoding.createDecoder(new Uint8Array(data));
        const type = decoding.readVarUint(decoder);
        if (type === messageSync) {
          // step1 → answered with step2 (full server state) into the same frame;
          // updates are folded into the shared doc (origin = this socket, so the
          // relay above skips the sender) and fan out to the other clients
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, messageSync);
          syncProtocol.readSyncMessage(decoder, encoder, e.ydoc, ws);
          if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder));
        } else if (type === messageAwareness) {
          applyAwarenessUpdate(e.awareness, decoding.readVarUint8Array(decoder), ws);
        } else if (type === messageQueryAwareness) {
          sendAwareness(ws, e, peerClients(e));
        }
        // type 2 (auth): unused — no accounts — ignored
      } catch (err) {
        console.error('sync: bad frame on', id, err.message);   // never let one frame kill the server
      }
    });

    ws.on('close', () => {
      e.conns.delete(ws);
      // P4: the room hears the departure now. y-protocols' TTL GC (30 s + a
      // 3 s sweep ≈ 33 s) stays as the backstop for sockets whose close the
      // server never sees — but a close event IS the signal: dropping this
      // socket's state fires the awareness relay above, which broadcasts the
      // removal (a missing state encodes as null; receivers delete the cid
      // from their awareness and redraw — cursors, chips, minimap rects,
      // presence rows) instead of everyone lingering for the GC.
      const cid = e.cids.get(ws);
      if (cid !== undefined) {
        e.cids.delete(ws);
        if (e.awareness.states.has(cid)) removeAwarenessStates(e.awareness, [cid], null);
      }
      if (e.conns.size) return;
      // last client left: flush now, tell the others the doc emptied, tear down
      flush(e, id);
      removeAwarenessStates(e.awareness, peerClients(e), null);
      docs.delete(id);
    });
  };

  // D2: who is in which diagram right now. A room IS a diagram (ws
  // /sync/<id>), so per-diagram presence is just the awareness `user` states
  // of the live connections on that room's doc: { <diagramId>: [{name,color},…], … }.
  // Awareness is ephemeral — a clean leave deletes the state at once, an abrupt
  // one is GC'd by y-protocols' awareness timeout — so this reads "connected and
  // announced themselves", never stored. Ids with nobody in them are omitted.
  const presence = () => {
    const out = {};
    for (const [id, e] of docs) {
      const people = [];
      for (const s of e.awareness.states.values())
        if (s && s.user && s.user.name)
          people.push({ name: String(s.user.name).slice(0, 40), color: s.user.color || null });
      if (people.length) out[id] = people;
    }
    return out;
  };

  // The seam exposes only what the HTTP layer consumes (presence, per diagram).
  return { presence };
}
