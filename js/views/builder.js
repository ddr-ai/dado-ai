// Builder: contract-driven app architect, parallel multi-provider DAG task runner, connected research tools,
// surgical SEARCH/REPLACE patch engine, interactive runtime verification, undo snapshots, and live split preview.
import * as db from '../db.js';
import { h, toast, copyText, promptDialog, slug, confirmDialog, getSettings, setSettings } from '../util.js';
import * as kilo from '../kilo.js';
import { getProvider } from '../providers.js';
import { renderMarkdown } from '../markdown.js';
import { routedChat, getRoutes } from '../routing.js';
import { TARGETS, starter, ensureNativeBuild, isMobileTarget, mobilePlatforms } from '../templates.js';
import { makeZip, downloadBlob } from '../zip.js';
import { pushProject, watchNativeBuild, dispatchWorkflow } from '../github.js';
import { findGithubToken, agentTools, executeToolCall } from '../tools.js';
import { fileToAttachment, attachmentChip } from './chat.js';
import { listSkills, selectSkills, skillsPrompt } from '../skills.js';
import * as mem from '../builder-memory.js';
import * as gha from '../github-access.js';
import { staticCheck, runtimeCheck, entryFor, previewUrl } from '../builder-check.js';
import {
  parseFileBlocks,
  applyOutputBlocks,
  smartFilesContext,
  syncServiceWorkerShell,
  scheduleTaskWaves,
} from '../project-context.js';

export { parseFileBlocks, applyOutputBlocks };

const TASK_ROUTE = { plan: 'plan', frontend: 'frontend', ui: 'frontend', backend: 'backend', review: 'review', debug: 'review', docs: 'docs', vision: 'vision', files: 'longctx' };
const TASK_TEMP = { plan: 0.2, frontend: 0.15, backend: 0.12, review: 0.1, docs: 0.3, vision: 0.2, longctx: 0.15 };

