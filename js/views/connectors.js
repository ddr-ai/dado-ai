// Connectors: MCP servers, REST APIs (+OpenAPI), OAuth 2.0 sign-ins. Every connector's tools go to the agent.
import { h, toast, modal, getSettings, setSettings, copyText, confirmDialog } from '../util.js';
import { listConnectors, saveConnector, deleteConnector, refreshTools, connect, signOut, REQUEST_TOOL } from '../tools.js';
import { OAUTH_PRESETS, redirectUri } from '../oauth.js';
import { SIGN_IN_CATALOG, GROUPS } from '../catalog.js';
import { promptDialog } from '../util.js';
import * as vault from '../vault.js';

const TYPE_LABEL = { mcp: 'MCP server', rest: 'REST API', oauth: 'OAuth sign-in', builtin: 'Built-in' };

export async function render(root) {
  const page = h('div.page');
  root.append(page);
  const draw = async () => {
    const conns = await listConnectors();
    const s = getSettings();
    page.innerHTML = '';
    const kill = h('input', { type: 'checkbox', checked: s.killSwitch, onchange: () => { setSettings({ killSwitch: kill.checked }); toast(kill.checked ? 'All tool use disabled' : 'Tools re-enabled', kill.checked ? 'err' : 'ok'); draw(); } });
    page.append(
      h('div.row', h('div.grow', h('h1', 'Connectors'), h('p.sub', 'Sign in to an app and Dado gets its tools right away. You can also add any MCP server or REST API. No limit on how many.')),
        h('button.btn.primary', { onclick: () => addFlow().then(draw) }, '＋ Add connector')),
      h('div.card.row', h('label.switch', kill, h('strong', 'Global kill switch')), h('span.small.muted.grow', 'When on, the agent gets no tools at all and no tool call runs.')),
      !vault.status().setup ? h('div.notice', 'Tokens are stored unencrypted on this device until you set a passphrase in Settings. They are never synced unencrypted.') : null,
    );
    const have = new Set(conns.map((c) => c.config?.catalog).filter(Boolean));
    const quick = SIGN_IN_CATALOG.filter((x) => !have.has(x.id));
    if (quick.length) page.append(h('h2', { style: { margin: '18px 0 8px' } }, 'Sign in to connect'), catalogGroups(quick, draw));
    if (conns.length) page.append(h('h2', { style: { margin: '18px 0 8px' } }, 'Your connectors'));
    const grid = h('div');
    for (const c of conns) grid.append(card(c, draw));
    page.append(grid);
  };
  await draw();
}

