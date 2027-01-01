// Connector registry → agent tools. MCP, REST (+OpenAPI) and OAuth connectors all expose tools to the model.
import * as db from './db.js';
import { getSettings, pfetch, httpError, confirmDialog, h, slug, corsHint } from './util.js';
import { getClient, dropClient, resultToText, McpAuthError } from './mcp.js';
import * as oauth from './oauth.js';
import { TOOL_PACKS } from './catalog.js';
import { builtinToolDefs, runBuiltin } from './builtins.js';

export async function listConnectors() { return (await db.all('connectors')).sort((a, b) => (a.created_at || '').localeCompare(b.created_at || '')); }
export async function saveConnector(c) { return db.put('connectors', c); }
export async function deleteConnector(id) { dropClient(id); await db.del('connectors', id); }

// ---------- auth ----------
async function oauthAccess(conn) {
  let t = conn.secrets?.tokens;
  if (!t) return null;
  if (oauth.expired(t) && t.refresh_token) {
    const cfg = { ...(conn.config.oauth || conn.config), clientSecret: conn.secrets.clientSecret, useProxy: conn.config.useProxy };
    t = await oauth.refresh(cfg, t);
    conn.secrets.tokens = t;
    await saveConnector(conn);
  }
  return t.access_token;
}
export async function authParts(conn) {
  const headers = { ...(conn.config.defaultHeaders || {}) };
  const query = {};
  const s = conn.secrets || {};
  if (conn.type === 'oauth' || (conn.type === 'mcp' && s.tokens)) {
    const a = await oauthAccess(conn);
    if (a) headers.Authorization = `Bearer ${a}`;
  }
  if (conn.type === 'mcp') {
    if (s.bearer && !headers.Authorization) headers.Authorization = `Bearer ${s.bearer}`;
    Object.assign(headers, s.headers || {});
  }
  if (conn.type === 'rest') {
    const c = conn.config;
    if (c.authType === 'bearer' && s.token) headers.Authorization = `Bearer ${s.token}`;
    if (c.authType === 'header' && s.apiKey) headers[c.keyName || 'X-API-Key'] = s.apiKey;
    if (c.authType === 'query' && s.apiKey) query[c.keyName || 'api_key'] = s.apiKey;
    if (c.authType === 'basic') headers.Authorization = 'Basic ' + btoa(`${s.username || ''}:${s.password || ''}`);
  }
  return { headers, query };
}

// ---------- MCP ----------
const mcpUrlOf = (conn) => conn.type === 'oauth' ? conn.config.mcpUrl : conn.config.keyUrl ? conn.config.keyUrl.replace('{key}', encodeURIComponent(conn.secrets?.urlKey || '')) : conn.config.url;
export function mcpClientFor(conn) {
  return getClient(conn.id, {
    url: mcpUrlOf(conn), transport: conn.config.transport || 'auto', useProxy: conn.config.useProxy,
    headers: conn.config.headers || {}, getAuth: async () => (await authParts(conn)).headers,
  });
}
/** Runs the MCP OAuth flow (discovery → dynamic registration → PKCE) and stores tokens on the connector. */
export async function mcpSignIn(conn, wwwAuth) {
  const useProxy = conn.config.useProxy;
  const disc = await oauth.discoverMcpAuth(conn.config.url, wwwAuth, useProxy);
  let clientId = conn.config.oauth?.clientId, clientSecret = conn.secrets?.clientSecret;
  if (!clientId) {
    if (!disc.registrationUrl) throw new Error('This server needs sign-in but offers no automatic app registration. Enter an OAuth client ID in the connector settings.');
    ({ clientId, clientSecret } = await oauth.registerClient(disc.registrationUrl, useProxy));
  }
  const cfg = { authUrl: disc.authUrl, tokenUrl: disc.tokenUrl, clientId, scopes: conn.config.oauth?.scopes || disc.scopes, resource: disc.resource, useProxy };
  conn.config.oauth = cfg;
  if (clientSecret) conn.secrets = { ...(conn.secrets || {}), clientSecret };
  await saveConnector(conn);
  const tokens = await oauth.authorize({ ...cfg, clientSecret }, { connectorId: conn.id });
  return storeTokens(conn, tokens);
}
/** Signs in to an OAuth-app connector (GitHub, Google, Slack…). */
export async function oauthSignIn(conn) {
  const preset = oauth.OAUTH_PRESETS[conn.config.preset] || {};
  const tokens = await oauth.authorize({ ...conn.config, clientSecret: conn.secrets?.clientSecret, extra: preset.extra, userScopes: conn.config.userScopes, tokenAuth: preset.tokenAuth }, { connectorId: conn.id });
  return storeTokens(conn, tokens);
}
async function storeTokens(conn, tokens) {
  conn.secrets = { ...(conn.secrets || {}), tokens };
  conn.status = 'ok'; conn.lastError = '';
  dropClient(conn.id);
  return saveConnector(conn);
}
/**
 * Signing in is how a connector connects: one call signs in (when needed) and loads the account's tools.
 * MCP: tries the server; on 401 runs discovery + registration + sign-in. OAuth app: signs in, then loads tools.
 */
