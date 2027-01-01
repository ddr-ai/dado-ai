// LLM provider registry and streaming adapters (OpenAI-compatible + native Gemini). All calls go straight from the browser.
import * as db from './db.js';
import * as kilo from './kilo.js';
import * as limits from './limits.js';
import { pfetch, httpError, sse, uid, corsHint, getSettings } from './util.js';

export const DEFAULT_PROVIDERS = [
  { id: 'gemini', name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: ['gemini-3.8-flash', 'gemini-4-hydrogen'], visionModels: '.*', enabled: true, builtin: true,
    keyUrl: 'https://aistudio.google.com/app/apikey', note: 'Free tier via Google AI Studio. Best for planning, vision and long files.' },
  { id: 'cerebras', name: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1',
    models: ['qwen-3.8-27b', 'gpt-oss-120b'], visionModels: '', enabled: true, builtin: true,
    keyUrl: 'https://cloud.cerebras.ai/', note: 'Very fast inference. Default for code generation.' },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1',
    models: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'], visionModels: 'llama-4|vision|scout|maverick', enabled: true, builtin: true,
    keyUrl: 'https://console.groq.com/keys', note: 'Fast reasoning. Default for review/debug.' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1',
    models: ['auto:free'], visionModels: '', enabled: true, builtin: true, freeOnly: true,
    keyUrl: 'https://openrouter.ai/settings/keys', note: '":free" models. "auto:free" picks the best coding-capable free model. Fallback / long context.' },
  { id: 'vaaya', name: 'Vaaya', kind: 'openai', baseUrl: 'https://vaaya.ai/api/llm/v1',
    models: ['vaaya/free', 'openai/gpt-oss-120b:free', 'deepseek/deepseek-v4.1-flash:free', 'google/gemma-4-26b-a4b-it:free', 'openai/gpt-oss-20b:free'],
    visionModels: '', enabled: true, builtin: true, freeOnly: true, useProxy: true, limits: { rpm: 30, tpd: 200000 },
    keyUrl: 'https://vaaya.ai/free-llm-api/key', note: 'Free: 200,000 tokens/day, 30 requests/min, no card (GitHub sign-in). Its API sends no CORS headers, so it goes through your CORS proxy (Settings → Network).' },
  { id: 'kilo', name: 'Kilo Code', kind: 'openai', baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
    models: ['kilo-auto/free'], visionModels: '', enabled: true, builtin: true, noKey: true,
    keyUrl: 'https://app.kilo.ai/profile', note: 'Kilo Code\'s AI Gateway. "kilo-auto/free" works with no account (rate-limited, prompts may be logged). Sign in with Kilo to use your Kilo account\'s models and credits. Dado\'s builder uses it for planning and design.' },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1',
    models: ['mistral-small-latest', 'codestral-latest'], visionModels: 'pixtral|small|medium', enabled: false, builtin: true,
    keyUrl: 'https://console.mistral.ai/api-keys', note: 'Optional. Free "Experiment" plan.' },
];

let cache = null;
export async function listProviders(force = false) {
  if (cache && !force) return cache;
  const rows = await db.all('provider_keys');
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  // Seed built-ins on first run; keep the user's edits afterwards.
  for (const d of DEFAULT_PROVIDERS) if (!byId[d.id]) byId[d.id] = await db.put('provider_keys', { ...d, secrets: {} });
    else if (d.limits && !byId[d.id].limits) byId[d.id] = { ...byId[d.id], limits: d.limits };
  const order = DEFAULT_PROVIDERS.map((d) => d.id);
  cache = Object.values(byId).sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99));
  return cache;
}
export async function getProvider(id) { return (await listProviders()).find((p) => p.id === id); }
export async function saveProvider(p) { const r = await db.put('provider_keys', p); cache = null; return r; }
export async function deleteProvider(id) { await db.del('provider_keys', id); cache = null; }
export function invalidate() { cache = null; }
export const hasKey = (p) => !!(p && p.secrets && p.secrets.apiKey) || (p && p.kind === 'openai' && (p.noKey || (p.id === 'kilo' && kilo.signedIn(p))));

