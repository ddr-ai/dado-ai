// Built-in connectors: tools that run inside Dado itself. No account, no key, no server to sign in to.
// Each API is called straight from the device first (your own IP, so shared rate limits don't bite) and
// through the CORS proxy only when the site blocks browsers.
import { proxied, h, toast, fmtBytes } from './util.js';

const S = (properties = {}, required = []) => ({ type: 'object', properties, required });
const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });

/** Fetch with automatic proxy fallback when the site sends no CORS headers. */
export async function anyFetch(url, init = {}) {
  try { return await fetch(url, init); }
  catch (e) { if (!(e instanceof TypeError)) throw e; return fetch(proxied(url, true), init); }
}
const viaProxy = (url, init = {}) => fetch(proxied(url, true), init);
async function getJson(url, init, proxyFirst = false) {
  const r = await (proxyFirst ? viaProxy(url, init) : anyFetch(url, init));
  const t = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}: ${t.slice(0, 200)}`);
  try { return JSON.parse(t); } catch { return t; }
}
async function getText(url, init) { const r = await viaProxy(url, init); const t = await r.text(); if (!r.ok) throw new Error(`HTTP ${r.status}: ${t.slice(0, 200)}`); return t; }
const out = (x, max = 18000) => { const s = typeof x === 'string' ? x : JSON.stringify(x, null, 1); return s.length > max ? s.slice(0, max) + '\n…[truncated]' : s; };
const enc = encodeURIComponent;

// ---------- HTML helpers ----------
function parseHtml(html, base) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (base) { const b = doc.createElement('base'); b.href = base; doc.head.prepend(b); }
  return doc;
}
function readable(doc, max = 15000) {
  doc.querySelectorAll('script,style,noscript,svg,iframe,nav,footer,header,form').forEach((n) => n.remove());
  const main = doc.querySelector('main, article, [role=main]') || doc.body;
  const text = (main?.innerText || main?.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  return text.slice(0, max);
}
const abs = (u, base) => { try { return new URL(u, base).href; } catch { return null; } };

// ---------- video extraction + saving ----------
const VIDEO_RE = /https?:\/\/[^\s"'<>\\]+?\.(?:mp4|m4v|webm|mov|mkv|ogv|m3u8)(?:\?[^\s"'<>\\]*)?/gi;
async function iaFiles(identifier) {
  const j = await getJson(`https://archive.org/metadata/${enc(identifier)}`);
  if (!j || !j.files) throw new Error('Not found on the Internet Archive');
  const vids = j.files.filter((f) => /\.(mp4|m4v|ogv|webm|mkv|avi|mpeg|mpg)$/i.test(f.name) && !/\.(thumbs|gif)/i.test(f.name));
  return {
    title: j.metadata?.title, year: j.metadata?.year || j.metadata?.date, license: j.metadata?.licenseurl || 'Public domain or free to share (Internet Archive)',
    watch: `https://archive.org/details/${identifier}`, embed: `https://archive.org/embed/${identifier}`,
    files: vids.map((f) => ({ name: f.name, format: f.format, size: f.size ? fmtBytes(+f.size) : '', url: `https://archive.org/download/${identifier}/${encodeURIComponent(f.name).replace(/%2F/g, '/')}` })),
  };
}
const BLOCKED_HOSTS = /(^|\.)(youtube\.com|youtu\.be|netflix\.com|hulu\.com|disneyplus\.com|max\.com|primevideo\.com|amazon\.com|tubitv\.com|pluto\.tv|peacocktv\.com|paramountplus\.com|apple\.com)$/i;
export async function extractVideoUrls(pageUrl) {
  const u = new URL(pageUrl);
  if (/archive\.org$/.test(u.hostname)) {
    const id = u.pathname.split('/').filter(Boolean)[1];
    if (id) return { source: 'Internet Archive', ...(await iaFiles(id)) };
  }
  if (/\.(mp4|m4v|webm|mov|mkv|ogv|m3u8)(\?|$)/i.test(u.pathname)) return { source: 'direct', files: [{ url: pageUrl, name: u.pathname.split('/').pop() }] };
  if (BLOCKED_HOSTS.test(u.hostname)) return { source: u.hostname, files: [], note: `${u.hostname} streams are protected or their terms forbid downloading, so Dado won't pull the file. Watch it there instead: ${pageUrl}` };
  const html = await getText(pageUrl);
  const doc = parseHtml(html, pageUrl);
  const found = new Map();
  const add = (url, how) => { const a = abs(url, pageUrl); if (a && /^https?:/.test(a) && !found.has(a)) found.set(a, how); };
  doc.querySelectorAll('video[src], video source[src], source[type^="video"], source[type*="mpegurl"]').forEach((n) => add(n.getAttribute('src'), 'video tag'));
  doc.querySelectorAll('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]').forEach((n) => add(n.content, 'page metadata'));
  doc.querySelectorAll('script[type="application/ld+json"]').forEach((s) => { try { JSON.stringify(JSON.parse(s.textContent)).replace(/"contentUrl":"([^"]+)"/g, (_, x) => add(x.replace(/\\\//g, '/'), 'structured data')); } catch {} });
  for (const m of html.replace(/\\\//g, '/').matchAll(VIDEO_RE)) add(m[0], 'page source');
  const drm = /ContentProtection|widevine|fairplay|EXT-X-KEY:METHOD=SAMPLE-AES/i.test(html);
  return { source: u.hostname, title: doc.title, files: [...found].slice(0, 25).map(([url, how]) => ({ url, how, type: (url.match(/\.(mp4|m4v|webm|mov|mkv|ogv|m3u8)/i) || [])[1] || '' })), ...(drm ? { note: 'This page uses DRM; protected streams cannot be saved.' } : {}), ...(!found.size ? { note: 'No video file found in the page. It may load the player with scripts; try the Web browser tools or a browser connector (Cloudflare Browser, Hyperbrowser).' } : {}) };
}

async function fetchBytes(url, onProgress) {
  let r;
  try { r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status); } catch { r = await viaProxy(url); }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const total = +r.headers.get('content-length') || 0;
  if (!r.body) return new Uint8Array(await r.arrayBuffer());
  const reader = r.body.getReader(); const parts = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProgress?.(got, total); }
  const all = new Uint8Array(got); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}
/** Downloads an HLS stream (unencrypted) into one .ts file. */
async function fetchHls(url, onProgress) {
  let text = await (await anyFetch(url)).text();
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const lines = text.split('\n'); let best = null, bw = -1;
    lines.forEach((l, i) => { const m = /BANDWIDTH=(\d+)/.exec(l); if (m && +m[1] > bw) { bw = +m[1]; best = lines[i + 1]?.trim(); } });
    url = new URL(best, url).href; text = await (await anyFetch(url)).text();
  }
  if (/#EXT-X-KEY:METHOD=(?!NONE)/.test(text)) throw new Error('This stream is encrypted, so it cannot be saved.');
  const segs = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => new URL(l, url).href);
  const parts = []; let size = 0;
  for (let i = 0; i < segs.length; i++) { const b = await fetchBytes(segs[i]); parts.push(b); size += b.length; onProgress?.(i + 1, segs.length, size); }
  const all = new Uint8Array(size); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}
async function saveBlob(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: filename }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = h('a', { href: URL.createObjectURL(blob), download: filename }); document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
}
/** Shows a Save card; the tap (a user gesture) downloads the whole file and opens Save / Share. */
export function offerSave(url, filename) {
  const isHls = /\.m3u8(\?|$)/i.test(url);
  filename = (filename || decodeURIComponent(new URL(url).pathname.split('/').pop() || 'video')).replace(/[^\w.\- ]+/g, '_');
  if (isHls && !/\.ts$/.test(filename)) filename = filename.replace(/\.m3u8$/i, '') + '.ts';
  const status = h('span.small', '');
  const btn = h('button.btn.sm.primary', 'Save video');
  const open = h('a.btn.sm', { href: url, target: '_blank', rel: 'noopener' }, 'Open');
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const bytes = isHls
        ? await fetchHls(url, (i, n, sz) => { status.textContent = ` ${i}/${n} parts · ${fmtBytes(sz)}`; })
        : await fetchBytes(url, (got, total) => { status.textContent = ` ${fmtBytes(got)}${total ? ' of ' + fmtBytes(total) : ''}`; });
      status.textContent = ' Ready';
      await saveBlob(new Blob([bytes], { type: isHls ? 'video/mp2t' : 'video/mp4' }), filename);
    } catch (e) { status.textContent = ' ' + e.message; btn.disabled = false; }
  };
  toast(h('span', h('strong', filename), ' ', btn, ' ', open, status), 'ok', 30 * 60e3);
  return filename;
}

