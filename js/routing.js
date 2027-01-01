// Task-type → model routing with automatic fallback across providers.
import * as db from './db.js';
import { listProviders, chat, hasKey, supportsVision, isChatModel } from './providers.js';
import * as limits from './limits.js';

export const TASKS = {
  chat: 'General chat',
  plan: 'Planning / task breakdown',
  frontend: 'UI / frontend code',
  backend: 'Backend / logic code',
  review: 'Review / debug / reasoning',
  docs: 'Docs / README',
  vision: 'Vision / images & files',
  longctx: 'Long context / big files',
  fallback: 'Fallback (tried after any list fails)',
};

export const DEFAULT_ROUTES = {
  chat: [['gemini', 'gemini-3.8-flash'], ['groq', 'openai/gpt-oss-120b'], ['cerebras', 'gpt-oss-120b'], ['vaaya', 'vaaya/free']],
  plan: [['gemini', 'gemini-3.8-flash'], ['gemini', 'gemini-4-hydrogen'], ['groq', 'openai/gpt-oss-120b']],
  frontend: [['cerebras', 'qwen-3.8-27b'], ['cerebras', 'gpt-oss-120b'], ['groq', 'qwen/qwen3.8-27b']],
  backend: [['cerebras', 'gpt-oss-120b'], ['cerebras', 'qwen-3.8-27b'], ['groq', 'openai/gpt-oss-120b']],
  review: [['groq', 'openai/gpt-oss-120b'], ['cerebras', 'gpt-oss-120b'], ['gemini', 'gemini-3.8-flash']],
  docs: [['groq', 'openai/gpt-oss-120b'], ['gemini', 'gemini-3.8-flash'], ['vaaya', 'vaaya/free']],
  vision: [['gemini', 'gemini-3.8-flash'], ['gemini', 'gemini-4-hydrogen']],
  longctx: [['gemini', 'gemini-3.8-flash'], ['openrouter', 'auto:free'], ['vaaya', 'deepseek/deepseek-v4.1-flash:free']],
  fallback: [['openrouter', 'auto:free'], ['vaaya', 'vaaya/free'], ['mistral', 'mistral-small-latest']],
};

export async function getRoutes() {
  const r = await db.get('routing', 'default');
  const routes = { ...DEFAULT_ROUTES, ...((r && r.routes) || {}) };
  for (const k of Object.keys(TASKS)) routes[k] = (routes[k] || []).map((x) => Array.isArray(x) ? x : [x.provider, x.model]);
  return routes;
}
export async function saveRoutes(routes) { return db.put('routing', { id: 'default', routes }); }
export async function resetRoutes() { return saveRoutes(DEFAULT_ROUTES); }