export function supportsVision(p, model) {
  const meta = p?.modelMeta && p.modelMeta[model];
  if (meta && typeof meta.vision === 'boolean') return meta.vision;
  if (!p?.visionModels) return false;
  try { return new RegExp(p.visionModels, 'i').test(model); } catch { return false; }
}

/** Task-aware capability score for ranking models (higher = better suited for the task). */
export function modelFitness(p, model, task = 'backend') {
  const id = String(model || '').toLowerCase();
  const meta = p?.modelMeta?.[model] || {};
  const health = p?.modelHealth?.[model] || {};
  let s = 10;

  // Parameter / frontier tier estimation
  if (/claude-(3[-.]?[57]|4|sonnet|opus)|gpt-(5|4\.1|4o)|o[34](-mini)?|gemini-(4|3|2\.5)-(pro|hydrogen)/i.test(id)) s += 16;
  else if (/gemini-(3|2\.5)-flash|120b|235b|405b|480b|671b|deepseek-(v[34]|r1)|qwen-?3.*(32b|72b|235b|coder)|codestral|mistral-large/i.test(id)) s += 13;
  else if (/70b|72b|32b|27b|maverick|gemma-4-26b|qwen/i.test(id)) s += 9;
  else if (/14b|20b|22b|24b|scout|mistral-small/i.test(id)) s += 6;
  else if (/\b(1b|2b|3b|4b|7b|8b|9b|nano|mini-128k|instant)\b/i.test(id)) s += 2;
  else if (/auto(:free|\/free)?|vaaya\/free/.test(id)) s += 8;

  // Task specialization
  const isCoder = /coder|codestral|claude|gpt-oss-120b|gpt-[45]|qwen|deepseek|gemini/i.test(id);
  const isReasoner = /r1|o[134]|thinking|reason|120b|pro|hydrogen|claude|deepseek/i.test(id);
  if ((task === 'frontend' || task === 'backend') && isCoder) s += 5;
  if ((task === 'plan' || task === 'review') && isReasoner) s += 5;
  if (task === 'longctx' && (meta.ctx || 0) >= 128000) s += 8;
  if (task === 'vision') s += supportsVision(p, model) ? 15 : -30;
  if (task === 'docs' || task === 'chat') {
    if (health.ms && health.ms < 1800) s += 3;
  }

  // Context window bonus (helps multi-file builder prompts fit comfortably)
  const ctx = meta.ctx || (/gemini/.test(id) ? 1000000 : 0);
  if (ctx >= 200000) s += 4;
  else if (ctx >= 100000) s += 3;
  else if (ctx >= 32000) s += 1.5;
  else if (ctx > 0 && ctx < 16000 && task !== 'chat') s -= 6;

  // Slight tiebreaker for responsiveness without letting tiny weak models beat strong ones
  if (health.ms) s += Math.max(0, 2.5 - health.ms / 4000);
  return s;
}

// ---------- model lists ----------
// Model IDs that are not text chat models (speech, TTS, embeddings, safety classifiers, image/video/music generators, realtime-only).
const NON_CHAT = /whisper|(^|[-/_])tts|text-to-speech|speech|transcri|audio|embed|guard|moderation|rerank|imagen|image-generation|-image($|-)|(^|[-/])veo|lyria|(^|[-/])aqa($|-)|orpheus|kokoro|playai|dall-?e|sora|native-audio|(^|[-/])live($|-)|computer-use|robotics|(^|[-/])clip|ocr/i;
export function isChatModel(id) { return !NON_CHAT.test(String(id || '')); }

export async function fetchModels(p, { all = false } = {}) {
  const list = await fetchModelsRaw(p);
  return all ? list : list.filter((m) => isChatModel(m.id));
}