export function parseJsonLoose(text) {
  let t = String(text || '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1];
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

const FILE_FORMAT = `Output every file you create or rewrite in full (never partial stubs or "// ... rest of code"), each in exactly this format:
=== FILE: relative/path/to/file.ext ===
<entire working file content>
=== END FILE ===
Do not wrap the content in markdown fences. After the files, add at most 3 short lines of notes.`;

const PATCH_OR_FILE_FORMAT = `For small or targeted edits to existing files, prefer surgical patches so untouched code stays intact:
=== PATCH: relative/path/to/existing.ext ===
<<<<<<< SEARCH
<exact existing lines>
=======
<replacement lines>
>>>>>>> REPLACE
=== END PATCH ===

For brand-new files or major rewrites of a file, output the complete file instead:
=== FILE: relative/path/to/file.ext ===
<entire working file content>
=== END FILE ===
Never use "// ... rest of code" inside a FILE block, and do not wrap file content in markdown fences.`;

const DESIGN_SPEC = `
- Also design the app (you are the product designer too). Add "design" to the JSON: {"style": string (visual direction), "colors": {"background","surface","text","muted","primary","accent","error"} as hex, "typography": string, "layout": string (navigation pattern, responsive/mobile behaviour, safe areas), "screens": [{"name", "purpose", "layout": string, "components": [string], "ids": [element IDs the code must use]}], "components": [{"name", "description", "states": [string]}], "data": string (models/storage), "interactions": string (flows, empty/loading/error states)}.
- Every screen and feature in the request must appear in the design, and every task's instructions must say which screens/components it implements.`;

function plannerSystem(withDesign = false) {
  const targets = Object.entries(TARGETS).map(([k, v]) => `- "${k}": ${v.stack}. Web code goes in "${v.webDir === '.' ? 'the repo root' : v.webDir + '/'}"`).join('\n');
  return `You are Dado's lead architect. Break an app build request into a concrete, dependency-ordered engineering plan that produces a COMPLETE, genuinely working application (never a mockup or shell).
Targets and their starter template (already provided: package.json/config files, CI workflow in .github/workflows, BUILDING.md, a minimal PWA web shell):
${targets}
Rules:
- Return ONLY a JSON object, no prose:
  {
    "name": string,
    "target": one of the target keys,
    "summary": string,
    "stack": string,
    "requirements": [{"id": "r1", "feature": string, "behavior": "exact interactive flow, validation, and data persistence"}],
    "contracts": {
      "storageKeys": [string],
      "dataShape": string,
      "modules": {"relative/path.js": ["exportedFn(args) -> return"]},
      "domIds": [string]
    },
    "probes": [{"selector": "#main-element-id", "label": string}],
    "tasks": [{
      "id": "t1",
      "type": "frontend"|"backend"|"docs"|"vision",
      "title": string,
      "dependsOn": [task IDs that must finish before this task starts, e.g. [] for foundation tasks, ["t1"] for dependent tasks],
      "reads": [relative paths this task imports or binds to],
      "files": [relative paths this task writes],
      "requirements": ["r1"],
      "instructions": string
    }]
  }
- Flesh out all core product workflows implied by the user's request in "requirements" (full CRUD/state persistence in localStorage or IndexedDB, real calculations/logic, empty/error states, keyboard & mobile touch UX, offline readiness).
- 2 to 7 tasks. Order tasks cleanly: put shared state/data modules or core HTML/CSS foundation in early tasks ("dependsOn": []), then UI/controller tasks that wire into them ("dependsOn": ["t1"]). Sibling tasks that don't depend on each other's files should share the same "dependsOn" so Dado runs them in parallel across providers.
- Keep it buildable as static files with no bundler (ES modules, relative "./" imports, optional pinned esm.sh/jsdelivr CDN imports only when truly needed). Put web files in the target's web folder.
- Every local <script> or ES module import referenced by HTML/JS MUST be listed in some task's "files".
- Do not plan CI workflow files; they exist. Always include one "docs" task for README.md.
- Each task's instructions must name the exact exports, function signatures, DOM element IDs, and data shapes from "contracts".${withDesign ? DESIGN_SPEC : ''}`;
}

function designMarkdown(name, d) {
  const li = (a) => (a || []).map((x) => '- ' + (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
  return `# ${name}: design (planned by Kilo Code)\n\n**Style:** ${d.style || ''}\n\n**Colors:** ${Object.entries(d.colors || {}).map(([k, v]) => `${k} ${v}`).join(', ')}\n\n**Typography:** ${d.typography || ''}\n\n**Layout:** ${d.layout || ''}\n\n## Screens\n${(d.screens || []).map((sc) => `### ${sc.name}\n${sc.purpose || ''}\n\nLayout: ${sc.layout || ''}\n\nComponents:\n${li(sc.components)}\n\nElement IDs: ${(sc.ids || []).join(', ')}`).join('\n\n')}\n\n## Components\n${(d.components || []).map((c) => `- **${c.name}**: ${c.description || ''}${c.states?.length ? ` (states: ${c.states.join(', ')})` : ''}`).join('\n')}\n\n## Data\n${d.data || ''}\n\n## Interactions\n${d.interactions || ''}\n`;
}

const designPrompt = (d) => d ? `\n\nDESIGN SPEC (planned by Kilo Code, also saved as DESIGN.md). Follow it exactly: screens, layout, colors, typography, components, states and element IDs:\n${JSON.stringify(d).slice(0, 10000)}` : '';

function contractsPrompt(plan) {
  const parts = [];
  if (Array.isArray(plan?.requirements) && plan.requirements.length) {
    parts.push('FUNCTIONAL REQUIREMENTS (every item assigned to you must work end-to-end, never mocked):\n' +
      plan.requirements.map((r, i) => `- [${r.id || 'r' + (i + 1)}] ${r.feature || ''}: ${r.behavior || r.description || ''}`).join('\n'));
  }
  if (plan?.contracts && typeof plan.contracts === 'object') {
    parts.push('SHARED INTERFACE CONTRACTS (use these exact export names, DOM IDs, and storage keys):\n' +
      JSON.stringify(plan.contracts, null, 2).slice(0, 6000));
  }
  return parts.length ? '\n\n' + parts.join('\n\n') : '';
}

function workerSystem(type, allowPatches = false) {
  const role = type === 'frontend'
    ? 'senior frontend & UI engineer'
    : type === 'backend'
      ? 'senior application & systems engineer'
      : type === 'docs'
        ? 'technical writer'
        : 'full-stack engineer';
  const rules = type === 'docs'
    ? 'Write a clear, accurate README.md documenting features, architecture, local usage, and PWA installation.'
    : `Engineering standards:
- Write COMPLETE, working, production-quality code that runs directly in the browser as a static PWA with no build step.
- ZERO PLACEHOLDERS: never leave "// TODO", "// ... rest of code", "Coming soon" alerts, dead buttons, or unhooked forms. Every control in the UI must be wired to real working logic and state updates.
- DATA & STATE: persist user data reliably (localStorage or IndexedDB) with defensive JSON parsing. If seeding sample data for first launch, only seed when storage is empty and let the user add, edit, and delete items freely.
- CONSISTENCY: match exact export names, relative "./" import paths, and DOM element IDs from the SHARED INTERFACE CONTRACTS and PROJECT MAP.
- UX & PWA: ensure responsive mobile/desktop layout, safe-area padding, keyboard accessibility (Enter/Escape), empty/error states, and smooth visual polish.`;
  return `You are Dado's ${role}.\n${rules}\n\n${allowPatches ? PATCH_OR_FILE_FORMAT : FILE_FORMAT}`;
}

const reviewSystem = `You are Dado's code reviewer, completeness auditor, and debugger.
Audit the generated app against BOTH technical correctness AND every functional requirement in the user's request and plan:
1. Broken references, missing local files, ES module import/export mismatches, missing DOM #id targets, syntax errors, or runtime crashes.
2. Incomplete or stubbed features: any button, form, screen, filter, timer, calculation, or persistence flow requested by the user that is missing, dead, or hardcoded instead of genuinely interactive and functional.
Fix all bugs and flesh out any missing/stubbed functionality so the application truly does everything it was intended to do.
If every requested feature is fully implemented, wired, and bug-free, reply with the single word: LGTM
Otherwise output only the surgical patches or complete files needed.
${PATCH_OR_FILE_FORMAT}`;

const fixSystem = `You are Dado's debugger. The app below was checked and run in a real browser preview (including automated UI interactions), and the errors listed were found.
Fix the root cause of every error:
- Missing files or modules: create them with full working exports, or fix the wrong path.
- Import/export or DOM ID mismatches: align the exported names and HTML/JS element IDs.
- Placeholder/stub errors or runtime exceptions: write the complete working implementation.
Keep everything else working and unchanged.
${PATCH_OR_FILE_FORMAT}
After the patches/files, teach Dado's builder so it never makes these mistakes again. Output:
=== LESSONS ===
[{"error_index": 1, "lesson": "one general rule, written for any future app, that prevents this kind of error (no project-specific names)", "fix": "what you changed", "tags": ["js"]}]
=== END LESSONS ===`;

export function parseLessons(text) {
  const m = /={3,}\s*LESSONS\s*={3,}\s*([\s\S]*?)(?:={3,}\s*END LESSONS\s*={3,}|$)/i.exec(text || '');
  if (!m) return [];
  try {
    const a = m[1].indexOf('['), b = m[1].lastIndexOf(']');
    if (a < 0 || b <= a) return [];
    const j = parseJsonLoose('{"x":' + m[1].slice(a, b + 1) + '}').x;
    return Array.isArray(j) ? j.filter((x) => x && x.lesson) : [];
  } catch { return []; }
}

const NEEDS_RESEARCH_RE = /\b(public api|rest api|live (?:data|prices?|weather|rates?|news|scores?|feed)|fetch from|endpoint|openapi|graphql|webhook|supabase|firebase|cdn|esm\.sh|jsdelivr|unpkg|three\.?js|chart\.?js|d3|leaflet|mapbox|marked|pdf\.?js|tesseract|ffmpeg)\b/i;
const SAFE_TOOL_RE = /(search|find|read|get|list|open|fetch|http|npm|mdn|docs|package|crate|pypi|repo|quote|rate|crypto|context7|deepwiki)/i;
const MUTATING_TOOL_RE = /(delete|remove|drop|create_repo|push|write|send|post_message|charge|pay|revoke|update_record)/i;

export async function render(root, param) {
  const page = h('div.page');
  root.append(page);
  if (param) return renderProject(page, param);
  return renderHome(page);
}

async function renderHome(page) {
  const projects = (await db.all('projects')).sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  const routes = await getRoutes();
  const s = getSettings();
  const name = h('input', { type: 'text', placeholder: 'e.g. Gym Tracker', value: '' });
  const target = h('select', h('option', { value: 'auto' }, 'Let the planner choose'), ...Object.entries(TARGETS).map(([k, v]) => h('option', { value: k }, v.label)));
  const desc = h('textarea', { rows: 6, placeholder: 'Describe the app: what it does, screens, data, style. e.g. "An offline gym log PWA with workouts, sets/reps, PR charts and a rest timer."' });
  const review = h('input', { type: 'checkbox', checked: true });
  const useKilo = h('input', { type: 'checkbox', checked: s.kiloPlan !== false, onchange: () => setSettings({ kiloPlan: useKilo.checked }) });
  const useTools = h('input', { type: 'checkbox', checked: s.builderTools !== false, onchange: () => setSettings({ builderTools: useTools.checked }) });
  const files = [];
  const chips = h('div');
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, onchange: async () => { for (const f of fileIn.files) files.push(await fileToAttachment(f)); fileIn.value = ''; drawChips(); } });
  const drawChips = () => { chips.innerHTML = ''; files.forEach((a) => chips.append(attachmentChip(a, () => { files.splice(files.indexOf(a), 1); drawChips(); }))); };
  const go = h('button.btn.primary', { onclick: async () => {
    if (!desc.value.trim()) return toast('Describe what to build', 'err');
    const p = await db.put('projects', {
      name: name.value.trim() || 'Untitled app',
      target: target.value,
      prompt: desc.value.trim(),
      attachments: files,
      review: review.checked,
      kilo: useKilo.checked,
      useTools: useTools.checked,
      status: 'queued',
      log: [],
    });
    location.hash = `#/builder/${p.id}?run=1`;
  } }, '🛠️ Plan & build');

  const routeSummary = ['plan', 'frontend', 'backend', 'review', 'docs', 'vision'].map((t) => h('span.pill', `${t}: ${(routes[t][0] || []).join(' / ') || '—'}`));
  page.append(
    h('h1', 'Builder'),
    h('p.sub', 'Contract-driven app builder: designs requirements & module interfaces, runs tasks in parallel across your connected AI providers, verifies UI interactions in a live preview, and self-fixes bugs.'),
    h('div.card',
      h('div.grid2', h('label.f', h('span', 'Project name'), name), h('label.f', h('span', 'Target'), target)),
      h('label.f', h('span', 'What should Dado build?'), desc),
      chips,
      h('div.row', h('button.btn.sm', { onclick: () => fileIn.click() }, '📎 Attach mockups / files'), fileIn,
        h('label.switch', review, h('span.small', 'Completeness & debug audit')),
        h('label.switch', useKilo, h('span.small', 'Plan & design with Kilo Code')),
        h('label.switch', useTools, h('span.small', 'Research APIs/docs with tools')),
        h('div.grow'), go),
      h('div.row.small', { style: { marginTop: '10px' } }, h('span.muted', 'Routing:'), ...routeSummary, h('a', { href: '#/settings' }, 'edit')),
      h('p.small.muted', 'PWA & web targets run offline immediately in your browser and export as a static PWA. Native targets (Android, iOS, desktop) also include a GitHub Actions workflow.')),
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
      h('p.small.muted', 'Kilo Code plans the project, defines functional requirements & module contracts, and designs every screen (layout, colors, components, element IDs). Saved as DESIGN.md in the project.'),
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
      h('p.small.muted', `${st.lessons} lessons learned · ${st.errors} errors seen · ${st.fixed} fixed automatically · ${st.runs} checked builds${st.modelsTracked ? ` · ${st.modelsTracked} models ranked` : ''}. Every error the builder hits is fixed, turned into a reusable lesson, and used to rank reliable models.`),
      h('div.row',
        h('button.btn.sm', { onclick: lessonsModal }, 'View lessons & stats'),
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
    const models = await mem.getModelStats();
    await modal((close) => [
      h('h2', `Lessons (${all.length})`),
      all.length ? h('div', { style: { maxHeight: '38dvh', overflow: 'auto' } }, all.map((l) => {
        const row = h('div.card', { style: { marginBottom: '6px' } },
          h('div', l.lesson),
          l.error ? h('div.small.muted.mono', l.error.split('\n')[0].slice(0, 160)) : null,
          h('div.row.small.muted', h('span.grow', `${l.kind === 'rule' ? 'your rule' : 'learned'} · used ${l.hits || 0}× · worked ${l.successes || 0} · missed ${l.failures || 0}`),
            h('button.btn.sm.ghost', { onclick: async () => { await mem.remove('lessons', l.id); row.remove(); draw(); } }, 'Forget')));
        return row;
      })) : h('div.empty', 'Nothing learned yet. Build something; every error becomes a lesson.'),
      models.length ? h('div', { style: { marginTop: '14px' } },
        h('h3', 'Model track record'),
        h('div', { style: { maxHeight: '22dvh', overflow: 'auto' } },
          h('table.t',
            h('thead', h('tr', h('th', 'Model'), h('th', 'Tasks'), h('th', 'Clean builds'), h('th', 'Avg speed'))),
            h('tbody', ...models.map((m) => h('tr',
              h('td.mono.small', `${m.providerName || m.provider} · ${m.model}`),
              h('td.small', `${m.ok}/${m.calls} ok`),
              h('td.small', m.clean + m.dirty ? `${m.clean}/${m.clean + m.dirty}` : '—'),
              h('td.small', m.msTotal && m.calls ? `${(m.msTotal / m.calls / 1000).toFixed(1)}s` : '—'))))))) : null,
      h('div.row.end', { style: { marginTop: '10px' } }, h('button.btn', { onclick: () => close() }, 'Close')),
    ]);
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
async function replaceAllFiles(projectId, snapshotFiles) {
  const { rows } = await loadFiles(projectId);
  for (const r of rows) {
    if (snapshotFiles[r.path] == null) await db.del('project_files', r.id);
  }
  await writeFiles(projectId, snapshotFiles);
}

// Local undo checkpoints (kept in IndexedDB kv so Supabase project rows stay compact)
async function loadSnapshots(projectId) {
  return (await db.kvGet(`snap:${projectId}`)) || [];
}
async function pushSnapshot(projectId, label, files) {
  if (!files || !Object.keys(files).length) return;
  const list = await loadSnapshots(projectId);
  list.push({ at: Date.now(), label, files });
  await db.kvSet(`snap:${projectId}`, list.slice(-5));
}

async function renderProject(page, idParam) {
  const [id, query] = idParam.split('?');
  let proj = await db.get('projects', id);
  if (!proj) { page.append(h('div.empty', 'Project not found. ', h('a', { href: '#/builder' }, 'Back'))); return; }
  let abort = null;
  let current = null;
  let viewMode = getSettings().builderViewMode || 'code'; // 'code' | 'split' | 'preview'
  let previewDevice = getSettings().builderPreviewDevice || 'desktop'; // 'desktop' | 'phone'
  let snapshots = await loadSnapshots(id);

  const header = h('div.row');
  const statusPill = h('span.pill');
  const taskList = h('div.card');
  const logEl = h('div.log');
  const tree = h('div.tree');
  const viewer = h('div.fileview');
  const previewPane = h('div.preview-pane', { style: { display: 'none' } });
  const workspaceHead = h('div.row', { style: { margin: '20px 0 10px' } });
  const grid = h('div.builder-grid');
  const actions = h('div.row');
  const iterateInput = h('input', {
    type: 'text',
    placeholder: 'Ask Builder to add a feature, refine UI, or fix anything… (Enter to apply)',
    onkeydown: (e) => { if (e.key === 'Enter' && !abort && iterateInput.value.trim()) { const q = iterateInput.value.trim(); iterateInput.value = ''; runModify(q); } },
  });
  const iterateBtn = h('button.btn.sm.primary', {
    onclick: () => { if (!abort && iterateInput.value.trim()) { const q = iterateInput.value.trim(); iterateInput.value = ''; runModify(q); } },
  }, '✨ Apply change');
  const iterateBar = h('div.iterate-bar', iterateInput, iterateBtn);
  const ciCard = h('div.card', { id: 'appBuild', style: { display: 'none' } });

  grid.append(tree, viewer, previewPane);
  page.append(
    h('div.row', h('a.btn.sm', { href: '#/builder' }, '← Projects')),
    header,
    h('p.sub', proj.prompt),
    actions,
    iterateBar,
    ciCard,
    h('h2', 'Plan & requirements'),
    taskList,
    h('details', { open: true }, h('summary.muted', 'Build log'), logEl),
    workspaceHead,
    grid,
  );

  const log = (msg, cls = '') => { logEl.append(h('div' + (cls ? '.' + cls : ''), `[${new Date().toLocaleTimeString()}] ${msg}`)); logEl.scrollTop = logEl.scrollHeight; };
  for (const l of proj.log || []) log(l.msg, l.cls);
  const persistLog = async (msg, cls) => { log(msg, cls); proj.log = [...(proj.log || []), { msg, cls }].slice(-300); };

  function drawWorkspaceBar() {
    workspaceHead.innerHTML = '';
    const mkMode = (m, label) => h('button' + (viewMode === m ? '.active' : ''), {
      onclick: () => { viewMode = m; setSettings({ builderViewMode: m }); applyViewMode(); },
    }, label);
    workspaceHead.append(
      h('h2.grow', { style: { margin: 0 } }, 'Workspace'),
      h('div.seg', mkMode('code', '📄 Code'), mkMode('split', '◫ Split'), mkMode('preview', '👁 Live preview')),
    );
  }

  let previewFrame = null;
  async function refreshInlinePreview() {
    if (viewMode === 'code') return;
    const { files } = await loadFiles(id);
    previewPane.innerHTML = '';
    if (!Object.keys(files).length) {
      previewPane.append(h('div.empty', 'Build the project to see the live preview.'));
      return;
    }
    if (!navigator.serviceWorker?.controller) {
      previewPane.append(h('div.empty', 'Live preview uses Dado\'s offline service worker. Reload Dado once to activate it.'));
      return;
    }
    const url = previewUrl(id, entryFor(files, TARGETS[proj.target]?.webDir || '.')) + '?t=' + Date.now();
    previewFrame = h('iframe', { src: url, title: `${proj.name} preview` });
    const stage = h('div.preview-stage' + (previewDevice === 'phone' ? '.phone' : ''), previewFrame);
    const head = h('div.preview-head',
      h('strong.grow', 'Live PWA preview'),
      h('div.seg',
        h('button' + (previewDevice === 'desktop' ? '.active' : ''), { onclick: () => { previewDevice = 'desktop'; setSettings({ builderPreviewDevice: 'desktop' }); refreshInlinePreview(); } }, '🖥 Desktop'),
        h('button' + (previewDevice === 'phone' ? '.active' : ''), { onclick: () => { previewDevice = 'phone'; setSettings({ builderPreviewDevice: 'phone' }); refreshInlinePreview(); } }, '📱 Phone')),
      h('button.btn.sm.ghost', { onclick: () => refreshInlinePreview(), title: 'Reload preview' }, '↻'),
      h('button.btn.sm.ghost', { onclick: openPreview, title: 'Open in new tab' }, '↗ Tab'),
    );
    previewPane.append(head, stage);
  }

  function applyViewMode() {
    grid.className = 'builder-grid' + (viewMode === 'split' ? ' mode-split' : viewMode === 'preview' ? ' mode-preview' : '');
    previewPane.style.display = viewMode === 'code' ? 'none' : 'flex';
    drawWorkspaceBar();
    if (viewMode !== 'code') refreshInlinePreview();
  }

  function drawHeader() {
    header.innerHTML = '';
    statusPill.className = 'pill ' + (proj.status === 'done' ? 'ok' : proj.status === 'error' ? 'err' : 'warn');
    statusPill.textContent = proj.status;
    header.append(h('h1.grow', proj.name), statusPill);
    const running = !!abort;
    iterateInput.disabled = running;
    iterateBtn.disabled = running;
    actions.innerHTML = '';
    actions.append(
      running ? h('button.btn.danger', { onclick: () => abort?.abort() }, '■ Stop') : h('button.btn', { onclick: () => run() }, proj.plan ? '↻ Rebuild' : '▶ Build'),
      h('button.btn', { disabled: running, onclick: modify }, '✏️ Change something'),
      snapshots.length ? h('button.btn', { disabled: running, title: `Undo: ${snapshots[snapshots.length - 1].label}`, onclick: undoLast }, '↶ Undo') : null,
      h('button.btn', { disabled: running, onclick: () => checkOnly() }, '🩺 Check & fix'),
      h('button.btn', { onclick: openPreview }, '👁 Preview'),
      h('button.btn', { onclick: exportZip }, '⬇ Export ZIP'),
      isMobileTarget(proj.target) ? h('button.btn', { id: 'shipApp', disabled: running || watching, onclick: () => shipApp() }, '📦 Build ' + mobilePlatforms(proj.target).map((x) => x === 'ios' ? 'IPA' : 'APK').join(' + ')) : null,
      h('button.btn', { onclick: push }, '⬆ Push to GitHub'),
      h('button.btn.danger.ghost', { disabled: running, onclick: remove }, 'Delete'));
  }

  async function undoLast() {
    snapshots = await loadSnapshots(id);
    const snap = snapshots.pop();
    if (!snap) return;
    await db.kvSet(`snap:${id}`, snapshots);
    await replaceAllFiles(id, snap.files);
    await persistLog(`↶ Restored checkpoint before "${snap.label}"`, 'info');
    await save();
    await drawTree();
    refreshInlinePreview();
    toast('Restored previous version', 'ok');
  }

  function drawTasks() {
    taskList.innerHTML = '';
    const tasks = proj.plan?.tasks || [];
    if (!tasks.length) { taskList.append(h('div.muted.small', proj.status === 'queued' ? 'Waiting to plan…' : 'No plan yet.')); return; }
    if (proj.plan.summary) taskList.append(h('p.small', h('strong', (TARGETS[proj.target]?.label || proj.target) + ': '), proj.plan.summary));
    const reqs = proj.plan.requirements || [];
    if (reqs.length) {
      taskList.append(
        h('div.small.muted', 'Functional requirements:'),
        h('div.req-list', ...reqs.map((r) => h('span.req-chip', { title: r.behavior || '' }, `✓ ${r.feature || r.behavior || r.id}`))),
      );
    }
    for (const t of tasks) {
      const icon = { done: '✅', running: '⏳', error: '❌', skipped: '⏭' }[t.status] || '•';
      taskList.append(h('div.task', h('span.st', icon), h('div.grow',
        h('div', h('strong', t.title), ' ', h('span.pill', t.type), t.wave ? h('span.small.muted', ` · wave ${t.wave}`) : null),
        h('div.small.muted', (t.files || []).join(', ')),
        t.by ? h('div.small.muted', 'by ' + t.by) : null)));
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
      h('button.btn.sm.primary', { onclick: async () => {
        const { files } = await loadFiles(id);
        await pushSnapshot(id, `manual edit of ${path}`, files);
        snapshots = await loadSnapshots(id);
        await writeFiles(id, { [path]: ta.value });
        toast('Saved', 'ok');
        drawHeader();
        await drawTree();
        refreshInlinePreview();
      } }, 'Save')), ta);
  }

  async function save() { proj = await db.put('projects', proj); drawHeader(); drawTasks(); }

  /** Optional pre-build technical research using Dado's connected read-only tools when external APIs/CDNs are requested. */
  async function gatherResearch(promptText, skills) {
    if (proj.useTools === false || !NEEDS_RESEARCH_RE.test(promptText)) return '';
    let tools = await agentTools({ includeConnectorIds: skills.flatMap((s) => s.tools || []) });
    tools = tools.filter((t) => SAFE_TOOL_RE.test(t.name + ' ' + t.description) && !MUTATING_TOOL_RE.test(t.name)).slice(0, 24);
    if (!tools.length) return '';
    await persistLog(`Researching APIs/libraries with ${tools.length} connected tool(s)…`, 'info');
    const msgs = [{
      role: 'user',
      content: `App build request:\n${promptText}\n\nIf verifying a public API endpoint, library version, CDN ESM URL, or documentation will prevent guesswork, call at most 2 read-only tools now. Then summarize exact working URLs, CORS notes, and JSON response fields in <= 250 words. If no external lookup is needed, reply "NO_RESEARCH_NEEDED".`,
    }];
    try {
      for (let step = 0; step < 3; step++) {
        const r = await routedChat({
          task: 'plan',
          system: 'You are Dado\'s technical researcher preparing verified API/library facts for an app build.',
          messages: msgs,
          tools,
          temperature: 0.1,
          maxTokens: 1200,
          signal: abort.signal,
        });
        if (!r.toolCalls?.length) {
          if (!r.text || /NO_RESEARCH_NEEDED/i.test(r.text)) return '';
          await persistLog(`Research notes ready (${r.providerName} · ${r.model})`, 'ok');
          return `\n\nVERIFIED API & LIBRARY RESEARCH (use these real URLs and schemas):\n${r.text.slice(0, 4000)}`;
        }
        msgs.push({ role: 'assistant', content: r.text, tool_calls: r.toolCalls });
        for (const call of r.toolCalls.slice(0, 3)) {
          await persistLog(`🔧 Research tool: ${call.name}`, 'info');
          const res = await executeToolCall(call, tools);
          msgs.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: String(res).slice(0, 6000) });
        }
      }
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      await persistLog(`Research skipped: ${e.message.slice(0, 160)}`, 'info');
    }
    return '';
  }

  /** Kilo Code plans the tasks and designs the app. Returns the plan, or null to fall back to Dado's own planner. */
  async function kiloPlan(planReq, skills, lp) {
    const p = await getProvider('kilo');
    if (!p || !p.enabled) return null;
    const signed = kilo.signedIn(p);
    let model = getSettings().kiloModel || kilo.FREE_MODEL;
    if (!signed && !/(:free|\/free|-free)$/.test(model)) model = kilo.FREE_MODEL; // paid models need a Kilo sign-in
    for (const m of [...new Set([model, kilo.FREE_MODEL])]) {
      const t0 = performance.now();
      try {
        await persistLog(`Kilo Code is planning & designing (${m})…`, 'info');
        const r = await routedChat({
          explicit: { provider: 'kilo', model: m },
          system: plannerSystem(true) + skillsPrompt(skills) + lp,
          messages: [{ role: 'user', content: planReq }],
          json: true,
          temperature: 0.2,
          maxTokens: 6000,
          autoContinue: true,
          allowStreamRetry: true,
          signal: abort.signal,
        });
        const plan = parseJsonLoose(r.text);
        if (!Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('no tasks in the plan');
        plan.by = `Kilo Code · ${m}`;
        await mem.recordModelOutcome({ provider: 'kilo', providerName: 'Kilo Code', model: m, task: 'plan', ok: true, ms: Math.round(performance.now() - t0) });
        await persistLog(`Kilo Code planned ${plan.tasks.length} tasks${plan.design ? ` and designed ${(plan.design.screens || []).length} screen(s)` : ''}`, 'ok');
        return plan;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        await mem.recordModelOutcome({ provider: 'kilo', providerName: 'Kilo Code', model: m, task: 'plan', ok: false, ms: Math.round(performance.now() - t0) });
        await persistLog(`Kilo Code (${m}) failed: ${String(e.message).slice(0, 240)}`, 'err');
      }
    }
    await persistLog('Falling back to Dado\'s own planner', 'info');
    return null;
  }

  async function callModel(task, system, user, attachments, label, avoid = [], extraOpts = {}) {
    let last = '';
    const t0 = performance.now();
    const r = await routedChat({
      task,
      system,
      avoid,
      messages: [{ role: 'user', content: user, attachments }],
      signal: abort.signal,
      json: task === 'plan',
      temperature: TASK_TEMP[task] ?? 0.15,
      maxTokens: 8192,
      minOutTokens: task === 'plan' ? 1500 : 2048,
      allowStreamRetry: true,
      autoContinue: true,
      preferIdle: true,
      ...extraOpts,
      onAttempt: ({ provider, model }) => log(`${label}: trying ${provider.name} · ${model}`, 'info'),
      onFallback: ({ provider, error }) => log(`${label}: ${provider.name} failed → fallback (${error.message.slice(0, 200)})`, 'err'),
      onDelta: (_d, full) => { if (full.length - last.length > 1500) { last = full; logEl.lastChild && (logEl.lastChild.dataset.chars = full.length); } },
    });
    r.ms = Math.round(performance.now() - t0);
    log(`${label}: ${r.providerName} · ${r.model} returned ${r.text.length} chars${r.continued ? ` (auto-continued ${r.continued}×)` : ''}`, 'ok');
    return r;
  }

  async function syncPwaShell() {
    const webDir = TARGETS[proj.target]?.webDir || '.';
    const { files } = await loadFiles(id);
    const swPatch = syncServiceWorkerShell(files, webDir);
    if (swPatch) await writeFiles(id, swPatch);
  }

  async function run() {
    if (abort) return;
    const prev = await loadFiles(id);
    if (Object.keys(prev.files).length) {
      await pushSnapshot(id, 'rebuild', prev.files);
      snapshots = await loadSnapshots(id);
    }
    abort = new AbortController();
    proj.status = 'planning'; proj.log = []; logEl.innerHTML = ''; drawHeader();
    const taskAuthors = [];
    try {
      const atts = proj.attachments || [];
      const hasImages = atts.some((a) => a.kind === 'image');
      const skills = selectSkills(proj.prompt, await listSkills());
      await mem.init();
      const runId = 'run-' + Date.now().toString(36);
      const used = await mem.relevant({ text: proj.prompt, target: proj.target === 'auto' ? undefined : proj.target, limit: 10 });
      const lp = mem.lessonsPrompt(used);
      if (used.length) await persistLog(`Using ${used.length} lesson(s) from builder memory`, 'info');

      const research = await gatherResearch(proj.prompt, skills);
      const planReq = `Build request:\n${proj.prompt}\n\nProject name: ${proj.name}\nRequested target: ${proj.target === 'auto' ? 'choose the best one' : proj.target}${research}`;
      let plan = null;
      if (proj.kilo !== false && !hasImages) plan = await kiloPlan(planReq, skills, lp);
      if (!plan) {
        await persistLog(`Planning with the "${hasImages ? 'vision' : 'plan'}" route…`, 'info');
        const pr = await callModel(hasImages ? 'vision' : (planReq.length > 60000 ? 'longctx' : 'plan'), plannerSystem(true) + skillsPrompt(skills) + lp, planReq, atts, 'plan');
        try { plan = parseJsonLoose(pr.text); } catch { throw new Error('Planner did not return valid JSON: ' + pr.text.slice(0, 300)); }
        await mem.recordModelOutcome({ provider: pr.provider, providerName: pr.providerName, model: pr.model, task: 'plan', ok: true, ms: pr.ms });
      }
      if (!Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('Planner returned no tasks');
      proj.design = plan.design && typeof plan.design === 'object' ? plan.design : null;
      if (proj.target === 'auto') proj.target = TARGETS[plan.target] ? plan.target : 'pwa';
      if (plan.name && proj.name === 'Untitled app') proj.name = plan.name;
      plan.tasks = plan.tasks.slice(0, 8).map((t, i) => ({
        ...t,
        id: t.id || 't' + (i + 1),
        type: TASK_ROUTE[t.type] ? t.type : 'frontend',
        status: 'pending',
      }));
      const waves = scheduleTaskWaves(plan.tasks);
      waves.forEach((w, wi) => w.forEach((t) => { if (waves.length > 1) t.wave = wi + 1; }));
      proj.plan = plan; proj.status = 'building';
      await save();
      await persistLog(`Plan: ${plan.tasks.length} tasks in ${waves.length} wave(s) for ${proj.target}${(plan.requirements || []).length ? ` · ${plan.requirements.length} requirements` : ''}`, 'ok');

      // Seed the starter template (keeps any files already generated in a previous run).
      const { rows } = await loadFiles(id);
      const tpl = starter(proj.target, proj.name);
      const seed = Object.fromEntries(Object.entries(tpl.files).filter(([p]) => !rows.some((r) => r.path === p)));
      await writeFiles(id, seed, rows);
      if (proj.design) await writeFiles(id, { 'DESIGN.md': designMarkdown(proj.name, proj.design) });
      await drawTree();

      const executeTask = async (t) => {
        if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        t.status = 'running'; await save();
        const { files } = await loadFiles(id);
        const route = TASK_ROUTE[t.type] || 'frontend';
        const ctx = smartFilesContext(files, {
          focus: t.files || [],
          reads: t.reads || [],
          webDir: tpl.webDir,
          budget: 58000,
          includeDesignMd: !proj.design,
        });
        const user = `App: ${proj.name}\nTarget: ${TARGETS[proj.target].label} (web code in "${tpl.webDir}")\nPlan summary: ${plan.summary}\nStack: ${plan.stack || TARGETS[proj.target].stack}\n\nOriginal request:\n${proj.prompt}${research}${contractsPrompt(plan)}\n\nYOUR TASK (${t.type}): ${t.title}\nFiles to write: ${(t.files || []).join(', ') || '(decide)'}\nFiles to read/import from: ${(t.reads || []).join(', ') || '(see PROJECT MAP)'}\nInstructions: ${t.instructions}${designPrompt(proj.design)}\n\nOther tasks in the plan:\n${plan.tasks.filter((x) => x !== t).map((x) => `- [${x.id}] ${x.title}: ${(x.files || []).join(', ')}`).join('\n')}\n\n${ctx}`;
        try {
          const avoid = [];
          let r = null, out = {}, lastErr = null;
          for (let attempt = 1; attempt <= 3 && !Object.keys(out).length; attempt++) {
            if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const extra = attempt > 1 ? '\n\nIMPORTANT: reply ONLY with complete files in the exact "=== FILE: path ===" ... "=== END FILE ===" format. Write complete, working code for every required feature (zero placeholders).' : '';
            try {
              r = await callModel(route, workerSystem(t.type) + skillsPrompt(skills) + lp, user + extra, route === 'vision' ? atts : [], t.title + (attempt > 1 ? ` (try ${attempt})` : ''), avoid);
              out = applyOutputBlocks(files, r.text).files;
              if (!Object.keys(out).length) {
                avoid.push([r.provider, r.model]);
                await mem.recordModelOutcome({ provider: r.provider, providerName: r.providerName, model: r.model, task: route, ok: false, fmtFail: true, ms: r.ms });
                await mem.recordError({ run_id: runId, project_id: id, phase: 'model', message: `${r.providerName} · ${r.model} returned no files in the FILE format`, fixed: false });
                await persistLog(`${t.title}: ${r.providerName} · ${r.model} sent no files, trying another model…`, 'err');
              }
            } catch (e) {
              if (e.name === 'AbortError') throw e;
              lastErr = e;
              await persistLog(`${t.title}: ${e.message.slice(0, 300)}`, 'err');
              if (/All models failed/.test(e.message)) break;
            }
          }
          const n = Object.keys(out).length;
          if (!n) throw lastErr || new Error('No model returned files in the expected format');
          await writeFiles(id, out);
          await mem.recordModelOutcome({ provider: r.provider, providerName: r.providerName, model: r.model, task: route, ok: true, truncated: r.finishReason === 'length', ms: r.ms });
          if (t.type !== 'docs') taskAuthors.push({ provider: r.provider, providerName: r.providerName, model: r.model });
          t.status = 'done'; t.by = `${r.providerName} · ${r.model}`;
          await persistLog(`${t.title}: wrote ${n} file(s): ${Object.keys(out).join(', ')}`, 'ok');
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          t.status = 'error'; await persistLog(`${t.title}: ${e.message}`, 'err');
        }
        await save(); await drawTree();
      };

      for (let wi = 0; wi < waves.length; wi++) {
        if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const wave = waves[wi];
        if (wave.length > 1) await persistLog(`Running wave ${wi + 1}/${waves.length} in parallel (${wave.map((t) => t.title).join(' + ')})…`, 'info');
        await Promise.all(wave.map(executeTask));
      }

      await ensureAppCode({ tpl, plan, skills, lp, research, runId });

      if (proj.review !== false) {
        await persistLog('Completeness & bug review pass…', 'info');
        const { files } = await loadFiles(id);
        const revCtx = smartFilesContext(files, { webDir: tpl.webDir, budget: 85000, includeDesignMd: !proj.design });
        const r = await callModel('review', reviewSystem + lp, `App: ${proj.name} (${TARGETS[proj.target].label}).\nRequest: ${proj.prompt}${contractsPrompt(plan)}${designPrompt(proj.design)}\n\n${revCtx}`, [], 'review');
        if (!/^\s*LGTM\b/i.test(r.text)) {
          const applied = applyOutputBlocks(files, r.text);
          if (Object.keys(applied.files).length) {
            await writeFiles(id, applied.files);
            await persistLog(`Review improved/fixed: ${Object.keys(applied.files).join(', ')}`, 'ok');
          } else {
            await persistLog('Review: no file changes needed', 'ok');
          }
        } else {
          await persistLog('Review: LGTM — all requirements verified', 'ok');
        }
      }

      await syncPwaShell();
      const chk = await checkAndFix({ runId, usedLessons: used, probes: plan.probes || [] });
      for (const a of taskAuthors) {
        await mem.recordModelOutcome({ ...a, cleanCheck: chk.seen === 0 });
      }
      await ensureCi();
      proj.status = plan.tasks.some((t) => t.status === 'error') || chk.remaining ? 'error' : 'done';
      await mem.saveRun({ id: runId, project_id: id, project_name: proj.name, target: proj.target, status: proj.status, errors: chk.seen, fixed: chk.fixed, rounds: chk.rounds, lessons_used: used.length });
      await persistLog(proj.status === 'done' ? 'Build finished ✔' : 'Build finished with errors', proj.status === 'done' ? 'ok' : 'err');
    } catch (e) {
      proj.status = e.name === 'AbortError' ? 'stopped' : 'error';
      await persistLog(e.name === 'AbortError' ? 'Stopped' : e.message, 'err');
    } finally {
      abort = null; await save(); await drawTree(); refreshInlinePreview();
    }
    if (proj.status === 'done' && isMobileTarget(proj.target)) shipApp({ auto: true });
  }

  async function modify() {
    const ask = await promptDialog('Change something', 'What should change or be added? (e.g. "add CSV export and a weekly stats chart" or "fix the timer not stopping")', '');
    if (!ask) return;
    return runModify(ask);
  }

  async function runModify(ask) {
    if (!ask || abort) return;
    abort = new AbortController(); proj.status = 'building'; drawHeader();
    try {
      const { files } = await loadFiles(id);
      await pushSnapshot(id, ask.slice(0, 60), files);
      snapshots = await loadSnapshots(id);
      await persistLog(`Change request: ${ask}`, 'info');
      const isBug = /\b(bug|fix|error|broken|crash|doesn'?t|does not|won'?t|not working|fails?)\b/i.test(ask);
      const isDocs = !isBug && /\b(readme|docs?)\b/i.test(ask);
      const isBackend = !isBug && !isDocs && /\b(storage|indexeddb|api|database|export|import|sync|worker|auth|logic|calculate)\b/i.test(ask);
      const route = isBug ? 'review' : isDocs ? 'docs' : isBackend ? 'backend' : 'frontend';
      const skills = selectSkills(ask + ' ' + proj.prompt, await listSkills());
      await mem.init();
      const lessons = await mem.relevant({ text: ask + ' ' + proj.prompt, target: proj.target, errors: isBug ? [ask] : [], limit: 10 });
      const runId = 'chg-' + Date.now().toString(36);
      let errRec = null;
      if (isBug) errRec = await mem.recordError({ run_id: runId, project_id: id, phase: 'user', message: ask.slice(0, 600) });
      const research = await gatherResearch(ask, skills);
      const webDir = TARGETS[proj.target]?.webDir || '.';
      const ctx = smartFilesContext(files, { webDir, budget: 85000, includeDesignMd: !proj.design });
      const sys = (isBug ? fixSystem : workerSystem(route, true)) + skillsPrompt(skills) + mem.lessonsPrompt(lessons);
      const prompt = `App: ${proj.name} (${TARGETS[proj.target]?.label}). Web files are in "${webDir}".\nOriginal app purpose: ${proj.prompt}${research}${contractsPrompt(proj.plan)}${designPrompt(proj.design)}\n\n${isBug ? `Problem reported by the user:\n1. ${ask}` : `Requested feature / change (implement completely with real working logic and UI wiring, zero placeholders):\n${ask}`}\n\n${ctx}`;
      let r = await callModel(route, sys, prompt, [], 'change');
      let applied = applyOutputBlocks(files, r.text);
      if (!Object.keys(applied.files).length && applied.failedPatches.length) {
        const retryTargets = applied.failedPatches.map((f) => f.path).join(', ');
        await persistLog(`Patch hunk mismatch on ${retryTargets}; requesting full file rewrite…`, 'info');
        r = await callModel(route, workerSystem(route, false) + skillsPrompt(skills) + mem.lessonsPrompt(lessons), prompt + `\n\nOutput full === FILE: path === blocks for: ${retryTargets}`, [], 'change (full)');
        applied = applyOutputBlocks(files, r.text);
      }
      if (!Object.keys(applied.files).length) throw new Error('No files returned: ' + r.text.slice(0, 200));
      await writeFiles(id, applied.files);
      await persistLog(`Updated: ${Object.keys(applied.files).join(', ')}`, 'ok');
      if (isBug) {
        const learned = parseLessons(r.text);
        for (const L of learned) { const rec = await mem.learn({ error: ask, lesson: L.lesson, fix_summary: L.fix, target: proj.target, tags: L.tags || [] }); if (rec) await mem.markErrorFixed(errRec, rec.id); }
        if (learned.length) await persistLog(`🧠 Learned ${learned.length} lesson(s) from your report`, 'ok');
      }
      await syncPwaShell();
      const chk = await checkAndFix({ runId, usedLessons: lessons, probes: proj.plan?.probes || [] });
      await ensureCi();
      await mem.saveRun({ id: runId, project_id: id, project_name: proj.name, target: proj.target, status: chk.remaining ? 'error' : 'done', errors: chk.seen + (isBug ? 1 : 0), fixed: chk.fixed, rounds: chk.rounds, change: ask.slice(0, 200) });
      proj.status = chk.remaining ? 'error' : 'done';
    } catch (e) { proj.status = e.name === 'AbortError' ? 'stopped' : 'error'; await persistLog(e.message, 'err'); }
    finally { abort = null; await save(); await drawTree(); refreshInlinePreview(); }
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
  async function ensureAppCode({ tpl, plan, skills, lp, research = '', runId }) {
    const st = await starterOnly();
    if (!st.empty && !st.indexIsStarter) return;
    await persistLog(st.empty ? 'No app code was written yet, so one model is writing the whole app…' : 'index.html is still the blank starter, writing the real screens…', 'err');
    const dir = tpl.webDir === '.' ? '' : tpl.webDir + '/';
    const ctx = smartFilesContext(st.files, { focus: [dir + 'index.html', dir + 'app.js', dir + 'styles.css'], webDir: tpl.webDir, includeDesignMd: !proj.design });
    const user = `App: ${proj.name}\nTarget: ${TARGETS[proj.target].label}. ALL web code goes in "${dir || 'the repo root'}" (${dir}index.html is the entry page).\nPlan summary: ${plan.summary}\n\nOriginal request:\n${proj.prompt}${research}${contractsPrompt(plan)}\n\nWrite the COMPLETE, working app now: ${dir}index.html with the real UI (not a placeholder), ${dir}styles.css and ${dir}app.js (plus any other files it needs, all inside "${dir || './'}"). Every screen and feature from the request must exist and work end-to-end with real persistence. Use only relative paths and no build step.${designPrompt(proj.design)}\n\n${ctx}`;
    const avoid = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await callModel('frontend', workerSystem('frontend') + skillsPrompt(skills) + lp, user, [], 'Whole app' + (attempt > 1 ? ` (try ${attempt})` : ''), avoid);
        const out = applyOutputBlocks(st.files, r.text).files;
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

  /** Finds errors (deep static checks + running interactive preview), fixes them with surgical patches/files, re-checks, and learns. */
  async function checkAndFix({ runId, usedLessons = [], maxRounds = 3, probes = [] } = {}) {
    const webDir = TARGETS[proj.target]?.webDir || '.';
    let open = [], round = 0, fixed = 0, seen = 0;
    const avoidFixers = [];
    for (;;) {
      if (abort?.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { files } = await loadFiles(id);
      await persistLog(round ? `Re-checking after fix ${round}…` : 'Checking: imports, DOM wiring, syntax, then running interactive preview…', 'info');
      const stErrs = staticCheck(files, webDir);
      const rt = await runtimeCheck(id, entryFor(files, webDir), { probes });
      if (rt.skipped) await persistLog(rt.skipped, 'info');
      const found = [...stErrs, ...rt.errors];
      const nowSigs = new Set(found.map((e) => mem.signature(e.message)));
      if (round > 0) {
        const gone = open.filter((e) => !nowSigs.has(e.signature)), stay = open.filter((e) => nowSigs.has(e.signature));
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
      if (round >= maxRounds) {
        await persistLog(`${found.length} error(s) remain after ${round} fix rounds. Tap 🩺 Check & fix to try again, or describe the problem in the change bar.`, 'err');
        return { rounds: round, fixed, seen, remaining: found.length };
      }
      round++;
      open = [];
      for (const e of found) {
        const rec = await mem.recordError({ ...e, run_id: runId, project_id: id });
        open.push(rec);
        await persistLog(`⚠ ${e.phase}${e.file ? ' · ' + e.file : ''}: ${e.message.split('\n')[0].slice(0, 220)}`, 'err');
      }
      seen += found.length;
      const lessons = await mem.relevant({ text: proj.prompt, target: proj.target, errors: found.map((e) => e.message), limit: 12 });
      if (lessons.length) await persistLog(`🧠 Recalled ${lessons.length} lesson(s) for these errors`, 'info');
      const errList = found.map((e, i) => `${i + 1}. [${e.phase}${e.kind ? '/' + e.kind : ''}] ${e.file ? e.file + ': ' : ''}${e.message}`).join('\n');
      const focusFiles = [...new Set(found.map((e) => e.file).filter((f) => f && files[f] != null))];
      const fixCtx = smartFilesContext(files, { focus: focusFiles, webDir, budget: 85000, includeDesignMd: false });
      const r = await callModel('review', fixSystem + mem.lessonsPrompt(lessons), `App: ${proj.name} (${TARGETS[proj.target]?.label}). Web files are in "${webDir}".\nRequest: ${proj.prompt}${contractsPrompt(proj.plan)}\n\nERRORS FOUND:\n${errList}\n\n${fixCtx}`, [], `fix ${round}`, avoidFixers);
      let applied = applyOutputBlocks(files, r.text);
      if (!Object.keys(applied.files).length && applied.failedPatches.length) {
        const targets = applied.failedPatches.map((f) => f.path).join(', ');
        const r2 = await callModel('review', fixSystem.replace(PATCH_OR_FILE_FORMAT, FILE_FORMAT) + mem.lessonsPrompt(lessons), `App: ${proj.name}.\nERRORS FOUND:\n${errList}\n\nOutput complete === FILE: path === blocks for: ${targets}\n\n${fixCtx}`, [], `fix ${round} (full)`, avoidFixers);
        applied = applyOutputBlocks(files, r2.text);
      }
      const fixes = applied.files;
      const learned = parseLessons(r.text);
      for (const e of open) { const hit = lessons.find((l) => l.signature && l.signature === e.signature); if (hit) e._lesson = hit.id; }
      for (const L of learned) {
        const err = found[(+L.error_index || 1) - 1] || found[0];
        const rec = await mem.learn({ error: err?.message, lesson: L.lesson, fix_summary: L.fix, target: proj.target, tags: L.tags || [] });
        if (rec) open.filter((e) => e.signature === rec.signature).forEach((e) => { e._lesson = rec.id; });
      }
      if (!Object.keys(fixes).length) {
        avoidFixers.push([r.provider, r.model]);
        await mem.recordModelOutcome({ provider: r.provider, providerName: r.providerName, model: r.model, task: 'review', ok: false, fmtFail: true, ms: r.ms });
        await persistLog(`Fix ${round}: ${r.providerName} · ${r.model} returned no files, rotating model…`, 'err');
        continue;
      }
      await mem.recordModelOutcome({ provider: r.provider, providerName: r.providerName, model: r.model, task: 'review', ok: true, ms: r.ms });
      await writeFiles(id, fixes);
      await syncPwaShell();
      await persistLog(`Fix ${round}: updated ${Object.keys(fixes).join(', ')}${learned.length ? ` · 🧠 learned ${learned.length} lesson(s)` : ''}`, 'ok');
      await drawTree();
    }
  }

  async function checkOnly() {
    if (abort) return;
    abort = new AbortController(); drawHeader();
    try {
      await mem.init();
      await syncPwaShell();
      const runId = 'chk-' + Date.now().toString(36);
      const chk = await checkAndFix({ runId, probes: proj.plan?.probes || [] });
      proj.status = chk.remaining ? 'error' : 'done';
      await mem.saveRun({ id: runId, project_id: id, project_name: proj.name, target: proj.target, status: proj.status, errors: chk.seen, fixed: chk.fixed, rounds: chk.rounds });
    } catch (e) { proj.status = e.name === 'AbortError' ? 'stopped' : 'error'; await persistLog(e.message, 'err'); }
    finally { abort = null; await save(); await drawTree(); refreshInlinePreview(); }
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
    await db.kvSet(`snap:${id}`, []);
    await db.del('projects', id);
    location.hash = '#/builder';
  }

  applyViewMode();
  drawHeader(); drawTasks(); await drawTree();
  drawCi();
  if (isMobileTarget(proj.target) && proj.ci && ['queued', 'in_progress'].includes(proj.ci.status) && proj.ci.repo) {
    const [owner, name] = proj.ci.repo.split('/');
    findGithubToken().then((token) => token && shipApp({ token, pushed: { owner, name, sha: proj.ci.sha, changed: true, url: proj.ci.repoUrl, since: proj.ci.since } }));
  }
  if (query && query.includes('run=1')) { history.replaceState(null, '', `#/builder/${id}`); run(); }
  return () => abort?.abort();
}
