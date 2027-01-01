// Builder checks: find real errors in a generated project (deep static checks + interactive runtime preview testing).
import { analyzeJsModule, stripCodeNoise } from './project-context.js';

const isLocalRef = (u) => u && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|mailto:|tel:|javascript:|\{|\$)/i.test(u.trim());
function resolve(fromFile, ref) {
  const clean = ref.split(/[?#]/)[0];
  const parts = (clean.startsWith('/') ? [] : fromFile.split('/').slice(0, -1));
  for (const p of clean.split('/')) { if (!p || p === '.') continue; if (p === '..') parts.pop(); else parts.push(p); }
  return parts.join('/');
}
const exists = (files, p) => files[p] != null || files[p + '/index.html'] != null || files[p.replace(/\/$/, '') + '/index.html'] != null;

function checkBalancedJs(src) {
  const clean = stripCodeNoise(src);
  const stack = [];
  const match = { ')': '(', ']': '[', '}': '{' };
  let line = 1;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '\n') { line++; continue; }
    if (ch === '(' || ch === '[' || ch === '{') stack.push({ ch, line });
    else if (match[ch]) {
      const top = stack.pop();
      if (!top || top.ch !== match[ch]) return `Unmatched "${ch}" near line ${line}`;
    }
  }
  if (stack.length) {
    const last = stack[stack.length - 1];
    return `Unclosed "${last.ch}" opened at line ${last.line} (file may be truncated)`;
  }
  return null;
}

function collectModuleExports(files, path, cache = new Map(), visiting = new Set()) {
  if (cache.has(path)) return cache.get(path);
  if (visiting.has(path)) return { names: new Set(), hasWildcardExternal: true };
  visiting.add(path);
  const src = files[path];
  if (typeof src !== 'string') return { names: new Set(), hasWildcardExternal: false };
  const info = analyzeJsModule(src);
  const names = new Set(info.exports);
  let hasWildcardExternal = false;
  for (const re of info.reExports) {
    if (!re.from.startsWith('.') && !re.from.startsWith('/')) { hasWildcardExternal = true; continue; }
    const target = resolve(path, re.from);
    if (files[target] == null) continue;
    const sub = collectModuleExports(files, target, cache, visiting);
    if (sub.hasWildcardExternal) hasWildcardExternal = true;
    if (re.names === '*') {
      for (const n of sub.names) if (n !== 'default') names.add(n);
    } else {
      for (const [orig, alias] of re.names) if (sub.names.has(orig) || sub.hasWildcardExternal) names.add(alias);
    }
  }
  visiting.delete(path);
  const res = { names, hasWildcardExternal };
  cache.set(path, res);
  return res;
}