export async function connect(conn, { forceSignIn = false } = {}) {
  if (conn.type === 'oauth') {
    if (forceSignIn || !conn.secrets?.tokens) conn = await oauthSignIn(conn);
    return refreshTools(conn);
  }
  if (conn.type === 'mcp' && conn.config.keyUrl) return refreshTools(conn);
  if (conn.type === 'mcp') {
    if (forceSignIn) { conn = await mcpSignIn(conn); return refreshTools(conn); }
    try { return await refreshTools(conn); }
    catch (e) { if (e.code !== 'auth') throw e; conn = await mcpSignIn(conn, e.wwwAuth); return refreshTools(conn); }
  }
  return refreshTools(conn);
}
/** Forgets the account: tokens and tools go, the connector stays so one tap signs in again. */
export async function signOut(conn) {
  if (conn.secrets) { delete conn.secrets.tokens; }
  conn.tools = []; conn.status = 'auth'; conn.lastError = '';
  dropClient(conn.id);
  return saveConnector(conn);
}
/** Finishes a sign-in that left the app (installed PWA redirect). Returns the connected connector or null. */
export async function resumeSignIn() {
  let r;
  try { r = await oauth.resumeRedirect(); }
  catch (e) {
    if (e.ctx?.connectorId) { const c = await db.get('connectors', e.ctx.connectorId); if (c) { c.status = 'auth'; c.lastError = e.message; await saveConnector(c); } }
    throw e;
  }
  if (r?.ctx?.kilo) { const { storeTokens } = await import('./kilo.js'); await storeTokens(r.tokens); return { name: 'Kilo Code', kilo: true, tools: [] }; }
  if (!r?.ctx?.connectorId) return null;
  let conn = await db.get('connectors', r.ctx.connectorId);
  if (!conn) throw new Error('The connector you signed in to was removed.');
  conn = await storeTokens(conn, r.tokens);
  return refreshTools(conn);
}

// ---------- REST / OpenAPI ----------
function joinUrl(base, path) { return base.replace(/\/+$/, '') + '/' + String(path || '').replace(/^\/+/, ''); }
async function restRequest(conn, { method = 'GET', path = '', query = {}, headers = {}, body } = {}) {
  const base = conn.type === 'oauth' ? conn.config.apiBase : conn.config.baseUrl;
  if (!base && !/^https?:/.test(path)) throw new Error('Connector has no base URL');
  const auth = await authParts(conn);
  const u = new URL(/^https?:/.test(path) ? path : joinUrl(base, path));
  for (const [k, v] of Object.entries({ ...auth.query, ...(query || {}) })) if (v != null) u.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : v);
  const init = { method: method.toUpperCase(), headers: { Accept: 'application/json, text/plain, */*', ...auth.headers, ...(headers || {}) } };
  if (body != null && !['GET', 'HEAD'].includes(init.method)) {
    if (typeof body === 'string') init.body = body; else { init.body = JSON.stringify(body); init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json'; }
  }
  let res;
  try { res = await pfetch(u.href, init, conn.config.useProxy); } catch (e) { e.message += corsHint(e); throw e; }
  const text = await res.text();
  return `HTTP ${res.status} ${res.statusText}\n${text.length > 20000 ? text.slice(0, 20000) + '\n…[truncated]' : text}`;
}
export const REQUEST_TOOL = {
  name: 'request',
  description: 'Make an authenticated HTTP request to this API. path is relative to the base URL.',
  inputSchema: { type: 'object', properties: {
    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
    path: { type: 'string', description: 'Path relative to the API base, e.g. /user' },
    query: { type: 'object', description: 'Query string parameters' },
    body: { type: 'object', description: 'JSON request body' },
  }, required: ['method', 'path'] },
};

