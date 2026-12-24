// Phase 2 integration test: live sync + presence over the org server's
// websocket. Two y-websocket clients edit the same diagram, see each other's
// text and awareness, and the server persists the merged result (and the Yjs
// state) so a reconnecting client converges without duplication.
//
// Needs the org server running:  npm run server   (then: npm run test:sync)
// The test diagram is deleted again at the end, so the shared DB stays clean.
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

const BASE = (process.env.TEST_SERVER || 'http://localhost:8787').replace(/\/+$/, '');
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.error('  ✗ ' + msg); } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000, step = 60) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(step); }
  return false;
}

const id = 'synctest-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const room = 'sync/' + id;

async function client(name) {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(BASE, room, doc);
  provider.awareness.setLocalStateField('user', { name, color: '#fff', cursor: -1, selEnd: -1 });
  const synced = await new Promise((resolve) => {
    if (provider.synced) return resolve(true);
    provider.on('synced', (s) => { if (s) resolve(true); });
    setTimeout(() => resolve(false), 6000);
  });
  return { doc, provider, text: doc.getText('sql'), synced, name };
}
const drop = (c) => { c.provider.destroy(); c.doc.destroy(); };

try {
  const res = await fetch(BASE + '/api/state');
  if (!res.ok) throw new Error('unexpected /api/state status ' + res.status);
} catch (e) {
  console.error(`\nThe org server is not reachable at ${BASE} — start it first: npm run server`);
  process.exit(1);
}

// ---- 1) phase-1 HTTP API still answers ----
{
  const state = await (await fetch(BASE + '/api/state')).json();
  ok(state && Array.isArray(state.index.docs) && state.index.docs.length > 0, 'GET /api/state still works (phase 1)');
}

// ---- 2) first client seeds a brand-new diagram; the server persists it ----
const A = await client('Alice');
ok(A.synced, 'client A syncs with the server');
A.doc.transact(() => A.text.insert(0, 'CREATE TABLE users (id INTEGER PRIMARY KEY);'), 'local');
{
  let sql = '', code = '';
  const got = await until(async () => {
    try {
      const j = await (await fetch(BASE + '/api/doc/' + id)).json();
      sql = j.sql || ''; code = j.code || '';
    } catch { /* not yet */ }
    return sql.includes('CREATE TABLE users');
  }, 6000);
  ok(got, 'the server persists the merged SQL to the diagrams table');
  ok(sql === 'CREATE TABLE users (id INTEGER PRIMARY KEY);', 'persisted SQL matches exactly (no duplication)');
  ok(/^[0-9A-Za-z]{6}$/.test(code), 'the sync flush assigns a 6-char base62 short code');
  const versions = await (await fetch(BASE + '/api/versions/' + id)).json();
  // P2: attribution moved from the label ('edited by X') into the `by` column
  ok(versions.length >= 1 && versions[0].by === 'Alice', 'an automatic version row is pushed, attributed by awareness name');
}

// ---- 3) a second client converges on the server's doc ----
const B = await client('Bob');
ok(B.synced, 'client B syncs with the server');
ok(B.text.toString() === 'CREATE TABLE users (id INTEGER PRIMARY KEY);', 'B converges on the existing content (no duplication)');

// ---- 4) presence: B's name + caret reach A ----
B.provider.awareness.setLocalStateField('user', { name: 'Bob', color: '#f00', cursor: 7, selEnd: 7 });
{
  let seen = null;
  await until(() => {
    A.provider.awareness.getStates().forEach((s, cid) => {
      if (s && s.user && s.user.name === 'Bob' && cid !== A.doc.clientID) seen = s.user;
    });
    return !!seen;
  }, 6000);
  ok(!!seen && seen.cursor === 7, 'A sees B in awareness (name + caret position relayed by the server)');
}

// ---- 5) live text sync in both directions ----
B.doc.transact(() => B.text.insert(B.text.length, '\nCREATE TABLE orders (id INTEGER PRIMARY KEY);'), 'local');
ok(await until(() => A.text.toString().includes('CREATE TABLE orders'), 6000), "A sees B's edit live");
A.doc.transact(() => A.text.insert(0, '-- shared\n'), 'local');
ok(await until(() => B.text.toString().startsWith('-- shared\nCREATE TABLE users'), 6000), "B sees A's edit live");

// ---- 6) the merged result is persisted ----
{
  let sql = '';
  await until(async () => {
    try { sql = (await (await fetch(BASE + '/api/doc/' + id)).json()).sql || ''; } catch { /* not yet */ }
    return sql.includes('CREATE TABLE orders') && sql.startsWith('-- shared');
  }, 6000);
  ok(sql === '-- shared\nCREATE TABLE users (id INTEGER PRIMARY KEY);\nCREATE TABLE orders (id INTEGER PRIMARY KEY);',
    'the server persists the fully merged SQL');
}

