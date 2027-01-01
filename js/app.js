// Dado app shell: boot, hash router, service worker, vault unlock.
import * as vault from './vault.js';
import * as providers from './providers.js';
import * as supa from './supabase.js';
import { h, modal, toast } from './util.js';
import * as chatView from './views/chat.js';
import * as builderView from './views/builder.js';
import * as connectorsView from './views/connectors.js';
import * as skillsView from './views/skills.js';
import * as settingsView from './views/settings.js';

const VIEWS = { chat: chatView, builder: builderView, connectors: connectorsView, skills: skillsView, settings: settingsView };
let cleanup = null;

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [name, ...rest] = raw.split('/');
  return { name: VIEWS[name] ? name : 'chat', param: rest.join('/') || null };
}

async function route() {
  const { name, param } = parseHash();
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === name));
  const root = document.getElementById('view');
  if (typeof cleanup === 'function') { try { cleanup(); } catch {} }
  cleanup = null;
  root.innerHTML = '';
  root.dataset.view = name;
  try { cleanup = await VIEWS[name].render(root, param); }
  catch (e) { console.error(e); root.appendChild(h('div.page', h('h1', 'Something went wrong'), h('pre.log', String(e.stack || e)))); }
  document.title = `Dado · ${name[0].toUpperCase() + name.slice(1)}`;
}

export function updateNavFoot() {
  const el = document.getElementById('navFoot');
  if (!el) return;
  const u = supa.getUser();
  const v = vault.status();
  el.innerHTML = '';
  el.append(
    h('div', u ? `☁️ ${u.email}` : '💾 Local only'),
    h('div', v.setup ? (v.unlocked ? '🔓 Secrets unlocked' : '🔒 Secrets locked') : '⚠️ No passphrase'),
  );
}

export async function unlockPrompt() {
  return modal((close) => {
    const pass = h('input', { type: 'password', placeholder: 'Passphrase', autocomplete: 'current-password' });
    const err = h('p.small', { style: { color: 'var(--err)' } });
    const go = async () => {
      try { await vault.unlock(pass.value, true); providers.invalidate(); updateNavFoot(); toast('Secrets unlocked', 'ok'); close(true); window.dispatchEvent(new Event('dado:unlocked')); }
      catch (e) { err.textContent = e.message; }
    };
    pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    return [h('h2', '🔒 Unlock your secrets'), h('p.muted', 'Your API keys and tokens are encrypted with your passphrase. Enter it to use them on this device.'),
      pass, err, h('div.row.end', h('button.btn', { onclick: () => close(false) }, 'Later'), h('button.btn.primary', { onclick: go }, 'Unlock'))];
  });
}

// ---------- floating draggable menu button ----------
const FAB_KEY = 'dado.fabPos';
function setupFab() {
  const fab = document.getElementById('fab');
  const nav = document.getElementById('nav');
  const back = document.getElementById('menuBack');
  const SIZE = 58, M = 8;
  const inset = () => { const cs = getComputedStyle(document.querySelector('.app')); return { t: parseFloat(cs.paddingTop) || 0, r: parseFloat(cs.paddingRight) || 0, b: parseFloat(cs.paddingBottom) || 0, l: parseFloat(cs.paddingLeft) || 0 }; };
  const clamp = (x, y) => { const s = inset(); return {
    x: Math.min(Math.max(x, s.l + M), innerWidth - s.r - M - SIZE),
    y: Math.min(Math.max(y, s.t + M), innerHeight - s.b - M - SIZE) }; };
  let pos;
  try { pos = JSON.parse(localStorage.getItem(FAB_KEY)); } catch {}
  if (!pos || typeof pos.fx !== 'number') pos = { fx: 1, fy: 0.78 }; // stored as a fraction of the screen so it survives rotation
  const place = () => { const p = clamp(pos.fx * (innerWidth - SIZE), pos.fy * (innerHeight - SIZE)); fab.style.left = p.x + 'px'; fab.style.top = p.y + 'px'; if (nav.classList.contains('show')) placeMenu(); };
  const placeMenu = () => {
    const r = { left: fab.offsetLeft, top: fab.offsetTop, width: SIZE, height: SIZE, right: fab.offsetLeft + SIZE, bottom: fab.offsetTop + SIZE }; const s = inset();
    const w = nav.offsetWidth, hgt = nav.offsetHeight;
    let x = r.left + r.width / 2 < innerWidth / 2 ? r.right + 10 : r.left - w - 10;
    if (x < s.l + M || x + w > innerWidth - s.r - M) x = Math.min(Math.max(r.left + r.width / 2 - w / 2, s.l + M), innerWidth - s.r - M - w);
    let y = r.top + r.height / 2 - hgt / 2;
    if (x === Math.min(Math.max(r.left + r.width / 2 - w / 2, s.l + M), innerWidth - s.r - M - w)) y = r.top > innerHeight / 2 ? r.top - hgt - 10 : r.bottom + 10;
    y = Math.min(Math.max(y, s.t + M), innerHeight - s.b - M - hgt);
    nav.style.left = x + 'px'; nav.style.top = y + 'px';
  };
  // Small (half size) while idle; grows while touched, dragged or while the menu is open.
  let shrinkTimer = null;
  const grow = () => { clearTimeout(shrinkTimer); fab.classList.add('big'); };
  const shrinkSoon = (ms = 900) => { clearTimeout(shrinkTimer); shrinkTimer = setTimeout(() => { if (!nav.classList.contains('show') && !drag) fab.classList.remove('big'); }, ms); };
  const open = (show) => {
    nav.classList.toggle('show', show); back.classList.toggle('show', show); fab.classList.toggle('open', show);
    if (show) grow(); else shrinkSoon();
    fab.setAttribute('aria-expanded', String(show));
    if (show) { updateNavFoot(); placeMenu(); }
  };
  let drag = null;
  fab.addEventListener('pointerdown', (e) => { grow(); fab.setPointerCapture(e.pointerId); drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: e.clientX - fab.offsetLeft, oy: e.clientY - fab.offsetTop, moved: false }; });
  fab.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 6) return;
    if (!drag.moved) { drag.moved = true; fab.classList.add('dragging'); }
    const p = clamp(e.clientX - drag.ox, e.clientY - drag.oy);
    fab.style.left = p.x + 'px'; fab.style.top = p.y + 'px';
    if (nav.classList.contains('show')) placeMenu();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved; drag = null; fab.classList.remove('dragging');
    if (moved) {
      pos = { fx: fab.offsetLeft / Math.max(1, innerWidth - SIZE), fy: fab.offsetTop / Math.max(1, innerHeight - SIZE) };
      localStorage.setItem(FAB_KEY, JSON.stringify(pos));
      if (nav.classList.contains('show')) placeMenu(); else shrinkSoon();
    } else open(!nav.classList.contains('show'));
  };
  fab.addEventListener('pointerup', end);
  fab.addEventListener('touchstart', grow, { passive: true }); // belt and braces for iOS
  fab.addEventListener('pointercancel', (e) => { if (drag) { drag = null; fab.classList.remove('dragging'); shrinkSoon(); } });
  addEventListener('hashchange', () => { open(false); clearTimeout(shrinkTimer); fab.classList.remove('big'); }); // new screen: back to small
  fab.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(!nav.classList.contains('show')); } });
  back.addEventListener('click', () => open(false));
  nav.addEventListener('click', (e) => { if (e.target.closest('a')) open(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });
  addEventListener('resize', place);
  addEventListener('orientationchange', () => setTimeout(place, 250));
  place();
}

