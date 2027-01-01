// Small shared helpers: DOM building, toasts, modals, settings, proxy-aware fetch.

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36));
export const now = () => new Date().toISOString();

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** h('div.cls#id', {attrs, onclick}, ...children) */
export function h(tag, attrs, ...children) {
  const m = tag.match(/^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i);
  const el = document.createElement(m && m[1] ? m[1] : 'div');
  if (m && m[2]) for (const part of m[2].match(/[.#][\w-]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1)); else el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { children.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  appendKids(el, children);
  return el;
}
function appendKids(el, kids) {
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function toast(msg, kind = '', ms = 4200) {
  const root = document.getElementById('toasts');
  if (!root) return;
  const t = h('div.toast' + (kind ? '.' + kind : ''), msg instanceof Node ? msg : String(msg));
  root.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

/** Opens a modal. build(close) returns content nodes. Resolves with the value passed to close(). */
export function modal(build, { dismissable = true } = {}) {
  return new Promise((resolve) => {
    const root = document.getElementById('modalRoot');
    let done = false;
    const close = (val) => { if (done) return; done = true; back.remove(); resolve(val); };
    const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true' });
    const back = h('div.modal-back', { onclick: (e) => { if (dismissable && e.target === back) close(undefined); } }, box);
    appendKids(box, [build(close)]);
    root.appendChild(back);
    const first = box.querySelector('input,textarea,select');
    if (first) setTimeout(() => first.focus(), 30);
  });
}

export function confirmDialog(title, body, okLabel = 'Allow') {
  return modal((close) => [
    h('h2', title),
    typeof body === 'string' ? h('p.muted', body) : body,
    h('div.row.end', h('button.btn', { onclick: () => close(false) }, 'Cancel'), h('button.btn.primary', { onclick: () => close(true) }, okLabel)),
  ]);
}

export function promptDialog(title, label, value = '', { type = 'text', placeholder = '' } = {}) {
  return modal((close) => {
    const inp = h('input', { type, value, placeholder });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') close(inp.value); });
    return [h('h2', title), h('label.f', h('span', label), inp),
      h('div.row.end', h('button.btn', { onclick: () => close(null) }, 'Cancel'), h('button.btn.primary', { onclick: () => close(inp.value) }, 'OK'))];
  });
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied', 'ok', 1500); }
  catch { const ta = h('textarea', { style: { position: 'fixed', opacity: 0 } }); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('Copied', 'ok', 1500); }
}

// ---------- app settings (localStorage only: never synced) ----------
const SKEY = 'dado.settings';
export const DEFAULT_PROXY = 'https://dado-proxy.ddr-ai.workers.dev';
const DEFAULTS = { corsProxy: DEFAULT_PROXY, proxyAll: false, killSwitch: false, chatModel: 'auto', maxToolSteps: 8, theme: 'dark', autoReview: true, kiloPlan: true, kiloModel: 'kilo-auto/free' };
export function getSettings() {
  try { const s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SKEY) || '{}') }; if (!s.corsProxy) s.corsProxy = DEFAULT_PROXY; return s; } catch { return { ...DEFAULTS }; }
}
export function setSettings(patch) {
  const s = { ...getSettings(), ...patch };
  localStorage.setItem(SKEY, JSON.stringify(s));
  window.dispatchEvent(new CustomEvent('dado:settings', { detail: s }));
  return s;
}

/** Wraps a URL with the CORS proxy when asked (per-call `useProxy`) or when "proxy all" is on. */
export function proxied(url, useProxy) {
  const s = getSettings();
  if (!s.corsProxy || !(useProxy || s.proxyAll)) return url;
  return s.corsProxy.replace(/\/+$/, '') + '/?url=' + encodeURIComponent(url);
}
export function pfetch(url, init = {}, useProxy = false) {
  return fetch(proxied(url, useProxy), init);
}

export function parseRetryMs(headers) {
  if (!headers?.get) return 0;
  const ra = headers.get('retry-after');
  if (ra) {
    const n = Number(ra);
    if (Number.isFinite(n) && n > 0) return Math.min(n * 1000, 3600e3);
    const dt = Date.parse(ra);
    if (Number.isFinite(dt) && dt > Date.now()) return Math.min(dt - Date.now(), 3600e3);
  }
  const rst = headers.get('x-ratelimit-reset-requests') || headers.get('x-ratelimit-reset-tokens') || headers.get('x-ratelimit-reset');
  if (rst) {
    const m = String(rst).match(/^(?:(\d+)m)?(\d+(?:\.\d+)?)s$/i);
    if (m) return Math.min(((+(m[1] || 0) * 60) + +m[2]) * 1000, 3600e3);
    const n = Number(rst);
    if (Number.isFinite(n) && n > 1e9) return Math.min(Math.max(0, n * (n < 1e12 ? 1000 : 1) - Date.now()), 3600e3);
    if (Number.isFinite(n) && n > 0) return Math.min(n * 1000, 3600e3);
  }
  return 0;
}

/** Turns a failed fetch into a readable error that keeps the provider's own message. */
export async function httpError(res, label = '') {
  let body = '';
  try { body = await res.text(); } catch {}
  let msg = body;
  try { const j = JSON.parse(body); msg = j.error?.message || j.error_description || j.message || (typeof j.error === 'string' ? j.error : '') || JSON.stringify(j.error || j).slice(0, 400); } catch {}
  const err = new Error(`${label ? label + ': ' : ''}HTTP ${res.status}${msg ? ' – ' + String(msg).slice(0, 500) : ''}`);
  err.status = res.status; err.body = body; err.headers = res.headers;
  const retryMs = parseRetryMs(res.headers);
  if (retryMs > 0) err.retryAfterMs = retryMs;
  return err;
}
export function corsHint(e) {
  if (e instanceof TypeError && /fetch|network|load failed/i.test(e.message)) {
    return ' (network/CORS error: this server may block browser calls. Set a CORS proxy URL in Settings and enable "Use proxy" for it.)';
  }
  return '';
}

export function readFile(file, as = 'dataURL') {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result); r.onerror = () => rej(r.error);
    as === 'text' ? r.readAsText(file) : r.readAsDataURL(file);
  });
}
export const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
export const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'item';
export const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
export function b64FromBytes(bytes) { let s = ''; const ch = 0x8000; for (let i = 0; i < bytes.length; i += ch) s += String.fromCharCode.apply(null, bytes.subarray(i, i + ch)); return btoa(s); }
export function bytesFromB64(b64) { const s = atob(b64); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
export function b64url(bytes) { return b64FromBytes(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
export function utf8ToB64(str) { return b64FromBytes(new TextEncoder().encode(str)); }

/** Parse a server-sent-events stream from a fetch Response, yielding {event, data}. */
export async function* sse(res, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
        let event = 'message', data = [];
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith(':')) continue;
          const c = line.indexOf(':');
          const f = c < 0 ? line : line.slice(0, c);
          const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
          if (f === 'event') event = v; else if (f === 'data') data.push(v);
        }
        if (data.length) yield { event, data: data.join('\n') };
      }
    }
    if (buf.trim()) {
      const data = buf.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (data) yield { event: 'message', data };
    }
  } finally { try { reader.releaseLock(); } catch {} }
}
