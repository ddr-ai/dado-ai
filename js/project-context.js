// Project intelligence for Dado Builder:
// 1. Compact symbol & DOM map (exports, imports, functions, HTML IDs, CSS variables, storage keys)
// 2. Dependency-aware context slicer (cuts redundant 60-90k file dumps while keeping cross-file accuracy)
// 3. Full FILE + surgical SEARCH/REPLACE PATCH parser & applier
// 4. Topological DAG wave scheduler for parallel multi-provider task execution
// 5. Automatic PWA sw.js SHELL asset synchronizer

const cleanPath = (p) => String(p || '').replace(/^[`'"]|[`'"]$/g, '').replace(/^\.?\//, '').trim();

/** Replaces string literals and comments with spaces (preserving newlines) for accurate static token/brace scanning. */
export function stripCodeNoise(src) {
  let out = '';
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i], next = src[i + 1];
    if (c === '/' && next === '/') {
      out += '  '; i += 2;
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (c === '/' && next === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      out += q; i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) { out += '  '; i += 2; continue; }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) { out += q; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** Extracts exported symbol names and local relative module imports from a JS/MJS file. */
export function analyzeJsModule(src) {
  const exports = new Set();
  const reExports = []; // { from, names: '*' | [[orig, alias]] }
  const imports = []; // { from, names: [{ imported, local }] }
  const stripped = stripCodeNoise(src);

  // Imports (use original src for module specifiers, matched against stripped positions or clean regex)
  for (const m of src.matchAll(/(?:^|[;\n])\s*import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
    const clause = m[1].trim(), spec = m[2].trim();
    if (clause.includes('\n') && clause.length > 240) continue;
    const names = [];
    let rest = clause;
    const ns = rest.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (ns) { names.push({ imported: '*', local: ns[1] }); rest = rest.replace(ns[0], ''); }
    const named = rest.match(/\{([\s\S]*?)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const p = part.trim(); if (!p) continue;
        const [imp, loc] = p.split(/\s+as\s+/).map((x) => x.trim());
        if (imp) names.push({ imported: imp, local: loc || imp });
      }
      rest = rest.replace(named[0], '');
    }
    const def = rest.replace(/,/g, '').trim();
    if (/^[A-Za-z_$][\w$]*$/.test(def)) names.push({ imported: 'default', local: def });
    imports.push({ from: spec, names });
  }
  for (const m of src.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/g)) {
    imports.push({ from: m[1].trim(), names: [] });
  }
  for (const m of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    imports.push({ from: m[1].trim(), names: [] });
  }

  // Exports
  if (/\bexport\s+default\b/.test(stripped)) exports.add('default');
  for (const m of stripped.matchAll(/\bexport\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) exports.add(m[1]);
  for (const m of stripped.matchAll(/\bexport\s+(?:const|let|var)\s+([^;=\n]+)/g)) {
    const lhs = m[1].trim();
    if (lhs.startsWith('{')) {
      for (const p of lhs.slice(1, lhs.indexOf('}') > 0 ? lhs.indexOf('}') : undefined).split(',')) {
        const name = p.split(':').pop().trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) exports.add(name);
      }
    } else {
      for (const p of lhs.split(',')) {
        const name = p.trim().split(/\s+/)[0];
        if (/^[A-Za-z_$][\w$]*$/.test(name)) exports.add(name);
      }
    }
  }
  for (const m of src.matchAll(/\bexport\s*\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s+["']([^"']+)["']/g)) {
    if (m[1]) exports.add(m[1]);
    else reExports.push({ from: m[2].trim(), names: '*' });
  }
  for (const m of src.matchAll(/\bexport\s*\{([\s\S]*?)\}(?:\s*from\s*["']([^"']+)["'])?/g)) {
    const pairs = [];
    for (const part of m[1].split(',')) {
      const p = part.trim(); if (!p) continue;
      const [orig, alias] = p.split(/\s+as\s+/).map((x) => x.trim());
      if (orig) { exports.add(alias || orig); pairs.push([orig, alias || orig]); }
    }
    if (m[2]) reExports.push({ from: m[2].trim(), names: pairs });
  }

  // Top-level helper function/class names & storage keys for context mapping
  const defs = new Set();
  for (const m of stripped.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) defs.add(m[1]);
  const storageKeys = new Set();
  for (const m of src.matchAll(/localStorage\.(?:getItem|setItem|removeItem)\(\s*["'`]([\w.:-]+)["'`]/g)) storageKeys.add(m[1]);
  for (const m of src.matchAll(/indexedDB\.open\(\s*["'`]([\w.:-]+)["'`]/g)) storageKeys.add('idb:' + m[1]);

  return { exports: [...exports], reExports, imports, defs: [...defs], storageKeys: [...storageKeys] };
}

/** Builds a compact, high-signal architectural symbol map of every file in the project. */
export function buildProjectMap(files, webDir = '.') {
  const paths = Object.keys(files).filter((p) => !p.startsWith('.github/') && p !== 'BUILDING.md').sort();
  if (!paths.length) return '';
  const lines = [`PROJECT MAP (webDir: "${webDir}"):`];
  for (const p of paths) {
    const src = String(files[p] || '');
    const size = `${src.split('\n').length}L`;
    if (/\.html?$/i.test(p)) {
      const ids = [...new Set([...src.matchAll(/\bid\s*=\s*["']([A-Za-z][\w-]*)["']/g)].map((m) => '#' + m[1]))].slice(0, 30);
      const scripts = [...src.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
      lines.push(`- ${p} (${size}) [HTML]${ids.length ? ' ids: ' + ids.join(', ') : ''}${scripts.length ? ' scripts: ' + scripts.join(', ') : ''}`);
    } else if (/\.m?js$/i.test(p)) {
      const a = analyzeJsModule(src);
      const parts = [];
      if (a.exports.length) parts.push(`exports: {${a.exports.slice(0, 20).join(', ')}}`);
      const locImp = a.imports.map((i) => i.from).filter((f) => f.startsWith('.') || f.startsWith('/'));
      if (locImp.length) parts.push(`imports: [${[...new Set(locImp)].join(', ')}]`);
      const extraDefs = a.defs.filter((d) => !a.exports.includes(d)).slice(0, 12);
      if (extraDefs.length) parts.push(`defs: [${extraDefs.join(', ')}]`);
      if (a.storageKeys.length) parts.push(`storage: [${a.storageKeys.join(', ')}]`);
      lines.push(`- ${p} (${size}) [JS] ${parts.join(' · ')}`);
    } else if (/\.css$/i.test(p)) {
      const vars = [...new Set([...src.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map((m) => m[1]))].slice(0, 20);
      lines.push(`- ${p} (${size}) [CSS]${vars.length ? ' vars: ' + vars.join(', ') : ''}`);
    } else if (/\.(json|webmanifest)$/i.test(p)) {
      let keys = [];
      try { keys = Object.keys(JSON.parse(src)).slice(0, 10); } catch {}
      lines.push(`- ${p} (${size}) [JSON]${keys.length ? ' keys: ' + keys.join(', ') : ''}`);
    } else {
      lines.push(`- ${p} (${size})`);
    }
  }
  return lines.join('\n');
}

function resolveRel(fromFile, ref) {
  const clean = ref.split(/[?#]/)[0];
  const parts = clean.startsWith('/') ? [] : fromFile.split('/').slice(0, -1);
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.join('/');
}

/** Smart context builder: always includes the compact Project Map, then packs full contents of relevant files first. */
export function smartFilesContext(files, { focus = [], reads = [], webDir = '.', budget = 58000, includeDesignMd = false } = {}) {
  const map = buildProjectMap(files, webDir);
  const norm = (arr) => (arr || []).map(cleanPath).filter(Boolean);
  const focusSet = new Set(norm(focus));
  const readSet = new Set(norm(reads));

  // Automatically pull in direct local imports/importers of focused files so exports and callers match.
  for (const p of [...focusSet, ...readSet]) {
    const src = files[p];
    if (typeof src === 'string' && /\.m?js$/i.test(p)) {
      for (const imp of analyzeJsModule(src).imports) {
        if (imp.from.startsWith('.') || imp.from.startsWith('/')) {
          const target = resolveRel(p, imp.from);
          if (files[target] != null) readSet.add(target);
        }
      }
    }
  }
  for (const [p, src] of Object.entries(files)) {
    if (typeof src !== 'string' || !/\.m?js$/i.test(p) || focusSet.has(p)) continue;
    for (const imp of analyzeJsModule(src).imports) {
      if ((imp.from.startsWith('.') || imp.from.startsWith('/')) && focusSet.has(resolveRel(p, imp.from))) readSet.add(p);
    }
  }

  const allPaths = Object.keys(files).sort();
  const entryHtml = webDir === '.' ? 'index.html' : `${webDir}/index.html`;
  const priority = [
    ...[...focusSet].filter((p) => files[p] != null),
    ...[...readSet].filter((p) => !focusSet.has(p) && files[p] != null),
    ...(files[entryHtml] != null && !focusSet.has(entryHtml) && !readSet.has(entryHtml) ? [entryHtml] : []),
    ...allPaths.filter((p) => !focusSet.has(p) && !readSet.has(p) && p !== entryHtml
      && /\.(html|m?js|css|json|webmanifest|md)$/i.test(p)
      && !p.startsWith('.github/')
      && p !== 'BUILDING.md'
      && (includeDesignMd || p !== 'DESIGN.md')),
  ];

  let out = map + '\n';
  const omitted = [];
  for (const p of priority) {
    const block = `\n=== FILE: ${p} ===\n${files[p]}\n=== END FILE ===\n`;
    if (out.length + block.length > budget) { omitted.push(p); continue; }
    out += block;
  }
  if (omitted.length) out += `\n(Files shown in PROJECT MAP only to save context: ${omitted.join(', ')})\n`;
  return out;
}

function stripOuterFence(s, path = '') {
  // Never strip inner markdown code blocks from .md files unless the ENTIRE file was wrapped in a single ```markdown fence
  const trimmed = String(s || '');
  if (/\.md$/i.test(path)) {
    const mdWrap = trimmed.match(/^\s*```(?:markdown|md)\n([\s\S]*?)\n```\s*$/i);
    return (mdWrap ? mdWrap[1] : trimmed).replace(/\s+$/, '') + '\n';
  }
  const m = trimmed.match(/^\s*```[\w+-]*\n([\s\S]*?)\n```\s*$/);
  return (m ? m[1] : trimmed).replace(/\s+$/, '') + '\n';
}

/** Parses "=== FILE: path ===\n...\n=== END FILE ===" blocks (plus trailing unclosed block recovery & fenced fallback). */
export function parseFileBlocks(text) {
  const src = String(text || '');
  const files = {};
  const re = /^={3,}\s*FILE:\s*(.+?)\s*={3,}\s*\r?\n([\s\S]*?)\r?\n={3,}\s*END FILE\s*={3,}/gm;
  let m;
  let lastEnd = 0;
  while ((m = re.exec(src))) {
    const p = cleanPath(m[1]);
    files[p] = stripOuterFence(m[2], p);
    lastEnd = re.lastIndex;
  }
  // Recover a trailing FILE block whose closing "=== END FILE ===" was omitted at the very end of the output
  const tail = src.slice(lastEnd);
  const tailOpen = /^={3,}\s*FILE:\s*(.+?)\s*={3,}\s*\r?\n([\s\S]+)$/m.exec(tail);
  if (tailOpen) {
    const p = cleanPath(tailOpen[1]);
    if (p && !files[p]) {
      const body = tailOpen[2].replace(/\r?\n={3,}\s*LESSONS[\s\S]*$/i, '').replace(/\r?\n={3,}\s*PATCH:[\s\S]*$/i, '');
      if (body.trim()) files[p] = stripOuterFence(body, p);
    }
  }
  if (!Object.keys(files).length && !/^={3,}\s*PATCH:/m.test(src)) {
    const re2 = /(?:^|\n)(?:#{1,4}\s*|\*\*)?`?([\w./-]+\.[\w]+)`?(?:\*\*)?:?\s*\n```[\w+-]*\n([\s\S]*?)\n```/g;
    while ((m = re2.exec(src))) files[cleanPath(m[1])] = m[2].replace(/\s+$/, '') + '\n';
  }
  return files;
}

function applyHunks(original, patchBody) {
  let content = String(original ?? '');
  const hunkRe = /<{5,9}\s*SEARCH\s*\r?\n([\s\S]*?)\r?\n={5,9}\s*\r?\n([\s\S]*?)\r?\n>{5,9}\s*REPLACE/g;
  let m, count = 0, failed = 0;
  while ((m = hunkRe.exec(patchBody))) {
    count++;
    const search = m[1], replace = m[2];
    if (search && content.includes(search)) {
      content = content.replace(search, () => replace);
      continue;
    }
    // Line-trimmed fallback so minor indentation drift doesn't break a valid surgical patch
    const sLines = search.split(/\r?\n/).map((l) => l.trim());
    const cLines = content.split(/\r?\n/);
    let hit = -1;
    if (sLines.length && sLines.some(Boolean)) {
      outer: for (let i = 0; i <= cLines.length - sLines.length; i++) {
        for (let j = 0; j < sLines.length; j++) {
          if (cLines[i + j].trim() !== sLines[j]) continue outer;
        }
        hit = i; break;
      }
    }
    if (hit >= 0) {
      cLines.splice(hit, sLines.length, ...replace.split(/\r?\n/));
      content = cLines.join('\n');
    } else {
      failed++;
    }
  }
  return { content: content.replace(/\s+$/, '') + '\n', count, failed };
}

/** Parses and applies both full === FILE: path === blocks and surgical === PATCH: path === blocks against existing files. */
export function applyOutputBlocks(existingFiles, text) {
  const src = String(text || '');
  const out = { ...parseFileBlocks(src) };
  const failedPatches = [];
  const applyOne = (rawPath, body) => {
    const p = cleanPath(rawPath);
    const base = out[p] ?? existingFiles?.[p];
    if (base == null) { failedPatches.push({ path: p, reason: 'target file does not exist' }); return; }
    const res = applyHunks(base, body);
    if (res.count > 0 && res.failed < res.count) out[p] = res.content;
    if (res.failed > 0 || res.count === 0) failedPatches.push({ path: p, reason: res.count === 0 ? 'no SEARCH/REPLACE hunks' : `${res.failed} hunk(s) did not match` });
  };
  const patchRe = /^={3,}\s*PATCH:\s*(.+?)\s*={3,}\s*\r?\n([\s\S]*?)\r?\n={3,}\s*END PATCH\s*={3,}/gm;
  let m, lastEnd = 0;
  while ((m = patchRe.exec(src))) {
    applyOne(m[1], m[2]);
    lastEnd = patchRe.lastIndex;
  }
  // Also support PATCH blocks without an explicit === END PATCH === delimiter
  const rem = src.slice(lastEnd);
  const openRe = /^={3,}\s*PATCH:\s*(.+?)\s*={3,}\s*\r?\n/gm;
  const starts = [];
  while ((m = openRe.exec(rem))) starts.push({ path: m[1], headStart: m.index, bodyStart: openRe.lastIndex });
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].headStart : rem.length;
    const body = rem.slice(starts[i].bodyStart, end).replace(/\r?\n={3,}\s*(?:FILE|LESSONS)\b[\s\S]*$/i, '');
    if (/<<<<<<<\s*SEARCH/.test(body)) applyOne(starts[i].path, body);
  }
  return { files: out, failedPatches };
}

/** Ensures a generated PWA's sw.js SHELL array matches the actual local web assets on disk so offline install never 404s. */
export function syncServiceWorkerShell(files, webDir = '.') {
  const swPath = webDir === '.' ? 'sw.js' : `${webDir}/sw.js`;
  const sw = files[swPath];
  if (typeof sw !== 'string') return null;
  const m = sw.match(/(const\s+SHELL\s*=\s*)\[[\s\S]*?\](\s*;)/);
  if (!m) return null;
  const prefix = webDir === '.' ? '' : `${webDir}/`;
  const assets = ['./'];
  for (const p of Object.keys(files).sort()) {
    if (prefix ? !p.startsWith(prefix) : (p.startsWith('.github/') || p === 'BUILDING.md' || p === 'DESIGN.md' || p === 'README.md' || p === '.nojekyll' || p === 'package.json')) continue;
    const rel = prefix ? p.slice(prefix.length) : p;
    if (!rel || rel === 'sw.js' || rel.startsWith('.') || /\.(md|lock|toml|rs)$/i.test(rel)) continue;
    if (/\.(html?|css|m?js|webmanifest|svg|png|jpe?g|webp|ico|json)$/i.test(rel)) assets.push('./' + rel);
  }
  const replacement = `${m[1]}${JSON.stringify(assets)}${m[2]}`;
  const updated = sw.replace(m[0], replacement);
  return updated !== sw ? { [swPath]: updated } : null;
}

/**
 * Schedules tasks into concurrent execution waves based on dependsOn / reads / file dependencies.
 * Tasks with explicit dependsOn run in true DAG waves across providers; legacy tasks without dependsOn
 * keep safe code order while running independent docs tasks in parallel.
 */
export function scheduleTaskWaves(tasks) {
  if (!Array.isArray(tasks) || tasks.length <= 1) return tasks?.length ? [tasks] : [];
  const hasExplicitDeps = tasks.some((t) => Array.isArray(t.dependsOn));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const writerOf = new Map();
  for (const t of tasks) for (const f of t.files || []) writerOf.set(cleanPath(f), t.id);

  const depsOf = new Map();
  tasks.forEach((t, idx) => {
    const deps = new Set();
    if (Array.isArray(t.dependsOn)) {
      for (const d of t.dependsOn) if (byId.has(d) && d !== t.id) deps.add(d);
    } else if (!hasExplicitDeps) {
      // Legacy plan without dependsOn: preserve sequential safety between code tasks, let docs run with the last code wave
      if (t.type !== 'docs') {
        for (let j = 0; j < idx; j++) if (tasks[j].type !== 'docs') deps.add(tasks[j].id);
      } else if (idx > 0 && tasks[0].type !== 'docs') {
        deps.add(tasks[0].id);
      }
    }
    // Always respect read->write and same-file write ordering
    for (const r of [...(t.reads || []), ...(t.files || [])]) {
      const w = writerOf.get(cleanPath(r));
      if (w && w !== t.id) {
        const wIdx = tasks.findIndex((x) => x.id === w);
        if (wIdx >= 0 && wIdx < idx) deps.add(w);
      }
    }
    depsOf.set(t.id, deps);
  });

  const waves = [];
  const done = new Set();
  let remaining = [...tasks];
  while (remaining.length) {
    const ready = remaining.filter((t) => [...(depsOf.get(t.id) || [])].every((d) => done.has(d)));
    // Break cycles gracefully if a planner emitted circular dependsOn
    const wave = ready.length ? ready : [remaining[0]];
    waves.push(wave);
    for (const t of wave) done.add(t.id);
    remaining = remaining.filter((t) => !done.has(t.id));
  }
  return waves;
}
