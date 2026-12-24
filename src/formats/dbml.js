// DBML (dbdiagram.io) importer — view-only. Produces the normalized model.
import { makeTable, addColumn, finalize, balanced } from './util.js';

const unq = (s) => {
  s = (s || '').trim();
  if ((s[0] === '"' && s.endsWith('"')) || (s[0] === '`' && s.endsWith('`')) || (s[0] === "'" && s.endsWith("'")))
    return s.slice(1, -1);
  return s;
};
// strip an optional schema qualifier:  public.users -> users
const bare = (s) => {
  s = unq(s);
  const dot = s.lastIndexOf('.');
  return dot >= 0 ? unq(s.slice(dot + 1)) : s;
};
// "a"."b"  ->  ['a','b'] ; a.b -> ['a','b']
function splitRef(ref) {
  const parts = [];
  let cur = '', q = null;
  for (let i = 0; i < ref.length; i++) {
    const c = ref[i];
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === '`') { q = c; continue; }
    if (c === '.') { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur) parts.push(cur);
  return parts.map((p) => p.trim());
}

// Blank out nested { ... } blocks (indexes, checks, Note, records) while keeping
// line breaks, so their contents are never read as column definitions.
function stripBlocks(s) {
  let out = s, i = 0;
  while (i < out.length) {
    const c = out[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      i++;
      while (i < out.length && out[i] !== q) i += out[i - 1] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c !== '{') { i++; continue; }
    const b = balanced(out, i, '{', '}');
    if (!b) break;
    const lineStart = out.lastIndexOf('\n', i) + 1;
    out = out.slice(0, lineStart) + out.slice(lineStart, b[1] + 1).replace(/[^\n]/g, ' ') + out.slice(b[1] + 1);
    i = b[1] + 1;
  }
  return out;
}

export function parseDBML(text) {
  // drop comments
  let t = (text || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
  const tables = [];
  const rels = [];

  // --- Table blocks ---
  const tableRe = /\bTable\b\s+([^\s{]+(?:\s+as\s+\S+)?)\s*\{/gi;
  let m;
  while ((m = tableRe.exec(t))) {
    const headRaw = m[1].replace(/\s+as\s+\S+$/i, '');
    const name = bare(headRaw);
    const b = balanced(t, m.index, '{', '}');
    if (!b) continue;
    const body = stripBlocks(t.slice(b[0], b[1]));
    const table = makeTable(name);

    for (let line of body.split('\n')) {
      line = line.trim();
      if (!line) continue;
      // skip single-line notes / stray block keywords
      if (/^(Note|indexes|note|checks|check|records)\b/i.test(line)) continue;
      if (line === '}' || line.startsWith('}')) continue;
      // settings bracket
      let settings = '';
      const br = line.indexOf('[');
      if (br >= 0 && line.endsWith(']')) { settings = line.slice(br + 1, -1); line = line.slice(0, br).trim(); }
      const parts = line.split(/\s+/);
      if (parts.length < 1) continue;
      const colName = unq(parts[0]);
      if (!colName) continue;
      const type = parts.slice(1).join(' ');
      const lc = settings.toLowerCase();
      const col = {
        name: colName,
        type,
        pk: /\bpk\b|\bprimary key\b/.test(lc),
        nn: /\bnot null\b/.test(lc),
        unique: /\bunique\b/.test(lc),
      };
      addColumn(table, col);
      // inline ref: [ref: > other.col]
      const rm = /ref:\s*([<>-])\s*([^,\]]+)/i.exec(settings);
      if (rm) {
        const dir = rm[1];
        const tgt = splitRef(rm[2].trim());
        if (tgt.length >= 2) {
          const tt = bare(tgt[0]), tc = unq(tgt[tgt.length - 1]);
          if (dir === '<') rels.push({ fromTable: tt, fromCols: [tc], toTable: name, toCols: [colName] });
          else rels.push({ fromTable: name, fromCols: [colName], toTable: tt, toCols: [tc] });
        }
      }
    }
    tables.push(table);
  }

  // --- standalone Ref: a.b > c.d  (optionally "Ref name:") ---
  const refRe = /\bRef\b\s*(?:\w+\s*)?:\s*([^\s]+(?:\.[^\s]+)*)\s*([<>-])\s*([^\s\n;]+)/gi;
  while ((m = refRe.exec(t))) {
    const a = splitRef(m[1]); const dir = m[2]; const b2 = splitRef(m[3]);
    if (a.length < 2 || b2.length < 2) continue;
    const aT = bare(a[0]), aC = unq(a[a.length - 1]);
    const bT = bare(b2[0]), bC = unq(b2[b2.length - 1]);
    if (dir === '<') rels.push({ fromTable: bT, fromCols: [bC], toTable: aT, toCols: [aC] });
    else rels.push({ fromTable: aT, fromCols: [aC], toTable: bT, toCols: [bC] });
  }

  return finalize(tables, rels);
}
