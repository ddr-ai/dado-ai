// Builder: a planner model splits a build request into typed tasks; each task is routed to the model set for its type.
import * as db from '../db.js';
import { h, toast, copyText, promptDialog, slug, confirmDialog, getSettings, setSettings } from '../util.js';
import * as kilo from '../kilo.js';
import { getProvider } from '../providers.js';
import { renderMarkdown } from '../markdown.js';
import { routedChat, getRoutes } from '../routing.js';
import { TARGETS, starter, ensureNativeBuild, isMobileTarget, mobilePlatforms } from '../templates.js';
import { makeZip, downloadBlob } from '../zip.js';
import { pushProject, watchNativeBuild, dispatchWorkflow } from '../github.js';
import { findGithubToken } from '../tools.js';
import { fileToAttachment, attachmentChip } from './chat.js';
import { listSkills, selectSkills, skillsPrompt } from '../skills.js';
import * as mem from '../builder-memory.js';
import * as gha from '../github-access.js';
import { staticCheck, runtimeCheck, entryFor, previewUrl } from '../builder-check.js';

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

const DESIGN_SPEC = `
- Also design the app (you are the product designer too). Add "design" to the JSON: {"style": string (visual direction), "colors": {"background","surface","text","muted","primary","accent","error"} as hex, "typography": string, "layout": string (navigation pattern, responsive/mobile behaviour, safe areas), "screens": [{"name", "purpose", "layout": string, "components": [string], "ids": [element IDs the code must use]}], "components": [{"name", "description", "states": [string]}], "data": string (models/storage), "interactions": string (flows, empty/loading/error states)}.
- Every screen and feature in the request must appear in the design, and every task's instructions must say which screens/components it implements.`;
function plannerSystem(withDesign = false) {
  const targets = Object.entries(TARGETS).map(([k, v]) => `- "${k}": ${v.stack}. Web code goes in "${v.webDir === '.' ? 'the repo root' : v.webDir + '/'}"`).join('\n');
  return `You are Dado's lead architect. Break an app build request into a short plan of concrete tasks for other models.
Targets and their starter template (already provided: package.json/config files, CI workflow in .github/workflows, BUILDING.md, a minimal web app):
${targets}
Rules:
- Return ONLY a JSON object, no prose: {"name": string, "target": one of the target keys, "summary": string, "stack": string, "tasks": [{"id": "t1", "type": "frontend"|"backend"|"docs"|"vision", "title": string, "files": [relative paths], "instructions": string}]}
- 2 to 7 tasks. "frontend" = UI/HTML/CSS/view code; "backend" = app logic, data, storage, APIs, native config; "docs" = README.md; "vision" = only when the request includes images to analyze.
- Keep it buildable as static files with no bundler (ES modules, CDN imports allowed). Put web files in the target's web folder.
- Do not plan CI workflow files; they exist. Always end with one "docs" task for README.md.
- Each task's instructions must be specific enough to implement without seeing the others (name shared element IDs, function names, data shapes).${withDesign ? DESIGN_SPEC : ''}`;
}
function designMarkdown(name, d) {
  const li = (a) => (a || []).map((x) => '- ' + (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
  return `# ${name}: design (planned by Kilo Code)\n\n**Style:** ${d.style || ''}\n\n**Colors:** ${Object.entries(d.colors || {}).map(([k, v]) => `${k} ${v}`).join(', ')}\n\n**Typography:** ${d.typography || ''}\n\n**Layout:** ${d.layout || ''}\n\n## Screens\n${(d.screens || []).map((sc) => `### ${sc.name}\n${sc.purpose || ''}\n\nLayout: ${sc.layout || ''}\n\nComponents:\n${li(sc.components)}\n\nElement IDs: ${(sc.ids || []).join(', ')}`).join('\n\n')}\n\n## Components\n${(d.components || []).map((c) => `- **${c.name}**: ${c.description || ''}${c.states?.length ? ` (states: ${c.states.join(', ')})` : ''}`).join('\n')}\n\n## Data\n${d.data || ''}\n\n## Interactions\n${d.interactions || ''}\n`;
}
const designPrompt = (d) => d ? `\n\nDESIGN SPEC (planned by Kilo Code, also saved as DESIGN.md). Follow it exactly: screens, layout, colors, typography, components, states and element IDs:\n${JSON.stringify(d).slice(0, 12000)}` : '';
const workerSystem = (type) => `You are Dado's ${type === 'frontend' ? 'senior frontend engineer' : type === 'backend' ? 'senior software engineer' : type === 'docs' ? 'technical writer' : 'engineer'}. Write complete, working, production-quality code that runs without a build step. Keep files consistent with the existing project files you are shown.\n${FILE_FORMAT}`;
const reviewSystem = `You are Dado's code reviewer and debugger. Find real bugs: broken references between files, wrong paths, missing files, syntax errors, logic errors, and anything that would stop the app from running. Fix them.
If everything is fine, reply exactly "LGTM". Otherwise output only the fixed files.
${FILE_FORMAT}`;

const fixSystem = `You are Dado's debugger. The app below was checked and run in a browser, and the errors listed were found. Fix the root cause of every error (missing files: create them or correct the reference; runtime errors: fix the code). Keep everything else working and unchanged.
${FILE_FORMAT}
After the files, teach Dado's builder so it never makes these mistakes again. Output:
=== LESSONS ===
[{"error_index": 1, "lesson": "one general rule, written for any future app, that prevents this kind of error (no project-specific names)", "fix": "what you changed", "tags": ["js"]}]
=== END LESSONS ===`;
export function parseLessons(text) {
  const m = /={3,}\s*LESSONS\s*={3,}\s*([\s\S]*?)(?:={3,}\s*END LESSONS\s*={3,}|$)/i.exec(text || '');
  if (!m) return [];
  try { const j = parseJsonLoose('{"x":' + m[1].slice(m[1].indexOf('['), m[1].lastIndexOf(']') + 1) + '}').x; return Array.isArray(j) ? j.filter((x) => x && x.lesson) : []; } catch { return []; }
}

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
  const useKilo = h('input', { type: 'checkbox', checked: getSettings().kiloPlan !== false, onchange: () => setSettings({ kiloPlan: useKilo.checked }) });
  const files = [];
  const chips = h('div');
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, onchange: async () => { for (const f of fileIn.files) files.push(await fileToAttachment(f)); fileIn.value = ''; drawChips(); } });
  const drawChips = () => { chips.innerHTML = ''; files.forEach((a) => chips.append(attachmentChip(a, () => { files.splice(files.indexOf(a), 1); drawChips(); }))); };
  const go = h('button.btn.primary', { onclick: async () => {
    if (!desc.value.trim()) return toast('Describe what to build', 'err');
    const p = await db.put('projects', { name: name.value.trim() || 'Untitled app', target: target.value, prompt: desc.value.trim(), attachments: files, review: review.checked, kilo: useKilo.checked, status: 'queued', log: [] });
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
        h('label.switch', review, h('span.small', 'Review & debug pass')), h('label.switch', useKilo, h('span.small', 'Plan & design with Kilo Code')), h('div.grow'), go),
      h('div.row.small', { style: { marginTop: '10px' } }, h('span.muted', 'Routing:'), ...routeSummary, h('a', { href: '#/settings' }, 'edit')),
      h('p.small.muted', 'Native targets (Android, iOS, desktop) get a GitHub Actions workflow; binaries are built by CI after you push, not in the browser.')),
    kiloCard(),
    githubCard(),
    memoryCard(),
    h('h2', 'Projects'),
    projects.length ? h('div.grid2', projects.map((p) => h('a.card', { href: `#/builder/${p.id}`, style: { textDecoration: 'none', color: 'inherit', display: 'block' } },
      h('div.row', h('strong.grow', p.name), h('span.pill' + (p.status === 'done' ? '.ok' : p.status === 'error' ? '.err' : '.warn'), p.status)),
      h('div.small.muted', (TARGETS[p.target]?.label || p.target) + ' · ' + new Date(p.updated_at).toLocaleString()),
      h('div.small', { style: { marginTop: '6px', color: 'var(--muted)' } }, (p.prompt || '').slice(0, 120))))) : h('div.empty', 'No projects yet.'),
  );
}

