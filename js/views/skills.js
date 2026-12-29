// Skills: create custom skills or install them from a URL (SKILL.md, GitHub folder, or JSON registry).
import { h, toast, modal, confirmDialog } from '../util.js';
import { listSkills, saveSkill, deleteSkill, installFromUrl, resolveDraft } from '../skills.js';
import { listConnectors } from '../tools.js';
import { renderMarkdown } from '../markdown.js';

export async function render(root) {
  const page = h('div.page');
  root.append(page);
  const draw = async () => {
    const skills = await listSkills();
    page.innerHTML = '';
    page.append(
      h('div.row', h('div.grow', h('h1', 'Skills'), h('p.sub', 'Reusable instructions for Dado. Enabled skills are added to the system prompt when relevant (or always, if pinned). Mention one with /skill-name.')),
        h('button.btn', { onclick: () => installFlow().then(draw) }, '⬇ Install from URL'),
        h('button.btn.primary', { onclick: () => editSkill({ name: '', description: '', instructions: '', enabled: true, alwaysOn: false, tools: [] }).then(draw) }, '＋ New skill')),
    );
    if (!skills.length) page.append(h('div.empty', h('div', { style: { fontSize: '36px' } }, '📚'), h('p', 'No skills yet. Create one, or install a SKILL.md from GitHub.')));
    for (const s of skills) {
      const en = h('input', { type: 'checkbox', checked: s.enabled, onchange: async () => { s.enabled = en.checked; await saveSkill(s); } });
      const pin = h('input', { type: 'checkbox', checked: s.alwaysOn, onchange: async () => { s.alwaysOn = pin.checked; await saveSkill(s); } });
      const preview = h('div.small');
      page.append(h('div.card.skill-card', { 'data-skill': s.name },
        h('div.row', h('strong.grow', s.name), s.source ? h('span.pill', 'installed') : h('span.pill', 'custom')),
        h('p.small.muted', s.description || '(no description)'),
        h('div.row', h('label.switch', en, h('span.small', 'Enabled')), h('label.switch', pin, h('span.small', 'Always on')),
          (s.tools || []).length ? h('span.small.muted', `${s.tools.length} attached connector(s)`) : null),
        h('details', { ontoggle: (e) => { if (e.target.open && !preview.innerHTML) renderMarkdown(preview, s.instructions); } }, h('summary.small.muted', 'Instructions'), preview),
        h('div.row', { style: { marginTop: '8px' } }, h('button.btn.sm', { onclick: () => editSkill(s).then(draw) }, 'Edit'),
          h('button.btn.sm.danger.ghost', { onclick: async () => { if (await confirmDialog('Delete skill?', s.name, 'Delete')) { await deleteSkill(s.id); draw(); } } }, 'Delete'))));
    }
  };
  await draw();
}

async function editSkill(s) {
  const conns = await listConnectors();
  return modal((close) => {
    const name = h('input', { type: 'text', value: s.name, placeholder: 'e.g. swiftui-expert' });
    const desc = h('input', { type: 'text', value: s.description, placeholder: 'When should Dado use this?' });
    const ins = h('textarea.mono', { rows: 12, placeholder: '# Instructions\nMarkdown instructions the agent follows when this skill is active.' }); ins.value = s.instructions || '';
    const always = h('input', { type: 'checkbox', checked: s.alwaysOn });
    const boxes = conns.map((c) => { const b = h('input', { type: 'checkbox', checked: (s.tools || []).includes(c.id), value: c.id }); return h('label.switch', b, h('span.small', c.name)); });
    const err = h('div.small', { style: { color: 'var(--err)' } });
    return [h('h2', s.id ? 'Edit skill' : 'New skill'),
      h('label.f', h('span', 'Name'), name), h('label.f', h('span', 'Description'), desc), h('label.f', h('span', 'Instructions (markdown)'), ins),
      h('label.switch', always, h('span.small', 'Always on')),
      conns.length ? h('div', h('h3', 'Attached tools (connectors)'), h('div.row', boxes)) : h('p.small.muted', 'Tip: add connectors to attach their tools to a skill.'),
      err,
      h('div.row.end', h('button.btn', { onclick: () => close(null) }, 'Cancel'), h('button.btn.primary', { id: 'saveSkill', onclick: async () => {
        if (!name.value.trim() || !ins.value.trim()) { err.textContent = 'Name and instructions are required.'; return; }
        const tools = boxes.map((l) => l.querySelector('input')).filter((b) => b.checked).map((b) => b.value);
        close(await saveSkill({ ...s, name: name.value.trim(), description: desc.value.trim(), instructions: ins.value, alwaysOn: always.checked, tools }));
        toast('Skill saved', 'ok');
      } }, 'Save'))];
  });
}

async function installFlow() {
  return modal((close) => {
    const url = h('input', { type: 'url', placeholder: 'https://github.com/owner/repo/tree/main/skills/my-skill  ·  raw SKILL.md  ·  registry.json' });
    const out = h('div');
    const status = h('div.small.muted');
    const fetchBtn = h('button.btn.primary', 'Fetch');
    fetchBtn.onclick = async () => {
      out.innerHTML = ''; status.textContent = 'Fetching…'; fetchBtn.disabled = true;
      try {
        const drafts = await installFromUrl(url.value);
        status.textContent = `Found ${drafts.length} skill(s).`;
        for (const d of drafts) {
          const b = h('button.btn.sm', 'Install');
          b.onclick = async () => { b.disabled = true; try { const full = await resolveDraft(d); await saveSkill({ name: full.name, description: full.description, instructions: full.instructions, source: full.source || url.value }); b.textContent = 'Installed ✓'; toast(`Installed ${full.name}`, 'ok'); } catch (e) { b.disabled = false; toast(e.message, 'err'); } };
          out.append(h('div.task', h('div.grow', h('strong', d.name), h('div.small.muted', d.description)), b));
        }
        if (drafts.length > 1) out.append(h('div.row.end', h('button.btn', { onclick: () => out.querySelectorAll('.task button:not([disabled])').forEach((b) => b.click()) }, 'Install all')));
      } catch (e) { status.textContent = e.message; status.style.color = 'var(--err)'; }
      finally { fetchBtn.disabled = false; }
    };
    return [h('h2', 'Install skills from a URL'), h('p.small.muted', 'Accepts a raw markdown / SKILL.md URL, a GitHub repo or folder (finds SKILL.md files), or a JSON registry: {"skills": [{"name", "description", "url" | "instructions"}]}.'),
      h('div.row', h('div.grow', url), fetchBtn), status, out, h('div.row.end', h('button.btn', { onclick: () => close(true) }, 'Done'))];
  });
}
