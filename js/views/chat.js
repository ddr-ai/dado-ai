// Chat: streaming, markdown, attachments, model picker (Auto router or a single model), tool calling, saved conversations.
import * as db from '../db.js';
import { h, toast, uid, now, readFile, fmtBytes, getSettings, setSettings, promptDialog, esc } from '../util.js';
import { renderMarkdown } from '../markdown.js';
import { listProviders, hasKey } from '../providers.js';
import { routedChat, classify } from '../routing.js';
import { agentTools, executeToolCall } from '../tools.js';
import { listSkills, selectSkills, skillsPrompt } from '../skills.js';

const TEXT_EXT = /\.(txt|md|markdown|json|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|kts|swift|c|h|cpp|hpp|cs|php|html|htm|css|scss|xml|yml|yaml|toml|ini|cfg|env|sh|bash|zsh|ps1|sql|csv|tsv|log|gradle|vue|svelte|dart|lua|r|tex)$/i;

export function systemPrompt(extra = '') {
  return `You are Dado, a sharp, friendly AI agent and app builder made for Dado (Dain). You run inside the Dado web app and can use connected tools when they are provided.
Today is ${new Date().toDateString()}.
- Answer directly and concisely; use GitHub-flavored markdown, and fenced code blocks with a language tag for code.
- When tools are available and would help, call them instead of guessing. Summarize tool results for the user.
- Never invent tool results, URLs or facts; say when you are unsure.${extra}`;
}

async function shrinkImage(file) {
  const dataUrl = await readFile(file);
  if (file.size < 1.5e6 || !/^image\/(png|jpe?g|webp)$/.test(file.type)) return { dataUrl, mime: file.type || 'image/png' };
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl; });
  const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return { dataUrl: c.toDataURL('image/jpeg', 0.86), mime: 'image/jpeg' };
}
export async function fileToAttachment(file) {
  if (file.type.startsWith('image/')) { const { dataUrl, mime } = await shrinkImage(file); return { id: uid(), kind: 'image', name: file.name || 'image', size: file.size, mime, dataUrl }; }
  if ((file.type.startsWith('text/') || /json|xml|javascript|yaml|csv/.test(file.type) || TEXT_EXT.test(file.name)) && file.size < 1.5e6) {
    return { id: uid(), kind: 'text', name: file.name, size: file.size, mime: file.type, text: await readFile(file, 'text') };
  }
  return { id: uid(), kind: 'file', name: file.name, size: file.size, mime: file.type };
}
export function attachmentChip(a, onRemove) {
  return h('span.attach-chip', a.kind === 'image' ? h('img', { src: a.dataUrl, alt: '' }) : (a.kind === 'text' ? '📄' : '📦'),
    `${a.name} · ${fmtBytes(a.size || 0)}`, onRemove ? h('button', { title: 'Remove', onclick: onRemove }, '✕') : null);
}