function kiloCard() {
  const card = h('div.card', { id: 'kiloCard' });
  const draw = async () => {
    const p = await getProvider('kilo');
    const s = getSettings();
    const inn = !!p?.secrets?.kilo;
    const model = h('input', { type: 'text', value: s.kiloModel || kilo.FREE_MODEL, list: 'kiloModels', placeholder: kilo.FREE_MODEL, onchange: () => setSettings({ kiloModel: model.value.trim() || kilo.FREE_MODEL }) });
    const dl = h('datalist', { id: 'kiloModels' });
    card.innerHTML = '';
    card.append(
      h('div.row', h('strong.grow', '🟣 Kilo Code: planning & design'), h('span.pill' + (inn ? '.ok' : ''), inn ? 'Signed in' : 'Free models, no account')),
      h('p.small.muted', 'Kilo Code plans the project and designs every screen (layout, colors, components, element IDs). Dado\'s builder then writes the app from that plan and design, and saves it as DESIGN.md in the project.'),
      h('label.f', h('span', 'Kilo model for planning & design'), model), dl,
      h('div.row', { style: { gap: '8px' } },
        inn ? h('button.btn.sm.ghost', { onclick: async () => { await kilo.signOut(); toast('Signed out of Kilo', 'ok'); draw(); } }, 'Sign out')
          : h('button.btn.sm.primary', { onclick: async () => { try { await kilo.signIn(); toast('Signed in to Kilo Code', 'ok'); draw(); } catch (e) { toast(e.message, 'err', 9000); } } }, 'Sign in with Kilo'),
        h('span.small.muted', inn ? 'Uses your Kilo account\'s models and credits.' : 'Optional: sign in to use your Kilo account\'s models.')));
    fetch(kilo.GATEWAY + '/models').then((r) => r.json()).then((j) => { for (const m of (j.data || []).slice(0, 500)) dl.append(h('option', { value: m.id }, m.name || m.id)); }).catch(() => {});
  };
  draw();
  return card;
}