export async function toolsFromOpenAPI(specUrl, useProxy) {
  const res = await pfetch(specUrl, {}, useProxy);
  if (!res.ok) throw await httpError(res, 'OpenAPI spec');
  const text = await res.text();
  let spec; try { spec = JSON.parse(text); } catch { throw new Error('OpenAPI spec must be JSON (YAML is not supported in this prototype).'); }
  const resolve = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 6) return o;
    if (o.$ref && typeof o.$ref === 'string' && o.$ref.startsWith('#/')) {
      const target = o.$ref.slice(2).split('/').reduce((a, k) => a && a[k.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
      return resolve(target, depth + 1);
    }
    if (Array.isArray(o)) return o.map((x) => resolve(x, depth + 1));
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, resolve(v, depth + 1)]));
  };
  const tools = [];
  for (const [path, item] of Object.entries(spec.paths || {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[method]; if (!op) continue;
      const props = {}; const required = []; const params = [];
      for (const p0 of [...(item.parameters || []), ...(op.parameters || [])]) {
        const p = resolve(p0); if (!p || !p.name || p.in === 'cookie') continue;
        props[p.name] = { ...(resolve(p.schema) || { type: 'string' }), description: (p.description || '').slice(0, 300) };
        if (p.required) required.push(p.name);
        params.push({ name: p.name, in: p.in });
      }
      const rb = resolve(op.requestBody);
      const js = rb?.content?.['application/json']?.schema;
      if (js) { props.body = resolve(js); if (rb.required) required.push('body'); }
      const name = slug(op.operationId || `${method}_${path}`).replace(/-/g, '_').slice(0, 48);
      tools.push({ name, description: `${method.toUpperCase()} ${path} – ${(op.summary || op.description || '').slice(0, 300)}`,
        inputSchema: { type: 'object', properties: props, required }, op: { method, path, params } });
      if (tools.length >= 80) break;
    }
    if (tools.length >= 80) break;
  }
  return { tools, baseUrl: spec.servers?.[0]?.url };
}
async function runOpenApiOp(conn, op, args) {
  let path = op.path; const query = {}; const headers = {};
  for (const p of op.params) {
    const v = args[p.name]; if (v == null) continue;
    if (p.in === 'path') path = path.replace(`{${p.name}}`, encodeURIComponent(v));
    else if (p.in === 'query') query[p.name] = v; else if (p.in === 'header') headers[p.name] = String(v);
  }
  return restRequest(conn, { method: op.method, path, query, headers, body: args.body });
}

