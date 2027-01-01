// Settings: providers & keys, routing table, passphrase vault, Supabase sync, CORS proxy.
import { h, toast, getSettings, setSettings, copyText, confirmDialog, uid } from '../util.js';
import { listProviders, saveProvider, deleteProvider, fetchModels, testProvider, invalidate, hasKey, findWorkingModels } from '../providers.js';
import { TASKS, getRoutes, saveRoutes, resetRoutes, rebuildRoutesFromWorking } from '../routing.js';
import * as vault from '../vault.js';
import * as limits from '../limits.js';
import * as db from '../db.js';
import * as supa from '../supabase.js';
import { SCHEMA_SQL } from '../schema.js';
import { updateNavFoot, unlockPrompt } from '../app.js';

const TABS = { providers: 'Providers', routing: 'Routing', security: 'Security', sync: 'Supabase sync', network: 'Network', general: 'General' };

export async function render(root, param) {
  const page = h('div.page');
  root.append(page);
  let tab = TABS[param] ? param : 'providers';
  const tabs = h('div.tabs');
  const body = h('div');
  page.append(h('h1', 'Settings'), h('p.sub', 'Everything is stored on this device first. Keys are encrypted with your passphrase once you set one.'), tabs, body);
  const draw = async () => {
    tabs.innerHTML = '';
    for (const [k, l] of Object.entries(TABS)) tabs.append(h('button' + (k === tab ? '.active' : ''), { onclick: () => { tab = k; history.replaceState(null, '', `#/settings/${k}`); draw(); } }, l));
    body.innerHTML = '';
    await ({ providers, routing, security, sync, network, general })[tab](body, draw);
  };
  await draw();
}

// ---------------- providers ----------------
async function providers(body, redraw) {
  const list = await listProviders(true);
  const v = vault.status();
  if (v.setup && !v.unlocked) body.append(h('div.notice', 'Secrets are locked, so keys are hidden. ', h('button.btn.sm', { onclick: async () => { if (await unlockPrompt()) redraw(); } }, 'Unlock')));
  else if (!v.setup) body.append(h('div.notice', 'Keys are stored in plain text on this device until you set a passphrase (Security tab). They are only synced to Supabase encrypted.'));
  body.append(h('p.small.muted', 'All calls go directly from your browser to each provider. Model IDs are editable; a wrong ID just shows the provider\'s error and the router falls back.'));
  // One tap: probe every keyed provider, keep only models that answer, and rebuild routing from them.
  const autoOut = h('div.small');
  const autoBtn = h('button.btn.primary', { onclick: async () => {
    const keyed = (await listProviders(true)).filter((p) => p.enabled && hasKey(p));
    if (!keyed.length) { autoOut.textContent = 'Add at least one API key first.'; return; }
    autoBtn.disabled = true; autoOut.innerHTML = '';
    const lines = {};
    const show = () => { autoOut.innerHTML = ''; for (const t of Object.values(lines)) autoOut.append(h('div', t)); };
    await Promise.all(keyed.map(async (p) => {
      lines[p.id] = `${p.name}: checking…`; show();
      try {
        const r = await findWorkingModels(p, { onProgress: ({ done, total }) => { lines[p.id] = `${p.name}: tested ${done}/${total}…`; show(); } });
        lines[p.id] = r.working.length ? `✅ ${p.name}: ${r.working.length} working (${r.working.slice(0, 4).map((m) => m.id).join(', ')}${r.working.length > 4 ? '…' : ''}), ${r.failed.length} dropped` : `❌ ${p.name}: no model answered (${r.failed[0]?.error || 'no chat models'}). Kept the old list.`;
      } catch (e) { lines[p.id] = `❌ ${p.name}: ${e.message}`; }
      show();
    }));
    await rebuildRoutesFromWorking();
    autoBtn.disabled = false;
    autoOut.append(h('div', h('strong', 'Routing updated to working models only.')));
    toast('Working models selected', 'ok');
  } }, '⚡ Find & select working models');
  body.append(h('div.card', h('h3', 'Auto-select models'), h('p.small.muted', 'Tests every chat model on each provider you have a key for (speech, embedding and image models are skipped), keeps only the ones that reply right now, and rebuilds Routing from them. Takes about a minute.'), autoBtn, autoOut));
  for (const p of list) body.append(providerCard(p, redraw));
  body.append(h('button.btn', { onclick: async () => {
    await saveProvider({ id: 'custom-' + uid().slice(0, 8), name: 'Custom provider', kind: 'openai', baseUrl: 'https://', models: ['model-id'], visionModels: '', enabled: true, secrets: {} });
    redraw();
  } }, '＋ Add custom OpenAI-compatible provider'));
}

