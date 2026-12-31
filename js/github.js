// GitHub for the builder: push a whole project as ONE commit (git data API; creates the repo if needed),
// then watch the Actions run that builds the app and return the release downloads (APK / IPA).
import { utf8ToB64, httpError } from './util.js';

const API = 'https://api.github.com';
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Aborted', 'AbortError')); }, { once: true }); });

function client(token) {
  if (!token) throw new Error('No GitHub token. Open Builder → GitHub access and tap Get token, or add a GitHub connector.');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const gh = (path, init = {}) => fetch(path.startsWith('http') ? path : API + path, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
  const json = async (path, init, label) => { const r = await gh(path, init); if (!r.ok) throw await httpError(r, label || path); return r.status === 204 ? null : r.json(); };
  return { gh, json };
}

const workflowHint = (e) => { if (/workflow/i.test(e.message)) e.message += ' (pushing .github/workflows files needs a token with the "workflow" scope)'; return e; };

/** Pushes files as one commit. Returns { url, owner, name, branch, sha, changed }. */
export async function pushProject({ token, repo, files, message = 'Update from Dado', isPrivate = true, onProgress }) {
  const { gh, json } = client(token);
  const login = (await json('/user', {}, 'GitHub /user')).login;
  let [owner, name] = repo.includes('/') ? repo.split('/') : [login, repo];
  name = name.trim().replace(/[^A-Za-z0-9._-]/g, '-');
  let r = await gh(`/repos/${owner}/${name}`);
  let info;
  if (r.status === 404) {
    onProgress?.(`Creating repository ${owner}/${name}…`);
    info = await json(owner === login ? '/user/repos' : `/orgs/${owner}/repos`, { method: 'POST', body: JSON.stringify({ name, private: isPrivate, auto_init: true, description: 'Generated with Dado' }) }, 'Create repo');
    await sleep(1500);
  } else if (!r.ok) throw await httpError(r, 'GitHub repo');
  else info = await r.json();
  const branch = info.default_branch || 'main';
  const R = `/repos/${owner}/${name}`;

  let ref = await gh(`${R}/git/ref/heads/${encodeURIComponent(branch)}`);
  for (let i = 0; i < 4 && !ref.ok; i++) {
    if (i === 0 && (ref.status === 409 || ref.status === 404)) {
      // Empty repository: make a first commit so there is a branch to build on.
      await json(`${R}/contents/README.md`, { method: 'PUT', body: JSON.stringify({ message: 'Initial commit', content: utf8ToB64(`# ${name}\n`), branch }) }, 'Init repo');
    }
    await sleep(1200);
    ref = await gh(`${R}/git/ref/heads/${encodeURIComponent(branch)}`);
  }
  if (!ref.ok) throw await httpError(ref, 'GitHub branch');
  const parent = (await ref.json()).object.sha;
  const parentCommit = await json(`${R}/git/commits/${parent}`, {}, 'GitHub commit');
  const entries = Object.entries(files);
  onProgress?.(`Uploading ${entries.length} file(s) as one commit…`);
  const tree = await json(`${R}/git/trees`, { method: 'POST', body: JSON.stringify({ base_tree: parentCommit.tree.sha, tree: entries.map(([path, content]) => ({ path, mode: '100644', type: 'blob', content: String(content) })) }) }, 'GitHub tree');
  if (tree.sha === parentCommit.tree.sha) { onProgress?.('No changes to push'); return { url: `https://github.com/${owner}/${name}`, owner, name, branch, sha: parent, changed: false }; }
  const commit = await json(`${R}/git/commits`, { method: 'POST', body: JSON.stringify({ message, tree: tree.sha, parents: [parent] }) }, 'GitHub commit');
  try { await json(`${R}/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) }, 'GitHub push'); }
  catch (e) { throw workflowHint(e); }
  return { url: `https://github.com/${owner}/${name}`, owner, name, branch, sha: commit.sha, changed: true };
}

/** Back-compat: returns the repo URL. */
export async function pushToGitHub(opts) { return (await pushProject(opts)).url; }

/** Starts the build workflow by hand (used when a push changed nothing). */
export async function dispatchWorkflow({ token, owner, name, branch = 'main', workflow = 'build-native.yml' }) {
  const { json } = client(token);
  await json(`/repos/${owner}/${name}/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: branch }) }, 'Start workflow');
}

/** Waits for the build-native workflow run for a commit, reporting progress, and returns its result and downloads. */
export async function watchNativeBuild({ token, owner, name, sha, since, workflow = 'build-native.yml', onProgress, onUpdate, signal, pollMs = 20000, maxMinutes = 75 }) {
  const { gh, json } = client(token);
  const R = `/repos/${owner}/${name}`;
  const t0 = Date.now();
  let run = null;
  onProgress?.('Waiting for GitHub Actions to start the build…');
  while (!run) {
    if (Date.now() - t0 > 4 * 60000) throw new Error('GitHub Actions did not start the build. Check that Actions is enabled for the repo.');
    const q = sha ? `head_sha=${sha}` : `per_page=5`;
    const list = await json(`${R}/actions/workflows/${workflow}/runs?${q}`, {}, 'Actions runs').catch(() => ({ workflow_runs: [] }));
    run = (list.workflow_runs || []).find((x) => !since || new Date(x.created_at).getTime() >= since - 60000) || null;
    if (!run) await sleep(Math.min(pollMs, 8000), signal);
  }
  let last = '';
  for (;;) {
    const jobs = await json(`${R}/actions/runs/${run.id}/jobs`, {}, 'Actions jobs').catch(() => ({ jobs: [] }));
    const line = (jobs.jobs || []).map((j) => `${j.name}: ${j.conclusion || j.status}`).join(' · ') || run.status;
    if (line !== last) { onProgress?.(`Build ${run.status === 'completed' ? run.conclusion : run.status} — ${line}`); last = line; }
    onUpdate?.({ runId: run.id, runNumber: run.run_number, runUrl: run.html_url, status: run.status, conclusion: run.conclusion, jobs: (jobs.jobs || []).map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion })) });
    if (run.status === 'completed') break;
    if (Date.now() - t0 > maxMinutes * 60000) throw new Error('The build is taking very long. Open the run on GitHub to follow it.');
    await sleep(pollMs, signal);
    run = await json(`${R}/actions/runs/${run.id}`, {}, 'Actions run');
  }
  let release = null;
  for (let i = 0; i < 3 && !release; i++) {
    const r = await gh(`${R}/releases/tags/build-${run.run_number}`);
    if (r.ok) release = await r.json(); else await sleep(3000, signal);
  }
  const assets = (release?.assets || []).map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size }));
  return { runId: run.id, runNumber: run.run_number, runUrl: run.html_url, status: run.status, conclusion: run.conclusion, releaseUrl: release?.html_url || null, assets };
}