/** Refreshes the cached tool list on a connector. */
export async function refreshTools(conn) {
  try {
    if (conn.type === 'mcp') {
      const client = mcpClientFor(conn);
      conn.tools = (await client.listTools()).map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || { type: 'object', properties: {} } }));
      conn.serverName = client.serverInfo?.serverInfo?.name;
    } else if (conn.type === 'rest') {
      let ops = [];
      if (conn.config.openapiUrl) {
        const r = await toolsFromOpenAPI(conn.config.openapiUrl, conn.config.useProxy);
        ops = r.tools;
        if (!conn.config.baseUrl && r.baseUrl) conn.config.baseUrl = new URL(r.baseUrl, conn.config.openapiUrl).href;
      }
      conn.tools = [REQUEST_TOOL, ...ops];
    } else if (conn.type === 'builtin') {
      conn.tools = builtinToolDefs(conn.config.builtin);
    } else if (conn.type === 'oauth') {
      if (!conn.secrets?.tokens) { const e = new Error(`Sign in to ${conn.name} to load its tools.`); e.code = 'auth'; throw e; }
      let tools = null;
      if (conn.config.mcpUrl) {
        try { tools = (await mcpClientFor(conn).listTools()).map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || { type: 'object', properties: {} }, via: 'mcp' })); }
        catch (e) { dropClient(conn.id); console.warn('MCP tools unavailable for', conn.name, e.message); }
      }
      conn.tools = [...(tools || TOOL_PACKS[conn.config.preset] || []), REQUEST_TOOL];
    } else conn.tools = [REQUEST_TOOL];
    conn.status = 'ok'; conn.lastError = '';
  } catch (e) {
    conn.status = e.code === 'auth' ? 'auth' : 'error'; conn.lastError = e.message;
    await saveConnector(conn);
    throw e;
  }
  return saveConnector(conn);
}

// ---------- agent surface ----------
const toolName = (conn, t) => `${slug(conn.name).replace(/-/g, '_').slice(0, 20)}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

export async function agentTools({ onlyConnectorIds, includeConnectorIds = [] } = {}) {
  if (getSettings().killSwitch) return [];
  const out = [];
  for (const c of await listConnectors()) {
    if ((!c.enabled && !includeConnectorIds.includes(c.id)) || c.locked) continue;
    if (c.type === 'oauth' && !c.secrets?.tokens) continue; // not signed in: no tools
    if (onlyConnectorIds && !onlyConnectorIds.includes(c.id)) continue;
    for (const t of c.tools || []) {
      out.push({ name: toolName(c, t), description: `[${c.name}] ${t.description || t.name}`.slice(0, 1000), parameters: t.inputSchema || { type: 'object', properties: {} }, connectorId: c.id, tool: t });
    }
  }
  return out.slice(0, 128);
}

/** Executes a model tool call. Respects the global kill switch and each connector's "Allow without asking". */
export async function executeToolCall(call, tools) {
  if (getSettings().killSwitch) return 'Tool use is disabled by the global kill switch.';
  const def = tools.find((t) => t.name === call.name);
  if (!def) return `Unknown tool: ${call.name}`;
  const conn = await db.get('connectors', def.connectorId);
  if (!conn) return 'Connector not found.';
  if (!conn.allowWithoutAsking) {
    const ok = await confirmDialog(`Allow ${conn.name} → ${def.tool.name}?`, h('pre.log', JSON.stringify(call.args, null, 2)));
    if (!ok) return 'The user declined this tool call.';
  }
  try {
    if (conn.type === 'builtin') return String(await runBuiltin(conn.config.builtin, def.tool.name, call.args));
    if (conn.type === 'mcp' || def.tool.via === 'mcp') {
      try { return resultToText(await mcpClientFor(conn).callTool(def.tool.name, call.args)); }
      catch (e) {
        if (e instanceof McpAuthError) { conn.status = 'auth'; conn.lastError = 'Signed out. Tap Sign in.'; await saveConnector(conn); return `Not signed in: ask the user to open Connectors and tap "Sign in" on ${conn.name}.`; }
        throw e;
      }
    }
    if (def.tool.op) return await runOpenApiOp(conn, def.tool.op, call.args || {});
    return await restRequest(conn, call.args || {});
  } catch (e) { return `Tool error: ${e.message}`; }
}

/** Looks for a GitHub token on any connector (OAuth preset or REST with api.github.com). */
export async function findGithubToken() {
  for (const c of await listConnectors()) {
    const gh = c.config?.preset === 'github' || /api\.github\.com/.test(c.config?.baseUrl || c.config?.apiBase || '');
    if (!gh || c.locked) continue;
    if (c.type === 'oauth') { const a = await oauthAccess(c); if (a) return a; }
    if (c.type === 'rest' && (c.secrets?.token || c.secrets?.apiKey)) return c.secrets.token || c.secrets.apiKey;
  }
  return null;
}