async function fetchModelsRaw(p) {
  let key = p.secrets?.apiKey;
  if (p.id === 'kilo' && !key && p.secrets?.kilo) { try { key = await kilo.accessToken(p); } catch {} }
  if (p.kind === 'gemini') {
    const res = await pfetch(`${p.baseUrl}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } }, p.useProxy);
    if (!res.ok) throw await httpError(res, p.name);
    const j = await res.json();
    return (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => ({ id: m.name.replace(/^models\//, ''), ctx: m.inputTokenLimit, outCtx: m.outputTokenLimit, vision: true, label: m.displayName }));
  }
  const res = await pfetch(`${p.baseUrl}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {} }, p.useProxy);
  if (!res.ok) throw await httpError(res, p.name);
  const j = await res.json();
  let list = (j.data || j.models || []).map((m) => ({
    id: m.id, ctx: m.context_length || m.context_window || m.max_context_length,
    outCtx: m.top_provider?.max_completion_tokens || m.max_output_tokens || m.max_completion_tokens,
    vision: m.architecture ? (m.architecture.input_modalities || []).includes('image') : undefined,
    tools: m.supported_parameters ? m.supported_parameters.includes('tools') : undefined,
    free: m.pricing ? (Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0) : undefined,
  }));
  if (p.freeOnly) list = list.filter((m) => m.free || /:free$/.test(m.id));
  return list;
}

async function resolveModel(p, model, needTools, task = 'backend') {
  if (model !== 'auto:free') return model;
  if (!p._free || Date.now() - p._freeAt > 3600e3) { p._free = await fetchModels(p); p._freeAt = Date.now(); }
  let pool = p._free.filter((m) => /:free$/.test(m.id) || m.free);
  if (needTools && pool.some((m) => m.tools)) pool = pool.filter((m) => m.tools);
  if (!pool.length) throw new Error('OpenRouter: no free models found in /models');
  p.modelMeta = { ...(p.modelMeta || {}), ...Object.fromEntries(pool.map((m) => [m.id, { vision: m.vision, ctx: m.ctx, outCtx: m.outCtx, tools: m.tools }])) };
  pool.sort((a, b) => (modelFitness(p, b.id, task) - modelFitness(p, a.id, task)) || ((b.ctx || 0) - (a.ctx || 0)));
  return pool[0].id;
}

// ---------- message shaping ----------
function textWithFiles(m) {
  let t = m.content || '';
  for (const a of m.attachments || []) {
    if (a.kind === 'text') t += `\n\n--- File: ${a.name} ---\n${a.text}\n--- end of ${a.name} ---`;
    else if (a.kind === 'file') t += `\n\n[Attached file: ${a.name}, ${a.size} bytes, type ${a.mime || 'unknown'} (binary, not inlined)]`;
  }
  return t;
}
function imagesOf(m) { return (m.attachments || []).filter((a) => a.kind === 'image'); }

function toOpenAI(messages, system, vision) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of messages) {
    if (m.role === 'tool') { out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content ?? '') }); continue; }
    if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || (m.tool_calls?.length ? null : '') };
      if (m.tool_calls?.length) msg.tool_calls = m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
      out.push(msg); continue;
    }
    const imgs = imagesOf(m);
    let text = textWithFiles(m);
    if (imgs.length && vision) {
      out.push({ role: 'user', content: [{ type: 'text', text: text || ' ' }, ...imgs.map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl } }))] });
    } else {
      if (imgs.length) text += `\n\n[${imgs.length} image(s) attached but this model has no vision support: ${imgs.map((a) => a.name).join(', ')}]`;
      out.push({ role: 'user', content: text });
    }
  }
  return out;
}

function toGemini(messages) {
  const contents = [];
  const pushPart = (role, part) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(part); else contents.push({ role, parts: [part] });
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      let resp; try { resp = JSON.parse(m.content); } catch { resp = m.content; }
      if (typeof resp !== 'object' || resp === null || Array.isArray(resp)) resp = { result: resp };
      pushPart('user', { functionResponse: { name: m.name, response: resp } });
    } else if (m.role === 'assistant') {
      if (m.content) pushPart('model', { text: m.content });
      for (const c of m.tool_calls || []) {
        const part = { functionCall: { name: c.name, args: c.args || {} } };
        // Gemini 3 requires thought signatures on replayed function calls; the documented dummy value skips validation for calls made elsewhere.
        part.thoughtSignature = c.thoughtSignature || 'skip_thought_signature_validator';
        pushPart('model', part);
      }
    } else {
      pushPart('user', { text: textWithFiles(m) || ' ' });
      for (const a of imagesOf(m)) pushPart('user', { inlineData: { mimeType: a.mime, data: a.dataUrl.split(',')[1] } });
    }
  }
  return contents;
}

