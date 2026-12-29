// Skills: markdown instructions injected into the system prompt, chosen by relevance.
import * as db from './db.js';
import { pfetch, httpError } from './util.js';

export async function listSkills() { return (await db.all('skills')).sort((a, b) => a.name.localeCompare(b.name)); }
export async function saveSkill(s) { return db.put('skills', { enabled: true, alwaysOn: false, tools: [], ...s }); }
export async function deleteSkill(id) { return db.del('skills', id); }

export function parseFrontmatter(md) {
  const m = String(md).match(/^\uFEFF?---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(md) };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return { meta, body: m[2] };
}
function fromMarkdown(md, source, fallbackName) {
  const { meta, body } = parseFrontmatter(md);
  const heading = body.match(/^#\s+(.+)$/m);
  return {
    name: meta.name || (heading && heading[1].trim()) || fallbackName || 'Imported skill',
    description: meta.description || body.replace(/^#.*$/gm, '').trim().split('\n').find((l) => l.trim())?.slice(0, 200) || '',
    instructions: body.trim(), source,
  };
}
async function getText(url) {
  const r = await pfetch(url);
  if (!r.ok) throw await httpError(r, url);
  return r.text();
}
async function ghContents(owner, repo, path, ref) {
  const u = `https://api.github.com/repos/${owner}/${repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  const r = await fetch(u, { headers: { Accept: 'application/vnd.github+json' } });
  if (!r.ok) throw await httpError(r, 'GitHub');
  return r.json();
}
async function skillFromGhFolder(owner, repo, path, ref, items) {
  items = items || await ghContents(owner, repo, path, ref);
  if (!Array.isArray(items)) return null;
  const main = items.find((f) => /^skill\.md$/i.test(f.name)) || items.find((f) => /^readme\.md$/i.test(f.name));
  if (!main) return null;
  const s = fromMarkdown(await getText(main.download_url), `https://github.com/${owner}/${repo}/tree/${ref || 'HEAD'}/${path}`, path.split('/').pop() || repo);
  // Bundle small sibling markdown references.
  for (const f of items.filter((f) => f.type === 'file' && /\.md$/i.test(f.name) && f !== main).slice(0, 5)) {
    if (f.size > 40000) continue;
    s.instructions += `\n\n## Reference: ${f.name}\n\n${await getText(f.download_url)}`;
  }
  return s;
}

/** Returns an array of skill drafts found at the URL (not saved yet). */
export async function installFromUrl(url) {
  url = url.trim();
  let m = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (m) url = `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`;
  m = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/tree\/([^/]+)\/?(.*))?\/?$/);
  if (m) {
    const [, owner, repo0, ref, path = ''] = m;
    const repo = repo0.replace(/\.git$/, '');
    const items = await ghContents(owner, repo, path, ref);
    const one = await skillFromGhFolder(owner, repo, path, ref, items);
    if (one && items.some((f) => /^skill\.md$/i.test(f.name))) return [one];
    // A folder of skills: each subfolder with a SKILL.md.
    const out = [];
    const dirs = items.filter((f) => f.type === 'dir');
    const skillsDir = dirs.find((d) => d.name === 'skills');
    const scan = skillsDir ? await ghContents(owner, repo, skillsDir.path, ref) : dirs;
    for (const d of scan.filter((f) => f.type === 'dir').slice(0, 40)) {
      try { const s = await skillFromGhFolder(owner, repo, d.path, ref); if (s) out.push(s); } catch {}
    }
    if (out.length) return out;
    if (one) return [one];
    throw new Error('No SKILL.md found in that GitHub folder.');
  }
  const text = await getText(url);
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const j = JSON.parse(trimmed);
    const list = Array.isArray(j) ? j : (j.skills || j.items || []);
    if (!list.length) throw new Error('Registry JSON has no "skills" array.');
    return list.map((e) => ({ name: e.name || e.title || 'Skill', description: e.description || '', instructions: e.instructions || e.content || '', url: e.url || e.source || e.href, source: url, registry: true }));
  }
  return [fromMarkdown(text, url, url.split('/').pop().replace(/\.md$/i, ''))];
}
/** For registry entries that only point at a URL, fetch their content. */
export async function resolveDraft(d) {
  if (d.instructions || !d.url) return d;
  const [s] = await installFromUrl(new URL(d.url, d.source).href);
  return { ...s, name: d.name || s.name, description: d.description || s.description };
}

const STOP = new Set('a an the and or of to in for on with is are be this that it you your me my i we can how what when use using from by as at do does make please help'.split(' '));
const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9+#.-]{1,}/g)?.filter((w) => !STOP.has(w)) || [];

/** Picks the enabled skills relevant to this text: always-on ones, /mentions, then top keyword matches. */
export function selectSkills(text, skills, max = 3) {
  const enabled = skills.filter((s) => s.enabled);
  const lower = String(text || '').toLowerCase();
  const chosen = new Map();
  for (const s of enabled) if (s.alwaysOn || lower.includes('/' + s.name.toLowerCase().replace(/\s+/g, '-'))) chosen.set(s.id, s);
  const tw = new Set(words(text));
  const scored = enabled.filter((s) => !chosen.has(s.id)).map((s) => {
    const sw = new Set(words(s.name + ' ' + s.description));
    let score = 0; for (const w of sw) if (tw.has(w)) score += w.length > 4 ? 2 : 1;
    return { s, score };
  }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score);
  for (const { s } of scored.slice(0, Math.max(0, max - chosen.size))) chosen.set(s.id, s);
  return [...chosen.values()];
}
export function skillsPrompt(skills) {
  if (!skills.length) return '';
  return '\n\n# Active skills\nFollow these skill instructions when relevant.\n' + skills.map((s) => `\n## Skill: ${s.name}\n${s.description ? `_${s.description}_\n` : ''}${s.instructions.slice(0, 12000)}`).join('\n');
}