export async function render(root, param) {
  const st = { convId: param || null, msgs: [], attachments: [], busy: false, abort: null };
  const settings = getSettings();
  const providers = await listProviders();
  const anyKey = providers.some((p) => p.enabled && hasKey(p));

  // ----- layout -----
  const items = h('div.items');
  const hideList = () => chatEl.classList.remove('show-list');
  const convlist = h('aside.convlist', h('div.head', h('button.btn.primary.grow', { onclick: () => newChat() }, '＋ New chat'),
    h('button.btn.only-narrow', { onclick: hideList, 'aria-label': 'Close conversations', title: 'Close' }, '✕')), items);
  const listBack = h('div.list-back', { onclick: hideList });
  const modelSel = h('select', { 'aria-label': 'Model', title: 'Model' });
  modelSel.append(h('option', { value: 'auto' }, 'Auto (router)'));
  for (const p of providers.filter((p) => p.enabled)) {
    const g = h('optgroup', { label: p.name + (hasKey(p) ? '' : ' (no key)') });
    for (const m of p.models) g.append(h('option', { value: `${p.id}|${m}` }, m));
    modelSel.append(g);
  }
  modelSel.value = [...modelSel.options].some((o) => o.value === settings.chatModel) ? settings.chatModel : 'auto';
  modelSel.addEventListener('change', () => setSettings({ chatModel: modelSel.value }));
  const titleEl = h('div.grow', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer' }, title: 'Rename', onclick: rename }, 'New chat');
  const chatEl = h('div.chat');
  let touchX = null; // swipe left on the list to close it
  chatEl.addEventListener('touchstart', (e) => { touchX = chatEl.classList.contains('show-list') ? e.touches[0].clientX : null; }, { passive: true });
  chatEl.addEventListener('touchend', (e) => { if (touchX != null && touchX - e.changedTouches[0].clientX > 60) hideList(); touchX = null; }, { passive: true });
  const bar = h('div.chatbar', h('button.btn.sm.only-narrow', { onclick: () => chatEl.classList.toggle('show-list'), 'aria-label': 'Conversations' }, '☰'), titleEl, modelSel);
  const inner = h('div.msgs-inner');
  const msgsEl = h('div.msgs', inner);
  const ta = h('textarea', { placeholder: 'Message Dado…', rows: 1, 'aria-label': 'Message' });
  const chips = h('div');
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true });
  const sendBtn = h('button.btn.primary', { onclick: () => (st.busy ? stop() : send()) }, 'Send');
  const routeInfo = h('span.small.muted');
  const composer = h('div.composer', h('div.composer-inner', chips, ta,
    h('div.row', h('div.row', h('button.btn.sm.ghost', { onclick: () => fileIn.click(), title: 'Attach files or images' }, '📎 Attach'), routeInfo), sendBtn)), fileIn);
  chatEl.append(convlist, listBack, h('section.chatmain', bar, msgsEl, composer));
  root.append(chatEl);

  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(240, ta.scrollHeight) + 'px'; });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!st.busy) send(); } });
  fileIn.addEventListener('change', async () => { await addFiles([...fileIn.files]); fileIn.value = ''; });
  ta.addEventListener('paste', async (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); await addFiles(fs); } });
  chatEl.addEventListener('dragover', (e) => e.preventDefault());
  chatEl.addEventListener('drop', async (e) => { e.preventDefault(); await addFiles([...(e.dataTransfer?.files || [])]); });

  async function addFiles(files) {
    for (const f of files) { try { st.attachments.push(await fileToAttachment(f)); } catch (e) { toast(`Could not read ${f.name}: ${e.message}`, 'err'); } }
    drawChips();
  }
  function drawChips() {
    chips.innerHTML = '';
    st.attachments.forEach((a) => chips.append(attachmentChip(a, () => { st.attachments = st.attachments.filter((x) => x !== a); drawChips(); })));
  }

  // ----- conversations -----
  async function drawList() {
    const convs = (await db.all('conversations')).sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
    items.innerHTML = '';
    if (!convs.length) items.append(h('div.small.muted', { style: { padding: '8px 10px' } }, 'No conversations yet.'));
    for (const c of convs) {
      items.append(h('div.conv' + (c.id === st.convId ? '.active' : ''), { onclick: () => { location.hash = `#/chat/${c.id}`; } },
        h('span.ttl', c.title || 'Untitled'),
        h('button.x', { title: 'Delete', onclick: async (e) => { e.stopPropagation(); if (!confirm('Delete this conversation?')) return; await db.delWhere('messages', 'conversation_id', c.id); await db.del('conversations', c.id); if (c.id === st.convId) location.hash = '#/chat'; else drawList(); } }, '🗑')));
    }
  }
  function newChat() { chatEl.classList.remove('show-list'); location.hash = '#/chat'; if (!st.convId) ta.focus(); }
  async function rename() {
    if (!st.convId) return;
    const c = await db.get('conversations', st.convId);
    const t = await promptDialog('Rename conversation', 'Title', c.title || '');
    if (t) { c.title = t; await db.put('conversations', c); titleEl.textContent = t; drawList(); }
  }

  // ----- messages -----
  function bubbleFor(m) {
    if (m.role === 'user') {
      const b = h('div.bubble');
      if (m.content) b.append(h('div', { style: { whiteSpace: 'pre-wrap' } }, m.content));
      if (m.attachments?.length) b.append(h('div', m.attachments.map((a) => attachmentChip(a))));
      return h('div.msg.user', h('div.av', '🙂'), b);
    }
    if (m.role === 'tool') {
      return h('div.msg', h('div.av', '🔧'), h('div.bubble.tool.grow', h('details', h('summary', `Result of ${m.name}`), h('pre.log', String(m.content).slice(0, 8000)))));
    }
    const wrap = h('div.grow', { style: { minWidth: 0 } });
    const b = h('div.bubble' + (m.error ? '.err' : ''));
    if (m.content) renderMarkdown(b, m.content);
    for (const c of m.tool_calls || []) b.append(h('div.small.muted', `🔧 Calling ${c.name}(${esc(JSON.stringify(c.args)).slice(0, 200)})`));
    wrap.append(b);
    if (m.meta) wrap.append(h('div.meta', m.meta));
    return h('div.msg', h('div.av', m.error ? '⚠️' : '✨'), wrap);
  }
  function drawMsgs() {
    inner.innerHTML = '';
    if (!st.msgs.length) {
      inner.append(h('div.empty', h('div', { style: { fontSize: '40px' } }, '✨'), h('h2', 'Hey Dado, what are we making?'),
        h('p', 'Ask anything, attach files or images, or switch to Builder to generate a whole app.'),
        anyKey ? null : h('div.notice', 'No provider keys yet. ', h('a', { href: '#/settings' }, 'Add free API keys in Settings'), ' (Gemini, Cerebras, Groq, OpenRouter).')));
    }
    for (const m of st.msgs) inner.append(bubbleFor(m));
    msgsEl.scrollTop = msgsEl.scrollHeight;
  }
  async function load() {
    if (st.convId) {
      const c = await db.get('conversations', st.convId);
      if (!c) { st.convId = null; } else titleEl.textContent = c.title || 'Untitled';
    }
    st.msgs = st.convId ? (await db.all('messages', 'conversation_id', st.convId)).sort((a, b) => a.seq - b.seq || (a.created_at || '').localeCompare(b.created_at || '')) : [];
    drawMsgs(); drawList();
  }
  let seq = 0;
  async function addMsg(m) {
    const rec = await db.put('messages', { ...m, conversation_id: st.convId, seq: Date.now() + (seq++) / 1000 });
    st.msgs.push(rec);
    return rec;
  }

  function stop() { st.abort?.abort(); }
  function setBusy(b) { st.busy = b; sendBtn.textContent = b ? '■ Stop' : 'Send'; sendBtn.classList.toggle('danger', b); }

  async function send() {
    const text = ta.value.trim();
    if (!text && !st.attachments.length) return;
    if (!st.convId) {
      const c = await db.put('conversations', { title: (text || st.attachments[0]?.name || 'New chat').slice(0, 60), model: modelSel.value });
      st.convId = c.id; titleEl.textContent = c.title;
      history.replaceState(null, '', `#/chat/${c.id}`);
    }
    const userMsg = await addMsg({ role: 'user', content: text, attachments: st.attachments });
    ta.value = ''; ta.style.height = 'auto'; st.attachments = []; drawChips(); drawMsgs();
    setBusy(true);
    st.abort = new AbortController();
    try { await runAgent(userMsg); }
    finally {
      setBusy(false); st.abort = null;
      const c = await db.get('conversations', st.convId); if (c) await db.put('conversations', c); // bump updated_at
      drawList();
    }
  }

  async function runAgent(userMsg) {
    const sel = modelSel.value;
    let explicit = sel === 'auto' ? null : { provider: sel.split('|')[0], model: sel.split('|').slice(1).join('|') };
    const task = classify(userMsg.content, userMsg.attachments);
    const skills = selectSkills(userMsg.content, await listSkills());
    const tools = await agentTools({ includeConnectorIds: skills.flatMap((s) => s.tools || []) });
    const system = systemPrompt(skillsPrompt(skills) + (tools.length ? `\n\nYou have ${tools.length} connector tools available with the user's permission.` : ''));
    routeInfo.textContent = explicit ? '' : `route: ${task}`;
    const maxSteps = getSettings().maxToolSteps || 8;
    for (let step = 0; step < maxSteps; step++) {
      const history = st.msgs.map((m) => ({ role: m.role, content: m.content, attachments: m.attachments, tool_calls: m.tool_calls, tool_call_id: m.tool_call_id, name: m.name }));
      const b = h('div.bubble.typing');
      const metaEl = h('div.meta', 'thinking…');
      const row = h('div.msg', h('div.av', '✨'), h('div.grow', { style: { minWidth: 0 } }, b, metaEl));
      inner.append(row); msgsEl.scrollTop = msgsEl.scrollHeight;
      let raf = 0;
      try {
        const r = await routedChat({
          task, explicit, messages: history, system, tools, signal: st.abort.signal,
          onAttempt: ({ provider, model }) => { metaEl.textContent = `${provider.name} · ${model}…`; },
          onFallback: ({ provider, error }) => toast(`${provider.name} failed, trying next: ${error.message.slice(0, 140)}`, 'err', 5000),
          onDelta: (_d, full) => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderMarkdown(b, full); b.classList.add('typing'); msgsEl.scrollTop = msgsEl.scrollHeight; }); },
        });
        cancelAnimationFrame(raf);
        row.remove();
        const meta = `${r.providerName} · ${r.model}${skills.length ? ' · skills: ' + skills.map((s) => s.name).join(', ') : ''}`;
        const saved = await addMsg({ role: 'assistant', content: r.text, tool_calls: r.toolCalls, meta, provider: r.provider, model: r.model });
        inner.append(bubbleFor(saved));
        if (!r.toolCalls.length) { msgsEl.scrollTop = msgsEl.scrollHeight; return; }
        explicit = { provider: r.provider, model: r.model }; // pin the model for the rest of this tool loop
        for (const call of r.toolCalls) {
          const result = await executeToolCall(call, tools);
          const tm = await addMsg({ role: 'tool', tool_call_id: call.id, name: call.name, content: result });
          inner.append(bubbleFor(tm)); msgsEl.scrollTop = msgsEl.scrollHeight;
        }
      } catch (e) {
        cancelAnimationFrame(raf);
        row.remove();
        if (e.name === 'AbortError') { const partial = b.textContent; if (partial) { const s = await addMsg({ role: 'assistant', content: partial + '\n\n_(stopped)_', meta: 'stopped' }); inner.append(bubbleFor(s)); } return; }
        const s = await addMsg({ role: 'assistant', content: '**Error**\n\n```\n' + e.message + '\n```', error: true, meta: 'error' });
        inner.append(bubbleFor(s)); msgsEl.scrollTop = msgsEl.scrollHeight;
        return;
      }
    }
    toast('Stopped after the maximum number of tool steps', 'err');
  }

  await load();
  if (!param) setTimeout(() => ta.focus(), 50);
  return () => st.abort?.abort();
}