// ---- 7) everyone leaves; a reconnecting client re-hydrates from sync_states ----
drop(A); drop(B);
await sleep(400);                       // the server flushes when the last client leaves
const C = await client('Cara');
ok(C.synced, 'client C syncs after a full disconnect');
ok(C.text.toString() === '-- shared\nCREATE TABLE users (id INTEGER PRIMARY KEY);\nCREATE TABLE orders (id INTEGER PRIMARY KEY);',
  'C re-hydrates the exact merged content (no duplication, nothing lost)');
drop(C);

// ---- 8) the ?doc=<id> query variant of the endpoint works too ----
{
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(BASE, '', doc, { params: { doc: id } });
  const synced = await new Promise((resolve) => {
    if (provider.synced) return resolve(true);
    provider.on('synced', (s) => { if (s) resolve(true); });
    setTimeout(() => resolve(false), 6000);
  });
  ok(synced && doc.getText('sql').toString().includes('CREATE TABLE orders'), '?doc=<id> delivers the same content');
  provider.destroy(); doc.destroy();
}

// ---- 9) short links: /api/state advertises the code, GET resolves by it ----
{
  const state = await (await fetch(BASE + '/api/state')).json();
  const entry = state.index.docs.find((d) => d.id === id);
  ok(entry && /^[0-9A-Za-z]{6}$/.test(entry.code || ''), 'the /api/state index entry carries the short code');
  const byCode = await (await fetch(BASE + '/api/doc/' + entry.code)).json();
  ok(byCode && byCode.id === id && byCode.code === entry.code &&
     byCode.sql === '-- shared\nCREATE TABLE users (id INTEGER PRIMARY KEY);\nCREATE TABLE orders (id INTEGER PRIMARY KEY);',
     'GET /api/doc/<code> resolves to the same diagram (id + code + content)');
  const miss = await fetch(BASE + '/api/doc/zzzzzz');
  ok(miss.status === 404, 'an unknown code 404s');
}

// ---- 10) Pass F9a: canvas state converges over pure WS ----
// The shared doc carries Y.Map/Y.Array types next to the text: positions,
// colours and annotations written by one client reach the other in both
// directions with no HTTP involved. These raw clients announce no camera and
// no pointer, so this doubles as the "peer without cam/ptr" guard for the
// presence consumers on either side.
{
  const X = await client('Xan'), Y = await client('Yol');
  X.doc.transact(() => {
    X.doc.getMap('positions').set('users', { x: 120, y: 40 });
    X.doc.getMap('colors').set('users', 'blue');
    X.doc.getArray('annotations').push([{ text: 'note', x: 10, y: 10 }]);
  }, 'canvas');
  const fwd = await until(() => {
    const p = Y.doc.getMap('positions').get('users');
    return !!p && p.x === 120 && p.y === 40 &&
      Y.doc.getMap('colors').get('users') === 'blue' &&
      Y.doc.getArray('annotations').length === 1 &&
      Y.doc.getArray('annotations').get(0).text === 'note';
  }, 6000);
  Y.doc.transact(() => { Y.doc.getMap('positions').set('orders', { x: -30, y: 210 }); }, 'canvas');
  const rev = await until(() => {
    const o = X.doc.getMap('positions').get('orders');
    return !!o && o.x === -30 && o.y === 210;
  }, 6000);
  ok(fwd && rev, 'canvas state (positions/colors/annotations) converges both ways over pure WS');
  drop(X); drop(Y);
  await sleep(400);                       // let the server flush the room down
}

// ---- 11) Pass F9b: delete → flush → revive ----
// DELETE clears the row (+ versions + sync state) and marks the id; the next
// live connection to the same room revives it (A2 semantics) and the re-seeded
// content lands back in the diagrams table with a fresh short code.
{
  await fetch(BASE + '/api/doc/' + id, { method: 'DELETE' });
  const gone = (await fetch(BASE + '/api/doc/' + id)).status === 404;
  const R = await client('Rex');
  R.doc.transact(() => R.text.insert(0, 'CREATE TABLE revived (id INTEGER PRIMARY KEY);'), 'local');
  let sql = '', code = '';
  const back = await until(async () => {
    try { const j = await (await fetch(BASE + '/api/doc/' + id)).json(); sql = j.sql || ''; code = j.code || ''; } catch { /* not yet */ }
    return sql.includes('CREATE TABLE revived');
  }, 6000);
  ok(gone && back && /^[0-9A-Za-z]{6}$/.test(code),
     'delete → flush → fresh connection revives the row (content re-persisted + fresh code)');
  drop(R);
  await sleep(400);
}

// ---- cleanup: remove the test diagram (row + versions + sync state) ----
await fetch(BASE + '/api/doc/' + id, { method: 'DELETE' });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
