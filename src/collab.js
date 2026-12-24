// Pass C: the shared canvas state, over the same Y.Doc as the SQL text.
//
// Everything the canvas remembers about a diagram — table positions (C1),
// table colours, hidden tables, annotations and manual links (C2) — lives in
// the org server's shared doc and converges between tabs/sessions. The camera
// deliberately stays per-user: it rides in awareness (Pass B), not here.
//
// Yjs types:
//   positions   Y.Map    tableKey -> { x, y }        (settled, rounded)
//   colors      Y.Map    tableKey -> colour name     (absent = uncoloured)
//   hidden      Y.Map    tableKey -> true            (absent = visible)
//   annotations Y.Array  of annotation objects (order = z-order)
//   manualLinks Y.Array  of { from:{table,col}, to:{table,col} }
//
// Echo avoidance: every local write runs in a transaction tagged 'canvas' and
// the observers below skip those; remote writes apply straight onto the live
// diagram, deduped value-by-value, so applying never re-fires a push and a
// change crosses the wire exactly once per direction.
//
// Convergence: while anyone is connected the Yjs doc is the source of truth
// (the server keeps it in `sync_states`); the phase-1 write-behind mirrors the
// same state into `content.layout` for the boot/restore path. A joining client
// applies the doc over its hydrated local state and then seeds only the keys
// the doc lacks (seed()), so the doc wins per key and last intentional local
// edit wins thereafter (sync(), also per key).

