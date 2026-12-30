// Generic OAuth 2.0 Authorization Code + PKCE in a popup, token refresh, and MCP authorization discovery.
import { b64url, pfetch, httpError } from './util.js';

export const redirectUri = () => new URL('oauth-callback.html', location.href.split('#')[0]).href;

// Presets: the user supplies their own client ID (and secret where the provider insists on one).
export const OAUTH_PRESETS = {
  github: { label: 'GitHub', authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', scopes: 'repo read:user', apiBase: 'https://api.github.com', mcpUrl: 'https://api.githubcopilot.com/mcp/', signupUrl: 'https://github.com/signup', appsUrl: 'https://github.com/settings/developers', needsProxy: true, note: 'GitHub\'s token endpoint has no CORS: set a CORS proxy. GitHub OAuth Apps also need the client secret. A personal access token via a REST connector is simpler.' },
  google: { label: 'Google', authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', scopes: 'openid email profile https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly', apiBase: 'https://www.googleapis.com', signupUrl: 'https://accounts.google.com/signup', appsUrl: 'https://console.cloud.google.com/apis/credentials', extra: { access_type: 'offline', prompt: 'consent' }, note: 'Create a "Web application" OAuth client; add the redirect URI below. Web clients require the client secret.' },
  notion: { label: 'Notion', authUrl: 'https://api.notion.com/v1/oauth/authorize', tokenUrl: 'https://api.notion.com/v1/oauth/token', scopes: '', apiBase: 'https://api.notion.com/v1', signupUrl: 'https://www.notion.so/signup', appsUrl: 'https://www.notion.so/my-integrations', extra: { owner: 'user' }, tokenAuth: 'basic', needsProxy: true, defaultHeaders: { 'Notion-Version': '2022-06-28' }, note: 'Public integration required; token exchange uses Basic auth with the secret and needs the CORS proxy.' },
  slack: { label: 'Slack', authUrl: 'https://slack.com/oauth/v2/authorize', tokenUrl: 'https://slack.com/api/oauth.v2.access', scopes: '', userScopes: 'channels:read chat:write search:read', apiBase: 'https://slack.com/api', signupUrl: 'https://slack.com/get-started', appsUrl: 'https://api.slack.com/apps', needsProxy: true, note: 'Uses user_scope; enable PKCE in your Slack app or provide the client secret.' },
  spotify: { label: 'Spotify', authUrl: 'https://accounts.spotify.com/authorize', tokenUrl: 'https://accounts.spotify.com/api/token', scopes: 'user-read-private playlist-read-private user-read-playback-state', apiBase: 'https://api.spotify.com/v1', signupUrl: 'https://www.spotify.com/signup', appsUrl: 'https://developer.spotify.com/dashboard', note: 'Supports PKCE from the browser with no secret.' },
  microsoft: { label: 'Microsoft', authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scopes: 'offline_access User.Read Mail.Read Mail.Send Calendars.Read Files.Read', apiBase: 'https://graph.microsoft.com/v1.0', signupUrl: 'https://signup.live.com/', appsUrl: 'https://entra.microsoft.com/', note: 'Register as a "Single-page application" platform so PKCE works without a secret.' },
  discord: { label: 'Discord', authUrl: 'https://discord.com/oauth2/authorize', tokenUrl: 'https://discord.com/api/oauth2/token', scopes: 'identify guilds', apiBase: 'https://discord.com/api', signupUrl: 'https://discord.com/register', appsUrl: 'https://discord.com/developers/applications', needsProxy: true },
  dropbox: { label: 'Dropbox', authUrl: 'https://www.dropbox.com/oauth2/authorize', tokenUrl: 'https://api.dropboxapi.com/oauth2/token', scopes: '', apiBase: 'https://api.dropboxapi.com/2', signupUrl: 'https://www.dropbox.com/register', appsUrl: 'https://www.dropbox.com/developers/apps', extra: { token_access_type: 'offline' } },
  gitlab: { label: 'GitLab', authUrl: 'https://gitlab.com/oauth/authorize', tokenUrl: 'https://gitlab.com/oauth/token', scopes: 'api read_user', apiBase: 'https://gitlab.com/api/v4', signupUrl: 'https://gitlab.com/users/sign_up', appsUrl: 'https://gitlab.com/-/user_settings/applications' },
  custom: { label: 'Custom OAuth 2.0', authUrl: '', tokenUrl: '', scopes: '', apiBase: '' },
};

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

function waitForCode(state, popup, timeoutMs = 5 * 60e3) {
  return new Promise((resolve, reject) => {
    let bc;
    const finish = (fn, v) => { cleanup(); fn(v); };
    const handle = (d) => {
      if (!d || d.type !== 'dado-oauth' || d.state !== state) return;
      if (d.error) finish(reject, new Error(`Authorization denied: ${d.error_description || d.error}`));
      else finish(resolve, d.code);
    };
    const onMsg = (e) => { if (e.origin === location.origin) handle(e.data); };
    const onStorage = (e) => { if (e.key === 'dado-oauth-result' && e.newValue) { try { handle(JSON.parse(e.newValue)); } catch {} } };
    const timer = setTimeout(() => finish(reject, new Error('Sign-in timed out')), timeoutMs);
    const poll = setInterval(() => { if (popup && popup.closed) { setTimeout(() => finish(reject, new Error('Sign-in window was closed')), 800); clearInterval(poll); } }, 700);
    function cleanup() { clearTimeout(timer); clearInterval(poll); window.removeEventListener('message', onMsg); window.removeEventListener('storage', onStorage); try { bc && bc.close(); } catch {} }
    window.addEventListener('message', onMsg);
    window.addEventListener('storage', onStorage);
    try { bc = new BroadcastChannel('dado-oauth'); bc.onmessage = (e) => handle(e.data); } catch {}
  });
}

async function tokenRequest(cfg, params) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const body = new URLSearchParams(params);
  if (cfg.tokenAuth === 'basic' && cfg.clientSecret) headers.Authorization = 'Basic ' + btoa(`${cfg.clientId}:${cfg.clientSecret}`);
  else { body.set('client_id', cfg.clientId); if (cfg.clientSecret) body.set('client_secret', cfg.clientSecret); }
  if (cfg.resource) body.set('resource', cfg.resource);
  const res = await pfetch(cfg.tokenUrl, { method: 'POST', headers, body }, cfg.useProxy);
  if (!res.ok) throw await httpError(res, 'Token endpoint');
  const text = await res.text();
  let j; try { j = JSON.parse(text); } catch { j = Object.fromEntries(new URLSearchParams(text)); }
  if (j.error) throw new Error(`Token error: ${j.error_description || j.error}`);
  const access = j.access_token || j.authed_user?.access_token;
  if (!access) throw new Error('Token endpoint returned no access_token');
  return {
    access_token: access, refresh_token: j.refresh_token || j.authed_user?.refresh_token || params.refresh_token,
    token_type: j.token_type || 'Bearer', scope: j.scope,
    expires_at: j.expires_in ? Date.now() + (Number(j.expires_in) - 30) * 1000 : null,
  };
}

const PENDING = 'dado-oauth-pending', RESULT = 'dado-oauth-result';
/** Installed PWAs (iOS above all) can't hand a popup's result back, so they sign in by redirecting the app itself. */
export const isStandalone = () => !!(navigator.standalone || matchMedia?.('(display-mode: standalone)').matches);

function buildAuthUrl(cfg, state, challenge) {
  const u = new URL(cfg.authUrl);
  const qp = { response_type: 'code', client_id: cfg.clientId, redirect_uri: redirectUri(), state, code_challenge: challenge, code_challenge_method: 'S256' };
  if (cfg.scopes) qp.scope = cfg.scopes;
  if (cfg.userScopes) qp.user_scope = cfg.userScopes;
  if (cfg.resource) qp.resource = cfg.resource;
  Object.assign(qp, cfg.extra || {});
  for (const [k, v] of Object.entries(qp)) u.searchParams.set(k, v);
  return u.href;
}

/**
 * cfg: { authUrl, tokenUrl, clientId, clientSecret?, scopes, userScopes?, extra?, resource?, tokenAuth?, useProxy? }
 * ctx: what to finish after a redirect sign-in (e.g. { connectorId }). In redirect mode the page leaves and
 * this promise never settles; resumeRedirect() completes the sign-in when Dado loads again.
 */
export async function authorize(cfg, ctx = null) {
  if (!cfg.authUrl || !cfg.tokenUrl || !cfg.clientId) throw new Error('Authorization URL, token URL and client ID are required');
  const { verifier, challenge } = await pkce();
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const url = buildAuthUrl(cfg, state, challenge);
  const redirect = () => {
    localStorage.removeItem(RESULT);
    localStorage.setItem(PENDING, JSON.stringify({ state, verifier, cfg, ctx, back: location.hash || '#/connectors', t: Date.now() }));
    location.href = url;
    return new Promise(() => {});
  };
  if (ctx && isStandalone()) return redirect();
  const popup = window.open('about:blank', 'dado-oauth', 'width=520,height=720');
  if (!popup) { if (ctx) return redirect(); throw new Error('Popup blocked: allow popups for this site and try again.'); }
  try {
    popup.location.href = url;
    const code = await waitForCode(state, popup);
    try { popup.close(); } catch {}
    return await tokenRequest(cfg, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: verifier });
  } catch (e) { try { popup.close(); } catch {} throw e; }
}