function providerCard(p, redraw) {
  const enabled = h('input', { type: 'checkbox', checked: p.enabled });
  const name = h('input', { type: 'text', value: p.name });
  const key = h('input', { type: 'password', value: p.secrets?.apiKey || '', placeholder: p.locked ? '(locked)' : 'API key', autocomplete: 'off' });
  const base = h('input', { type: 'url', value: p.baseUrl });
  const models = h('textarea.mono', { rows: 3 }); models.value = (p.models || []).join('\n');
  const vision = h('input', { type: 'text', value: p.visionModels || '', placeholder: 'regex of vision-capable model IDs, e.g. .* or llama-4' });
  const proxy = h('input', { type: 'checkbox', checked: !!p.useProxy });
  const out = h('div.small');
  const collect = () => ({ ...p, name: name.value.trim() || p.name, enabled: enabled.checked, baseUrl: base.value.trim().replace(/\/+$/, ''), models: models.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean), visionModels: vision.value.trim(), useProxy: proxy.checked, secrets: { ...(p.secrets || {}), apiKey: key.value.trim() || undefined } });
  const save = async (quiet) => { if (p.locked && !key.value) { toast('Unlock secrets before editing keys', 'err'); return null; } const r = await saveProvider(collect()); Object.assign(p, r); if (!quiet) toast(`${p.name} saved`, 'ok'); return r; };
  const fetchBtn = h('button.btn.sm', { onclick: async () => {
    const r = await save(true); if (!r) return;
    out.textContent = 'Fetching models…';
    try {
      const ms = await fetchModels(r);
      out.innerHTML = '';
      const sel = new Set(collect().models);
      const listEl = h('div', { style: { maxHeight: '220px', overflow: 'auto', margin: '6px 0' } });
      for (const m of ms.slice(0, 400)) {
        const cb = h('input', { type: 'checkbox', checked: sel.has(m.id), onchange: () => { if (cb.checked) sel.add(m.id); else sel.delete(m.id); models.value = [...sel].join('\n'); } });
        listEl.append(h('label.switch', { style: { display: 'flex', margin: '3px 0' } }, cb, h('span.mono.small', m.id + (m.ctx ? ` · ${Math.round(m.ctx / 1000)}k ctx` : '') + (m.vision ? ' · vision' : ''))));
      }
      out.append(h('div.muted', `${ms.length} models${r.freeOnly ? ' (free only)' : ''}. Tick to add, then Save.`), listEl);
    } catch (e) { out.textContent = e.message; out.style.color = 'var(--err)'; }
  } }, 'Fetch models');
  const workBtn = h('button.btn.sm', { onclick: async () => {
    const r = await save(true); if (!r) return;
    out.style.color = ''; out.textContent = 'Testing models…'; workBtn.disabled = true;
    try {
      const res = await findWorkingModels(r, { onProgress: ({ done, total }) => { out.textContent = `Testing models… ${done}/${total}`; } });
      if (res.working.length) { models.value = res.provider.models.join('\n'); Object.assign(p, res.provider); await rebuildRoutesFromWorking(); }
      out.innerHTML = '';
      out.append(h('div', res.working.length ? `✅ ${res.working.length} working, saved and routing updated: ${res.working.map((m) => `${m.id} (${(m.ms / 1000).toFixed(1)}s)`).join(', ')}` : '❌ No model answered. Kept the old list.'));
      if (res.failed.length) out.append(h('details', h('summary.muted', `${res.failed.length} dropped`), ...res.failed.map((f) => h('div.mono.small', `${f.id}: ${String(f.error).slice(0, 160)}`))));
    } catch (e) { out.textContent = '❌ ' + e.message; out.style.color = 'var(--err)'; }
    workBtn.disabled = false;
  } }, 'Find working');
  const testBtn = h('button.btn.sm', { onclick: async () => {
    const r = await save(true); if (!r) return;
    out.style.color = ''; out.textContent = 'Testing…';
    try { out.textContent = `✅ ${r.models[0]} replied: ${await testProvider(r)}`; }
    catch (e) { out.textContent = '❌ ' + e.message; out.style.color = 'var(--err)'; }
  } }, 'Test');
  return h('details.card', { open: !hasKey(p) && p.enabled && p.builtin && ['gemini', 'cerebras', 'groq', 'openrouter'].includes(p.id) ? false : undefined },
    h('summary.row', { style: { cursor: 'pointer', listStyle: 'none' } }, h('strong.grow', p.name), h('span.pill' + (hasKey(p) ? '.ok' : ''), hasKey(p) ? (p.noKey && !p.secrets?.apiKey ? 'no key needed' : 'key set') : 'no key'), h('span.pill', p.enabled ? 'enabled' : 'off')),
    p.id === 'kilo' ? h('div.row', { style: { gap: '8px', margin: '6px 0' } },
      h('span.pill' + (p.secrets?.kilo ? '.ok' : ''), p.secrets?.kilo ? 'Signed in with Kilo' : 'Free, no account'),
      p.secrets?.kilo
        ? h('button.btn.sm.ghost', { onclick: async () => { const { signOut } = await import('../kilo.js'); await signOut(); invalidate(); toast('Signed out of Kilo', 'ok'); redraw(); } }, 'Sign out')
        : h('button.btn.sm.primary', { onclick: async () => { try { const { signIn } = await import('../kilo.js'); await signIn(); invalidate(); toast('Signed in to Kilo Code', 'ok'); redraw(); } catch (e) { toast(e.message, 'err', 9000); } } }, 'Sign in with Kilo')) : null,
    p.note ? h('p.small.muted', p.note, ' ', p.keyUrl ? h('a', { href: p.keyUrl, target: '_blank', rel: 'noopener' }, 'Get a free key →') : null) : null,
    (() => { const u = limits.usage(p); return u ? h('p.small.muted', `Limits: ${u.rpm} requests/min, ${u.tpd.toLocaleString()} tokens/day. Used today: ~${u.tokens.toLocaleString()} tokens.`) : null; })(),
    p.useProxy && !getSettings().corsProxy ? h('p.small', { style: { color: 'var(--err)' } }, 'Needs a CORS proxy URL in Settings → Network before it can answer.') : null,
    h('div.grid2', h('label.f', h('span', 'Name'), name), h('label.f', h('span', 'API key'), key)),
    h('label.f', h('span', `Base URL (${p.kind === 'gemini' ? 'Gemini native API' : 'OpenAI-compatible'})`), base),
    h('label.f', h('span', 'Model IDs (one per line' + (p.id === 'openrouter' ? '; "auto:free" = best free model' : '') + ')'), models),
    h('label.f', h('span', 'Vision models (regex)'), vision),
    h('div.row', h('label.switch', enabled, h('span.small', 'Enabled')), h('label.switch', proxy, h('span.small', 'Use CORS proxy')), h('div.grow'),
      fetchBtn, workBtn, testBtn, !p.builtin ? h('button.btn.sm.danger.ghost', { onclick: async () => { if (await confirmDialog('Delete provider?', p.name, 'Delete')) { await deleteProvider(p.id); redraw(); } } }, 'Delete') : null,
      h('button.btn.sm.primary', { onclick: () => save().then((r) => r && redraw()) }, 'Save')),
    out);
}

