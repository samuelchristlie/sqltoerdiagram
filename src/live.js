// Phase 2 "live" client seam: binds the SQL textarea to a shared Yjs text doc
// synced over the org server's websocket, and renders who else is editing
// (name + colour + caret + selected range) on top of the editor. Pass C adds
// the shared canvas state (positions / colours / hidden / annotations / manual
// links — see src/collab.js) on the same doc.
//
//   ws://host/sync/<diagramId>    (y-websocket protocol: sync + awareness)
//
// The textarea is only bound to the shared doc after the first server sync, so
// a server that is down (or slow) leaves phase-1 behaviour untouched: the app
// still runs off localStorage and the phase-1 write-behind keeps saving. On a
// diagram the server has never seen, the local text seeds the shared doc once
// it syncs; after that the shared doc is the source of truth and typing is a
// prefix/suffix diff against it.
//
// Awareness (name / colour / caret / selection / camera) is ephemeral —
// relayed by the server, never stored. A textarea gives no per-character pixel
// positions, so remote carets and selection ranges are measured in a hidden
// mirror div that shares the textarea's metrics: the caret via a marker span,
// the selection as one translucent rect per visual line fragment (B1/C3,
// GDocs-style). The camera (`cam`) feeds the peers' minimap rects and the
// avatar-chip jump (Pass B) and stays per-user — it never enters the shared
// doc. B2: a peer's keystroke no longer re-anchors the view to the local
// caret — the scroll position is preserved verbatim across remote edits.
//
// Pass E adds canvas pointer presence: each client announces its pointer's
// WORLD position (`ptr`) over the canvas — throttled + change-detected — and
// peers render it as a Canva-style cursor (SVG glyph + name flag) in a DOM
// layer over the canvas pane, re-placed through their own camera every frame
// and lerped toward the latest position. The name flag fades after ~3 s of
// the peer's idleness and reappears on their motion or a nearby hover.

import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { apiBase, userName, remoteActive } from './remote-store.js';
import { createCollab } from './collab.js';

// Distinct, UI-safe colours for peer carets / avatars
const PALETTE = ['#e5636f', '#e0a23c', '#5fbf83', '#5a9cf8', '#b07cf0', '#4fc3cf', '#d98a4b', '#e56ca8'];