/** After a redirect sign-in: exchanges the code. Returns { tokens, cfg, ctx } or null when nothing is pending. */
export async function resumeRedirect() {
  let p, r;
  try { p = JSON.parse(localStorage.getItem(PENDING) || 'null'); r = JSON.parse(localStorage.getItem(RESULT) || 'null'); } catch {}
  if (!p || !r || r.state !== p.state) { if (p && Date.now() - p.t > 15 * 60e3) localStorage.removeItem(PENDING); return null; }
  localStorage.removeItem(PENDING); localStorage.removeItem(RESULT);
  if (r.error) throw Object.assign(new Error(`Sign-in denied: ${r.error_description || r.error}`), { ctx: p.ctx });
  const tokens = await tokenRequest(p.cfg, { grant_type: 'authorization_code', code: r.code, redirect_uri: redirectUri(), code_verifier: p.verifier });
  return { tokens, cfg: p.cfg, ctx: p.ctx };
}

export async function refresh(cfg, tokens) {
  if (!tokens?.refresh_token) throw new Error('No refresh token; sign in again');
  return tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
}
export const expired = (t) => t && t.expires_at && Date.now() > t.expires_at;

// ---------- MCP authorization discovery (RFC 9728 + RFC 8414 + RFC 7591) ----------
async function getJson(url, useProxy) {
  try { const r = await pfetch(url, { headers: { Accept: 'application/json', 'MCP-Protocol-Version': '2025-06-18' } }, useProxy); if (r.ok) return await r.json(); } catch {}
  return null;
}
export async function discoverMcpAuth(serverUrl, wwwAuth, useProxy) {
  const su = new URL(serverUrl);
  let prm = null;
  const m = /resource_metadata="?([^",\s]+)"?/i.exec(wwwAuth || '');
  if (m) prm = await getJson(m[1], useProxy);
  if (!prm) prm = await getJson(`${su.origin}/.well-known/oauth-protected-resource${su.pathname.replace(/\/$/, '')}`, useProxy);
  if (!prm) prm = await getJson(`${su.origin}/.well-known/oauth-protected-resource`, useProxy);
  const asBase = prm?.authorization_servers?.[0] || su.origin;
  const au = new URL(asBase);
  const path = au.pathname.replace(/\/$/, '');
  let asm = null;
  for (const u of [`${au.origin}/.well-known/oauth-authorization-server${path}`, `${au.origin}/.well-known/openid-configuration${path}`, `${asBase.replace(/\/$/, '')}/.well-known/openid-configuration`, `${au.origin}/.well-known/oauth-authorization-server`]) {
    asm = await getJson(u, useProxy); if (asm) break;
  }
  if (!asm) asm = { authorization_endpoint: `${au.origin}/authorize`, token_endpoint: `${au.origin}/token`, registration_endpoint: `${au.origin}/register` };
  const out = {
    authUrl: asm.authorization_endpoint, tokenUrl: asm.token_endpoint, registrationUrl: asm.registration_endpoint,
    scopes: (prm?.scopes_supported || asm.scopes_supported || []).join(' '), resource: prm?.resource || serverUrl, useProxy,
  };
  return out;
}
export async function registerClient(regUrl, useProxy) {
  const res = await pfetch(regUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Dado', redirect_uris: [redirectUri()], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', client_uri: location.origin }),
  }, useProxy);
  if (!res.ok) throw await httpError(res, 'Dynamic client registration');
  const j = await res.json();
  return { clientId: j.client_id, clientSecret: j.client_secret };
}