// ---------------- routing ----------------
async function routing(body, redraw) {
  const provs = await listProviders();
  const routes = await getRoutes();
  const dl = h('datalist#modelIds', ...[...new Set(provs.flatMap((p) => p.models))].map((m) => h('option', { value: m })));
  body.append(dl, h('p.small.muted', 'Each task type tries these models in order, skipping providers without keys, and falls back to the next on 429 / quota / any error. The "fallback" list is tried after every list. Defaults: Gemini = planning, vision, long files; Cerebras = code; Groq = review/reasoning; OpenRouter = fallback/long context.'));
  const table = h('table.t', h('thead', h('tr', h('th', 'Task'), h('th', 'Models in order'))));
  const tbody = h('tbody');
  table.append(tbody);
  const state = JSON.parse(JSON.stringify(routes));
  const drawRows = () => {
    tbody.innerHTML = '';
    for (const [task, label] of Object.entries(TASKS)) {
      const cell = h('td');
      (state[task] || []).forEach((cand, i) => {
        const sel = h('select', { style: { width: 'auto' } }, ...provs.map((p) => h('option', { value: p.id, selected: p.id === cand[0] }, p.name)));
        const model = h('input', { type: 'text', value: cand[1], list: 'modelIds', style: { flex: 1, minWidth: '140px' } });
        sel.onchange = () => { cand[0] = sel.value; }; model.oninput = () => { cand[1] = model.value.trim(); };
        cell.append(h('div.row', { style: { marginBottom: '6px', flexWrap: 'nowrap' } }, h('span.small.muted', String(i + 1)), sel, model,
          h('button.btn.sm.ghost', { title: 'Move up', disabled: i === 0, onclick: () => { const a = state[task]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; drawRows(); } }, '↑'),
          h('button.btn.sm.ghost', { title: 'Remove', onclick: () => { state[task].splice(i, 1); drawRows(); } }, '✕')));
      });
      cell.append(h('button.btn.sm', { onclick: () => { (state[task] = state[task] || []).push([provs[0].id, provs[0].models[0] || '']); drawRows(); } }, '＋ add'));
      tbody.append(h('tr', h('td', h('strong', task), h('div.small.muted', label)), cell));
    }
  };
  drawRows();
  body.append(h('div', { style: { overflowX: 'auto' } }, table),
    h('div.row.end', { style: { marginTop: '12px' } },
      h('button.btn', { onclick: async () => { await resetRoutes(); toast('Routing reset to defaults', 'ok'); redraw(); } }, 'Reset defaults'),
      h('button.btn.primary', { onclick: async () => { for (const k of Object.keys(state)) state[k] = state[k].filter((c) => c[0] && c[1]); await saveRoutes(state); toast('Routing saved', 'ok'); } }, 'Save routing')));
}

