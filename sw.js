// Dado service worker: offline app shell; CDN modules cached; every API call network-only.
const VERSION = 'dado-v18';
const SHELL = [
  './', './index.html', './oauth-callback.html', './manifest.webmanifest', './css/app.css',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png', './icons/apple-touch-icon.png', './icons/menu-logo.png',
  './js/app.js', './js/util.js', './js/db.js', './js/vault.js', './js/markdown.js', './js/providers.js', './js/limits.js', './js/catalog.js', './js/builtins.js',
  './js/routing.js', './js/tools.js', './js/mcp.js', './js/oauth.js', './js/skills.js', './js/templates.js',
  './js/github.js', './js/supabase.js', './js/schema.js', './js/zip.js',
  './js/builder-memory.js', './js/builder-check.js', './js/project-context.js', './js/github-access.js', './js/kilo.js',
  './js/views/chat.js', './js/views/builder.js', './js/views/connectors.js', './js/views/skills.js', './js/views/settings.js',
];
// Library CDNs whose immutable, versioned files are safe to cache for offline use.
const CDN_HOSTS = ['esm.sh', 'cdn.jsdelivr.net', 'unpkg.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // POST/PUT etc. (all LLM/API traffic) -> network only
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (sameOrigin && url.pathname.includes('/__preview/')) { e.respondWith(previewResponse(url)); return; }
  if (sameOrigin) {
    // Network-first so every update shows up on the next load; the cache is only the offline fallback.
    if (url.pathname.endsWith('/version.json')) { e.respondWith(fetch(req, { cache: 'no-store' }).catch(() => Response.error())); return; }
    e.respondWith((async () => {
      const cache = await caches.open(VERSION);
      try {
        const res = await fetch(req, { cache: 'no-cache' });
        if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      } catch {
        const cached = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
        if (cached) return cached;
        if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
        return Response.error();
      }
    })());
    return;
  }
  if (CDN_HOSTS.includes(url.hostname)) {
    e.respondWith((async () => {
      const cache = await caches.open(VERSION + '-cdn');
      const cached = await cache.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
      return res;
    })());
    return;
  }
  // Any other cross-origin GET (model lists, MCP SSE streams, REST APIs, GitHub, Supabase): network only.
});

// ---------- Builder preview: serves a project's files straight from IndexedDB ----------
const MIME = { html: 'text/html', htm: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', txt: 'text/plain', md: 'text/plain', wasm: 'application/wasm' };
const CATCHER = `<script>(function(){var P=parent!==window?parent:(opener||null);var isCheck=/[?&]check=/.test(location.search)||window.name==='__dadoCheck';
if(isCheck){window.alert=function(){};window.confirm=function(){return true};window.prompt=function(_,d){return d||'Sample'};window.open=function(){return null};}
function s(t,m,f){try{P&&P.postMessage({__dadoPreview:1,type:t,message:String(m==null?'':m).slice(0,600),file:String(f||'').replace(location.origin,'')},'*')}catch(e){}}
addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&(t.src||t.href)){s('resource','Failed to load '+(t.src||t.href).replace(location.origin,''),t.src||t.href)}else{s('error',(e.error&&e.error.stack)||e.message||'Script error',(e.filename||'')+(e.lineno?':'+e.lineno+':'+e.colno:''))}},true);
addEventListener('unhandledrejection',function(e){var r=e.reason;s('rejection',r&&(r.stack||r.message)||r)});
var ce=console.error;console.error=function(){s('console',[].map.call(arguments,function(a){return a&&a.stack||String(a)}).join(' '));return ce.apply(console,arguments)};
addEventListener('message',function(ev){var d=ev&&ev.data;if(!d||!d.__dadoSmoke)return;(async function(){try{
var probes=Array.isArray(d.probes)?d.probes:[];
for(var i=0;i<probes.length;i++){var pr=probes[i];if(pr&&pr.selector&&!document.querySelector(pr.selector)){s('probe','Missing required UI element '+pr.selector+(pr.label?' ('+pr.label+')':''))}}
var skip=/delete|remove|erase|reset|clear|wipe|logout|sign ?out|export|download|share|print/i;
var inputs=document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=checkbox]):not([type=radio]):not([disabled]),textarea:not([disabled])');
for(var j=0;j<Math.min(inputs.length,3);j++){var inp=inputs[j];if(!inp.value){inp.value=inp.type==='number'?'5':inp.type==='date'?'2027-01-01':inp.type==='email'?'test@example.com':'Sample';inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}))}}
var btns=[].slice.call(document.querySelectorAll('[role=tab],nav button,button:not([disabled])')).filter(function(b){return !skip.test((b.textContent||'')+' '+(b.id||'')+' '+(b.getAttribute('aria-label')||''))});
for(var k=0;k<Math.min(btns.length,6);k++){try{btns[k].click()}catch(err){s('error',(err&&err.stack)||err.message||'Click handler error')}await new Promise(function(r){setTimeout(r,35)})}
}catch(err){s('error',(err&&err.stack)||err.message)}s('smoke_done','ok')})()});
addEventListener('load',function(){setTimeout(function(){var b=document.body,n=0;if(b)for(var i=0;i<b.children.length;i++){var c=b.children[i];if(c.tagName!=='SCRIPT'&&c.tagName!=='NOSCRIPT')n++}s('loaded',JSON.stringify({elements:n,text:b?b.innerText.trim().length:0,title:document.title}))},350)})})();<\/script>`;
function idbGet(id) {
  return new Promise((resolve) => {
    const r = indexedDB.open('dado');
    r.onerror = () => resolve(null);
    r.onsuccess = () => {
      try { const g = r.result.transaction('project_files', 'readonly').objectStore('project_files').get(id); g.onsuccess = () => resolve(g.result || null); g.onerror = () => resolve(null); }
      catch { resolve(null); }
    };
  });
}
async function previewResponse(url) {
  const rest = decodeURIComponent(url.pathname.split('/__preview/')[1] || '');
  const i = rest.indexOf('/');
  const projectId = rest.slice(0, i), path = rest.slice(i + 1).replace(/\/$/, '/index.html') || 'index.html';
  const headers = { 'Cache-Control': 'no-store', 'X-Dado-Preview': '1' };
  let rec = await idbGet(`${projectId}:${path}`);
  if (!rec && !/\.[a-z0-9]+$/i.test(path)) rec = await idbGet(`${projectId}:${path}/index.html`);
  if (!rec || typeof rec.content !== 'string') return new Response(`Not found in project: ${path}`, { status: 404, headers: { ...headers, 'Content-Type': 'text/plain' } });
  const ext = (rec.path || path).split('.').pop().toLowerCase();
  let body = rec.content;
  if (ext === 'html' || ext === 'htm') body = /<head[^>]*>/i.test(body) ? body.replace(/<head[^>]*>/i, (m) => m + CATCHER) : CATCHER + body;
  if (/^data:/.test(body) && MIME[ext] && !/text|json|javascript|svg/.test(MIME[ext])) { const b = await (await fetch(body)).blob(); return new Response(b, { headers: { ...headers, 'Content-Type': MIME[ext] } }); }
  return new Response(body, { headers: { ...headers, 'Content-Type': (MIME[ext] || 'text/plain') + '; charset=utf-8' } });
}