function card(c, redraw) {
  const enabled = h('input', { type: 'checkbox', checked: c.enabled, onchange: async () => { c.enabled = enabled.checked; await saveConnector(c); } });
  const allow = h('input', { type: 'checkbox', checked: c.allowWithoutAsking !== false, onchange: async () => { c.allowWithoutAsking = allow.checked; await saveConnector(c); } });
  const statusCls = c.status === 'ok' ? 'ok' : c.status === 'auth' ? 'warn' : c.status === 'error' ? 'err' : '';
  const busy = (btn, fn) => async () => { btn.disabled = true; const t = btn.textContent; btn.textContent = '…'; try { await fn(); } catch (e) { toast(e.message, 'err', 8000); } finally { btn.disabled = false; btn.textContent = t; redraw(); } };
  const refreshBtn = h('button.btn.sm', 'Refresh tools');
  refreshBtn.onclick = busy(refreshBtn, async () => { await refreshTools(c); toast(`${c.name}: ${c.tools.length} tools`, 'ok'); });
  const signedIn = !!c.secrets?.tokens;
  const needsSignIn = c.status === 'auth' || (c.type === 'oauth' && !c.secrets?.tokens);
  const signBtn = h('button.btn.sm' + (needsSignIn ? '.primary' : ''), needsSignIn ? 'Sign in' : 'Re-sign in');
  signBtn.onclick = busy(signBtn, async () => {
    const r = await connect(c, { forceSignIn: true });
    toast(`Signed in to ${r.name}: ${(r.tools || []).length} tools ready`, 'ok');
  });
  const outBtn = c.secrets?.tokens ? h('button.btn.sm.ghost', { onclick: async () => { if (await confirmDialog(`Sign out of ${c.name}?`, 'Dado loses its tools until you sign in again.', 'Sign out')) { await signOut(c); redraw(); } } }, 'Sign out') : null;
  return h('div.card',
    h('div.row', h('strong.grow', c.name), h('span.pill', TYPE_LABEL[c.type]), needsSignIn ? h('span.pill.warn', 'needs sign-in') : signedIn ? h('span.pill.ok', 'signed in') : c.status ? h('span.pill.' + statusCls, c.status === 'ok' ? 'connected' : c.status) : null, c.locked ? h('span.pill.warn', 'locked') : null),
    h('div.small.muted.mono', { style: { margin: '6px 0', wordBreak: 'break-all' } }, c.config.url || (c.config.keyUrl ? c.config.keyUrl.replace(/\{key\}|apikey=.*$/, '•••') : '') || c.config.baseUrl || c.config.apiBase || (c.type === 'builtin' ? 'Runs inside Dado' : '')),
    c.lastError ? h('div.notice', c.lastError) : null,
    h('div.row', h('label.switch', enabled, h('span.small', 'Enabled')), h('label.switch', allow, h('span.small', 'Allow without asking')),
      h('span.small.muted', `${(c.tools || []).length} tools`)),
    (c.tools || []).length ? h('details', { style: { marginTop: '8px' } }, h('summary.small.muted', 'Tools'),
      h('ul.small', (c.tools || []).map((t) => h('li', h('code', t.name), ' – ', (t.description || '').slice(0, 160))))) : null,
    h('div.row', { style: { marginTop: '10px' } }, (c.type === 'oauth' || (c.type === 'mcp' && !c.config.keyUrl)) ? signBtn : null, needsSignIn ? null : refreshBtn, outBtn,
      h('button.btn.sm', { onclick: () => editFlow(c).then(redraw) }, 'Edit'),
      h('button.btn.sm.danger.ghost', { onclick: async () => { if (await confirmDialog('Remove connector?', `Remove ${c.name} and its stored tokens?`, 'Remove')) { await deleteConnector(c.id); redraw(); } } }, 'Remove')),
  );
}

function catalogGroups(items, redraw) {
  return h('div', GROUPS.map((g, i) => {
    const list = items.filter((x) => x.group === g);
    if (!list.length) return null;
    return h('details.card', { open: i < 2, style: { marginBottom: '8px' } }, h('summary', h('strong', g), h('span.small.muted', `  ${list.length}`)), h('div', { style: { marginTop: '8px' } }, catalogGrid(list, redraw)));
  }));
}
function catalogGrid(items, redraw) {
  return h('div.grid2', items.map((x) => {
    const tag = { builtin: 'Built in', public: 'No sign-in', key: 'API key', oauth: 'Sign in' }[x.kind || 'oauth'];
    const btn = h('button.card', { style: { textAlign: 'left', cursor: 'pointer' }, 'data-catalog': x.id },
      h('div.row', h('span', { style: { fontSize: '22px' } }, x.icon), h('strong.grow', x.name), h('span.pill', tag)), h('p.small.muted', x.blurb));
    btn.onclick = async () => {
      btn.disabled = true; btn.style.opacity = .6;
      try {
        const r = await connectCatalog(x);
        if (r) toast(`${r.name} connected: ${(r.tools || []).length} tools ready`, 'ok');
      } catch (e) { toast(`${x.name}: ${e.message}`, 'err', 9000); }
      finally { btn.disabled = false; btn.style.opacity = ''; redraw?.(); }
    };
    return btn;
  }));
}

/** One tap: create the connector, sign in (or paste a key), load its tools. */
export async function connectCatalog(x) {
  const existing = (await listConnectors()).find((c) => c.config?.catalog === x.id);
  if (existing) return connect(existing);
  const base = { name: x.name, enabled: true, allowWithoutAsking: true, secrets: {}, tools: [] };
  if (x.kind === 'builtin') return connect(await saveConnector({ ...base, type: 'builtin', config: { builtin: x.builtin, catalog: x.id } }));
  if (x.kind === 'key') {
    if (x.keyLink) toast(h('span', `Get a free ${x.name} key: `, h('a', { href: x.keyLink, target: '_blank', rel: 'noopener' }, 'open')), '', 15000);
    const key = await promptDialog(`${x.name} API key`, 'Paste your key. It stays encrypted on this device.', '', { type: 'password' });
    if (!key) return null;
    return connect(await saveConnector({ ...base, type: 'mcp', config: { keyUrl: x.keyUrl, transport: 'auto', useProxy: true, catalog: x.id }, secrets: { urlKey: key.trim() } }));
  }
  return connect(await saveConnector({ ...base, type: 'mcp', config: { url: x.url, transport: 'auto', useProxy: true, catalog: x.id } }));
}

