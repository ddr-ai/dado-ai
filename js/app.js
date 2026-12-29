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

async function boot() {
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
  supa.init(); // async; never blocks the UI
  const v = vault.status();
  if (v.setup && !v.unlocked) unlockPrompt();
}

boot().catch((e) => { console.error(e); document.getElementById('view').textContent = 'Failed to start: ' + e.message; });