// #rrggbb -> rgba() with alpha (the translucent peer-selection fills, C3/B1)
function fade(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// A stable colour per tab session (survives reloads, differs between tabs)
function sessionColor() {
  try {
    let c = sessionStorage.getItem('dbdiga-color');
    if (!c || PALETTE.indexOf(c) === -1) {
      c = PALETTE[Math.floor(Math.random() * PALETTE.length)];
      sessionStorage.setItem('dbdiga-color', c);
    }
    return c;
  } catch { return PALETTE[3]; }
}

/**
 * Start live sync for the currently open diagram.
 * @param {{ sqlEl: HTMLTextAreaElement, getDocId: () => string, onRemoteEdit?: () => void,
 *   getCam?: () => { x: number, y: number, scale: number, vw: number, vh: number },
 *   onJumpCam?: (cam: object) => void, onPresence?: () => void,
 *   onStatus?: (online: boolean) => void,
 *   getDiagram?: () => object, onApplied?: (changed: boolean) => void }} opts
 *   getDiagram/onApplied feed the Pass C canvas-state sync (src/collab.js):
 *   the live Diagram instance, and a hook fired after remote state applied.
 * @returns {{ retarget: (id: string) => void, broadcastCam: () => void, peerCams: () => object[],
 *   syncCanvas: () => void, applyCanvas: () => void, seedCanvas: () => void,
 *   syncCanvasLive: () => void } | null}
 *   null when no org server is reachable
 */
export function startLive({ sqlEl, getDocId, onRemoteEdit, getCam, onJumpCam, onPresence, onStatus, getDiagram, onApplied, onMeta }) {
  if (!remoteActive()) return null;

  // presence identity: phase 1's display name + a stable per-session colour
  const me = { name: userName() || 'Guest', color: sessionColor() };

  // Pass C: shared canvas state (positions / colours / hidden / annotations /
  // manual links) lives in the same Y.Doc as the text — see src/collab.js
  const collab = createCollab(getDiagram, onApplied);

  let ydoc = null, ytext = null, provider = null;
  let docId = null;
  let bound = false;   // the textarea is driven by the shared doc after the first sync
  let pendingMeta = null;   // P5.3: a dialect/format change made before the socket opened (writes drop while unconnected) — the first bind flushes it
  let bootMeta = true;      // P5.3: true until this bind's first sync completes — the doc's existing meta rides the sync in, and "local pref wins on boot" means it is captured, not applied

  // ---- textarea → shared doc: diff the common prefix/suffix, apply the middle.
  // Covers typing, deletes, selection replacement and pastes as one Yjs op.
  function applyLocalEdit(cur) {
    const old = ytext.toString();
    if (cur === old) return;
    const n = Math.min(cur.length, old.length);
    let pre = 0;
    while (pre < n && cur[pre] === old[pre]) pre++;
    let suf = 0;
    while (suf < n - pre && cur[cur.length - 1 - suf] === old[old.length - 1 - suf]) suf++;
    ydoc.transact(() => {
      const del = old.length - pre - suf;
      if (del > 0) ytext.delete(pre, del);
      const ins = cur.slice(pre, cur.length - suf);
      if (ins) ytext.insert(pre, ins);
    }, 'local');
  }
  sqlEl.addEventListener('input', () => { if (bound) applyLocalEdit(sqlEl.value); });

  // P5.3: write the current dialect/format into the shared meta map so open
  // tabs follow a collaborator's choice live. A write before the first sync
  // would drop (y-websocket has no queue), so it parks and the first bind
  // flushes it — the boot choice stays "local pref wins": joining never
  // applies the doc's meta, only later live changes do.
  function flushMeta() {
    if (!bound || !pendingMeta || !ydoc) return;
    const m = pendingMeta;
    pendingMeta = null;
    const meta = ydoc.getMap('meta');
    ydoc.transact(() => {
      if (m.dialect !== undefined) meta.set('dialect', m.dialect);
      if (m.format !== undefined) meta.set('format', m.format);
    }, 'meta');
  }

  // ---- shared doc → textarea: take the doc's text, keep the view where it is
  function docToTextarea() {
    const old = sqlEl.value;
    const val = ytext.toString();
    if (old === val) return false;
    const s = sqlEl.selectionStart, e = sqlEl.selectionEnd;
    // B2: assigning value resets the scroll, so remember where the user is
    // looking and put the viewport back verbatim — no caret re-anchoring, no
    // delta math. A peer's keystroke must not yank the view back to the local
    // caret: if you scrolled away from it, you stay away.
    const st = sqlEl.scrollTop, sl = sqlEl.scrollLeft;
    sqlEl.value = val;
    sqlEl.setSelectionRange(Math.min(s, val.length), Math.min(e, val.length));
    sqlEl.scrollTop = st;
    sqlEl.scrollLeft = sl;
    return true;
  }

  // ---- peers: carets over the editor + the presence tray on the canvas ----
  const stack = sqlEl.parentElement;                       // .editor-stack (position:relative)
  const caretsEl = document.createElement('div');
  caretsEl.className = 'peer-carets';
  caretsEl.setAttribute('aria-hidden', 'true');
  stack.appendChild(caretsEl);
  // D3: the tray lives on the canvas, seated inside the Tables pill — peer
  // avatars left of the button, the trailing tag ("and you" with peers,
  // "Only you" solo — Gap 1), divider between (see .presence in style.css).
  // It reads as one group with the button and can never collide with the
  // bottom-corner controls (minimap, tool palette, zoom). Standalone never
  // creates it: startLive returns null without a server.
  const presenceEl = document.createElement('div');
  presenceEl.className = 'presence';
  const tablesToggle = document.querySelector('.tables-toggle');
  if (tablesToggle) tablesToggle.prepend(presenceEl);

  // Hidden mirror with the textarea's exact metrics: a zero-width marker span
  // placed at character `pos` gives the pixel coordinates of that caret, and a
  // Range over the mirror's text node gives the pixel boxes of a character
  // range — one per visual line fragment (the GDocs-style selection highlight).
  const mirror = document.createElement('div');
  mirror.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:0;left:0;';
  document.body.appendChild(mirror);
  // copy the textarea's metrics onto the mirror (call before measuring);
  // returns the line height
  function mirrorMetrics() {
    const cs = getComputedStyle(sqlEl);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.6 || 20;
    const pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0;
    mirror.style.width = Math.max(0, sqlEl.clientWidth - pl - pr) + 'px';
    mirror.style.boxSizing = 'content-box';
    mirror.style.padding = cs.padding;
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.fontStyle = cs.fontStyle;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.wordSpacing = cs.wordSpacing;
    mirror.style.tabSize = cs.tabSize;
    mirror.style.whiteSpace = cs.whiteSpace;
    mirror.style.overflowWrap = cs.overflowWrap;
    mirror.style.wordBreak = cs.wordBreak;
    mirror.style.fontVariantLigatures = cs.fontVariantLigatures;
    return lh;
  }
  function caretXY(pos) {
    const lh = mirrorMetrics();
    mirror.textContent = sqlEl.value.slice(0, pos);
    const marker = document.createElement('span');
    mirror.appendChild(marker);
    // the mirror's padding equals the textarea's, so the marker's offset is
    // already the caret position — minus the textarea's scroll
    return { x: marker.offsetLeft - sqlEl.scrollLeft, y: marker.offsetTop - sqlEl.scrollTop, lh };
  }
  // B1/C3: the pixel boxes of the character range [a, b] — one rect per visual
  // line fragment, textarea-relative (scroll subtracted, like caretXY). A
  // multi-line selection comes back as one rect per line it covers.
  function rangeRects(a, b) {
    mirrorMetrics();
    mirror.textContent = sqlEl.value.slice(0, Math.max(0, b));
    const node = mirror.firstChild;
    if (!node) return [];
    const range = document.createRange();
    range.setStart(node, Math.min(Math.max(a, 0), node.length));
    range.setEnd(node, Math.min(Math.max(b, 0), node.length));
    const out = [];
    for (const r of range.getClientRects()) {
      if (r.width < 0.5) continue;                 // zero-width fragment: nothing to paint
      out.push({ x: r.left - sqlEl.scrollLeft, y: r.top - sqlEl.scrollTop, w: r.width, h: r.height });
    }
    return out;
  }

  // B2: avatar-chip click → one-shot jump to a peer: centre their viewport in
  // mine (camera tween via onJumpCam) and scroll the editor to their caret
  // line — the mirror math gives its viewport-relative Y, so add the live
  // scroll back for the text coordinate, then centre it.
  function jumpToPeer(u) {
    if (u.cam && onJumpCam) onJumpCam(u.cam);
    if (typeof u.cursor === 'number' && u.cursor >= 0) {
      const { y, lh } = caretXY(u.cursor);
      const textY = y + sqlEl.scrollTop;
      sqlEl.scrollTo({ top: Math.max(0, textY - sqlEl.clientHeight / 2 + lh), behavior: 'smooth' });
    }
  }

  let renderQueued = false;
  function renderPeers() {
    if (renderQueued || !provider) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderPeersNow(); });
  }
  function renderPeersNow() {
    const peers = [];
    provider.awareness.getStates().forEach((s, cid) => {
      if (s && s.user && cid !== ydoc.clientID) peers.push(s.user);
    });
    // avatars (D3): up to 6 peers, then a "+N" chip, then the trailing tag —
    // my own chip is not drawn. Gap 1: with peers the tag says "and you"; with
    // no peers (solo) it says "Only you" — the tag renders unconditionally, so
    // the tray is never empty once live is active.
    presenceEl.innerHTML = '';
    const chip = (color, label, title) => {
      const a = document.createElement('span');
      a.className = 'peer-avatar';
      a.style.background = color;
      a.textContent = label;
      a.title = title;
      return a;
    };
    for (const u of peers.slice(0, 6)) {
      // B2: peer chips are clickable — jumping works with a camera, a caret,
      // or both; the pulse is the feedback (the chip may be re-rendered by
      // the next awareness change, which is fine — the view moves anyway)
      const jumpable = !!(u.cam || u.cursor >= 0);
      const el = chip(u.color || '#5a9cf8', (u.name || '?').trim().charAt(0).toUpperCase(),
        (u.name || 'Teammate') + (jumpable ? ' — click to jump to their view' : ''));
      if (jumpable) {
        el.classList.add('clickable');
        el.addEventListener('click', () => {
          jumpToPeer(u);
          el.classList.add('jumped');
          setTimeout(() => el.classList.remove('jumped'), 450);
        });
      }
      presenceEl.appendChild(el);
    }
    if (peers.length > 6)
      presenceEl.appendChild(chip('', '+' + (peers.length - 6), peers.length + ' people editing'));
    const you = document.createElement('span');
    you.className = 'you-tag';
    you.textContent = peers.length ? 'and you' : 'Only you';
    presenceEl.appendChild(you);
    // remote carets + name flags (only peers that broadcast a position)
    caretsEl.innerHTML = '';
    for (const u of peers) {
      if (typeof u.cursor !== 'number' || u.cursor < 0) continue;
      // C3/B1: GDocs-style selection — the peer's selected range [cursor,
      // selEnd] highlighted in their colour, one translucent rect per visual
      // line fragment. Updates live: awareness changes re-render this layer.
      const selA = Math.min(u.cursor, typeof u.selEnd === 'number' ? u.selEnd : u.cursor);
      const selB = Math.max(u.cursor, typeof u.selEnd === 'number' ? u.selEnd : u.cursor);
      if (selB > selA) {
        for (const r of rangeRects(selA, selB)) {
          const sel = document.createElement('div');
          sel.className = 'peer-sel';
          sel.style.left = r.x + 'px';
          sel.style.top = r.y + 'px';
          sel.style.width = r.w + 'px';
          sel.style.height = r.h + 'px';
          sel.style.background = fade(u.color || '#5a9cf8', 0.3);
          caretsEl.appendChild(sel);
        }
      }
      const { x, y, lh } = caretXY(u.cursor);
      const caret = document.createElement('div');
      caret.className = 'peer-caret';
      caret.style.left = x + 'px';
      caret.style.top = y + 'px';
      caret.style.height = lh + 'px';
      caret.style.background = u.color || '#5a9cf8';
      const flag = document.createElement('span');
      flag.className = 'peer-flag' + (y < lh + 2 ? ' beside' : '');   // first line: flag beside, not above
      flag.style.background = u.color || '#5a9cf8';
      flag.textContent = u.name || '?';
      caret.appendChild(flag);
      caretsEl.appendChild(caret);
    }
    if (onPresence) onPresence();   // B1: the minimap's peer rects follow awareness
    renderCursors();                // E1: peer canvas cursors follow awareness too
  }
  sqlEl.addEventListener('scroll', renderPeers);
  window.addEventListener('resize', renderPeers);
  // a backgrounded tab gets no animation frames: redraw the presence layer
  // (carets + selection rects + peer cursors) the moment it becomes visible
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { renderPeers(); renderCursors(); } });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(renderPeers).catch(() => {});

  // ---- my caret position → awareness (throttled; cursor -1 = "not in the editor") ----
  const selfState = () => ({
    name: me.name, color: me.color,
    cursor: sqlEl.selectionStart, selEnd: sqlEl.selectionEnd,
    cam: getCam ? getCam() : null,          // B1: my viewport, for the peers' minimaps
    ptr: myPtr,                            // E1: my canvas pointer in world coords (null off-canvas)
  });
  let cursorTimer = null;
  const sendCursor = () => {
    if (cursorTimer || !provider) return;
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      if (provider) provider.awareness.setLocalStateField('user', selfState());
    }, 120);
  };
  for (const ev of ['input', 'keyup', 'click', 'mouseup']) sqlEl.addEventListener(ev, sendCursor);
  document.addEventListener('selectionchange', () => { if (document.activeElement === sqlEl) sendCursor(); });

  // ---- B1: my camera → awareness. Throttled like the caret, and only when it
  // actually changed, so an idle viewer doesn't announce every 120 ms. ----
  let camTimer = null, lastCam = '';
  const broadcastCam = () => {
    if (!provider || !getCam) return;
    const snap = JSON.stringify(getCam());
    if (snap === lastCam) return;                   // unchanged — nothing to say
    if (camTimer) return;                          // one announcement per 120 ms
    camTimer = setTimeout(() => {
      camTimer = null;
      if (!provider) return;
      provider.awareness.setLocalStateField('user', selfState());
      lastCam = JSON.stringify(getCam());
    }, 120);
  };

  // ---- E1: my canvas pointer → awareness in WORLD coords ----
  // The diagram converts screen → world at event time (so the spot survives
  // every viewer's own camera); throttled + change-detected like broadcastCam,
  // so an idle peer stays quiet and leaving the canvas announces once.
  let myPtr = null, ptrTimer = null, lastPtr = '';
  const broadcastPtr = (w) => {
    if (!provider) return;
    myPtr = w ? { x: Math.round(w.x), y: Math.round(w.y) } : null;
    const snap = myPtr ? myPtr.x + ',' + myPtr.y : '';
    if (snap === lastPtr) return;            // same spot (or still off-canvas) — nothing to say
    lastPtr = snap;
    if (ptrTimer) return;                    // coalesce: one announcement per 100 ms
    ptrTimer = setTimeout(() => {
      ptrTimer = null;
      if (provider) provider.awareness.setLocalStateField('user', selfState());
    }, 100);
  };

  // ---- E1: peer cursors — a DOM layer over the canvas pane ----
  // Each peer's world-coord pointer rides MY camera into screen space every
  // frame (placeCursors), so it stays glued to the same diagram spot when I
  // pan/zoom; motion lerps toward the latest awareness position (~120 ms)
  // for Canva-style smoothness. First appearance snaps.
  const canvasPane = document.querySelector('.canvas-pane');
  const cursorsEl = document.createElement('div');
  cursorsEl.className = 'peer-cursors';
  cursorsEl.setAttribute('aria-hidden', 'true');
  if (canvasPane) canvasPane.appendChild(cursorsEl);
  const drawnPtr = new Map();   // cid → { el, flag, x, y, tx, ty, ptrAt, sx, sy }
  let cursorAnim = null;

  function placeCursors() {
    const cam = getCam ? getCam() : null;
    if (!cam) return;
    for (const d of drawnPtr.values()) {
      // world → my screen: their coords ride my camera, not a shared one
      d.sx = d.x * cam.scale + cam.x;
      d.sy = d.y * cam.scale + cam.y;
      d.el.style.transform = 'translate(' + d.sx.toFixed(1) + 'px,' + d.sy.toFixed(1) + 'px)';
    }
  }
  function animateCursors() {
    cursorAnim = null;
    let moving = false;
    for (const d of drawnPtr.values()) {
      if (Math.abs(d.tx - d.x) > 0.4 || Math.abs(d.ty - d.y) > 0.4) {
        d.x += (d.tx - d.x) * 0.3;           // ~120 ms to converge at 60 fps
        d.y += (d.ty - d.y) * 0.3;
        moving = true;
      } else { d.x = d.tx; d.y = d.ty; }
    }
    placeCursors();
    if (moving) cursorAnim = requestAnimationFrame(animateCursors);
  }
  function kickCursors() {
    if (!cursorAnim) cursorAnim = requestAnimationFrame(animateCursors);
  }

  // E2: the name flag fades ~3 s after the peer's last ptr update (the glyph
  // stays — they are still here) and reappears on their motion (ptrAt resets)
  // or when I hover near/over their cursor (.peek, see the mousemove below).
  let cursorIdleTimer = null;
  function ensureIdleTimer() {
    if (cursorIdleTimer) return;
    cursorIdleTimer = setInterval(() => {
      const now = Date.now();
      for (const d of drawnPtr.values())
        d.flag.classList.toggle('idle', now - d.ptrAt > 3000 && !d.flag.classList.contains('peek'));
      if (!drawnPtr.size) { clearInterval(cursorIdleTimer); cursorIdleTimer = null; }
    }, 700);
  }

  function renderCursors() {
    if (!provider || !ydoc || !cursorsEl) return;
    const now = Date.now();
    const seen = new Set();
    provider.awareness.getStates().forEach((s, cid) => {
      const u = s && s.user;
      if (!u || cid === ydoc.clientID || !u.ptr) return;
      seen.add(cid);
      let d = drawnPtr.get(cid);
      if (!d) {
        const el = document.createElement('div');
        el.className = 'peer-cursor';
        const NS = 'http://www.w3.org/2000/svg';
        const glyph = document.createElementNS(NS, 'svg');
        glyph.setAttribute('viewBox', '0 0 24 24');
        glyph.setAttribute('width', '19');
        glyph.setAttribute('height', '19');
        glyph.classList.add('cglyph');
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', 'M5 2.5 L19.5 11.4 L12.6 12.9 L9.4 19.8 Z');
        path.setAttribute('fill', u.color || '#5a9cf8');
        path.setAttribute('stroke', '#fff');
        path.setAttribute('stroke-width', '1.4');
        path.setAttribute('stroke-linejoin', 'round');
        glyph.appendChild(path);
        const flag = document.createElement('span');
        flag.className = 'cflag';
        flag.style.background = u.color || '#5a9cf8';
        flag.textContent = u.name || '?';
        el.append(glyph, flag);
        cursorsEl.appendChild(el);
        // first appearance: snap — no lerp in from nowhere
        d = { el, flag, x: u.ptr.x, y: u.ptr.y, tx: u.ptr.x, ty: u.ptr.y, ptrAt: now, sx: 0, sy: 0 };
        drawnPtr.set(cid, d);
      }
      if (d.tx !== u.ptr.x || d.ty !== u.ptr.y) {
        d.tx = u.ptr.x; d.ty = u.ptr.y;
        d.ptrAt = now;                       // E2: motion resets the idle fade
        d.flag.classList.remove('idle');
      }
    });
    for (const [cid, d] of drawnPtr)
      if (!seen.has(cid)) { d.el.remove(); drawnPtr.delete(cid); }   // left / cleared ptr
    if (drawnPtr.size) ensureIdleTimer();
    kickCursors();
  }

  // E2: hovering near/over a peer's cursor shows their name again even while
  // they are idle; moving away hands the fade back to the idle timer
  if (canvasPane) canvasPane.addEventListener('mousemove', (e) => {
    if (!drawnPtr.size) return;
    const r = canvasPane.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    for (const d of drawnPtr.values()) {
      const near = Math.hypot(d.sx - mx, d.sy - my) < 56;
      if (near === d.flag.classList.contains('peek')) continue;
      d.flag.classList.toggle('peek', near);
      d.flag.classList.toggle('idle', !near && Date.now() - d.ptrAt > 3000);
    }
  });

  // the peers that broadcast a camera (minimap rects + avatar jumps)
  const peerCams = () => {
    if (!provider || !ydoc) return [];
    const out = [];
    provider.awareness.getStates().forEach((s, cid) => {
      if (s && s.user && s.user.cam && cid !== ydoc.clientID) out.push(s.user);
    });
    return out;
  };

  // The phase-1 name prompt can complete after we connected (first visit):
  // pick the name up the moment it is set and re-announce ourselves.
  window.addEventListener('dbdiga-user-name', (e) => {
    me.name = e.detail || me.name;
    if (provider) provider.awareness.setLocalStateField('user', selfState());
    renderPeers();
  });

  // ---- connect to one diagram's shared doc ----
  function connect(id) {
    if (!id || id === docId) return;
    if (provider) { provider.destroy(); ydoc.destroy(); }
    docId = id;
    bound = false;
    bootMeta = true;   // P5.3: every bind (boot, retarget) re-arms the boot suppression
    ydoc = new Y.Doc();
    collab.bind(ydoc);          // Pass C: the canvas-state roots ride this doc
    ytext = ydoc.getText('sql');
    ytext.observe((change) => {
      if (change.transaction.origin === 'local') return;   // our own echo
      if (docToTextarea() && onRemoteEdit) onRemoteEdit(); // re-parse like typing does
    });
    // P5.3: dialect/format changes ride a shared meta map — a peer's choice
    // reaches open tabs within a second. Own writes carry origin 'meta' and
    // skip the echo; remote ones apply through onMeta.
    const metaMap = ydoc.getMap('meta');
    metaMap.observe((ev) => {
      if (bootMeta) return;                                // the join's sync carries the doc's meta in — captured, not applied (local pref wins on boot)
      if (ev.transaction.origin === 'meta') return;        // our own echo
      if (onMeta) onMeta({ dialect: metaMap.get('dialect') || null, format: metaMap.get('format') || null });
    });
    provider = new WebsocketProvider(apiBase(), 'sync/' + encodeURIComponent(id), ydoc);
    provider.awareness.setLocalStateField('user', { ...selfState(), cursor: -1, selEnd: -1 });   // B1: announce with my camera too
    provider.awareness.on('change', renderPeers);
    // Pass G: connection transitions — 'connecting' is not one (a boot against a
    // live server starts there, and locking then would flash the banner). The
    // app freezes editing on 'disconnected' and unlocks + flushes on 'connected'.
    if (onStatus) {
      provider.on('status', (ev) => {
        if (ev && ev.status === 'disconnected') onStatus(false);
        else if (ev && ev.status === 'connected') onStatus(true);
      });
    }
    provider.on('synced', (synced) => {
      if (synced && onStatus) onStatus(true);   // a full sync is also "online"
      if (!synced || bound) return;
      bound = true;
      bootMeta = false;   // P5.3: the join's sync has landed — later meta changes are live ones
      if (ytext.toString() === '') {
        // The server had nothing for this diagram: seed the shared text from
        // what this browser has (phase-1 hydration / local edits). The server
        // accepts it as the first update, so nothing is duplicated.
        applyLocalEdit(sqlEl.value);
      } else if (docToTextarea() && onRemoteEdit) {
        onRemoteEdit();   // the server's copy differed from the hydrated one — take it
      }
      // Pass C / Gap 1: the shared canvas state applies over the hydrated local
      // state (the doc is authoritative), then seeds only the keys the doc
      // lacks. This runs on the first sync — i.e. once the socket is open — so
      // the seed lands while connected instead of dropping on a closed one.
      // The post-rebuild hook in main.js folds the same two calls, but only
      // once isSynced(); and the server pulls any state still missing on every
      // connect (step1 → this client answers step2). Both folds are idempotent.
      collab.applyAll();
      collab.seed();
      // P5.3: a dialect/format change made before the socket opened parked in
      // pendingMeta — the write would have dropped on the closed socket
      flushMeta();
      // Gap 1: the tray must exist for a solo user too — render it after the
      // first sync as well (connect() renders, but a retarget's peer states
      // arrive with the sync, and a solo user sees no awareness change after).
      renderPeers();
    });
    renderPeers();
  }
  connect(getDocId());

  return {
    retarget: connect,
    broadcastCam,
    broadcastPtr,                  // E1: my canvas pointer (world coords) → awareness
    redrawCursors: kickCursors,    // E1: re-place peer cursors after MY camera moved
    peerCams,
    // Pass F3: true once this diagram's shared doc finished its first sync —
    // the write-behind uses it to tell "empty because not synced yet" from
    // "empty because that IS the content".
    isSynced: () => !!(provider && provider.synced),
    // Pass C: shared canvas state — local mutations push (sync), remote ones
    // apply (applyAll, via the collab observers), first bind fills gaps
    // (seed), mid-drag pushes the gliding position (syncCanvasLive)
    syncCanvas: () => collab.sync(),
    applyCanvas: () => collab.applyAll(),
    seedCanvas: () => collab.seed(),
    syncCanvasLive: () => collab.syncLive(),
    // P5.2: a programmatic value change (version restore, undo/redo) must ride
    // the same diff-and-transact path the 'input' listener uses — otherwise
    // the textarea shows one thing while the shared doc keeps the old text,
    // peers never see the change, and the doc reverts it on reload.
    applyText: () => { if (bound) applyLocalEdit(sqlEl.value); },
    // P5.3: a dialect/format change rides the shared doc so open tabs follow
    // it live; the menu handlers call this, peers apply it via onMeta
    setMeta: (m) => {
      pendingMeta = { dialect: m.dialect ?? null, format: m.format ?? null };
      if (bound) flushMeta();
    },
    _debug: () => ({
      docId, bound,
      connected: !!(provider && provider.wsconnected),
      synced: !!(provider && provider.synced),
      own: provider ? provider.awareness.clientID : null,   // my own awareness cid (self-skip check)
      peers: provider ? [...provider.awareness.getStates().keys()] : [],
      myPtr,                                        // E1: my last announced pointer (null off-canvas)
      states: provider ? [...provider.awareness.getStates().entries()].map(([cid, s]) => ({
        cid, name: s && s.user ? s.user.name : null, ptr: s && s.user ? s.user.ptr : null,
      })) : [],
    }),
  };
}