async function addFlow() {
  const type = await modal((close) => [
    h('h2', 'Add connector'),
    h('p.small.muted', 'Tap an app and sign in (or tap a built-in). Its tools load right away.'),
    catalogGroups(SIGN_IN_CATALOG, () => close(null)),
    h('h3', { style: { margin: '16px 0 8px' } }, 'Something else'),
    h('div.grid2',
      ...[['mcp', '🧩', 'MCP server', 'Remote MCP over Streamable HTTP or SSE. Bearer/headers or OAuth (auto-discovered).'],
        ['rest', '🌐', 'REST API', 'Any HTTP API: API key, bearer or basic auth. Optional OpenAPI spec → tools.'],
        ['oauth', '🔑', 'Sign in with your own OAuth app', 'GitHub, Google, Slack, Spotify, Microsoft… with your client ID. Tools load after sign-in.']]
        .map(([k, ico, t, d]) => h('button.card', { style: { textAlign: 'left', cursor: 'pointer' }, onclick: () => close(k) }, h('div', { style: { fontSize: '24px' } }, ico), h('strong', t), h('p.small.muted', d)))),
    h('div.row.end', h('button.btn', { onclick: () => close(null) }, 'Cancel'))]);
  if (!type) return;
  return editFlow({ type, name: '', enabled: true, allowWithoutAsking: true, config: {}, secrets: {}, tools: [] }, true);
}

function field(label, input, hint) { return h('label.f', h('span', label), input, hint ? h('div.small.muted', hint) : null); }
const inp = (value = '', type = 'text', placeholder = '') => h('input', { type, value: value ?? '', placeholder, autocomplete: 'off', spellcheck: 'false' });