const STUB_PATTERNS = [
  { re: /^\s*\/\/\s*\.\.\.\s*(?:rest of|existing|remaining|other)\b/im, msg: 'Elided placeholder comment ("// ... rest of ...") left in code instead of full implementation' },
  { re: /\/\*\s*\.\.\.\s*(?:rest of|existing|remaining)\b[\s\S]*?\*\//im, msg: 'Elided placeholder block ("/* ... rest of ... */") left in code' },
  { re: /\bthrow\s+new\s+Error\(\s*["'`]Not implemented/i, msg: 'Unimplemented stub ("throw new Error(\'Not implemented\')") left in code' },
  { re: /\balert\(\s*["'`](?:Coming soon|TODO|Not implemented)/i, msg: 'Placeholder alert ("Coming soon" / "Not implemented") instead of working feature' },
];

/**
 * Static checks: missing files referenced by HTML/CSS/JS/manifest, broken JSON, JS/module syntax & balanced delimiters,
 * cross-module named/default export verification, DOM #id wiring checks, and anti-stub/truncation checks.
 */
export function staticCheck(files, webDir = '.', { checkStubs = true } = {}) {
  const errs = [];
  const add = (file, message) => errs.push({ phase: 'static', file, message });
  const inWeb = (p) => webDir === '.' || p.startsWith(webDir + '/');
  const exportCache = new Map();

  // Collect all defined DOM element IDs (and detect dynamic ID templates) across HTML & JS
  const definedIds = new Set();
  let hasDynamicDomIds = false;
  for (const [path, src] of Object.entries(files)) {
    if (typeof src !== 'string' || !inWeb(path) || path.startsWith('.github/') || /node_modules/.test(path)) continue;
    if (!/\.(html?|m?js)$/i.test(path)) continue;
    for (const m of src.matchAll(/\bid\s*=\s*["'`]([^"'`]+)["'`]/g)) {
      if (m[1].includes('${')) hasDynamicDomIds = true;
      else definedIds.add(m[1].trim());
    }
    for (const m of src.matchAll(/\.id\s*=\s*(?:["'`]([A-Za-z][\w-]*)["'`]|([A-Za-z_$]))/g)) {
      if (m[1]) definedIds.add(m[1]); else if (m[2]) hasDynamicDomIds = true;
    }
    for (const m of src.matchAll(/setAttribute\(\s*["']id["']\s*,\s*(?:["'`]([A-Za-z][\w-]*)["'`]|([A-Za-z_$]))/g)) {
      if (m[1]) definedIds.add(m[1]); else if (m[2]) hasDynamicDomIds = true;
    }
    for (const m of src.matchAll(/\bh\(\s*["'`][a-z0-9.-]*#([A-Za-z][\w-]*)/gi)) definedIds.add(m[1]);
  }

  const checkModuleImports = (path, src) => {
    const info = analyzeJsModule(src);
    for (const imp of info.imports) {
      const ref = imp.from;
      if (!ref.startsWith('.') && !ref.startsWith('/')) continue;
      const target = resolve(path, ref);
      if (!exists(files, target)) {
        add(path, `Missing module "${ref}" imported by ${path}`);
        continue;
      }
      if (files[target] != null && /\.m?js$/i.test(target) && imp.names.length) {
        const exp = collectModuleExports(files, target, exportCache);
        if (exp.hasWildcardExternal) continue;
        for (const spec of imp.names) {
          if (spec.imported === '*') continue;
          if (!exp.names.has(spec.imported)) {
            const avail = [...exp.names].join(', ') || 'none';
            add(path, `Import mismatch in ${path}: "${spec.imported}" is not exported by "${ref}" (available exports: ${avail})`);
          }
        }
      }
    }
  };

  for (const [path, src] of Object.entries(files)) {
    if (typeof src !== 'string' || !inWeb(path) || path.startsWith('.github/') || /node_modules/.test(path)) continue;
    if (/^\s*```[\w+-]*\r?\n/.test(src) && !/\.md$/i.test(path)) {
      add(path, `Markdown code fence (\`\`\`) accidentally left inside ${path}`);
    }
    if (/\.html?$/.test(path)) {
      for (const m of src.matchAll(/<(script|link|img|source|audio|video|iframe)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
        const ref = m[2];
        if (m[1].toLowerCase() === 'link' && /rel=["']?(preconnect|dns-prefetch|canonical|alternate)/i.test(m[0])) continue;
        if (isLocalRef(ref) && !exists(files, resolve(path, ref))) add(path, `Missing file "${ref}" referenced by <${m[1]}> in ${path}`);
      }
      for (const m of src.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        const attrs = m[1] || '', code = m[2] || '';
        if (/\bsrc\s*=/.test(attrs) || !code.trim()) continue;
        if (/type\s*=\s*["'](?:application\/(?:ld\+)?json|text\/template|importmap)["']/i.test(attrs)) {
          if (/json|importmap/i.test(attrs)) {
            try { JSON.parse(code); } catch (e) { add(path, `Invalid JSON in inline script in ${path}: ${e.message}`); }
          }
          continue;
        }
        const isMod = /type\s*=\s*["']module["']/i.test(attrs);
        if (isMod) {
          const bal = checkBalancedJs(code);
          if (bal) add(path, `Syntax/delimiter error in inline module script in ${path}: ${bal}`);
          checkModuleImports(path, code);
        } else {
          try { new Function(code); } catch (e) { add(path, `Syntax error in inline script in ${path}: ${e.message}`); }
        }
      }
    } else if (/\.m?js$/.test(path)) {
      const isModule = /\.mjs$/i.test(path) || /^\s*(import|export)\b/m.test(stripCodeNoise(src));
      checkModuleImports(path, src);
      if (!isModule) {
        try { new Function(src); } catch (e) { add(path, `Syntax error in ${path}: ${e.message}`); }
      } else {
        const bal = checkBalancedJs(src);
        if (bal) add(path, `Syntax/delimiter error in ${path}: ${bal}`);
      }
      if (checkStubs) {
        for (const pat of STUB_PATTERNS) if (pat.re.test(src)) add(path, `${pat.msg} in ${path}`);
      }
      if (!hasDynamicDomIds && definedIds.size > 0 && path !== 'sw.js' && !path.endsWith('/sw.js')) {
        for (const m of src.matchAll(/document\.getElementById\(\s*["']([A-Za-z][\w-]*)["']\s*\)/g)) {
          if (!definedIds.has(m[1])) add(path, `DOM element "#${m[1]}" queried via getElementById in ${path} does not exist in HTML or JS templates`);
        }
      }
    } else if (/\.(json|webmanifest)$/.test(path)) {
      let j; try { j = JSON.parse(src); } catch (e) { add(path, `Invalid JSON in ${path}: ${e.message}`); continue; }
      if (/manifest/.test(path) && Array.isArray(j.icons)) for (const ic of j.icons) if (ic.src && isLocalRef(ic.src) && !exists(files, resolve(path, ic.src))) add(path, `Manifest icon "${ic.src}" is missing`);
    } else if (/\.css$/.test(path)) {
      for (const m of src.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) if (isLocalRef(m[1]) && !exists(files, resolve(path, m[1]))) add(path, `Missing file "${m[1]}" used in ${path}`);
      const cleanCss = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""');
      const open = (cleanCss.match(/{/g) || []).length, close = (cleanCss.match(/}/g) || []).length;
      if (open !== close) add(path, `Unbalanced braces in ${path} (${open} "{" vs ${close} "}")`);
    }
  }
  return errs;
}

/**
 * Runs the project in a hidden same-origin iframe served by the service worker, collects load/runtime errors,
 * exercises interactive UI controls (tabs, buttons, inputs), and optionally verifies DOM probes from the plan.
 */
export function runtimeCheck(projectId, entry, { timeout = 8000, probes = [] } = {}) {
  return new Promise((resolve) => {
    if (!navigator.serviceWorker?.controller) return resolve({ skipped: 'Preview needs the app\'s offline service worker; reload Dado once and try again.', errors: [] });
    const errs = []; let loaded = null; let done = false; let finishTimer = null;
    const src = previewUrl(projectId, entry) + '?check=' + Date.now();
    const frame = document.createElement('iframe');
    frame.name = '__dadoCheck';
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:390px;height:800px;border:0;visibility:hidden';
    const seen = new Set();
    const recordErr = (type, rawMsg, rawFile = '') => {
      const message = String(rawMsg || '').replace(/(?:https?:\/\/[^\s)]*?)?\/?[^\s)]*__preview\/[^/]+\//g, '');
      const file = String(rawFile || '').replace(/^.*\/__preview\/[^/]+\//, '');
      const key = type + message.split('\n')[0];
      if (!seen.has(key)) { seen.add(key); errs.push({ phase: 'runtime', kind: type, file, message: message.slice(0, 600) }); }
    };
    const onMsg = (e) => {
      if (e.source !== frame.contentWindow || !e.data?.__dadoPreview) return;
      const d = e.data;
      if (d.type === 'loaded') {
        try { loaded = JSON.parse(d.message); } catch { loaded = {}; }
        // Trigger interactive UI smoke pass + required DOM probes inside the iframe
        try { frame.contentWindow.postMessage({ __dadoSmoke: 1, probes }, '*'); } catch {}
        clearTimeout(finishTimer);
        finishTimer = setTimeout(finish, 1800);
        return;
      }
      if (d.type === 'smoke_done') {
        clearTimeout(finishTimer);
        finishTimer = setTimeout(finish, 180);
        return;
      }
      recordErr(d.type, d.message, d.file);
    };
    function finish() {
      if (done) return; done = true;
      clearTimeout(finishTimer);
      window.removeEventListener('message', onMsg); frame.remove();
      if (!loaded) errs.push({ phase: 'runtime', kind: 'load', file: entry, message: `The app did not finish loading within ${timeout / 1000}s (${entry})` });
      else if (loaded.elements === 0 && loaded.text === 0 && !errs.length) errs.push({ phase: 'runtime', kind: 'blank', file: entry, message: 'The page renders blank: <body> has no visible elements after load' });
      resolve({ errors: errs, loaded });
    }
    window.addEventListener('message', onMsg);
    setTimeout(finish, timeout);
    frame.src = src;
    document.body.append(frame);
  });
}
export function previewUrl(projectId, entry = 'index.html') {
  const scope = navigator.serviceWorker?.controller ? new URL('./', location.href).href : location.href.split('#')[0].replace(/[^/]*$/, '');
  return `${scope}__preview/${encodeURIComponent(projectId)}/${entry}`;
}
export function entryFor(files, webDir = '.') {
  const pref = webDir === '.' ? 'index.html' : `${webDir}/index.html`;
  if (files[pref] != null) return pref;
  return Object.keys(files).find((p) => /(^|\/)index\.html$/.test(p) && !p.startsWith('.github')) || pref;
}