/** Heuristic task classifier for "Auto (router)" in chat. */
export function classify(text, attachments = []) {
  const t = (text || '').toLowerCase();
  const size = (text || '').length + attachments.reduce((n, a) => n + (a.text ? a.text.length : 0), 0);
  if (attachments.some((a) => a.kind === 'image')) return 'vision';
  if (size > 60000) return 'longctx';
  if (/\b(debug|bug|error|exception|stack ?trace|traceback|fix|review|why (does|is)|doesn'?t work|failing)\b/.test(t)) return 'review';
  if (/\b(html|css|tailwind|react|vue|svelte|component|ui|ux|layout|frontend|swiftui|jetpack compose|flutter widget)\b/.test(t)) return 'frontend';
  if (/\b(code|function|class|script|python|javascript|typescript|rust|golang|java|kotlin|swift|sql|api|endpoint|backend|server|regex|algorithm|implement)\b/.test(t) || /```/.test(text || '')) return 'backend';
  if (/\b(plan|roadmap|break (it )?down|steps to|architecture|design doc)\b/.test(t)) return 'plan';
  if (/\b(readme|documentation|docs|write-?up)\b/.test(t)) return 'docs';
  return 'chat';
}

// Session cooldowns so a model that just failed is skipped for a while instead of failing every message.
const cooldown = new Map(); // key -> until (ms)
const ck = (pid, m) => pid + '|' + m;
function noteFailure(pid, model, e) {
  const msg = String(e?.message || '');
  let ms = 60e3;
  if (e?.status === 503 || /overloaded|high demand|unavailable/i.test(msg)) ms = 3 * 60e3;
  if (e?.status === 404 || /not support|does not exist|not found|decommissioned|deprecated|invalid model/i.test(msg)) ms = 24 * 3600e3;
  if (e?.status === 401 || e?.status === 403) ms = 10 * 60e3;
  if (e?.status === 429) ms = 60e3;
  if (e?.code === 'noproxy') ms = 10 * 60e3;
  cooldown.set(ck(pid, model), Date.now() + ms);
}
const cooling = (pid, m) => (cooldown.get(ck(pid, m)) || 0) > Date.now();
const transient = (e) => e && (e.status === 503 || e.status === 502 || e.status === 500 || /overloaded|high demand|temporarily/i.test(e.message || ''));

/** Rewrites every route to use only models that passed the health check, keeping each task's preferred providers first. */
export async function rebuildRoutesFromWorking() {
  const provs = (await listProviders(true)).filter((p) => p.enabled && hasKey(p) && p.models?.length);
  const byId = Object.fromEntries(provs.map((p) => [p.id, p]));
  const current = await getRoutes();
  const out = {};
  for (const task of Object.keys(TASKS)) {
    const keep = (current[task] || []).filter(([pid, m]) => byId[pid] && byId[pid].models.includes(m));
    const prefOrder = [...new Set([...(DEFAULT_ROUTES[task] || []).map(([pid]) => pid), ...provs.map((p) => p.id)])];
    const list = [...keep];
    for (const pid of prefOrder) {
      const p = byId[pid]; if (!p) continue;
      const pool = task === 'vision' ? p.models.filter((m) => supportsVision(p, m)) : p.models;
      for (const m of pool.slice(0, 2)) if (!list.some(([a, b]) => a === pid && b === m)) list.push([pid, m]);
      if (list.length >= 4) break;
    }
    out[task] = list.slice(0, 4);
  }
  await saveRoutes(out);
  return out;
}

function retriable(e) {
  // Everything except a user abort moves on to the next candidate; 429/quota/5xx/network/bad model id all qualify.
  return e && e.name !== 'AbortError';
}

/**
 * routedChat({ task, explicit:{provider, model}, messages, system, tools, signal, onDelta, onAttempt, json })
 * Tries the configured candidates in order and falls back on any error, as long as nothing was streamed yet.
 */
export async function routedChat(opts) {
  const providers = await listProviders();
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  let candidates;
  if (opts.explicit) candidates = [[opts.explicit.provider, opts.explicit.model]];
  else {
    const routes = await getRoutes();
    candidates = [...(routes[opts.task] || routes.chat), ...routes.fallback];
    // Last resort: first model of every keyed provider not already listed.
    for (const p of providers) if (p.enabled && hasKey(p) && p.models[0]) candidates.push([p.id, p.models[0]]);
    const seen = new Set();
    candidates = candidates.filter(([pid, m]) => { const k = pid + '|' + m; if (seen.has(k)) return false; seen.add(k); return true; });
    candidates = candidates.filter(([pid, m]) => isChatModel(m));
    const fresh = candidates.filter(([pid, m]) => !cooling(pid, m));
    if (fresh.length) candidates = [...fresh, ...candidates.filter((c) => !fresh.includes(c))];
    // Models that just let this caller down (e.g. replied without any files) go last.
    if (opts.avoid?.length) { const bad = new Set(opts.avoid.map(([pid, m]) => pid + '|' + m)); const ok = candidates.filter(([pid, m]) => !bad.has(pid + '|' + m)); if (ok.length) candidates = [...ok, ...candidates.filter((c) => !ok.includes(c))]; }
    const wantsVision = opts.messages.some((m) => (m.attachments || []).some((a) => a.kind === 'image'));
    if (wantsVision) {
      const v = candidates.filter(([pid, m]) => byId[pid] && supportsVision(byId[pid], m));
      candidates = [...v, ...candidates.filter((c) => !v.includes(c))];
    }
  }
  const errors = [];
  for (const [pid, model] of candidates) {
    const p = byId[pid];
    if (!p) { errors.push(`${pid}: provider not found`); continue; }
    if (!opts.explicit && (!p.enabled || !hasKey(p))) { errors.push(`${p.name}: ${p.enabled ? 'no key' : 'disabled'} (skipped)`); continue; }
    const inTok = limits.estTokens(JSON.stringify(opts.messages || '') + (opts.system || ''));
    const why = limits.blocked(p, inTok);
    if (why) { errors.push(why + ' (skipped)'); continue; }
    let streamed = false;
    opts.onAttempt?.({ provider: p, model });
    const call = () => { limits.noteRequest(p); return chat({ ...opts, provider: p, model, onDelta: (d, full) => { streamed = true; opts.onDelta?.(d, full); } }); };
    try {
      let r;
      try { r = await call(); }
      catch (e) {
        // One quick retry on a temporary overload (e.g. Gemini 503 "high demand") before moving on.
        if (!transient(e) || streamed || opts.signal?.aborted) throw e;
        await new Promise((ok) => setTimeout(ok, 1500));
        r = await call();
      }
      limits.noteTokens(p, inTok + limits.estTokens(r.text) + limits.estTokens(JSON.stringify(r.toolCalls || [])));
      return { ...r, provider: p.id, providerName: p.name, errors };
    } catch (e) {
      if (!retriable(e) || streamed) throw e;
      if (e.status === 429 && /day|daily|token/i.test(e.message || '')) limits.exhaustToday(p);
      noteFailure(p.id, model, e);
      errors.push(e.message);
      opts.onFallback?.({ provider: p, model, error: e });
    }
  }
  const err = new Error('All models failed:\n• ' + (errors.join('\n• ') || 'no candidates configured. Add an API key in Settings.'));
  err.errors = errors;
  throw err;
}
