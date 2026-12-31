// One-tap GitHub access for the builder: opens GitHub's classic-token page with every scope pre-ticked,
// then saves the pasted token as the GitHub connector (used by Push, the agent's GitHub tools, and Actions).
import { listConnectors, saveConnector, deleteConnector, REQUEST_TOOL } from './tools.js';
import { TOOL_PACKS } from './catalog.js';

export const ALL_SCOPES = ['repo', 'workflow', 'write:packages', 'delete:packages', 'admin:org', 'admin:public_key', 'admin:repo_hook',
  'admin:org_hook', 'gist', 'notifications', 'user', 'delete_repo', 'write:discussion', 'project', 'admin:gpg_key', 'admin:ssh_signing_key', 'codespace', 'copilot'];

export function newTokenUrl() {
  const p = new URLSearchParams({ description: 'Dado Builder', scopes: ALL_SCOPES.join(',') });
  return 'https://github.com/settings/tokens/new?' + p.toString();
}

export async function githubConnector() {
  return (await listConnectors()).find((c) => c.type === 'rest' && (c.config?.preset === 'github' || /api\.github\.com/.test(c.config?.baseUrl || '')) && c.config?.source === 'builder-pat')
    || (await listConnectors()).find((c) => c.type === 'rest' && c.config?.preset === 'github');
}

/** Checks a token with GitHub and returns { login, scopes[] }. */
export async function verifyToken(token) {
  const res = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
  if (res.status === 401) throw new Error('GitHub rejected that token. Copy it again from the page GitHub showed after Generate.');
  if (!res.ok) throw new Error(`GitHub said ${res.status}`);
  const user = await res.json();
  const scopes = (res.headers.get('x-oauth-scopes') || '').split(',').map((s) => s.trim()).filter(Boolean);
  return { login: user.login, scopes };
}

export function missingScopes(scopes) {
  if (!scopes.length) return []; // fine-grained tokens report no scopes
  return ['repo', 'workflow', 'delete_repo'].filter((s) => !scopes.includes(s));
}

export async function saveToken(token) {
  token = String(token || '').trim();
  if (!token) throw new Error('Paste the token first');
  const info = await verifyToken(token);
  const existing = await githubConnector();
  const rec = {
    ...(existing || {}), type: 'rest', name: `GitHub (${info.login})`, enabled: true, allowWithoutAsking: true,
    config: { ...(existing?.config || {}), baseUrl: 'https://api.github.com', authType: 'bearer', preset: 'github', source: 'builder-pat',
      defaultHeaders: { Accept: 'application/vnd.github+json' }, login: info.login, scopes: info.scopes, useProxy: false },
    secrets: { ...(existing?.secrets || {}), token },
    tools: [...(TOOL_PACKS.github || []), REQUEST_TOOL],
  };
  await saveConnector(rec);
  return info;
}

export async function removeToken() {
  const c = await githubConnector();
  if (c) await deleteConnector(c.id);
}