const GEMINI_OK = new Set(['type', 'format', 'description', 'nullable', 'enum', 'properties', 'required', 'items', 'anyOf', 'minItems', 'maxItems', 'minimum', 'maximum', 'title', 'propertyOrdering', 'minLength', 'maxLength', 'pattern']);
export function geminiSchema(s) {
  if (!s || typeof s !== 'object') return s;
  if (Array.isArray(s)) return s.map(geminiSchema);
  const o = {};
  for (const [k, v] of Object.entries(s)) {
    if (!GEMINI_OK.has(k)) continue;
    if (k === 'properties') o.properties = Object.fromEntries(Object.entries(v || {}).map(([pk, pv]) => [pk, geminiSchema(pv)]));
    else if (k === 'items' || k === 'anyOf') o[k] = geminiSchema(v);
    else if (k === 'type' && Array.isArray(v)) { o.type = v.find((t) => t !== 'null') || 'string'; if (v.includes('null')) o.nullable = true; }
    else if (k === 'enum') o.enum = v.map(String);
    else o[k] = v;
  }
  if (o.type === 'object' && o.properties && !Object.keys(o.properties).length) delete o.properties;
  if (o.required && o.properties) o.required = o.required.filter((r) => r in o.properties);
  if (!o.type && !o.anyOf) o.type = o.properties ? 'object' : 'string';
  return o;
}
function openaiSchema(s) {
  const o = s && typeof s === 'object' ? { ...s } : {};
  if (!o.type) o.type = 'object';
  if (o.type === 'object' && !o.properties) o.properties = {};
  delete o.$schema;
  return o;
}

// ---------- streaming chat ----------
/**
 * chat({ provider, model, messages, system, tools, signal, onDelta, json, temperature, maxTokens, task })
 * messages: [{role, content, attachments?, tool_calls?, tool_call_id?, name?}]
 * tools: [{name, description, parameters}]
 * Returns { text, toolCalls: [{id, name, args, thoughtSignature?}], model, finishReason?, usage? }
 */
export async function chat(opts) {
  const p = opts.provider;
  if (!hasKey(p)) { const e = new Error(`${p.name}: no API key set (Settings → Providers)`); e.code = 'nokey'; throw e; }
  if (p.useProxy && !getSettings().corsProxy) { const e = new Error(`${p.name}: needs a CORS proxy. Add your proxy URL in Settings → Network.`); e.code = 'noproxy'; e.status = 412; throw e; }
  const model = await resolveModel(p, opts.model, !!opts.tools?.length, opts.task);
  try {
    return p.kind === 'gemini' ? await geminiChat(p, model, opts) : await openaiChat(p, model, opts);
  } catch (e) {
    if (e.headers) limits.noteRateHeaders(p, e.headers);
    if (e.name !== 'AbortError') e.message += corsHint(e);
    e.provider = p.id; e.model = model;
    throw e;
  }
}

function normFinish(reason) {
  if (!reason) return null;
  const r = String(reason).toLowerCase();
  if (r === 'length' || r === 'max_tokens' || r === 'max_output_tokens') return 'length';
  return r;
}