function githubCard() {
  const card = h('div.card', { id: 'githubAccess' });
  const draw = async () => {
    const c = await gha.githubConnector();
    const ok = !!(c && !c.locked && c.secrets?.token);
    card.innerHTML = '';
    const miss = ok ? gha.missingScopes(c.config?.scopes || []) : [];
    card.append(
      h('div.row', h('strong.grow', '🐙 GitHub access'), h('span.pill' + (ok ? (miss.length ? '.warn' : '.ok') : '.warn'), ok ? (miss.length ? 'Limited' : 'Full access') : c?.locked ? 'Locked' : 'Not connected')),
      ok ? h('p.small.muted', `Signed in as ${c.config.login || 'GitHub'} · ${(c.config.scopes || []).length ? (c.config.scopes || []).length + ' scopes' : 'fine-grained token'}${miss.length ? ' · missing ' + miss.join(', ') : ''}. The builder uses it to create repos, push and run Actions.`)
        : h('p.small.muted', 'Tap Get token: GitHub opens with every permission ticked. Pick an expiration, tap Generate token, copy it, come back and tap Paste token.'),
      h('div.row',
        h('button.btn.sm' + (ok ? '' : '.primary'), { id: 'ghGetToken', onclick: () => window.open(gha.newTokenUrl(), '_blank', 'noopener') }, ok ? 'New token' : '1. Get token'),
        h('button.btn.sm' + (ok ? '' : '.primary'), { id: 'ghPasteToken', onclick: paste }, ok ? 'Replace token' : '2. Paste token'),
        ok ? h('button.btn.sm.ghost', { onclick: async () => { if (!(await confirmDialog('Remove GitHub token?', 'Dado forgets it. Revoke it on GitHub too if you no longer need it.', 'Remove'))) return; await gha.removeToken(); toast('GitHub token removed', 'ok'); draw(); } }, 'Remove') : null));
  };
  async function paste() {
    let val = '';
    try { val = (await navigator.clipboard.readText()).trim(); } catch {}
    if (!/^(ghp_|github_pat_)/.test(val)) val = await promptDialog('Paste GitHub token', 'The token GitHub showed after Generate (starts with ghp_)', '', { type: 'password', placeholder: 'ghp_…' });
    if (!val) return;
    try { const info = await gha.saveToken(val); toast(`GitHub connected as ${info.login}`, 'ok'); }
    catch (e) { toast(e.message, 'err', 8000); }
    draw();
  }
  draw();
  return card;
}

