// Task-type → model routing with automatic fallback across providers.
import * as db from './db.js';
import { listProviders, chat, hasKey, supportsVision } from './providers.js';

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
  chat: [['gemini', 'gemini-3.8-flash'], ['groq', 'openai/gpt-oss-120b'], ['cerebras', 'gpt-oss-120b']],
  plan: [['gemini', 'gemini-3.8-flash'], ['gemini', 'gemini-4-hydrogen'], ['groq', 'openai/gpt-oss-120b']],
  frontend: [['cerebras', 'qwen-3.8-27b'], ['cerebras', 'gpt-oss-120b'], ['groq', 'qwen/qwen3.8-27b']],
  backend: [['cerebras', 'gpt-oss-120b'], ['cerebras', 'qwen-3.8-27b'], ['groq', 'openai/gpt-oss-120b']],
  review: [['groq', 'openai/gpt-oss-120b'], ['cerebras', 'gpt-oss-120b'], ['gemini', 'gemini-3.8-flash']],
  docs: [['groq', 'openai/gpt-oss-120b'], ['gemini', 'gemini-3.8-flash']],
  vision: [['gemini', 'gemini-3.8-flash'], ['gemini', 'gemini-4-hydrogen']],
  longctx: [['gemini', 'gemini-3.8-flash'], ['openrouter', 'auto:free']],
  fallback: [['openrouter', 'auto:free'], ['mistral', 'mistral-small-latest']],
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
    let streamed = false;
    opts.onAttempt?.({ provider: p, model });
    try {
      const r = await chat({ ...opts, provider: p, model, onDelta: (d, full) => { streamed = true; opts.onDelta?.(d, full); } });
      return { ...r, provider: p.id, providerName: p.name, errors };
    } catch (e) {
      if (!retriable(e) || streamed) throw e;
      errors.push(e.message);
      opts.onFallback?.({ provider: p, model, error: e });
    }
  }
  const err = new Error('All models failed:\n• ' + (errors.join('\n• ') || 'no candidates configured. Add an API key in Settings.'));
  err.errors = errors;
  throw err;
}
