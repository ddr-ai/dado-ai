// Builder: a planner model splits a build request into typed tasks; each task is routed to the model set for its type.
import * as db from '../db.js';
import { h, toast, copyText, promptDialog, slug, confirmDialog } from '../util.js';
import { renderMarkdown } from '../markdown.js';
import { routedChat, getRoutes } from '../routing.js';
import { TARGETS, starter } from '../templates.js';
import { makeZip, downloadBlob } from '../zip.js';
import { pushToGitHub } from '../github.js';
import { findGithubToken } from '../tools.js';
import { fileToAttachment, attachmentChip } from './chat.js';
import { listSkills, selectSkills, skillsPrompt } from '../skills.js';

const TASK_ROUTE = { plan: 'plan', frontend: 'frontend', ui: 'frontend', backend: 'backend', review: 'review', debug: 'review', docs: 'docs', vision: 'vision', files: 'longctx' };

export function parseJsonLoose(text) {
  let t = String(text || '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1];
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

/** Parses "=== FILE: path ===\n...\n=== END FILE ===" blocks (plus a fenced-code fallback). */
export function parseFileBlocks(text) {
  const files = {};
  const re = /^={3,}\s*FILE:\s*(.+?)\s*={3,}\s*\n([\s\S]*?)\n={3,}\s*END FILE\s*={3,}/gm;
  let m;
  while ((m = re.exec(text))) files[clean(m[1])] = stripFence(m[2]);
  if (!Object.keys(files).length) {
    const re2 = /(?:^|\n)(?:#{1,4}\s*|\*\*)?`?([\w./-]+\.[\w]+)`?(?:\*\*)?:?\s*\n```[\w+-]*\n([\s\S]*?)\n```/g;
    while ((m = re2.exec(text))) files[clean(m[1])] = m[2];
  }
  return files;
}
const clean = (p) => p.replace(/^[`'"]|[`'"]$/g, '').replace(/^\.?\//, '').trim();
function stripFence(s) {
  const m = s.match(/^\s*```[\w+-]*\n([\s\S]*?)\n```\s*$/);
  return (m ? m[1] : s).replace(/\s+$/, '') + '\n';
}

const FILE_FORMAT = `Output every file you create or change in full (never partial diffs), each in exactly this format:
=== FILE: relative/path/to/file.ext ===
<entire file content>
=== END FILE ===
Do not wrap the content in markdown fences. After the files, add at most 3 short lines of notes.`;

function plannerSystem() {
  const targets = Object.entries(TARGETS).map(([k, v]) => `- "${k}": ${v.stack}. Web code goes in "${v.webDir === '.' ? 'the repo root' : v.webDir + '/'}"`).join('\n');
  return `You are Dado's lead architect. Break an app build request into a short plan of concrete tasks for other models.
Targets and their starter template (already provided: package.json/config files, CI workflow in .github/workflows, BUILDING.md, a minimal web app):
${targets}
Rules:
- Return ONLY a JSON object, no prose: {"name": string, "target": one of the target keys, "summary": string, "stack": string, "tasks": [{"id": "t1", "type": "frontend"|"backend"|"docs"|"vision", "title": string, "files": [relative paths], "instructions": string}]}
- 2 to 7 tasks. "frontend" = UI/HTML/CSS/view code; "backend" = app logic, data, storage, APIs, native config; "docs" = README.md; "vision" = only when the request includes images to analyze.
- Keep it buildable as static files with no bundler (ES modules, CDN imports allowed). Put web files in the target's web folder.
- Do not plan CI workflow files; they exist. Always end with one "docs" task for README.md.
- Each task's instructions must be specific enough to implement without seeing the others (name shared element IDs, function names, data shapes).`;
}
const workerSystem = (type) => `You are Dado's ${type === 'frontend' ? 'senior frontend engineer' : type === 'backend' ? 'senior software engineer' : type === 'docs' ? 'technical writer' : 'engineer'}. Write complete, working, production-quality code that runs without a build step. Keep files consistent with the existing project files you are shown.\n${FILE_FORMAT}`;
const reviewSystem = `You are Dado's code reviewer and debugger. Find real bugs: broken references between files, wrong paths, missing files, syntax errors, logic errors, and anything that would stop the app from running. Fix them.
If everything is fine, reply exactly "LGTM". Otherwise output only the fixed files.
${FILE_FORMAT}`;

function filesContext(files, focus = [], budget = 60000) {
  const paths = Object.keys(files).sort();
  let out = `Project files:\n${paths.map((p) => '- ' + p).join('\n')}\n`;
  const order = [...focus.filter((p) => files[p] != null), ...paths.filter((p) => !focus.includes(p) && /\.(html|js|css|json|md)$/.test(p) && !p.startsWith('.github'))];
  for (const p of order) {
    const block = `\n=== FILE: ${p} ===\n${files[p]}\n=== END FILE ===\n`;
    if (out.length + block.length > budget) { out += `\n(${p} omitted for length)`; continue; }
    out += block;
  }
  return out;
}

export async function render(root, param) {
  const page = h('div.page');
  root.append(page);
  if (param) return renderProject(page, param);
  return renderHome(page);
}

async function renderHome(page) {
  const projects = (await db.all('projects')).sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  const routes = await getRoutes();
  const name = h('input', { type: 'text', placeholder: 'e.g. Gym Tracker', value: '' });
  const target = h('select', h('option', { value: 'auto' }, 'Let the planner choose'), ...Object.entries(TARGETS).map(([k, v]) => h('option', { value: k }, v.label)));
  const desc = h('textarea', { rows: 6, placeholder: 'Describe the app: what it does, screens, data, style. e.g. "An offline gym log PWA with workouts, sets/reps, PR charts and a rest timer."' });
  const review = h('input', { type: 'checkbox', checked: true });
  const files = [];
  const chips = h('div');
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, onchange: async () => { for (const f of fileIn.files) files.push(await fileToAttachment(f)); fileIn.value = ''; drawChips(); } });
  const drawChips = () => { chips.innerHTML = ''; files.forEach((a) => chips.append(attachmentChip(a, () => { files.splice(files.indexOf(a), 1); drawChips(); }))); };
  const go = h('button.btn.primary', { onclick: async () => {
    if (!desc.value.trim()) return toast('Describe what to build', 'err');
    const p = await db.put('projects', { name: name.value.trim() || 'Untitled app', target: target.value, prompt: desc.value.trim(), attachments: files, review: review.checked, status: 'queued', log: [] });
    location.hash = `#/builder/${p.id}?run=1`;
  } }, '🛠️ Plan & build');

  const routeSummary = ['plan', 'frontend', 'backend', 'review', 'docs', 'vision'].map((t) => h('span.pill', `${t}: ${(routes[t][0] || []).join(' / ') || '—'}`));
  page.append(
    h('h1', 'Builder'),
    h('p.sub', 'A planner model breaks your request into tasks; each task goes to the model configured for it, with automatic fallback. Output: a full project you can export as ZIP or push to GitHub.'),
    h('div.card',
      h('div.grid2', h('label.f', h('span', 'Project name'), name), h('label.f', h('span', 'Target'), target)),
      h('label.f', h('span', 'What should Dado build?'), desc),
      chips,
      h('div.row', h('button.btn.sm', { onclick: () => fileIn.click() }, '📎 Attach mockups / files'), fileIn,
        h('label.switch', review, h('span.small', 'Review & debug pass')), h('div.grow'), go),
      h('div.row.small', { style: { marginTop: '10px' } }, h('span.muted', 'Routing:'), ...routeSummary, h('a', { href: '#/settings' }, 'edit')),
      h('p.small.muted', 'Native targets (Android, iOS, desktop) get a GitHub Actions workflow; binaries are built by CI after you push, not in the browser.')),
    h('h2', 'Projects'),
    projects.length ? h('div.grid2', projects.map((p) => h('a.card', { href: `#/builder/${p.id}`, style: { textDecoration: 'none', color: 'inherit', display: 'block' } },
      h('div.row', h('strong.grow', p.name), h('span.pill' + (p.status === 'done' ? '.ok' : p.status === 'error' ? '.err' : '.warn'), p.status)),
      h('div.small.muted', (TARGETS[p.target]?.label || p.target) + ' · ' + new Date(p.updated_at).toLocaleString()),
      h('div.small', { style: { marginTop: '6px', color: 'var(--muted)' } }, (p.prompt || '').slice(0, 120))))) : h('div.empty', 'No projects yet.'),
  );
}

async function loadFiles(projectId) {
  const rows = await db.all('project_files', 'project_id', projectId);
  return { rows, files: Object.fromEntries(rows.map((r) => [r.path, r.content])) };
}
async function writeFiles(projectId, files, existingRows) {
  const byPath = Object.fromEntries((existingRows || (await loadFiles(projectId)).rows).map((r) => [r.path, r]));
  for (const [path, content] of Object.entries(files)) {
    const prev = byPath[path];
    if (prev && prev.content === content) continue;
    await db.put('project_files', { ...(prev || {}), id: prev?.id || `${projectId}:${path}`, project_id: projectId, path, content });
  }
}

async function renderProject(page, idParam) {
  const [id, query] = idParam.split('?');
  let proj = await db.get('projects', id);
  if (!proj) { page.append(h('div.empty', 'Project not found. ', h('a', { href: '#/builder' }, 'Back'))); return; }
  let abort = null;
  let current = null;
  const header = h('div.row');
  const statusPill = h('span.pill');
  const taskList = h('div.card');
  const logEl = h('div.log');
  const tree = h('div.tree');
  const viewer = h('div.fileview');
  const actions = h('div.row');
  page.append(h('div.row', h('a.btn.sm', { href: '#/builder' }, '← Projects')), header, h('p.sub', proj.prompt), actions,
    h('h2', 'Tasks'), taskList, h('details', { open: true }, h('summary.muted', 'Build log'), logEl),
    h('h2', 'Files'), h('div.builder-grid', tree, viewer));

  const log = (msg, cls = '') => { logEl.append(h('div' + (cls ? '.' + cls : ''), `[${new Date().toLocaleTimeString()}] ${msg}`)); logEl.scrollTop = logEl.scrollHeight; };
  for (const l of proj.log || []) log(l.msg, l.cls);
  const persistLog = async (msg, cls) => { log(msg, cls); proj.log = [...(proj.log || []), { msg, cls }].slice(-300); };

  function drawHeader() {
    header.innerHTML = '';
    statusPill.className = 'pill ' + (proj.status === 'done' ? 'ok' : proj.status === 'error' ? 'err' : 'warn');
    statusPill.textContent = proj.status;
    header.append(h('h1.grow', proj.name), statusPill);
    const running = !!abort;
    actions.innerHTML = '';
    actions.append(
      running ? h('button.btn.danger', { onclick: () => abort?.abort() }, '■ Stop') : h('button.btn', { onclick: () => run() }, proj.plan ? '↻ Rebuild' : '▶ Build'),
      h('button.btn', { disabled: running, onclick: modify }, '✏️ Change something'),
      h('button.btn', { onclick: exportZip }, '⬇ Export ZIP'),
      h('button.btn', { onclick: push }, '⬆ Push to GitHub'),
      h('button.btn.danger.ghost', { disabled: running, onclick: remove }, 'Delete'));
  }
  function drawTasks() {
    taskList.innerHTML = '';
    const tasks = proj.plan?.tasks || [];
    if (!tasks.length) { taskList.append(h('div.muted.small', proj.status === 'queued' ? 'Waiting to plan…' : 'No plan yet.')); return; }
    if (proj.plan.summary) taskList.append(h('p.small', h('strong', (TARGETS[proj.target]?.label || proj.target) + ': '), proj.plan.summary));
    for (const t of tasks) {
      const icon = { done: '✅', running: '⏳', error: '❌', skipped: '⏭' }[t.status] || '•';
      taskList.append(h('div.task', h('span.st', icon), h('div.grow', h('div', h('strong', t.title), ' ', h('span.pill', t.type)),
        h('div.small.muted', (t.files || []).join(', ')), t.by ? h('div.small.muted', 'by ' + t.by) : null)));
    }
  }
  async function drawTree() {
    const { files } = await loadFiles(id);
    tree.innerHTML = '';
    const paths = Object.keys(files).sort((a, b) => a.localeCompare(b));
    if (!paths.length) { tree.append(h('div.muted.small', { style: { padding: '8px' } }, 'No files yet.')); viewer.innerHTML = ''; return files; }
    let lastDirs = [];
    for (const p of paths) {
      const parts = p.split('/');
      const dirs = parts.slice(0, -1);
      dirs.forEach((d, i) => { if (lastDirs[i] !== d) { tree.append(h('div.node.dir', { style: { paddingLeft: 8 + i * 14 + 'px' } }, '📁 ' + d)); lastDirs = dirs.slice(0, i + 1); } });
      lastDirs = dirs;
      tree.append(h('div.node', { 'data-path': p, style: { paddingLeft: 8 + dirs.length * 14 + 'px' }, onclick: () => { current = p; drawTree(); } }, '📄 ' + parts[parts.length - 1]));
    }
    if (!current || files[current] == null) current = paths.find((p) => /(^|\/)index\.html$/.test(p)) || paths[0];
    showFile(current, files[current]);
    tree.querySelectorAll('.node[data-path]').forEach((n) => n.classList.toggle('active', n.dataset.path === current));
    return files;
  }
  function showFile(path, content) {
    viewer.innerHTML = '';
    const ext = path.split('.').pop();
    const body = h('div');
    renderMarkdown(body, '```' + ext + '\n' + content.replace(/```/g, '`\u200b``') + '\n```');
    body.querySelector('.cb-head span').textContent = path;
    const cb = body.querySelector('.cb-copy');
    cb.replaceWith(h('div.row', h('button.btn.sm.ghost', { onclick: () => copyText(content) }, 'Copy'), h('button.btn.sm.ghost', { onclick: () => editFile(path, content) }, 'Edit')));
    viewer.append(body);
  }
  async function editFile(path, content) {
    const ta = h('textarea.mono', { rows: 22, style: { width: '100%', minHeight: '50dvh' } }); ta.value = content;
    viewer.innerHTML = '';
    viewer.append(h('div.row', h('strong.grow.mono', path),
      h('button.btn.sm', { onclick: () => drawTree() }, 'Cancel'),
      h('button.btn.sm.primary', { onclick: async () => { await writeFiles(id, { [path]: ta.value }); toast('Saved', 'ok'); drawTree(); } }, 'Save')), ta);
  }

  async function save() { proj = await db.put('projects', proj); drawHeader(); drawTasks(); }

  async function callModel(task, system, user, attachments, label) {
    let last = '';
    const r = await routedChat({
      task, system, messages: [{ role: 'user', content: user, attachments }], signal: abort.signal, json: task === 'plan',
      onAttempt: ({ provider, model }) => log(`${label}: trying ${provider.name} · ${model}`, 'info'),
      onFallback: ({ provider, error }) => log(`${label}: ${provider.name} failed → fallback (${error.message.slice(0, 200)})`, 'err'),
      onDelta: (_d, full) => { if (full.length - last.length > 1500) { last = full; logEl.lastChild && (logEl.lastChild.dataset.chars = full.length); } },
    });
    log(`${label}: ${r.providerName} · ${r.model} returned ${r.text.length} chars`, 'ok');
    return r;
  }

  async function run() {
    if (abort) return;
    abort = new AbortController();
    proj.status = 'planning'; proj.log = []; logEl.innerHTML = ''; drawHeader();
    try {
      const atts = proj.attachments || [];
      const hasImages = atts.some((a) => a.kind === 'image');
      const skills = selectSkills(proj.prompt, await listSkills());
      await persistLog(`Planning with the "${hasImages ? 'vision' : 'plan'}" route…`, 'info');
      const planReq = `Build request:\n${proj.prompt}\n\nProject name: ${proj.name}\nRequested target: ${proj.target === 'auto' ? 'choose the best one' : proj.target}`;
      const pr = await callModel(hasImages ? 'vision' : (planReq.length > 60000 ? 'longctx' : 'plan'), plannerSystem() + skillsPrompt(skills), planReq, atts, 'plan');
      let plan;
      try { plan = parseJsonLoose(pr.text); } catch (e) { throw new Error('Planner did not return valid JSON: ' + pr.text.slice(0, 300)); }
      if (!Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('Planner returned no tasks');
      if (proj.target === 'auto') proj.target = TARGETS[plan.target] ? plan.target : 'pwa';
      if (plan.name && proj.name === 'Untitled app') proj.name = plan.name;
      plan.tasks = plan.tasks.slice(0, 8).map((t, i) => ({ ...t, id: t.id || 't' + (i + 1), type: TASK_ROUTE[t.type] ? t.type : 'frontend', status: 'pending' }));
      proj.plan = plan; proj.status = 'building';
      await save();
      await persistLog(`Plan: ${plan.tasks.length} tasks for ${proj.target}`, 'ok');

      // Seed the starter template (keeps any files already generated in a previous run).
      const { rows } = await loadFiles(id);
      const tpl = starter(proj.target, proj.name);
      const seed = Object.fromEntries(Object.entries(tpl.files).filter(([p]) => !rows.some((r) => r.path === p)));
      await writeFiles(id, seed, rows);
      await drawTree();

      for (const t of plan.tasks) {
        if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        t.status = 'running'; await save();
        const { files } = await loadFiles(id);
        const route = TASK_ROUTE[t.type] || 'frontend';
        const user = `App: ${proj.name}\nTarget: ${TARGETS[proj.target].label} (web code in "${tpl.webDir}")\nPlan summary: ${plan.summary}\nStack: ${plan.stack || TARGETS[proj.target].stack}\n\nOriginal request:\n${proj.prompt}\n\nYOUR TASK (${t.type}): ${t.title}\nFiles to write: ${(t.files || []).join(', ') || '(decide)'}\nInstructions: ${t.instructions}\n\nOther tasks in the plan (done by others):\n${plan.tasks.filter((x) => x !== t).map((x) => `- ${x.title}: ${(x.files || []).join(', ')}`).join('\n')}\n\n${filesContext(files, t.files || [])}`;
        try {
          const r = await callModel(route, workerSystem(t.type) + skillsPrompt(skills), user, route === 'vision' ? atts : [], t.title);
          const out = parseFileBlocks(r.text);
          const n = Object.keys(out).length;
          if (!n) throw new Error('Model returned no files in the expected format');
          await writeFiles(id, out);
          t.status = 'done'; t.by = `${r.providerName} · ${r.model}`;
          await persistLog(`${t.title}: wrote ${n} file(s): ${Object.keys(out).join(', ')}`, 'ok');
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          t.status = 'error'; await persistLog(`${t.title}: ${e.message}`, 'err');
        }
        await save(); await drawTree();
      }

      if (proj.review !== false) {
        await persistLog('Review & debug pass…', 'info');
        const { files } = await loadFiles(id);
        const r = await callModel('review', reviewSystem, `App: ${proj.name} (${TARGETS[proj.target].label}).\nRequest: ${proj.prompt}\n\n${filesContext(files, [], 90000)}`, [], 'review');
        const fixes = /^\s*LGTM\s*$/i.test(r.text) ? {} : parseFileBlocks(r.text);
        if (Object.keys(fixes).length) { await writeFiles(id, fixes); await persistLog(`Review fixed: ${Object.keys(fixes).join(', ')}`, 'ok'); }
        else await persistLog('Review: no changes needed', 'ok');
      }
      proj.status = plan.tasks.some((t) => t.status === 'error') ? 'error' : 'done';
      await persistLog(proj.status === 'done' ? 'Build finished ✔' : 'Build finished with errors', proj.status === 'done' ? 'ok' : 'err');
    } catch (e) {
      proj.status = e.name === 'AbortError' ? 'stopped' : 'error';
      await persistLog(e.name === 'AbortError' ? 'Stopped' : e.message, 'err');
    } finally {
      abort = null; await save(); await drawTree();
    }
  }

  async function modify() {
    const ask = await promptDialog('Change something', 'What should change? (e.g. "add a dark/light toggle" or "fix the timer not stopping")', '');
    if (!ask) return;
    abort = new AbortController(); proj.status = 'building'; drawHeader();
    try {
      const { files } = await loadFiles(id);
      await persistLog(`Change request: ${ask}`, 'info');
      const route = /\b(bug|fix|error|broken|crash|doesn'?t)\b/i.test(ask) ? 'review' : /\b(readme|docs?)\b/i.test(ask) ? 'docs' : 'frontend';
      const r = await callModel(route, workerSystem(route === 'review' ? 'backend' : route), `App: ${proj.name} (${TARGETS[proj.target]?.label}).\nChange request: ${ask}\n\n${filesContext(files, [], 90000)}`, [], 'change');
      const out = parseFileBlocks(r.text);
      if (!Object.keys(out).length) throw new Error('No files returned: ' + r.text.slice(0, 200));
      await writeFiles(id, out);
      await persistLog(`Updated: ${Object.keys(out).join(', ')}`, 'ok');
      proj.status = 'done';
    } catch (e) { proj.status = e.name === 'AbortError' ? 'stopped' : 'error'; await persistLog(e.message, 'err'); }
    finally { abort = null; await save(); await drawTree(); }
  }

  async function exportZip() {
    const { files } = await loadFiles(id);
    if (!Object.keys(files).length) return toast('No files to export', 'err');
    const blob = await makeZip(files, slug(proj.name));
    downloadBlob(blob, `${slug(proj.name)}.zip`);
    toast(`ZIP ready (${Object.keys(files).length} files)`, 'ok');
    window.__dadoLastZip = blob; // used by the smoke test
  }

  async function push() {
    const { files } = await loadFiles(id);
    if (!Object.keys(files).length) return toast('No files to push', 'err');
    const found = await findGithubToken();
    const res = await new Promise((resolve) => {
      import('../util.js').then(({ modal }) => modal((close) => {
        const repo = h('input', { type: 'text', value: proj.repo || slug(proj.name), placeholder: 'repo-name or owner/repo' });
        const tok = h('input', { type: 'password', placeholder: found ? 'Using the token from your GitHub connector' : 'GitHub token (repo + workflow scopes)' });
        const priv = h('input', { type: 'checkbox', checked: true });
        return [h('h2', 'Push to GitHub'),
          h('label.f', h('span', 'Repository'), repo),
          h('label.f', h('span', found ? 'Token (optional override)' : 'Token'), tok),
          h('label.switch', priv, h('span.small', 'Private if created')),
          h('p.small.muted', 'Files are created/updated with the GitHub contents API. Pushing .github/workflows needs the "workflow" scope.'),
          h('div.row.end', h('button.btn', { onclick: () => close(null) }, 'Cancel'), h('button.btn.primary', { onclick: () => close({ repo: repo.value.trim(), token: tok.value.trim() || found, isPrivate: priv.checked }) }, 'Push'))];
      }).then(resolve));
    });
    if (!res || !res.repo) return;
    try {
      await persistLog(`Pushing to GitHub ${res.repo}…`, 'info');
      const url = await pushToGitHub({ token: res.token, repo: res.repo, files, isPrivate: res.isPrivate, message: `Dado: ${proj.name}`, onProgress: (m) => log(m) });
      proj.repo = res.repo; proj.repoUrl = url;
      await persistLog(`Pushed: ${url}`, 'ok'); await save();
      toast('Pushed to ' + url, 'ok', 8000);
    } catch (e) { await persistLog('Push failed: ' + e.message, 'err'); toast(e.message, 'err', 8000); }
  }

  async function remove() {
    if (!(await confirmDialog('Delete project?', `This deletes "${proj.name}" and its files.`, 'Delete'))) return;
    await db.delWhere('project_files', 'project_id', id);
    await db.del('projects', id);
    location.hash = '#/builder';
  }

  drawHeader(); drawTasks(); await drawTree();
  if (query && query.includes('run=1')) { history.replaceState(null, '', `#/builder/${id}`); run(); }
  return () => abort?.abort();
}