function memoryCard() {
  const card = h('div.card', { id: 'builderMemory' });
  const draw = async () => {
    await mem.init();
    const st = await mem.stats();
    card.innerHTML = '';
    card.append(
      h('div.row', h('strong.grow', '🧠 Builder memory'), h('span.pill' + (st.cloud ? '.ok' : '.warn'), st.cloud ? 'Saved to Dado Builder database' : st.configured ? 'On this device only' : 'On this device')),
      h('p.small.muted', `${st.lessons} lessons learned · ${st.errors} errors seen · ${st.fixed} fixed automatically · ${st.runs} checked builds. Every error the builder hits is fixed, then turned into a lesson it reuses on later builds.`),
      h('div.row',
        h('button.btn.sm', { onclick: lessonsModal }, 'View lessons'),
        h('button.btn.sm', { onclick: teach }, '✍️ Teach a rule'),
        st.cloud ? h('button.btn.sm', { onclick: async () => { try { const r = await mem.sync(); toast(`Builder memory synced (${r.pulled} in, ${r.pushed} out)`, 'ok'); } catch (e) { toast(e.message, 'err'); } draw(); } }, '⟳ Sync')
          : st.configured ? h('button.btn.sm.primary', { onclick: connectModal }, 'Connect database') : null,
        st.cloud ? h('span.small.muted', st.email) : null));
  };
  async function connectModal() {
    const { modal } = await import('../util.js');
    const supa = await import('../supabase.js');
    const res = await modal((close) => {
      const email = h('input', { type: 'email', value: supa.getUser()?.email || '', placeholder: 'you@example.com' });
      const pass = h('input', { type: 'password', placeholder: 'Password (new or existing)' });
      return [h('h2', 'Connect builder memory'), h('p.small.muted', 'Builder memory lives in its own Supabase database. Use the same email and password as your Dado account; the builder account is created the first time.'),
        h('label.f', h('span', 'Email'), email), h('label.f', h('span', 'Password'), pass),
        h('div.row.end', h('button.btn', { onclick: () => close(null) }, 'Cancel'), h('button.btn.primary', { onclick: () => close({ email: email.value.trim(), password: pass.value }) }, 'Connect'))];
    });
    if (!res?.email || !res.password) return;
    try { await mem.connect(res.email, res.password); toast('Builder memory connected', 'ok'); } catch (e) { toast(e.message, 'err', 8000); }
    draw();
  }
  async function teach() {
    const rule = await promptDialog('Teach the builder', 'A rule every future build should follow (e.g. "Always add a dark mode toggle")', '');
    if (!rule) return;
    await mem.learn({ kind: 'rule', lesson: rule.trim(), tags: ['user'] });
    toast('Saved to builder memory', 'ok'); draw();
  }
  async function lessonsModal() {
    const { modal } = await import('../util.js');
    const all = (await mem.list('lessons')).sort((a, b) => (b.successes - b.failures + b.hits * 0.3) - (a.successes - a.failures + a.hits * 0.3));
    await modal((close) => [h('h2', `Lessons (${all.length})`),
      all.length ? h('div', { style: { maxHeight: '60dvh', overflow: 'auto' } }, all.map((l) => {
        const row = h('div.card', { style: { marginBottom: '6px' } },
          h('div', l.lesson),
          l.error ? h('div.small.muted.mono', l.error.split('\n')[0].slice(0, 160)) : null,
          h('div.row.small.muted', h('span.grow', `${l.kind === 'rule' ? 'your rule' : 'learned'} · used ${l.hits || 0}× · worked ${l.successes || 0} · missed ${l.failures || 0}`),
            h('button.btn.sm.ghost', { onclick: async () => { await mem.remove('lessons', l.id); row.remove(); draw(); } }, 'Forget')));
        return row;
      })) : h('div.empty', 'Nothing learned yet. Build something; every error becomes a lesson.'),
      h('div.row.end', h('button.btn', { onclick: () => close() }, 'Close'))]);
  }
  mem.onChange(() => { if (card.isConnected) draw(); });
  draw();
  return card;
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
  const ciCard = h('div.card', { id: 'appBuild', style: { display: 'none' } });
  page.append(h('div.row', h('a.btn.sm', { href: '#/builder' }, '← Projects')), header, h('p.sub', proj.prompt), actions, ciCard,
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
      h('button.btn', { disabled: running, onclick: () => checkOnly() }, '🩺 Check & fix'),
      h('button.btn', { onclick: openPreview }, '👁 Preview'),
      h('button.btn', { onclick: exportZip }, '⬇ Export ZIP'),
      isMobileTarget(proj.target) ? h('button.btn', { id: 'shipApp', disabled: running || watching, onclick: () => shipApp() }, '📦 Build ' + mobilePlatforms(proj.target).map((x) => x === 'ios' ? 'IPA' : 'APK').join(' + ')) : null,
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

  /** Kilo Code plans the tasks and designs the app. Returns the plan, or null to fall back to Dado's own planner. */
  async function kiloPlan(planReq, skills, lp) {
    const p = await getProvider('kilo');
    if (!p || !p.enabled) return null;
    const signed = kilo.signedIn(p);
    let model = getSettings().kiloModel || kilo.FREE_MODEL;
    if (!signed && !/(:free|\/free|-free)$/.test(model)) model = kilo.FREE_MODEL; // paid models need a Kilo sign-in
    for (const m of [...new Set([model, kilo.FREE_MODEL])]) {
      try {
        await persistLog(`Kilo Code is planning & designing (${m})…`, 'info');
        const r = await routedChat({ explicit: { provider: 'kilo', model: m }, system: plannerSystem(true) + skillsPrompt(skills) + lp, messages: [{ role: 'user', content: planReq }], json: true, signal: abort.signal });
        const plan = parseJsonLoose(r.text);
        if (!Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('no tasks in the plan');
        plan.by = `Kilo Code · ${m}`;
        await persistLog(`Kilo Code planned ${plan.tasks.length} tasks${plan.design ? ` and designed ${(plan.design.screens || []).length} screen(s)` : ''}`, 'ok');
        return plan;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        await persistLog(`Kilo Code (${m}) failed: ${String(e.message).slice(0, 240)}`, 'err');
      }
    }
    await persistLog('Falling back to Dado\'s own planner', 'info');
    return null;
  }

  async function callModel(task, system, user, attachments, label, avoid = []) {
    let last = '';
    const r = await routedChat({
      task, system, avoid, messages: [{ role: 'user', content: user, attachments }], signal: abort.signal, json: task === 'plan',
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
      await mem.init();
      const runId = 'run-' + Date.now().toString(36);
      const used = await mem.relevant({ text: proj.prompt, target: proj.target === 'auto' ? undefined : proj.target, limit: 10 });
      const lp = mem.lessonsPrompt(used);
      if (used.length) await persistLog(`Using ${used.length} lesson(s) from builder memory`, 'info');
      const planReq = `Build request:\n${proj.prompt}\n\nProject name: ${proj.name}\nRequested target: ${proj.target === 'auto' ? 'choose the best one' : proj.target}`;
      let plan = null;
      if (proj.kilo !== false && !hasImages) plan = await kiloPlan(planReq, skills, lp);
      if (!plan) {
        await persistLog(`Planning with the "${hasImages ? 'vision' : 'plan'}" route…`, 'info');
        const pr = await callModel(hasImages ? 'vision' : (planReq.length > 60000 ? 'longctx' : 'plan'), plannerSystem(true) + skillsPrompt(skills) + lp, planReq, atts, 'plan');
        try { plan = parseJsonLoose(pr.text); } catch (e) { throw new Error('Planner did not return valid JSON: ' + pr.text.slice(0, 300)); }
      }
      if (!Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('Planner returned no tasks');
      proj.design = plan.design && typeof plan.design === 'object' ? plan.design : null;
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
      if (proj.design) await writeFiles(id, { 'DESIGN.md': designMarkdown(proj.name, proj.design) });
      await drawTree();

      for (const t of plan.tasks) {
        if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        t.status = 'running'; await save();
        const { files } = await loadFiles(id);
        const route = TASK_ROUTE[t.type] || 'frontend';
        const user = `App: ${proj.name}\nTarget: ${TARGETS[proj.target].label} (web code in "${tpl.webDir}")\nPlan summary: ${plan.summary}\nStack: ${plan.stack || TARGETS[proj.target].stack}\n\nOriginal request:\n${proj.prompt}\n\nYOUR TASK (${t.type}): ${t.title}\nFiles to write: ${(t.files || []).join(', ') || '(decide)'}\nInstructions: ${t.instructions}${designPrompt(proj.design)}\n\nOther tasks in the plan (done by others):\n${plan.tasks.filter((x) => x !== t).map((x) => `- ${x.title}: ${(x.files || []).join(', ')}`).join('\n')}\n\n${filesContext(files, t.files || [])}`;
        try {
          const avoid = [];
          let r = null, out = {}, lastErr = null;
          for (let attempt = 1; attempt <= 3 && !Object.keys(out).length; attempt++) {
            if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const extra = attempt > 1 ? `\n\nIMPORTANT: reply ONLY with complete files in the exact "=== FILE: path ===" ... "=== END FILE ===" format. Write real, working code for this task (not placeholders).` : '';
            try {
              r = await callModel(route, workerSystem(t.type) + skillsPrompt(skills) + lp, user + extra, route === 'vision' ? atts : [], t.title + (attempt > 1 ? ` (try ${attempt})` : ''), avoid);
              out = parseFileBlocks(r.text);
              if (!Object.keys(out).length) {
                avoid.push([r.provider, r.model]);
                await mem.recordError({ run_id: runId, project_id: id, phase: 'model', message: `${r.providerName} · ${r.model} returned no files in the FILE format`, fixed: false });
                await persistLog(`${t.title}: ${r.providerName} · ${r.model} sent no files, trying another model…`, 'err');
              }
            } catch (e) { if (e.name === 'AbortError') throw e; lastErr = e; await persistLog(`${t.title}: ${e.message.slice(0, 300)}`, 'err'); if (/All models failed/.test(e.message)) break; }
          }
          const n = Object.keys(out).length;
          if (!n) throw lastErr || new Error('No model returned files in the expected format');
          await writeFiles(id, out);
          t.status = 'done'; t.by = `${r.providerName} · ${r.model}`;
          await persistLog(`${t.title}: wrote ${n} file(s): ${Object.keys(out).join(', ')}`, 'ok');
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          t.status = 'error'; await persistLog(`${t.title}: ${e.message}`, 'err');
        }
        await save(); await drawTree();
      }

      await ensureAppCode({ tpl, plan, skills, lp, runId });

      if (proj.review !== false) {
        await persistLog('Review & debug pass…', 'info');
        const { files } = await loadFiles(id);
        const r = await callModel('review', reviewSystem + lp, `App: ${proj.name} (${TARGETS[proj.target].label}).\nRequest: ${proj.prompt}${designPrompt(proj.design)}\n\n${filesContext(files, [], 90000)}`, [], 'review');
        const fixes = /^\s*LGTM\s*$/i.test(r.text) ? {} : parseFileBlocks(r.text);
        if (Object.keys(fixes).length) { await writeFiles(id, fixes); await persistLog(`Review fixed: ${Object.keys(fixes).join(', ')}`, 'ok'); }
        else await persistLog('Review: no changes needed', 'ok');
      }
      const chk = await checkAndFix({ runId, usedLessons: used });
      await ensureCi();
      proj.status = plan.tasks.some((t) => t.status === 'error') || chk.remaining ? 'error' : 'done';
      await mem.saveRun({ id: runId, project_id: id, project_name: proj.name, target: proj.target, status: proj.status, errors: chk.seen, fixed: chk.fixed, rounds: chk.rounds, lessons_used: used.length });
      await persistLog(proj.status === 'done' ? 'Build finished ✔' : 'Build finished with errors', proj.status === 'done' ? 'ok' : 'err');
    } catch (e) {
      proj.status = e.name === 'AbortError' ? 'stopped' : 'error';
      await persistLog(e.name === 'AbortError' ? 'Stopped' : e.message, 'err');
    } finally {
      abort = null; await save(); await drawTree();
    }
    if (proj.status === 'done' && isMobileTarget(proj.target)) shipApp({ auto: true });
  }

  async function modify() {
    const ask = await promptDialog('Change something', 'What should change? (e.g. "add a dark/light toggle" or "fix the timer not stopping")', '');
    if (!ask) return;
    abort = new AbortController(); proj.status = 'building'; drawHeader();
    try {
      const { files } = await loadFiles(id);
      await persistLog(`Change request: ${ask}`, 'info');
      const isBug = /\b(bug|fix|error|broken|crash|doesn'?t|does not|won'?t|not working|fails?)\b/i.test(ask);
      const route = isBug ? 'review' : /\b(readme|docs?)\b/i.test(ask) ? 'docs' : 'frontend';
      await mem.init();
      const lessons = await mem.relevant({ text: ask + ' ' + proj.prompt, target: proj.target, errors: isBug ? [ask] : [], limit: 10 });
      const runId = 'chg-' + Date.now().toString(36);
      let errRec = null;
      if (isBug) errRec = await mem.recordError({ run_id: runId, project_id: id, phase: 'user', message: ask.slice(0, 600) });
      const r = await callModel(route, (isBug ? fixSystem : workerSystem(route)) + mem.lessonsPrompt(lessons), `App: ${proj.name} (${TARGETS[proj.target]?.label}).\n${isBug ? `Problem reported by the user:\n1. ${ask}` : `Change request: ${ask}`}${designPrompt(proj.design)}\n\n${filesContext(files, [], 90000)}`, [], 'change');
      const out = parseFileBlocks(r.text);
      if (!Object.keys(out).length) throw new Error('No files returned: ' + r.text.slice(0, 200));
      await writeFiles(id, out);
      await persistLog(`Updated: ${Object.keys(out).join(', ')}`, 'ok');
      if (isBug) {
        const learned = parseLessons(r.text);
        for (const L of learned) { const rec = await mem.learn({ error: ask, lesson: L.lesson, fix_summary: L.fix, target: proj.target, tags: L.tags || [] }); if (rec) await mem.markErrorFixed(errRec, rec.id); }
        if (learned.length) await persistLog(`🧠 Learned ${learned.length} lesson(s) from your report`, 'ok');
      }
      const chk = await checkAndFix({ runId, usedLessons: lessons });
      await ensureCi();
      await mem.saveRun({ id: runId, project_id: id, project_name: proj.name, target: proj.target, status: chk.remaining ? 'error' : 'done', errors: chk.seen + (isBug ? 1 : 0), fixed: chk.fixed, rounds: chk.rounds, change: ask.slice(0, 200) });
      proj.status = chk.remaining ? 'error' : 'done';
    } catch (e) { proj.status = e.name === 'AbortError' ? 'stopped' : 'error'; await persistLog(e.message, 'err'); }
    finally { abort = null; await save(); await drawTree(); }
    if (proj.status === 'done' && isMobileTarget(proj.target)) shipApp({ auto: true });
  }

  /** Paths whose content is still exactly the starter template (i.e. no model wrote them). */
  async function starterOnly() {
    const { files } = await loadFiles(id);
    const tpl = starter(proj.target, proj.name).files;
    const webDir = TARGETS[proj.target]?.webDir || '.';
    const inWeb = (p) => webDir === '.' ? !p.includes('/') : p.startsWith(webDir + '/');
    const webFiles = Object.keys(files).filter((p) => inWeb(p) && /\.(html?|m?js|css)$/i.test(p));
    const changed = webFiles.filter((p) => files[p] !== tpl[p]);
    return { files, webDir, empty: !changed.length, indexIsStarter: files[(webDir === '.' ? '' : webDir + '/') + 'index.html'] === tpl[(webDir === '.' ? '' : webDir + '/') + 'index.html'] };
  }

  /** If the task models left the app as the empty starter, write the whole app in one call (different models first). */
  async function ensureAppCode({ tpl, plan, skills, lp, runId }) {
    const st = await starterOnly();
    if (!st.empty && !st.indexIsStarter) return;
    await persistLog(st.empty ? 'No app code was written yet, so one model is writing the whole app…' : 'index.html is still the blank starter, writing the real screens…', 'err');
    const dir = tpl.webDir === '.' ? '' : tpl.webDir + '/';
    const user = `App: ${proj.name}\nTarget: ${TARGETS[proj.target].label}. ALL web code goes in "${dir || 'the repo root'}" (${dir}index.html is the entry page).\nPlan summary: ${plan.summary}\n\nOriginal request:\n${proj.prompt}\n\nWrite the COMPLETE, working app now: ${dir}index.html with the real UI (not a placeholder), ${dir}styles.css and ${dir}app.js (plus any other files it needs, all inside "${dir || './'}"). Every screen and feature from the request must exist and work. Use only relative paths and no build step.${designPrompt(proj.design)}\n\n${filesContext(st.files, [dir + 'index.html', dir + 'app.js', dir + 'styles.css'])}`;
    const avoid = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await callModel('frontend', workerSystem('frontend') + skillsPrompt(skills) + lp, user, [], 'Whole app' + (attempt > 1 ? ` (try ${attempt})` : ''), avoid);
        const out = parseFileBlocks(r.text);
        if (Object.keys(out).length) { await writeFiles(id, out); await persistLog(`Whole app: wrote ${Object.keys(out).join(', ')}`, 'ok'); await drawTree(); return; }
        avoid.push([r.provider, r.model]);
      } catch (e) { if (e.name === 'AbortError') throw e; await persistLog('Whole app: ' + e.message.slice(0, 300), 'err'); if (/All models failed/.test(e.message)) break; }
    }
    await mem.recordError({ run_id: runId, project_id: id, phase: 'model', message: 'No model wrote the app code (project is still the blank starter)', fixed: false });
    throw new Error('The models did not write any app code, so the app would be a blank screen. Check Settings → Providers (keys / "Find working models"), then tap Rebuild.');
  }

  /** iOS/Android projects always carry the workflow that builds an installable APK / IPA. */
  async function ensureCi() {
    if (!isMobileTarget(proj.target)) return {};
    const { files } = await loadFiles(id);
    const patch = ensureNativeBuild(proj.target, proj.name, files);
    if (Object.keys(patch).length) { await writeFiles(id, patch); await persistLog(`App build workflow ready (${Object.keys(patch).join(', ')})`, 'ok'); await drawTree(); }
    return patch;
  }

  let watching = false;
  /** Pushes the project and runs GitHub Actions to produce the APK / IPA, then shows the downloads. */
  async function shipApp({ auto = false, pushed = null, token = null } = {}) {
    if (watching) return;
    if (!pushed?.sha || pushed?.changed === false) {
      const st = await starterOnly();
      if (st.empty || st.indexIsStarter) {
        proj.ci = { status: 'error', error: 'This project has no app code yet (only the blank starter), so the APK/IPA would just be a title and an empty screen. Tap Rebuild first.' };
        await persistLog('Not building the APK/IPA: the app code is missing (blank starter). Rebuild first.', 'err'); await save(); drawCi();
        return;
      }
      if (!auto && proj.status !== 'done' && !(await confirmDialog('Build anyway?', 'The last build had errors, so the app may not work. Build the APK/IPA anyway?', 'Build'))) return;
    }
    token = token || await findGithubToken();
    if (!token) {
      proj.ci = { status: 'needs_github' }; await save(); drawCi();
      await persistLog('To get the installable app, connect GitHub (Builder → GitHub access). Then tap 📦 Build.', 'err'); await save();
      return;
    }
    watching = true; drawHeader();
    const ctl = new AbortController();
    try {
      let p = pushed;
      const since = pushed?.since || Date.now();
      if (!p) {
        await ensureCi();
        const { files } = await loadFiles(id);
        await persistLog(`${auto ? 'Building the app on GitHub Actions' : 'Pushing'} → ${proj.repo || slug(proj.name)}…`, 'info');
        p = await pushProject({ token, repo: proj.repo || slug(proj.name), files, isPrivate: proj.repoPrivate !== false, message: `Dado: ${proj.name}`, onProgress: (m) => log(m) });
        proj.repo = `${p.owner}/${p.name}`; proj.repoUrl = p.url;
        await persistLog(`Pushed: ${p.url}`, 'ok');
      }
      if (!p.changed && !pushed?.sha) { await dispatchWorkflow({ token, owner: p.owner, name: p.name, branch: p.branch }); await persistLog('No file changes, so I started the build by hand', 'info'); }
      proj.ci = { status: 'queued', sha: p.changed ? p.sha : null, since, repo: proj.repo, repoUrl: p.url }; await save(); drawCi();
      const res = await watchNativeBuild({ token, owner: p.owner, name: p.name, sha: p.changed ? p.sha : null, since, signal: ctl.signal,
        onProgress: (m) => log(m), onUpdate: (u) => { proj.ci = { ...proj.ci, ...u }; drawCi(); } });
      proj.ci = { ...proj.ci, ...res };
      if (res.conclusion === 'success' && res.assets.length) {
        await persistLog(`📦 App ready: ${res.assets.map((a) => a.name).join(', ')}`, 'ok');
        toast('Your app is built. Download it from the App build card.', 'ok', 8000);
      } else {
        await persistLog(`App build ${res.conclusion || 'ended'}${res.assets.length ? ' (some files are ready)' : ''}. Open the run for details.`, 'err');
        await mem.recordError({ run_id: 'ci-' + res.runId, project_id: id, phase: 'ci', message: `GitHub Actions build ${res.conclusion} for ${proj.target}: ${(proj.ci.jobs || []).filter((j) => j.conclusion && j.conclusion !== 'success').map((j) => j.name + ' ' + j.conclusion).join(', ')}`, fixed: false }).catch(() => {});
      }
    } catch (e) {
      if (e.name !== 'AbortError') { proj.ci = { ...(proj.ci || {}), status: 'error', error: e.message }; await persistLog('App build: ' + e.message, 'err'); toast(e.message, 'err', 8000); }
    } finally { watching = false; await save(); drawCi(); }
  }

  function drawCi() {
    const ci = proj.ci;
    if (!isMobileTarget(proj.target) || !ci) { ciCard.style.display = 'none'; return; }
    ciCard.style.display = '';
    ciCard.innerHTML = '';
    const done = ci.status === 'completed';
    const pill = ci.status === 'needs_github' ? ['warn', 'Needs GitHub'] : ci.status === 'error' ? ['err', 'Error'] : done ? (ci.conclusion === 'success' ? ['ok', 'Ready'] : ['err', ci.conclusion || 'failed']) : ['warn', ci.status === 'in_progress' ? 'Building…' : 'Queued…'];
    const a = (href, text) => h('a.btn.sm', { href, target: '_blank', rel: 'noopener' }, text);
    ciCard.append(h('div.row', h('strong.grow', '📦 App build'), h('span.pill.' + pill[0], pill[1])));
    if (ci.status === 'needs_github') ciCard.append(h('p.small.muted', 'Connect GitHub in Builder → GitHub access, then tap 📦 Build. GitHub Actions builds the APK / IPA for free.'));
    if (ci.error) ciCard.append(h('p.small', ci.error));
    if (ci.jobs?.length) ciCard.append(h('div.small.muted', ci.jobs.map((j) => `${j.name}: ${j.conclusion || j.status}`).join(' · ')));
    if (!done && ci.status !== 'needs_github' && ci.status !== 'error') ciCard.append(h('p.small.muted', 'Android takes about 5 minutes, iOS about 10. You can leave this page; come back to see the downloads.'));
    const links = h('div.row');
    for (const f of ci.assets || []) links.append(a(f.url, (/\.ipa$/i.test(f.name) ? ' iOS ' : ' Android ') + '⬇ ' + f.name));
    if (ci.releaseUrl) links.append(a(ci.releaseUrl, 'Release'));
    if (ci.runUrl) links.append(a(ci.runUrl, 'Run on GitHub'));
    if (links.childNodes.length) ciCard.append(links);
    if (done && (ci.assets || []).length) {
      const tips = [];
      if (ci.assets.some((f) => /\.apk$/i.test(f.name))) tips.push('Android: open the APK link on the phone and allow installing from this source.');
      if (ci.assets.some((f) => /\.ipa$/i.test(f.name))) tips.push('iPhone: the IPA is unsigned. Install it with AltStore or SideStore (free Apple ID; re-sign every 7 days), or sign it with a paid developer account.');
      if (proj.repoPrivate !== false) tips.push('The repo is private, so be signed in to GitHub in your browser to download.');
      ciCard.append(h('p.small.muted', tips.join(' ')));
    }
  }

  /** Finds errors (static + running the app), fixes them with the review model, re-checks, and learns from each fix. */
  async function checkAndFix({ runId, usedLessons = [], maxRounds = 3 } = {}) {
    const webDir = TARGETS[proj.target]?.webDir || '.';
    let open = [], round = 0, fixed = 0, seen = 0;
    for (;;) {
      if (abort?.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { files } = await loadFiles(id);
      await persistLog(round ? `Re-checking after fix ${round}…` : 'Checking: references, syntax, then running the app in a hidden preview…', 'info');
      const rt = await runtimeCheck(id, entryFor(files, webDir));
      if (rt.skipped) await persistLog(rt.skipped, 'info');
      const found = [...staticCheck(files, webDir), ...rt.errors];
      const now = new Set(found.map((e) => mem.signature(e.message)));
      if (round > 0) {
        const gone = open.filter((e) => !now.has(e.signature)), stay = open.filter((e) => now.has(e.signature));
        for (const e of gone) await mem.markErrorFixed(e, e._lesson);
        fixed += gone.length;
        await mem.outcome(gone.map((e) => e._lesson).filter(Boolean), true);
        await mem.outcome(stay.map((e) => e._lesson).filter(Boolean), false);
        if (gone.length) await persistLog(`✔ ${gone.length} error(s) fixed and confirmed`, 'ok');
      }
      if (!found.length) {
        await persistLog(round ? 'All checks pass ✔' : 'Checks pass ✔ No errors when the app runs', 'ok');
        if (!round && usedLessons.length) await mem.outcome(usedLessons.map((l) => l.id), true);
        return { rounds: round, fixed, seen, remaining: 0 };
      }
      if (round >= maxRounds) { await persistLog(`${found.length} error(s) remain after ${round} fix rounds. Tap 🩺 Check & fix to try again, or describe the problem in ✏️ Change something.`, 'err'); return { rounds: round, fixed, seen, remaining: found.length }; }
      round++;
      open = [];
      for (const e of found) { const rec = await mem.recordError({ ...e, run_id: runId, project_id: id }); open.push(rec); await persistLog(`⚠ ${e.phase}${e.file ? ' · ' + e.file : ''}: ${e.message.split('\n')[0].slice(0, 220)}`, 'err'); }
      seen += found.length;
      const lessons = await mem.relevant({ text: proj.prompt, target: proj.target, errors: found.map((e) => e.message), limit: 12 });
      if (lessons.length) await persistLog(`🧠 Recalled ${lessons.length} lesson(s) for these errors`, 'info');
      const errList = found.map((e, i) => `${i + 1}. [${e.phase}${e.kind ? '/' + e.kind : ''}] ${e.file ? e.file + ': ' : ''}${e.message}`).join('\n');
      const r = await callModel('review', fixSystem + mem.lessonsPrompt(lessons), `App: ${proj.name} (${TARGETS[proj.target]?.label}). Web files are in "${webDir}".\nRequest: ${proj.prompt}\n\nERRORS FOUND:\n${errList}\n\n${filesContext(files, [...new Set(found.map((e) => e.file).filter((f) => files[f] != null))], 90000)}`, [], `fix ${round}`);
      const fixes = parseFileBlocks(r.text);
      const learned = parseLessons(r.text);
      // Remember which past lessons applied to which errors, so their track record updates.
      for (const e of open) { const hit = lessons.find((l) => l.signature && l.signature === e.signature); if (hit) e._lesson = hit.id; }
      for (const L of learned) {
        const err = found[(+L.error_index || 1) - 1] || found[0];
        const rec = await mem.learn({ error: err?.message, lesson: L.lesson, fix_summary: L.fix, target: proj.target, tags: L.tags || [] });
        if (rec) open.filter((e) => e.signature === rec.signature).forEach((e) => { e._lesson = rec.id; });
      }
      if (!Object.keys(fixes).length) { await persistLog(`Fix ${round}: the model returned no files`, 'err'); continue; }
      await writeFiles(id, fixes);
      await persistLog(`Fix ${round}: rewrote ${Object.keys(fixes).join(', ')}${learned.length ? ` · 🧠 learned ${learned.length} lesson(s)` : ''}`, 'ok');
      await drawTree();
    }
  }
  async function checkOnly() {
    if (abort) return;
    abort = new AbortController(); drawHeader();
    try {
      await mem.init();
      const runId = 'chk-' + Date.now().toString(36);
      const chk = await checkAndFix({ runId });
      proj.status = chk.remaining ? 'error' : 'done';
      await mem.saveRun({ id: runId, project_id: id, project_name: proj.name, target: proj.target, status: proj.status, errors: chk.seen, fixed: chk.fixed, rounds: chk.rounds });
    } catch (e) { proj.status = e.name === 'AbortError' ? 'stopped' : 'error'; await persistLog(e.message, 'err'); }
    finally { abort = null; await save(); await drawTree(); }
  }
  async function openPreview() {
    const { files } = await loadFiles(id);
    if (!Object.keys(files).length) return toast('No files yet', 'err');
    if (!navigator.serviceWorker?.controller) return toast('Preview needs the offline service worker. Reload Dado once, then try again.', 'err');
    window.open(previewUrl(id, entryFor(files, TARGETS[proj.target]?.webDir || '.')), '_blank');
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
      if (isMobileTarget(proj.target)) { await ensureCi(); Object.assign(files, (await loadFiles(id)).files); }
      const since = Date.now();
      const pushed = await pushProject({ token: res.token, repo: res.repo, files, isPrivate: res.isPrivate, message: `Dado: ${proj.name}`, onProgress: (m) => log(m) });
      const url = pushed.url;
      proj.repo = `${pushed.owner}/${pushed.name}`; proj.repoUrl = url; proj.repoPrivate = res.isPrivate;
      await persistLog(`Pushed: ${url}`, 'ok'); await save();
      toast('Pushed to ' + url, 'ok', 8000);
      if (isMobileTarget(proj.target)) shipApp({ pushed: { ...pushed, since }, token: res.token });
    } catch (e) { await persistLog('Push failed: ' + e.message, 'err'); toast(e.message, 'err', 8000); }
  }

  async function remove() {
    if (!(await confirmDialog('Delete project?', `This deletes "${proj.name}" and its files.`, 'Delete'))) return;
    await db.delWhere('project_files', 'project_id', id);
    await db.del('projects', id);
    location.hash = '#/builder';
  }

  drawHeader(); drawTasks(); await drawTree();
  drawCi();
  if (isMobileTarget(proj.target) && proj.ci && ['queued', 'in_progress'].includes(proj.ci.status) && proj.ci.repo) {
    const [owner, name] = proj.ci.repo.split('/');
    findGithubToken().then((token) => token && shipApp({ token, pushed: { owner, name, sha: proj.ci.sha, changed: true, url: proj.ci.repoUrl, since: proj.ci.since } }));
  }
  if (query && query.includes('run=1')) { history.replaceState(null, '', `#/builder/${id}`); run(); }
  return () => abort?.abort();
}