// ---------- live updates: reload as soon as a new version is deployed ----------
async function readVersion() {
  try { const r = await fetch('./version.json?t=' + Date.now(), { cache: 'no-store' }); return r.ok ? (await r.json()).version : null; } catch { return null; }
}
function busy() {
  const a = document.activeElement;
  const typing = a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type !== 'checkbox')) && a.value;
  return typing || document.querySelector('.typing, .modal-back') || document.body.dataset.busy === '1';
}
let updating = false;
async function applyUpdate() {
  if (updating) return; updating = true;
  try { const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); reg?.waiting?.postMessage('skipWaiting'); } catch {}
  location.reload();
}
function setupLiveUpdates() {
  let current = null, pending = false;
  readVersion().then((v) => { current = v; });
  const check = async () => {
    if (document.visibilityState !== 'visible') return;
    const v = await readVersion();
    if (!v) return;
    if (current == null) { current = v; return; }
    if (v === current) return;
    if (!busy()) return applyUpdate();
    if (!pending) { pending = true; toast(h('span', 'Dado was updated. ', h('button.btn.sm.primary', { onclick: applyUpdate }, 'Reload now')), 'ok', 600000); }
  };
  document.addEventListener('visibilitychange', check);
  addEventListener('focus', check);
  addEventListener('online', check);
  setInterval(check, 30000);
  // A new service worker taking over also means new code: reload once, when idle.
  const hadController = !!navigator.serviceWorker?.controller; // the very first install also fires controllerchange; ignore that one
  navigator.serviceWorker?.addEventListener('controllerchange', () => { if (hadController && !busy()) applyUpdate(); });
}

/** A sign-in that left the app (installed PWA) lands back here: finish it and load the tools. */
async function finishSignIn() {
  try {
    const { resumeSignIn } = await import('./tools.js');
    const c = await resumeSignIn();
    if (c?.kilo) { toast('Signed in to Kilo Code: the builder now plans and designs with your Kilo account', 'ok'); route(); return; }
    if (c) { toast(`Signed in to ${c.name}: ${(c.tools || []).length} tools ready`, 'ok'); if (/connectors/.test(location.hash)) route(); }
  } catch (e) { toast(e.message, 'err', 9000); if (/connectors/.test(location.hash)) route(); }
}

async function boot() {
  if (window.__dadoBooted) return; // never wire the UI twice (a second copy of this module would toggle the menu shut)
  window.__dadoBooted = true;
  setupFab();
  setupLiveUpdates();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW registration failed', e));
  }
  await vault.loadVault();
  await providers.listProviders();
  supa.onChange(() => updateNavFoot());
  updateNavFoot();
  window.addEventListener('hashchange', route);
  if (!location.hash) history.replaceState(null, '', '#/chat');
  await route();
  finishSignIn();
  supa.init(); // async; never blocks the UI
  const v = vault.status();
  if (v.setup && !v.unlocked) unlockPrompt();
}

boot().catch((e) => { console.error(e); document.getElementById('view').textContent = 'Failed to start: ' + e.message; });