// ---------- the connectors ----------
const STREAMERS = [
  ['Tubi', (q) => `https://tubitv.com/search/${enc(q)}`], ['Pluto TV', (q) => `https://pluto.tv/search/details?query=${enc(q)}`],
  ['Plex (free)', (q) => `https://watch.plex.tv/search?q=${enc(q)}`], ['The Roku Channel', (q) => `https://therokuchannel.roku.com/search/${enc(q)}`],
  ['Kanopy (library card)', (q) => `https://www.kanopy.com/en/search?query=${enc(q)}`], ['Hoopla (library card)', (q) => `https://www.hoopladigital.com/search?q=${enc(q)}&type=direct`],
  ['YouTube free movies', (q) => `https://www.youtube.com/results?search_query=${enc(q + ' full movie free with ads')}`], ['Crackle', (q) => `https://www.crackle.com/search?query=${enc(q)}`],
];
const IA_COLLECTIONS = { feature_films: 'Feature films', classic_tv: 'Classic TV', film_noir: 'Film noir', SciFi_Horror: 'Sci-fi and horror', silent_films: 'Silent films', Comedy_Films: 'Comedy', cartoons: 'Cartoons', classic_cartoons: 'Classic cartoons', moviesandfilms: 'Movies & films (all)' };

export const BUILTINS = {
  devtools: {
    name: 'Developer tools', icon: '🛠️', group: 'Developer', blurb: 'npm, PyPI, crates, GitHub, Stack Overflow, MDN, run JS, HTTP, hashing',
    tools: [
      { name: 'npm_search', description: 'Search npm packages', inputSchema: S({ query: str('search text'), size: num('max results (default 10)') }, ['query']),
        run: async (a) => out((await getJson(`https://registry.npmjs.org/-/v1/search?text=${enc(a.query)}&size=${a.size || 10}`)).objects.map((o) => ({ name: o.package.name, version: o.package.version, description: o.package.description, weekly: o.downloads?.weekly, links: o.package.links?.npm }))) },
      { name: 'npm_package', description: 'Details of one npm package (latest version, deps, repo)', inputSchema: S({ name: str('package name') }, ['name']),
        run: async (a) => { const j = await getJson(`https://registry.npmjs.org/${enc(a.name).replace('%40', '@')}/latest`); return out({ name: j.name, version: j.version, description: j.description, license: j.license, dependencies: j.dependencies, repository: j.repository?.url, homepage: j.homepage }); } },
      { name: 'pypi_package', description: 'Details of a Python package on PyPI', inputSchema: S({ name: str('package name') }, ['name']),
        run: async (a) => { const j = await getJson(`https://pypi.org/pypi/${enc(a.name)}/json`); return out({ name: j.info.name, version: j.info.version, summary: j.info.summary, requires_python: j.info.requires_python, requires: j.info.requires_dist, home: j.info.home_page || j.info.project_urls }); } },
      { name: 'crates_search', description: 'Search Rust crates on crates.io', inputSchema: S({ query: str('search text') }, ['query']),
        run: async (a) => out((await getJson(`https://crates.io/api/v1/crates?q=${enc(a.query)}&per_page=10`)).crates.map((c) => ({ name: c.name, version: c.max_version, description: c.description, downloads: c.downloads }))) },
      { name: 'github_search_repos', description: 'Search public GitHub repositories', inputSchema: S({ query: str('GitHub search query, e.g. "pwa language:javascript stars:>100"') }, ['query']),
        run: async (a) => out((await getJson(`https://api.github.com/search/repositories?q=${enc(a.query)}&per_page=10`)).items.map((r) => ({ repo: r.full_name, stars: r.stargazers_count, description: r.description, url: r.html_url, updated: r.pushed_at }))) },
      { name: 'github_read_file', description: 'Read a file from a public GitHub repo', inputSchema: S({ repo: str('owner/name'), path: str('file path'), ref: str('branch or tag (default HEAD)') }, ['repo', 'path']),
        run: async (a) => out(await (await anyFetch(`https://raw.githubusercontent.com/${a.repo}/${a.ref || 'HEAD'}/${a.path}`)).text(), 30000) },
      { name: 'stackoverflow_search', description: 'Search Stack Overflow questions', inputSchema: S({ query: str('search text') }, ['query']),
        run: async (a) => out((await getJson(`https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${enc(a.query)}&site=stackoverflow&pagesize=8&filter=withbody`)).items.map((q) => ({ title: q.title, score: q.score, answered: q.is_answered, link: q.link, excerpt: (q.body || '').replace(/<[^>]+>/g, ' ').slice(0, 300) }))) },
      { name: 'mdn_search', description: 'Search MDN web docs', inputSchema: S({ query: str('search text') }, ['query']),
        run: async (a) => out((await getJson(`https://developer.mozilla.org/api/v1/search?q=${enc(a.query)}&locale=en-US`)).documents.slice(0, 8).map((d) => ({ title: d.title, summary: d.summary, url: 'https://developer.mozilla.org' + d.mdn_url }))) },
      { name: 'run_javascript', description: 'Run JavaScript in a sandboxed worker (no DOM, 8 s limit). Return or console.log values.', inputSchema: S({ code: str('JavaScript source') }, ['code']),
        run: (a) => runJs(a.code) },
      { name: 'http_request', description: 'Make any HTTP request (CORS handled automatically)', inputSchema: S({ url: str('full URL'), method: str('GET, POST, …'), headers: { type: 'object' }, body: str('request body') }, ['url']),
        run: async (a) => { const r = await anyFetch(a.url, { method: a.method || 'GET', headers: a.headers || {}, body: a.body }); return out(`HTTP ${r.status}\n${await r.text()}`); } },
      { name: 'hash_text', description: 'Hash text (SHA-1, SHA-256, SHA-512) or Base64-encode/decode it', inputSchema: S({ text: str('input'), op: str('sha1 | sha256 | sha512 | base64 | unbase64') }, ['text', 'op']),
        run: async (a) => { if (a.op === 'base64') return btoa(unescape(encodeURIComponent(a.text))); if (a.op === 'unbase64') return decodeURIComponent(escape(atob(a.text))); const alg = { sha1: 'SHA-1', sha256: 'SHA-256', sha512: 'SHA-512' }[a.op] || 'SHA-256'; const d = new Uint8Array(await crypto.subtle.digest(alg, new TextEncoder().encode(a.text))); return [...d].map((b) => b.toString(16).padStart(2, '0')).join(''); } },
    ],
  },
  browser: {
    name: 'Web browser', icon: '🌐', group: 'Browser & web', blurb: 'Search the web, open pages, read text, links, images and media',
    tools: [
      { name: 'web_search', description: 'Search the web (DuckDuckGo). Returns titles, URLs and snippets.', inputSchema: S({ query: str('search text') }, ['query']),
        run: async (a) => { const doc = parseHtml(await getText(`https://html.duckduckgo.com/html/?q=${enc(a.query)}`)); return out([...doc.querySelectorAll('.result')].slice(0, 10).map((r) => { let href = r.querySelector('a.result__a')?.getAttribute('href') || ''; const m = /uddg=([^&]+)/.exec(href); if (m) href = decodeURIComponent(m[1]); return { title: r.querySelector('a.result__a')?.textContent.trim(), url: href, snippet: r.querySelector('.result__snippet')?.textContent.trim() }; })); } },
      { name: 'open_page', description: 'Open a web page and return its title, description and readable text', inputSchema: S({ url: str('page URL'), max_chars: num('default 15000') }, ['url']),
        run: async (a) => { const doc = parseHtml(await getText(a.url), a.url); const title = doc.title; const desc = doc.querySelector('meta[name=description],meta[property="og:description"]')?.content; return out(`# ${title}\n${desc ? desc + '\n' : ''}\n${readable(doc, a.max_chars || 15000)}`, 30000); } },
      { name: 'page_links', description: 'List the links on a page, optionally filtered by text or URL', inputSchema: S({ url: str('page URL'), filter: str('optional text to match') }, ['url']),
        run: async (a) => { const doc = parseHtml(await getText(a.url), a.url); const f = (a.filter || '').toLowerCase(); const seen = new Set(); return out([...doc.querySelectorAll('a[href]')].map((x) => ({ text: x.textContent.trim().slice(0, 100), url: abs(x.getAttribute('href'), a.url) })).filter((l) => l.url && /^https?:/.test(l.url) && !seen.has(l.url) && seen.add(l.url) && (!f || (l.text + l.url).toLowerCase().includes(f))).slice(0, 150)); } },
      { name: 'find_in_page', description: 'Find text on a page and return the surrounding passages', inputSchema: S({ url: str('page URL'), query: str('text to find') }, ['url', 'query']),
        run: async (a) => { const t = readable(parseHtml(await getText(a.url), a.url), 400000); const q = a.query.toLowerCase(); const hits = []; let i = t.toLowerCase().indexOf(q); while (i >= 0 && hits.length < 12) { hits.push(t.slice(Math.max(0, i - 250), i + 250)); i = t.toLowerCase().indexOf(q, i + q.length); } return hits.length ? out(hits.join('\n---\n')) : 'Not found on the page.'; } },
      { name: 'page_media', description: 'List images, videos and audio on a page', inputSchema: S({ url: str('page URL') }, ['url']),
        run: async (a) => { const doc = parseHtml(await getText(a.url), a.url); const img = [...doc.querySelectorAll('img[src]')].map((x) => ({ src: abs(x.getAttribute('src'), a.url), alt: x.alt })).slice(0, 60); const v = await extractVideoUrls(a.url).catch(() => ({ files: [] })); const audio = [...doc.querySelectorAll('audio[src], audio source[src]')].map((x) => abs(x.getAttribute('src'), a.url)); return out({ images: img, videos: v.files, audio }); } },
      { name: 'wayback', description: 'Find an archived copy of a page on the Wayback Machine', inputSchema: S({ url: str('page URL'), timestamp: str('optional YYYYMMDD') }, ['url']),
        run: async (a) => out(await getJson(`https://archive.org/wayback/available?url=${enc(a.url)}${a.timestamp ? '&timestamp=' + a.timestamp : ''}`)) },
    ],
  },
  markets: {
    name: 'Markets & money', icon: '📈', group: 'Finance', blurb: 'Stocks, crypto, currency rates, Treasury rates, loan and growth calculators',
    tools: [
      { name: 'stock_quote', description: 'Latest price and recent daily history for a stock or ETF symbol', inputSchema: S({ symbol: str('ticker, e.g. AAPL'), range: str('1d, 5d, 1mo, 6mo, 1y, 5y (default 5d)') }, ['symbol']),
        run: (a) => stockQuote(a.symbol, a.range || '5d') },
      { name: 'crypto_price', description: 'Crypto prices (CoinGecko). ids like bitcoin, ethereum, solana', inputSchema: S({ ids: str('comma-separated CoinGecko ids'), vs: str('currency, default usd') }, ['ids']),
        run: async (a) => out(await getJson(`https://api.coingecko.com/api/v3/simple/price?ids=${enc(a.ids)}&vs_currencies=${a.vs || 'usd'}&include_24hr_change=true&include_market_cap=true`)) },
      { name: 'crypto_top', description: 'Top cryptocurrencies by market cap', inputSchema: S({ count: num('default 20') }),
        run: async (a) => out((await getJson(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${a.count || 20}`)).map((c) => ({ id: c.id, symbol: c.symbol, price: c.current_price, change24h: c.price_change_percentage_24h, cap: c.market_cap }))) },
      { name: 'fx_convert', description: 'Convert money between currencies (ECB rates)', inputSchema: S({ amount: num('amount'), from: str('e.g. USD'), to: str('e.g. EUR,GBP'), date: str('optional YYYY-MM-DD') }, ['amount', 'from', 'to']),
        run: async (a) => out(await getJson(`https://api.frankfurter.app/${a.date || 'latest'}?amount=${a.amount}&from=${a.from}&to=${a.to}`)) },
      { name: 'treasury_rates', description: 'Average interest rates on US Treasury securities (latest month)', inputSchema: S(),
        run: async () => out((await getJson('https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?sort=-record_date&page[size]=20')).data.map((r) => ({ date: r.record_date, security: r.security_desc, rate: r.avg_interest_rate_amt }))) },
      { name: 'loan_payment', description: 'Monthly payment and total interest for a loan', inputSchema: S({ principal: num('amount borrowed'), annual_rate: num('APR in percent'), years: num('term in years') }, ['principal', 'annual_rate', 'years']),
        run: async (a) => { const r = a.annual_rate / 1200, n = a.years * 12; const p = r ? a.principal * r / (1 - (1 + r) ** -n) : a.principal / n; return out({ monthly: +p.toFixed(2), total_paid: +(p * n).toFixed(2), total_interest: +(p * n - a.principal).toFixed(2) }); } },
      { name: 'compound_growth', description: 'Future value with monthly contributions', inputSchema: S({ start: num('starting amount'), monthly: num('monthly contribution'), annual_rate: num('yearly return in percent'), years: num('years') }, ['start', 'annual_rate', 'years']),
        run: async (a) => { const r = a.annual_rate / 1200, n = a.years * 12, m = a.monthly || 0; const fv = a.start * (1 + r) ** n + (r ? m * (((1 + r) ** n - 1) / r) : m * n); return out({ future_value: +fv.toFixed(2), contributed: a.start + m * n, growth: +(fv - a.start - m * n).toFixed(2) }); } },
    ],
  },
  freemovies: {
    name: 'Free movies & TV', icon: '🎬', group: 'Movies & video', blurb: 'Thousands of classic and public-domain films to stream or save, plus where to watch newer titles free',
    tools: [
      { name: 'search_free_movies', description: 'Search free, legal full-length movies and shows on the Internet Archive (classics, public domain, Creative Commons)', inputSchema: S({ query: str('title, actor, genre or topic'), from_year: num('optional'), to_year: num('optional'), sort: str('downloads (default) | newest | oldest') }, ['query']),
        run: async (a) => { let q = `(${a.query}) AND mediatype:movies AND (collection:feature_films OR collection:moviesandfilms OR collection:classic_tv OR collection:film_noir OR collection:SciFi_Horror OR collection:silent_films OR collection:Comedy_Films OR collection:cartoons)`; if (a.from_year || a.to_year) q += ` AND year:[${a.from_year || 1890} TO ${a.to_year || 2100}]`; const sort = { newest: 'year desc', oldest: 'year asc' }[a.sort] || 'downloads desc'; const j = await getJson(`https://archive.org/advancedsearch.php?q=${enc(q)}&fl[]=identifier&fl[]=title&fl[]=year&fl[]=description&fl[]=downloads&sort[]=${enc(sort)}&rows=15&output=json`); return out(j.response.docs.map((d) => ({ id: d.identifier, title: d.title, year: d.year, views: d.downloads, about: String(d.description || '').replace(/<[^>]+>/g, '').slice(0, 160), watch: `https://archive.org/details/${d.identifier}` }))); } },
      { name: 'browse_free_collection', description: `Most-watched titles in a free collection: ${Object.entries(IA_COLLECTIONS).map(([k, v]) => `${k} (${v})`).join(', ')}`, inputSchema: S({ collection: str('collection id'), count: num('default 15') }, ['collection']),
        run: async (a) => { const j = await getJson(`https://archive.org/advancedsearch.php?q=${enc(`collection:${a.collection} AND mediatype:movies`)}&fl[]=identifier&fl[]=title&fl[]=year&sort[]=downloads+desc&rows=${a.count || 15}&output=json`); return out(j.response.docs.map((d) => ({ id: d.identifier, title: d.title, year: d.year, watch: `https://archive.org/details/${d.identifier}` }))); } },
      { name: 'movie_files', description: 'Watch link and direct video file URLs (MP4/OGV, with sizes) for an Internet Archive movie id', inputSchema: S({ id: str('Internet Archive identifier') }, ['id']),
        run: async (a) => out(await iaFiles(a.id)) },
      { name: 'where_to_watch_free', description: 'Where to stream a newer movie or show free and legally (ad-supported services and library apps). Returns search links per service, plus TV network info.', inputSchema: S({ title: str('movie or show title') }, ['title']),
        run: async (a) => { const links = STREAMERS.map(([n, f]) => ({ service: n, search: f(a.title) })); let tv = null; try { const s = await getJson(`https://api.tvmaze.com/singlesearch/shows?q=${enc(a.title)}`); tv = { show: s.name, premiered: s.premiered, network: s.network?.name || s.webChannel?.name, status: s.status }; } catch {} let ia = []; try { ia = (await getJson(`https://archive.org/advancedsearch.php?q=${enc(`title:(${a.title}) AND mediatype:movies`)}&fl[]=identifier&fl[]=title&fl[]=year&rows=5&output=json`)).response.docs.map((d) => ({ title: d.title, year: d.year, watch: `https://archive.org/details/${d.identifier}` })); } catch {} return out({ note: 'Free ad-supported services rotate titles monthly; each link opens that service\'s search. Kanopy and Hoopla are free with a public library card.', services: links, internet_archive: ia, tv }); } },
      { name: 'show_info', description: 'TV show details and episode list (TVmaze)', inputSchema: S({ title: str('show title') }, ['title']),
        run: async (a) => { const s = await getJson(`https://api.tvmaze.com/singlesearch/shows?q=${enc(a.title)}&embed=episodes`); return out({ name: s.name, premiered: s.premiered, network: s.network?.name || s.webChannel?.name, rating: s.rating?.average, summary: (s.summary || '').replace(/<[^>]+>/g, ''), episodes: (s._embedded?.episodes || []).map((e) => `S${e.season}E${e.number} ${e.name} (${e.airdate})`) }); } },
    ],
  },
  videograb: {
    name: 'Video link & file saver', icon: '🎞️', group: 'Movies & video', blurb: 'Find the direct video URL on a page and save the full file to your device',
    tools: [
      { name: 'extract_video_urls', description: 'Find direct video file URLs (MP4, WebM, MOV, HLS .m3u8) on a page or an Internet Archive item. Protected/DRM streams and sites whose terms forbid downloads are refused.', inputSchema: S({ url: str('page or video URL') }, ['url']),
        run: async (a) => out(await extractVideoUrls(a.url)) },
      { name: 'save_video_file', description: 'Download a full video file (direct MP4/WebM/MOV, or an unencrypted HLS .m3u8 stream joined into one .ts). Shows the user a Save button; the file saves to their device (Files/Photos on iPhone). Only for videos the user has the right to keep.', inputSchema: S({ url: str('direct video URL (from extract_video_urls or movie_files)'), filename: str('optional file name') }, ['url']),
        run: async (a) => { if (BLOCKED_HOSTS.test(new URL(a.url).hostname)) return 'That site\'s videos are protected, so Dado can\'t save them.'; const name = offerSave(a.url, a.filename); return `A "Save video" button for ${name} is now on screen. Tell the user to tap it; the whole file downloads, then Save/Share opens.`; } },
    ],
  },
};

async function stockQuote(symbol, range) {
  const s = symbol.toUpperCase().trim();
  try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${enc(s)}?range=${range}&interval=1d`, {}, true);
    const r = j.chart.result[0]; const m = r.meta;
    return out({ symbol: m.symbol, currency: m.currency, exchange: m.exchangeName, price: m.regularMarketPrice, previous_close: m.chartPreviousClose, time: new Date(m.regularMarketTime * 1000).toISOString(),
      history: r.timestamp.map((t, i) => ({ date: new Date(t * 1000).toISOString().slice(0, 10), close: r.indicators.quote[0].close[i]?.toFixed(2) })) });
  } catch {
    const csv = await getText(`https://stooq.com/q/l/?s=${enc(s.toLowerCase())}.us&f=sd2t2ohlcv&h&e=csv`);
    const [hdr, row] = csv.trim().split('\n'); const k = hdr.split(','), v = (row || '').split(',');
    if (!row || v[1] === 'N/D') throw new Error(`No quote for ${s}`);
    return out(Object.fromEntries(k.map((x, i) => [x.toLowerCase(), v[i]])));
  }
}

function runJs(code) {
  return new Promise((resolve) => {
    const src = `const logs=[];const fmt=(x)=>{try{return typeof x==='string'?x:JSON.stringify(x)}catch{return String(x)}};console.log=(...a)=>logs.push(a.map(fmt).join(' '));console.error=console.warn=console.log;
onmessage=async(e)=>{try{const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;const r=await new AsyncFunction(e.data)();postMessage({ok:true,logs,result:r===undefined?undefined:fmt(r)})}catch(err){postMessage({ok:false,logs,error:String(err&&err.stack||err)})}}`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const w = new Worker(url);
    const done = (s) => { clearTimeout(t); w.terminate(); URL.revokeObjectURL(url); resolve(s); };
    const t = setTimeout(() => done('Timed out after 8 s.'), 8000);
    w.onmessage = (e) => { const d = e.data; done(out([d.logs.length ? 'console:\n' + d.logs.join('\n') : '', d.ok ? (d.result !== undefined ? 'result: ' + d.result : '') : 'error: ' + d.error].filter(Boolean).join('\n') || '(no output)')); };
    w.onerror = (e) => done('error: ' + e.message);
    w.postMessage(code);
  });
}

export const builtinToolDefs = (id) => (BUILTINS[id]?.tools || []).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
export async function runBuiltin(id, name, args) {
  const t = BUILTINS[id]?.tools.find((x) => x.name === name);
  if (!t) return `Unknown tool ${name}`;
  return t.run(args || {});
}