// ---------------- security ----------------
async function security(body, redraw) {
  const v = vault.status();
  body.append(h('div.card',
    h('h3', 'Passphrase vault'),
    h('p.small', 'API keys and OAuth tokens are encrypted in your browser with AES-GCM (256-bit) using a key derived from your passphrase with PBKDF2-SHA256 (310,000 iterations). Only ciphertext is stored and synced; the passphrase is never saved or sent anywhere. If you forget it, re-enter your keys.'),
    h('p', 'Status: ', h('span.pill' + (v.setup ? (v.unlocked ? '.ok' : '.warn') : '.err'), v.setup ? (v.unlocked ? 'unlocked' : 'locked') : 'not set')),
  ));
  const card = body.lastChild;
  if (!v.setup) {
    const p1 = h('input', { type: 'password', placeholder: 'New passphrase (8+ characters)', autocomplete: 'new-password' });
    const p2 = h('input', { type: 'password', placeholder: 'Repeat passphrase', autocomplete: 'new-password' });
    card.append(h('div.grid2', p1, p2), h('div.row.end', { style: { marginTop: '10px' } }, h('button.btn.primary', { onclick: async () => {
      if (p1.value !== p2.value) return toast('Passphrases do not match', 'err');
      try { await vault.setup(p1.value); await db.resealAll(); invalidate(); updateNavFoot(); toast('Passphrase set; secrets encrypted', 'ok'); redraw(); } catch (e) { toast(e.message, 'err'); }
    } }, 'Set passphrase & encrypt')));
  } else if (!v.unlocked) {
    card.append(h('button.btn.primary', { onclick: async () => { if (await unlockPrompt()) redraw(); } }, 'Unlock'));
  } else {
    card.append(h('div.row', h('button.btn', { onclick: async () => { await vault.lock(); invalidate(); updateNavFoot(); toast('Locked'); redraw(); } }, 'Lock now'),
      h('span.small.muted', 'This device remembers the unlocked key (non-extractable) until you lock it.')));
  }
}