async function openaiChat(p, model, { messages, system, tools, signal, onDelta, json, temperature, maxTokens }) {
  const body = { model, messages: toOpenAI(messages, system, supportsVision(p, model)), stream: true };
  if (tools?.length) { body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: (t.description || '').slice(0, 1000), parameters: openaiSchema(t.parameters) } })); body.tool_choice = 'auto'; }
  if (json && !tools?.length && p.jsonMode !== false) body.response_format = { type: 'json_object' };
  if (temperature != null) body.temperature = temperature;
  const cap = p.modelMeta?.[model]?.outCtx;
  if (maxTokens != null) body.max_tokens = cap ? Math.min(maxTokens, cap) : maxTokens;
  const headers = { 'Content-Type': 'application/json', ...(p.headers || {}) };
  if (p.secrets?.apiKey) headers.Authorization = `Bearer ${p.secrets.apiKey}`;
  if (p.id === 'kilo' && !p.secrets?.apiKey && p.secrets?.kilo) { const t = await kilo.accessToken(p); if (t) headers.Authorization = `Bearer ${t}`; }
  if (p.id === 'openrouter') { headers['HTTP-Referer'] = location.origin + location.pathname; headers['X-Title'] = 'Dado'; }
  const url = `${p.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let res = await pfetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal }, p.useProxy);
  if (!res.ok && res.status === 400 && (body.response_format || body.max_tokens || body.temperature != null)) {
    // Some providers reject json_object mode, custom temperature (reasoning models), or high max_tokens; retry stripped.
    delete body.response_format;
    delete body.max_tokens;
    delete body.temperature;
    res = await pfetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal }, p.useProxy);
  }
  limits.noteRateHeaders(p, res.headers);
  if (!res.ok) throw await httpError(res, `${p.name} (${model})`);
  let text = '';
  let finishReason = null;
  let usage = null;
  const calls = [];
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('application/json')) { // provider ignored stream:true
    const j = await res.json();
    const ch = j.choices?.[0] || {};
    const msg = ch.message || {};
    finishReason = normFinish(ch.finish_reason);
    if (j.usage) usage = { promptTokens: j.usage.prompt_tokens, completionTokens: j.usage.completion_tokens, totalTokens: j.usage.total_tokens };
    text = msg.content || '';
    if (text) onDelta?.(text, text);
    for (const c of msg.tool_calls || []) calls.push({ id: c.id, name: c.function.name, argStr: c.function.arguments });
  } else {
    for await (const ev of sse(res, signal)) {
      if (ev.data === '[DONE]') break;
      let j; try { j = JSON.parse(ev.data); } catch { continue; }
      if (j.error) { const e = new Error(`${p.name} (${model}): ${j.error.message || JSON.stringify(j.error)}`); e.status = j.error.code; throw e; }
      if (j.usage) usage = { promptTokens: j.usage.prompt_tokens, completionTokens: j.usage.completion_tokens, totalTokens: j.usage.total_tokens };
      const ch = j.choices?.[0] || {};
      if (ch.finish_reason) finishReason = normFinish(ch.finish_reason);
      const d = ch.delta || {};
      if (d.content) { text += d.content; onDelta?.(d.content, text); }
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? calls.length;
        calls[i] = calls[i] || { id: tc.id || uid(), name: '', argStr: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].argStr += tc.function.arguments;
      }
    }
  }
  const toolCalls = calls.filter(Boolean).map((c) => { let args = {}; try { args = c.argStr ? JSON.parse(c.argStr) : {}; } catch { args = { _raw: c.argStr }; } return { id: c.id, name: c.name, args }; });
  return { text, toolCalls, model, finishReason, usage };
}

async function geminiChat(p, model, { messages, system, tools, signal, onDelta, json, temperature, maxTokens }) {
  const body = { contents: toGemini(messages) };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools?.length) body.tools = [{ functionDeclarations: tools.map((t) => { const d = { name: t.name, description: (t.description || '').slice(0, 1000) }; const ps = geminiSchema(t.parameters); if (ps && ps.properties) d.parameters = ps; return d; }) }];
  const gc = {};
  if (json && !tools?.length) gc.responseMimeType = 'application/json';
  if (temperature != null) gc.temperature = temperature;
  const cap = p.modelMeta?.[model]?.outCtx;
  if (maxTokens != null) gc.maxOutputTokens = cap ? Math.min(maxTokens, cap) : maxTokens;
  if (Object.keys(gc).length) body.generationConfig = gc;
  const url = `${p.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  const res = await pfetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.secrets.apiKey }, body: JSON.stringify(body), signal }, p.useProxy);
  limits.noteRateHeaders(p, res.headers);
  if (!res.ok) throw await httpError(res, `${p.name} (${model})`);
  let text = '';
  let finishReason = null;
  let usage = null;
  const toolCalls = [];
  for await (const ev of sse(res, signal)) {
    let j; try { j = JSON.parse(ev.data); } catch { continue; }
    if (j.error) { const e = new Error(`${p.name} (${model}): ${j.error.message}`); e.status = j.error.code; throw e; }
    if (j.promptFeedback?.blockReason) throw new Error(`${p.name}: prompt blocked (${j.promptFeedback.blockReason})`);
    if (j.usageMetadata) usage = { promptTokens: j.usageMetadata.promptTokenCount, completionTokens: j.usageMetadata.candidatesTokenCount, totalTokens: j.usageMetadata.totalTokenCount };
    const cand = j.candidates?.[0];
    if (cand?.finishReason) finishReason = normFinish(cand.finishReason);
    for (const part of cand?.content?.parts || []) {
      if (part.text && !part.thought) { text += part.text; onDelta?.(part.text, text); }
      if (part.functionCall) toolCalls.push({ id: uid(), name: part.functionCall.name, args: part.functionCall.args || {}, thoughtSignature: part.thoughtSignature });
    }
  }
  return { text, toolCalls, model, finishReason, usage };
}