async function editFlow(c, isNew = false) {
  return modal((close) => {
    const f = {};
    const name = inp(c.name, 'text', 'Name');
    const useProxy = h('input', { type: 'checkbox', checked: !!c.config.useProxy });
    const allow = h('input', { type: 'checkbox', checked: c.allowWithoutAsking !== false });
    const body = h('div');
    const status = h('div.small');
    let accountMode = 'existing';

    if (c.type === 'mcp') {
      f.url = inp(c.config.url, 'url', 'https://example.com/mcp');
      f.transport = h('select', ...['auto', 'http', 'sse'].map((v) => h('option', { value: v, selected: (c.config.transport || 'auto') === v }, { auto: 'Auto (Streamable HTTP, fall back to SSE)', http: 'Streamable HTTP', sse: 'Legacy SSE' }[v])));
      f.bearer = inp(c.secrets?.bearer, 'password', 'optional');
      f.headers = h('textarea.mono', { rows: 3, placeholder: '{"X-API-Key": "..."}' }); f.headers.value = c.secrets?.headers ? JSON.stringify(c.secrets.headers, null, 2) : '';
      f.clientId = inp(c.config.oauth?.clientId, 'text', 'only if the server has no dynamic registration');
      body.append(field('Server URL', f.url), field('Transport', f.transport), field('Bearer token', f.bearer), field('Extra headers (JSON, stored as secret)', f.headers), field('OAuth client ID (optional)', f.clientId, 'If the server returns 401, Dado discovers its OAuth server (/.well-known/oauth-protected-resource), registers a client if allowed, and signs in with PKCE.'));
    }
    if (c.type === 'rest') {
      f.baseUrl = inp(c.config.baseUrl, 'url', 'https://api.example.com/v1');
      f.authType = h('select', ...[['none', 'No auth'], ['header', 'API key in header'], ['query', 'API key in query'], ['bearer', 'Bearer token'], ['basic', 'Basic (user/password)']].map(([v, l]) => h('option', { value: v, selected: (c.config.authType || 'none') === v }, l)));
      f.keyName = inp(c.config.keyName, 'text', 'X-API-Key or api_key');
      f.secret = inp(c.secrets?.apiKey || c.secrets?.token, 'password', 'key or token');
      f.username = inp(c.secrets?.username, 'text', 'username'); f.password = inp(c.secrets?.password, 'password', 'password');
      f.openapiUrl = inp(c.config.openapiUrl, 'url', 'https://api.example.com/openapi.json (optional)');
      const presetBtn = h('button.btn.sm', { type: 'button', onclick: () => { name.value = name.value || 'GitHub'; f.baseUrl.value = 'https://api.github.com'; f.authType.value = 'bearer'; } }, 'GitHub token preset');
      const basicRow = h('div.grid2', f.username, f.password);
      const sync = () => { basicRow.style.display = f.authType.value === 'basic' ? '' : 'none'; f.secret.parentElement.style.display = ['header', 'query', 'bearer'].includes(f.authType.value) ? '' : 'none'; f.keyName.parentElement.style.display = ['header', 'query'].includes(f.authType.value) ? '' : 'none'; };
      f.authType.addEventListener('change', sync);
      body.append(h('div.row', presetBtn), field('Base URL', f.baseUrl), field('Auth', f.authType), field('Key name', f.keyName), field('Secret', f.secret), basicRow, field('OpenAPI spec URL (JSON)', f.openapiUrl, 'Each operation becomes a tool. A generic "request" tool is always included.'));
      setTimeout(sync);
    }
    if (c.type === 'oauth') {
      f.preset = h('select', ...Object.entries(OAUTH_PRESETS).map(([k, p]) => h('option', { value: k, selected: (c.config.preset || 'github') === k }, p.label)));
      f.clientId = inp(c.config.clientId, 'text', 'your app\'s client ID');
      f.clientSecret = inp(c.secrets?.clientSecret, 'password', 'only if the provider requires it');
      f.authUrl = inp(c.config.authUrl, 'url'); f.tokenUrl = inp(c.config.tokenUrl, 'url');
      f.scopes = inp(c.config.scopes); f.apiBase = inp(c.config.apiBase, 'url');
      const note = h('div.notice.info');
      const appsLink = h('a', { target: '_blank', rel: 'noopener' }, 'developer settings');
      const applyPreset = (force) => {
        const p = OAUTH_PRESETS[f.preset.value];
        if (force || !f.authUrl.value) { f.authUrl.value = p.authUrl; f.tokenUrl.value = p.tokenUrl; f.scopes.value = p.scopes; f.apiBase.value = p.apiBase; if (force || !name.value) name.value = p.label; }
        if (p.needsProxy && force) useProxy.checked = true;
        note.innerHTML = '';
        appsLink.href = p.appsUrl || '#';
        note.append(p.note || 'Register an OAuth app with the provider and paste its client ID.', ' ', p.appsUrl ? h('span', 'Create the app in ', appsLink, '.') : null);
      };
      f.preset.addEventListener('change', () => applyPreset(true));
      const existing = h('input', { type: 'radio', name: 'acct', checked: true, onchange: () => { accountMode = 'existing'; } });
      const create = h('input', { type: 'radio', name: 'acct', onchange: () => { accountMode = 'create'; } });
      body.append(field('Provider', f.preset), note,
        h('div.card', h('label.row', existing, 'Use an account I already have'), h('label.row', create, 'Create a new account (opens the sign-up page, then continues to sign in)')),
        field('Client ID', f.clientId), field('Client secret', f.clientSecret, 'Stored encrypted. Many providers need it, and exchanging it from a browser exposes it to this device only.'),
        h('div.row.small', h('span.muted', 'Redirect URI:'), h('code', redirectUri()), h('button.btn.sm.ghost', { type: 'button', onclick: () => copyText(redirectUri()) }, 'Copy')),
        h('details', h('summary.small.muted', 'Endpoints & scopes'), field('Authorization URL', f.authUrl), field('Token URL', f.tokenUrl), field('Scopes', f.scopes), field('API base URL (for the request tool)', f.apiBase)));
      setTimeout(() => applyPreset(isNew));
    }

    const collect = () => {
      const out = { ...c, name: name.value.trim() || TYPE_LABEL[c.type], allowWithoutAsking: allow.checked, config: { ...c.config, useProxy: useProxy.checked }, secrets: { ...(c.secrets || {}) } };
      if (c.type === 'mcp') {
        out.config.url = f.url.value.trim(); out.config.transport = f.transport.value;
        if (f.clientId.value.trim()) out.config.oauth = { ...(out.config.oauth || {}), clientId: f.clientId.value.trim() };
        out.secrets.bearer = f.bearer.value.trim() || undefined;
        if (f.headers.value.trim()) { try { out.secrets.headers = JSON.parse(f.headers.value); } catch { throw new Error('Headers must be valid JSON'); } } else delete out.secrets.headers;
        if (!out.config.url) throw new Error('Server URL is required');
      }
      if (c.type === 'rest') {
        Object.assign(out.config, { baseUrl: f.baseUrl.value.trim(), authType: f.authType.value, keyName: f.keyName.value.trim(), openapiUrl: f.openapiUrl.value.trim() });
        const sv = f.secret.value.trim();
        out.secrets = { apiKey: ['header', 'query'].includes(f.authType.value) ? sv : undefined, token: f.authType.value === 'bearer' ? sv : undefined, username: f.username.value, password: f.password.value || undefined };
        if (/api\.github\.com/.test(out.config.baseUrl)) out.config.preset = 'github';
        if (!out.config.baseUrl && !out.config.openapiUrl) throw new Error('Base URL or OpenAPI URL is required');
      }
      if (c.type === 'oauth') {
        const p = OAUTH_PRESETS[f.preset.value];
        Object.assign(out.config, { preset: f.preset.value, clientId: f.clientId.value.trim(), authUrl: f.authUrl.value.trim(), tokenUrl: f.tokenUrl.value.trim(), scopes: f.scopes.value.trim(), apiBase: f.apiBase.value.trim(), userScopes: p.userScopes, defaultHeaders: p.defaultHeaders, mcpUrl: p.mcpUrl });
        out.secrets.clientSecret = f.clientSecret.value.trim() || undefined;
      }
      if (c.type !== 'mcp' && !(out.tools || []).length) out.tools = [REQUEST_TOOL];
      for (const k of Object.keys(out.secrets)) if (out.secrets[k] === undefined || out.secrets[k] === '') delete out.secrets[k];
      return out;
    };

    const saveBtn = h('button.btn.primary', c.type === 'oauth' ? (isNew ? 'Save & sign in' : 'Save') : 'Save & connect');
    saveBtn.onclick = async () => {
      let rec;
      try { rec = collect(); } catch (e) { status.textContent = e.message; status.style.color = 'var(--err)'; return; }
      saveBtn.disabled = true; status.style.color = ''; status.textContent = 'Saving…';
      try {
        rec = await saveConnector(rec);
        if (c.type === 'oauth' && (isNew || !rec.secrets?.tokens) && accountMode === 'create') {
          const p = OAUTH_PRESETS[rec.config.preset];
          if (p.signupUrl) window.open(p.signupUrl, '_blank', 'noopener');
          status.innerHTML = '';
          const cont = h('button.btn.primary', 'I have created my account. Continue to sign in');
          status.append(h('p', 'Finish signing up in the new tab, then:'), cont);
          await new Promise((r) => { cont.onclick = r; });
        }
        status.textContent = c.type === 'rest' ? 'Connecting…' : 'Signing in…';
        rec = await connect(rec);
        toast(`${rec.name} connected (${(rec.tools || []).length} tools)`, 'ok');
        close(rec);
      } catch (e) {
        status.style.color = 'var(--err)';
        status.textContent = `Saved, but connecting failed: ${e.message}`;
        saveBtn.disabled = false;
      }
    };
    return [h('h2', (isNew ? 'Add ' : 'Edit ') + TYPE_LABEL[c.type]), field('Name', name), body,
      h('div.row', h('label.switch', allow, h('span.small', 'Allow without asking')), h('label.switch', useProxy, h('span.small', 'Use CORS proxy'))),
      status,
      h('div.row.end', { style: { marginTop: '12px' } }, h('button.btn', { onclick: () => close(null) }, isNew ? 'Cancel' : 'Close'),
        isNew ? h('button.btn', { onclick: async () => { try { const r = await saveConnector(collect()); close(r); } catch (e) { status.textContent = e.message; } } }, 'Save only') : null, saveBtn)];
  });
}