export function createCollab(getDiagram, onApplied) {
  let ydoc = null;
  let positions = null, colors = null, hiddenMap = null, annos = null, links = null;
  const obs = [];
  let applyQueued = false, liveTimer = null;

  // coalesce bursts of doc changes (a peer's drag pushes many) into one apply.
  // rAF while the tab is visible; a timeout fallback when it is hidden —
  // background tabs get no animation frames, and a backgrounded tab should
  // still converge (its canvas is not seen until it is activated anyway).
  const queueApply = () => {
    if (applyQueued) return;
    applyQueued = true;
    const run = () => { applyQueued = false; applyAll(); };
    if (typeof requestAnimationFrame === 'function' && !document.hidden) requestAnimationFrame(run);
    else setTimeout(run, 60);
  };

  function bind(doc) {
    unbind();
    ydoc = doc;
    positions = doc.getMap('positions');
    colors = doc.getMap('colors');
    hiddenMap = doc.getMap('hidden');
    annos = doc.getArray('annotations');
    links = doc.getArray('manualLinks');
    for (const root of [positions, colors, hiddenMap, annos, links]) {
      const ob = (ev) => { if (ev.transaction.origin !== 'canvas') queueApply(); };
      root.observe(ob);
      obs.push([root, ob]);
    }
  }

  function unbind() {
    for (const [root, ob] of obs) root.unobserve(ob);
    obs.length = 0;
    clearTimeout(liveTimer); liveTimer = null;
    ydoc = null;
  }

  // ---- doc → diagram (remote changes, first bind, after every rebuild) ----
  // Idempotent: unchanged values are left alone, so running it after your own
  // edits is cheap and pushes nothing. Returns true when the diagram changed.
  function applyAll() {
    const d = getDiagram && getDiagram();
    if (!d || !ydoc) return false;
    let changed = false;
    // positions: last writer per key wins; deduped so an untouched table never moves
    positions.forEach((p, key) => {
      const t = d.model.tables.find(x => x.key === key);
      if (t && p && Number.isFinite(p.x) && Number.isFinite(p.y) && (t.x !== p.x || t.y !== p.y)) {
        t.x = p.x; t.y = p.y; changed = true;
      }
    });
    // colours: mirror the map (a key the doc dropped is uncoloured again)
    const cols = {};
    colors.forEach((c, key) => { cols[key] = c; });
    if (!sameColors(cols, d.tableColors)) { d.setTableColors(cols); changed = true; }
    // hidden: replace the set; the Tables panel + hidden chip follow via onApplied
    const hs = new Set();
    hiddenMap.forEach((_v, key) => hs.add(key));
    if (hs.size !== d.hidden.size || [...hs].some(k => !d.hidden.has(k))) { d.hidden = hs; changed = true; }
    // annotations + manual links: replaced wholesale when they differ
    const theirsA = annos.toArray();
    if (!sameAnnos(theirsA, d.annotations)) {
      d.annotations = theirsA.map(a => ({ ...a }));
      if (d.selectedAnno) d.selectedAnno = d.annotations.find(a => a.id === d.selectedAnno.id) || null;
      // an inline annotation editor keeps editing the same note, not an orphan
      if (d.editing && d.editing.anno) d.editing.anno = d.annotations.find(a => a.id === d.editing.anno.id) || d.editing.anno;
      changed = true;
    }
    const theirsL = links.toArray();
    if (!sameLinks(theirsL, d.manualLinks)) {
      d.manualLinks = theirsL.map(l => ({ from: { ...l.from }, to: { ...l.to } }));
      changed = true;
    }
    if (changed) d.markDirty();
    if (onApplied) onApplied(changed);
    return changed;
  }

  // ---- diagram → doc (local mutations) ----
  // Diffs against the doc first, so an echo of a remote change (which applyAll
  // just took in) pushes nothing and the two sides settle immediately.
  function sync() {
    const d = getDiagram && getDiagram();
    if (!d || !ydoc) return;
    // Pass F4: only prune doc keys the live model no longer carries when the
    // model actually has tables. A cleared SQL or a parse error leaves the
    // model transiently empty — pruning then would wipe the shared colours /
    // hidden / annotations / links for everyone; the next real rebuild pushes
    // the genuine deltas and the doc catches back up.
    const prune = d.model.tables.length > 0;
    ydoc.transact(() => {
      for (const t of d.model.tables) {
        const p = d.settledPos(t);
        if (!Number.isFinite(p.x)) continue;
        const x = Math.round(p.x), y = Math.round(p.y);
        const cur = positions.get(t.key);
        if (!cur || cur.x !== x || cur.y !== y) positions.set(t.key, { x, y });
      }
      for (const k of Object.keys(d.tableColors))
        if (colors.get(k) !== d.tableColors[k]) colors.set(k, d.tableColors[k]);
      if (prune) for (const k of [...colors.keys()]) if (!(k in d.tableColors)) colors.delete(k);
      if (prune) for (const k of [...hiddenMap.keys()]) if (!d.hidden.has(k)) hiddenMap.delete(k);
      for (const k of d.hidden) if (hiddenMap.get(k) !== true) hiddenMap.set(k, true);
      const mineA = d.annotations.map(a => ({ id: a.id, type: a.type, x: a.x, y: a.y, w: a.w, h: a.h, text: a.text || '', color: a.color }));
      if (prune && !sameAnnos(mineA, annos.toArray())) { annos.delete(0, annos.length); if (mineA.length) annos.insert(0, mineA); }
      const mineL = d.manualLinks.map(l => ({ from: { ...l.from }, to: { ...l.to } }));
      if (prune && !sameLinks(mineL, links.toArray())) { links.delete(0, links.length); if (mineL.length) links.insert(0, mineL); }
    }, 'canvas');
  }

  // ---- first bind / after a rebuild: fill what the doc lacks, overwrite nothing ----
  // Keys the doc already carries belong to the doc (authoritative); a joining
  // client must not undo a peer's fresh move with its hydrated copy.
  function seed() {
    const d = getDiagram && getDiagram();
    if (!d || !ydoc) return;
    ydoc.transact(() => {
      for (const t of d.model.tables) {
        const p = d.settledPos(t);
        if (Number.isFinite(p.x) && !positions.has(t.key)) positions.set(t.key, { x: Math.round(p.x), y: Math.round(p.y) });
      }
      for (const k of Object.keys(d.tableColors)) if (!colors.has(k)) colors.set(k, d.tableColors[k]);
      for (const k of d.hidden) if (!hiddenMap.has(k)) hiddenMap.set(k, true);
      if (!annos.length) {
        const mineA = d.annotations.map(a => ({ id: a.id, type: a.type, x: a.x, y: a.y, w: a.w, h: a.h, text: a.text || '', color: a.color }));
        if (mineA.length) annos.insert(0, mineA);
      }
      if (!links.length) {
        const mineL = d.manualLinks.map(l => ({ from: { ...l.from }, to: { ...l.to } }));
        if (mineL.length) links.insert(0, mineL);
      }
    }, 'canvas');
  }

  // ---- mid-drag liveness: peers see the table glide, not just the landing.
  // Leading edge pushes at once; the quiet window coalesces the rest, and the
  // pointer-up onLayoutChange does the final (exact) sync.
  function syncLive() {
    if (!ydoc || liveTimer) return;
    sync();
    liveTimer = setTimeout(() => { liveTimer = null; sync(); }, 120);
  }

  return { bind, unbind, applyAll, sync, seed, syncLive };
}

// ---- shape comparisons (order-sensitive: annotation order is z-order) ----
function sameAnnos(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.id !== y.id || x.type !== y.type || x.color !== y.color ||
        (x.text || '') !== (y.text || '') ||
        x.x !== y.x || x.y !== y.y || x.w !== y.w || x.h !== y.h) return false;
  }
  return true;
}
function sameLinks(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.from.table !== y.from.table || x.from.col !== y.from.col ||
        x.to.table !== y.to.table || x.to.col !== y.to.col) return false;
  }
  return true;
}
function sameColors(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}