// ---------------- sync ----------------
async function sync(body, redraw) {
  const cfg = supa.getConfig() || {};
  const url = h('input', { type: 'url', value: cfg.url || '', placeholder: 'https://YOUR-PROJECT.supabase.co' });
  const anon = h('input', { type: 'password', value: cfg.anonKey || '', placeholder: 'anon / publishable key' });
  body.append(h('div.card', h('h3', '1 · Project'),
    h('p.small.muted', 'Create a free project at supabase.com, run the schema SQL below in the SQL editor, then paste the project URL and anon key (Project Settings → API). Stored in this browser\'s localStorage only.'),
    h('label.f', h('span', 'Supabase URL'), url), h('label.f', h('span', 'Anon key'), anon),
    h('div.row.end', cfg.url ? h('button.btn.danger.ghost', { onclick: () => { supa.setConfig(null); updateNavFoot(); toast('Supabase disconnected; local-only mode'); redraw(); } }, 'Disconnect') : null,
      h('button.btn.primary', { onclick: async () => { supa.setConfig({ url: url.value.trim().replace(/\/+$/, ''), anonKey: anon.value.trim() }); await supa.init(); toast('Saved', 'ok'); redraw(); } }, 'Save'))));
  body.append(h('div.card', h('h3', '2 · Database schema'), h('p.small.muted', 'Creates all tables (connectors, provider_keys, skills, conversations, messages, projects, project_files, routing, user_meta) with user_id and Row Level Security (auth.uid() = user_id).'),
    h('div.row', h('button.btn', { onclick: () => copyText(SCHEMA_SQL) }, '📋 Copy SQL'), h('a.btn', { href: './supabase/schema.sql', target: '_blank' }, 'Open schema.sql')),
    h('details', h('summary.small.muted', 'Show SQL'), h('pre.log', SCHEMA_SQL))));
  const authCard = h('div.card', h('h3', '3 · Account'));
  body.append(authCard);
  if (!supa.getClient()) { authCard.append(h('p.small.muted', cfg.url ? 'Connecting to Supabase…' : 'Save your project first. Until then Dado runs local-only (IndexedDB).')); if (cfg.url) setTimeout(() => supa.getClient() && redraw(), 1500); return; }
  const u = supa.getUser();
  if (!u) {
    const email = h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email' });
    const pass = h('input', { type: 'password', placeholder: 'password (or leave empty for a magic link)', autocomplete: 'current-password' });
    const run = (fn, msg) => async () => { try { await fn(); toast(msg, 'ok', 6000); redraw(); } catch (e) { toast(e.message, 'err', 7000); } };
    authCard.append(h('div.grid2', email, pass), h('div.row.end', { style: { marginTop: '10px' } },
      h('button.btn', { onclick: run(() => supa.magicLink(email.value), 'Magic link sent: check your email') }, 'Email me a magic link'),
      h('button.btn', { onclick: run(() => supa.signUp(email.value, pass.value), 'Account created. Confirm your email if required, then sign in.') }, 'Sign up'),
      h('button.btn.primary', { onclick: run(() => supa.signIn(email.value, pass.value), 'Signed in') }, 'Sign in')));
  } else {
    const status = h('span.small.muted');
    authCard.append(h('p', 'Signed in as ', h('strong', u.email)), h('p.small.muted', 'Changes are written through to Supabase as you work. "Sync now" merges both ways (newest wins) and pushes local-only data, e.g. what you created before connecting.'),
      h('div.row', h('button.btn.primary', { onclick: async () => { status.textContent = 'Syncing…'; try { const r = await supa.sync((s) => { status.textContent = 'Syncing ' + s + '…'; }); invalidate(); status.textContent = `Done: pulled ${r.pulled}, pushed ${r.pushed}.`; } catch (e) { status.textContent = e.message; } } }, '⇅ Sync to Supabase'),
        h('button.btn', { onclick: async () => { await supa.signOut(); redraw(); } }, 'Sign out'), status));
  }
}