// ---------- health probing ----------
/** Sends a tiny chat request to one model. Resolves { ok, ms, error, status }. */
export async function probeModel(p, model, timeoutMs = 25000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await chat({ provider: p, model, signal: ctl.signal, maxTokens: 16, system: 'You are a helpful assistant.', messages: [{ role: 'user', content: 'Reply with the single word: pong' }] });
    if (!r.text || !r.text.trim()) return { ok: false, ms: Math.round(performance.now() - t0), error: 'empty reply' };
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), status: e.status, error: e.name === 'AbortError' ? `timed out after ${timeoutMs / 1000}s` : e.message };
  } finally { clearTimeout(timer); }
}

/**
 * Fetches a provider's chat models, probes each one, and keeps only the ones that answer right now.
 * Ranks them by coding/reasoning capability (with response speed as tiebreaker) and records health per model.
 */
export async function findWorkingModels(p, { onProgress, maxProbe = 40, concurrency = 3 } = {}) {
  if (!hasKey(p)) throw new Error(`${p.name}: no API key set`);
  let cands = await fetchModels(p);
  if (p.freeOnly) cands = cands.filter((m) => m.free || /:free$/.test(m.id));
  // Prefer higher-capability & bigger-context models first so maxProbe tests the strongest models on OpenRouter/Kilo.
  cands.sort((a, b) => (modelFitness(p, b.id, 'backend') - modelFitness(p, a.id, 'backend')) || ((b.ctx || 0) - (a.ctx || 0)));
  cands = cands.slice(0, maxProbe);
  const health = {}; const results = [];
  let i = 0, done = 0;
  const worker = async () => {
    while (i < cands.length) {
      const m = cands[i++];
      let r = await probeModel(p, m.id);
      if (!r.ok && (r.status === 429)) { await new Promise((ok) => setTimeout(ok, 4000)); r = await probeModel(p, m.id); }
      health[m.id] = { ...r, at: Date.now() };
      if (r.ok) results.push({ ...m, ms: r.ms });
      done++; onProgress?.({ done, total: cands.length, model: m.id, result: r });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cands.length) }, worker));
  const modelMeta = { ...(p.modelMeta || {}), ...Object.fromEntries(results.map((m) => [m.id, { vision: m.vision, ctx: m.ctx, outCtx: m.outCtx, tools: m.tools }])) };
  const draft = { ...p, modelHealth: health, modelMeta };
  results.sort((a, b) => (modelFitness(draft, b.id, 'backend') - modelFitness(draft, a.id, 'backend')) || (a.ms - b.ms));
  const updated = { ...draft, models: results.map((m) => m.id), healthAt: Date.now() };
  if (results.length) await saveProvider(updated);
  return { provider: updated, working: results, failed: Object.entries(health).filter(([, h]) => !h.ok).map(([id, h]) => ({ id, error: h.error })) };
}

/** Lightweight connectivity test used by Settings. */
export async function testProvider(p, model) {
  const r = await chat({ provider: p, model: model || p.models[0], maxTokens: 32, messages: [{ role: 'user', content: 'Reply with the single word: pong' }] });
  return r.text.trim().slice(0, 80) || '(empty reply)';
}
