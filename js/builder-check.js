// Builder checks: find real errors in a generated project (static checks + running it in a hidden preview).
const isLocalRef = (u) => u && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|mailto:|tel:|javascript:|\{|\$)/i.test(u.trim());
function resolve(fromFile, ref) {
  const clean = ref.split(/[?#]/)[0];
  const parts = (clean.startsWith('/') ? [] : fromFile.split('/').slice(0, -1));
  for (const p of clean.split('/')) { if (!p || p === '.') continue; if (p === '..') parts.pop(); else parts.push(p); }
  return parts.join('/');
}
const exists = (files, p) => files[p] != null || files[p + '/index.html'] != null || files[p.replace(/\/$/, '') + '/index.html'] != null;

/** Static checks: missing files referenced by HTML/CSS/JS/manifest, broken JSON, syntax errors in classic scripts. */
export function staticCheck(files, webDir = '.') {
  const errs = [];
  const add = (file, message) => errs.push({ phase: 'static', file, message });
  const inWeb = (p) => webDir === '.' || p.startsWith(webDir + '/');
  for (const [path, src] of Object.entries(files)) {
    if (typeof src !== 'string' || !inWeb(path) || path.startsWith('.github/') || /node_modules/.test(path)) continue;
    if (/\.html?$/.test(path)) {
      for (const m of src.matchAll(/<(script|link|img|source|audio|video|iframe)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
        const ref = m[2];
        if (m[1].toLowerCase() === 'link' && /rel=["']?(preconnect|dns-prefetch|canonical|alternate)/i.test(m[0])) continue;
        if (isLocalRef(ref) && !exists(files, resolve(path, ref))) add(path, `Missing file "${ref}" referenced by <${m[1]}> in ${path}`);
      }
      for (const m of src.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type=["'](?:module|application\/ld\+json|text\/template|importmap)["'])[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (!m[1].trim()) continue;
        try { new Function(m[1]); } catch (e) { add(path, `Syntax error in inline script in ${path}: ${e.message}`); }
      }
    } else if (/\.m?js$/.test(path)) {
      const isModule = /^\s*(import|export)\b/m.test(src);
      for (const m of src.matchAll(/(?:import\s+(?:[\w*{}\s,]+\s+from\s+)?|export\s+[\w*{}\s,]+\s+from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
        const ref = m[1];
        if (!ref.startsWith('.') && !ref.startsWith('/')) continue;
        if (!exists(files, resolve(path, ref))) add(path, `Missing module "${ref}" imported by ${path}`);
      }
      if (!isModule) { try { new Function(src); } catch (e) { add(path, `Syntax error in ${path}: ${e.message}`); } }
    } else if (/\.(json|webmanifest)$/.test(path)) {
      let j; try { j = JSON.parse(src); } catch (e) { add(path, `Invalid JSON in ${path}: ${e.message}`); continue; }
      if (/manifest/.test(path) && Array.isArray(j.icons)) for (const ic of j.icons) if (ic.src && isLocalRef(ic.src) && !exists(files, resolve(path, ic.src))) add(path, `Manifest icon "${ic.src}" is missing`);
    } else if (/\.css$/.test(path)) {
      for (const m of src.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) if (isLocalRef(m[1]) && !exists(files, resolve(path, m[1]))) add(path, `Missing file "${m[1]}" used in ${path}`);
      const open = (src.match(/{/g) || []).length, close = (src.match(/}/g) || []).length;
      if (open !== close) add(path, `Unbalanced braces in ${path} (${open} "{" vs ${close} "}")`);
    }
  }
  return errs;
}

/** Runs the project in a hidden same-origin iframe served by the service worker and collects runtime errors. */
export function runtimeCheck(projectId, entry, { timeout = 7000 } = {}) {
  return new Promise((resolve) => {
    if (!navigator.serviceWorker?.controller) return resolve({ skipped: 'Preview needs the app\'s offline service worker; reload Dado once and try again.', errors: [] });
    const errs = []; let loaded = null; let done = false;
    const src = previewUrl(projectId, entry) + '?check=' + Date.now();
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:390px;height:800px;border:0;visibility:hidden';
    const seen = new Set();
    const onMsg = (e) => {
      if (e.source !== frame.contentWindow || !e.data?.__dadoPreview) return;
      const d = e.data;
      if (d.type === 'loaded') { try { loaded = JSON.parse(d.message); } catch { loaded = {}; } setTimeout(finish, 1500); return; }
      const message = String(d.message).replace(/(?:https?:\/\/[^\s)]*?)?\/?[^\s)]*__preview\/[^/]+\//g, '');
      const file = String(d.file || '').replace(/^.*\/__preview\/[^/]+\//, '');
      const key = d.type + message.split('\n')[0];
      if (!seen.has(key)) { seen.add(key); errs.push({ phase: 'runtime', kind: d.type, file, message: message.slice(0, 600) }); }
    };
    function finish() {
      if (done) return; done = true;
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
