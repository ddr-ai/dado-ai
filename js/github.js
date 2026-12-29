// Push a project to GitHub with the REST "contents" API (one commit per file; creates the repo if needed).
import { utf8ToB64, httpError } from './util.js';

const API = 'https://api.github.com';

export async function pushToGitHub({ token, repo, files, message = 'Update from Dado', isPrivate = true, onProgress }) {
  if (!token) throw new Error('No GitHub token. Add a GitHub connector (OAuth or REST with a token) or paste one.');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const gh = async (path, init = {}) => {
    const r = await fetch(API + path, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
    return r;
  };
  const me = await gh('/user');
  if (!me.ok) throw await httpError(me, 'GitHub /user');
  const login = (await me.json()).login;
  let [owner, name] = repo.includes('/') ? repo.split('/') : [login, repo];
  name = name.trim().replace(/[^A-Za-z0-9._-]/g, '-');
  let r = await gh(`/repos/${owner}/${name}`);
  let info;
  if (r.status === 404) {
    onProgress?.(`Creating repository ${owner}/${name}…`);
    const path = owner === login ? '/user/repos' : `/orgs/${owner}/repos`;
    const c = await gh(path, { method: 'POST', body: JSON.stringify({ name, private: isPrivate, auto_init: true, description: 'Generated with Dado' }) });
    if (!c.ok) throw await httpError(c, 'Create repo');
    info = await c.json();
    await new Promise((res) => setTimeout(res, 1500));
  } else if (!r.ok) throw await httpError(r, 'GitHub repo');
  else info = await r.json();
  const branch = info.default_branch || 'main';
  const entries = Object.entries(files);
  let i = 0;
  for (const [path, content] of entries) {
    i++;
    onProgress?.(`(${i}/${entries.length}) ${path}`);
    const p = path.split('/').map(encodeURIComponent).join('/');
    const cur = await gh(`/repos/${owner}/${name}/contents/${p}?ref=${encodeURIComponent(branch)}`);
    let sha;
    if (cur.ok) { const j = await cur.json(); sha = j.sha; if (j.content && j.content.replace(/\n/g, '') === utf8ToB64(content)) continue; }
    const put = await gh(`/repos/${owner}/${name}/contents/${p}`, { method: 'PUT', body: JSON.stringify({ message: `${message}: ${path}`, content: utf8ToB64(content), branch, ...(sha ? { sha } : {}) }) });
    if (!put.ok) {
      const e = await httpError(put, path);
      if (/workflow/i.test(e.message)) e.message += ' (pushing .github/workflows files needs a token with the "workflow" scope)';
      throw e;
    }
  }
  return `https://github.com/${owner}/${name}`;
}