// ---------------- network ----------------
async function network(body) {
  const s = getSettings();
  const proxy = h('input', { type: 'url', value: s.corsProxy, placeholder: 'https://dado-proxy.YOUR-NAME.workers.dev' });
  const all = h('input', { type: 'checkbox', checked: s.proxyAll });
  body.append(h('div.card', h('h3', 'CORS proxy'),
    h('p.small', 'Some APIs and MCP servers block calls from browsers (CORS). Deploy the included Cloudflare Worker (proxy/worker.js, see README) and paste its URL. Then tick "Use CORS proxy" on the providers/connectors that need it, or proxy everything.'),
    h('p.small.muted', 'Requests are sent as PROXY/?url=<encoded target>. The proxy sees your keys in transit; only use one you deployed yourself.'),
    h('label.f', h('span', 'Proxy URL'), proxy), h('label.switch', all, h('span.small', 'Send every API call through the proxy')),
    h('div.row.end', h('button.btn.primary', { onclick: () => { setSettings({ corsProxy: proxy.value.trim().replace(/\/+$/, ''), proxyAll: all.checked }); toast('Saved', 'ok'); } }, 'Save'))));
}

// ---------------- general ----------------
async function general(body) {
  const s = getSettings();
  const steps = h('input', { type: 'number', min: 1, max: 30, value: s.maxToolSteps });
  body.append(h('div.card', h('h3', 'Agent'),
    h('label.f', h('span', 'Max tool steps per message'), steps),
    h('div.row.end', h('button.btn.primary', { onclick: () => { setSettings({ maxToolSteps: Math.max(1, Math.min(30, +steps.value || 8)) }); toast('Saved', 'ok'); } }, 'Save'))));
  body.append(h('div.card', h('h3', 'Local data'),
    h('p.small.muted', 'Without Supabase, everything lives in this browser\'s IndexedDB. Clearing site data deletes it.'),
    h('div.row', h('button.btn', { onclick: exportJson }, '⬇ Export backup (JSON, secrets stay encrypted)'),
      h('button.btn.danger.ghost', { onclick: async () => { if (await confirmDialog('Erase all local data?', 'Deletes conversations, projects, skills, connectors and keys from this browser.', 'Erase')) { indexedDB.deleteDatabase('dado'); localStorage.clear(); location.reload(); } } }, 'Erase local data'))));
  body.append(h('p.small.muted', 'Dado prototype · static PWA · ', h('a', { href: 'https://github.com/ddr-ai/dado-ai', target: '_blank', rel: 'noopener' }, 'ddr-ai/dado-ai')));
}
async function exportJson() {
  const out = {};
  for (const s of db.STORES) out[s] = (await db.rawAll(s)).map((r) => { const c = { ...r }; delete c.secrets; return c; });
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `dado-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a); a.click(); a.remove();
}
