// Task-type → model routing with capability ranking, context-window checks, parallel load-spreading,
// mid-stream retry for buffered tasks, and automatic truncation continuation.
import * as db from './db.js';
import { listProviders, chat, hasKey, supportsVision, isChatModel, modelFitness } from './providers.js';
import * as limits from './limits.js';
import * as kilo from './kilo.js';
import { modelBonus } from './builder-memory.js';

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
  let ms = e?.retryAfterMs || 60e3;
  if (!e?.retryAfterMs) {
    if (e?.status === 503 || /overloaded|high demand|unavailable/i.test(msg)) ms = 3 * 60e3;
    if (e?.status === 404 || /not support|does not exist|not found|decommissioned|deprecated|invalid model/i.test(msg)) ms = 24 * 3600e3;
    if (e?.status === 401 || e?.status === 403) ms = 10 * 60e3;
    if (e?.status === 429) ms = 45e3;
    if (e?.code === 'noproxy') ms = 10 * 60e3;
  }
  cooldown.set(ck(pid, model), Date.now() + ms);
}
const cooling = (pid, m) => (cooldown.get(ck(pid, m)) || 0) > Date.now();
const transient = (e) => e && (e.status === 503 || e.status === 502 || e.status === 500 || /overloaded|high demand|temporarily/i.test(e.message || ''));

/** Rewrites every route to use working models ranked by task capability + empirical builder track record. */
export async function rebuildRoutesFromWorking() {
  const provs = (await listProviders(true)).filter((p) => p.enabled && hasKey(p) && p.models?.length && !(p.id === 'kilo' && !kilo.signedIn(p) && !p.secrets?.apiKey));
  const byId = Object.fromEntries(provs.map((p) => [p.id, p]));
  const current = await getRoutes();
  const out = {};
  for (const task of Object.keys(TASKS)) {
    const prefProviders = new Set((DEFAULT_ROUTES[task] || []).map(([pid]) => pid));
    const pool = [];
    for (const p of provs) {
      const models = task === 'vision' ? p.models.filter((m) => supportsVision(p, m)) : p.models;
      for (const m of models.slice(0, 6)) {
        if (!isChatModel(m)) continue;
        const score = modelFitness(p, m, task) + modelBonus(p.id, m, task) + (prefProviders.has(p.id) ? 2.5 : 0);
        pool.push({ pid: p.id, model: m, score });
      }
    }
    pool.sort((a, b) => b.score - a.score);
    // Keep existing valid entries only if they aren't severely outclassed, and diversify across providers when scores are close.
    const keep = (current[task] || []).filter(([pid, m]) => byId[pid] && byId[pid].models.includes(m));
    const list = [];
    const seenProv = new Map();
    for (const item of pool) {
      const pCount = seenProv.get(item.pid) || 0;
      if (pCount >= 2 && pool.length > 4) continue;
      if (!list.some(([a, b]) => a === item.pid && b === item.model)) {
        list.push([item.pid, item.model]);
        seenProv.set(item.pid, pCount + 1);
      }
      if (list.length >= 4) break;
    }
    for (const [pid, m] of keep) {
      if (list.length >= 4) break;
      if (!list.some(([a, b]) => a === pid && b === m)) list.push([pid, m]);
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

const CONTINUE_PROMPT = 'Your previous response stopped at the output token limit. Continue outputting from the EXACT next character where you stopped. Do NOT repeat what you already wrote, do NOT wrap in extra markdown fences, and do NOT add explanations.';

/**
 * routedChat({ task, explicit:{provider, model}, messages, system, tools, signal, onDelta, onAttempt,
 *   json, temperature, maxTokens, minOutTokens, preferIdle, allowStreamRetry, autoContinue, maxContinues })
 * Tries configured candidates in order with automatic fallback, context-window checks, and optional auto-continuation.
 */
export async function routedChat(opts) {
  const providers = await listProviders();
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  const inTok = limits.estTokens(JSON.stringify(opts.messages || '') + (opts.system || ''));
  let candidates;
  if (opts.explicit) candidates = [[opts.explicit.provider, opts.explicit.model]];
  else {
    const effectiveTask = inTok > 24000 && opts.task && opts.task !== 'vision' && opts.task !== 'longctx'
      ? opts.task
      : (opts.task || 'chat');
    const routes = await getRoutes();
    const tiered = [
      ...(inTok > 24000 && routes.longctx ? routes.longctx.slice(0, 1).map((pair) => ({ pair, tier: 0 })) : []),
      ...(routes[effectiveTask] || routes.chat).map((pair) => ({ pair, tier: 0 })),
      ...(routes.fallback || []).map((pair) => ({ pair, tier: 1 })),
    ];
    // Last resort: top models of every keyed provider not already listed (put unauthenticated kilo-auto/free in tier 3).
    for (const p of providers) {
      if (!p.enabled || !hasKey(p) || !p.models?.[0]) continue;
      if (p.id === 'kilo' && !kilo.signedIn(p) && !p.secrets?.apiKey) continue;
      for (const m of p.models.slice(0, 2)) tiered.push({ pair: [p.id, m], tier: 2 });
    }
    const kiloP = byId.kilo;
    if (kiloP?.enabled && kiloP.models?.[0]) tiered.push({ pair: ['kilo', kiloP.models[0]], tier: 3 });

    const seen = new Set();
    const unique = tiered.filter(({ pair: [pid, m] }) => {
      if (!isChatModel(m)) return false;
      const k = pid + '|' + m;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    // Rank within each tier by empirical Builder track record and active in-flight load (demoting severely failing models).
    candidates = unique.map(({ pair: [pid, m], tier }, idx) => {
      const bonus = modelBonus(pid, m, opts.task);
      const penalty = bonus <= -2.5 ? 120 : 0;
      return {
        pair: [pid, m],
        rank: tier * 100 + penalty + idx - bonus * 0.6 + (opts.preferIdle ? limits.inFlight(pid) * 1.8 : 0),
      };
    }).sort((a, b) => a.rank - b.rank).map((x) => x.pair);

    const fresh = candidates.filter(([pid, m]) => !cooling(pid, m));
    if (fresh.length) candidates = [...fresh, ...candidates.filter((c) => !fresh.includes(c))];
    // Models that just let this caller down (e.g. replied without any files) go last.
    if (opts.avoid?.length) {
      const bad = new Set(opts.avoid.map(([pid, m]) => pid + '|' + m));
      const ok = candidates.filter(([pid, m]) => !bad.has(pid + '|' + m));
      if (ok.length) candidates = [...ok, ...candidates.filter((c) => !ok.includes(c))];
    }
    const wantsVision = opts.messages.some((m) => (m.attachments || []).some((a) => a.kind === 'image'));
    if (wantsVision) {
      const v = candidates.filter(([pid, m]) => byId[pid] && supportsVision(byId[pid], m));
      candidates = [...v, ...candidates.filter((c) => !v.includes(c))];
    }
  }
  const errors = [];
  const minOut = opts.minOutTokens || 1024;
  for (const [pid, model] of candidates) {
    const p = byId[pid];
    if (!p) { errors.push(`${pid}: provider not found`); continue; }
    if (!opts.explicit && (!p.enabled || !hasKey(p))) { errors.push(`${p.name}: ${p.enabled ? 'no key' : 'disabled'} (skipped)`); continue; }
    const knownCtx = p.modelMeta?.[model]?.ctx;
    if (!opts.explicit && knownCtx && inTok + minOut > knownCtx) {
      errors.push(`${p.name} (${model}): prompt (~${inTok} tok) exceeds ${knownCtx} context window (skipped)`);
      continue;
    }
    const why = limits.blocked(p, inTok);
    if (why) { errors.push(why + ' (skipped)'); continue; }
    let streamed = false;
    opts.onAttempt?.({ provider: p, model });
    const callOne = (callMessages, onChunk) => {
      limits.noteRequest(p);
      return chat({ ...opts, messages: callMessages, provider: p, model, onDelta: onChunk });
    };
    limits.beginFlight(p.id);
    try {
      let r;
      const onChunk = (d, full) => { streamed = true; opts.onDelta?.(d, full); };
      try { r = await callOne(opts.messages, onChunk); }
      catch (e) {
        // One quick retry on a temporary overload (e.g. Gemini 503 "high demand") before moving on.
        if (!transient(e) || (streamed && !opts.allowStreamRetry) || opts.signal?.aborted) throw e;
        streamed = false;
        await new Promise((ok) => setTimeout(ok, 1500));
        r = await callOne(opts.messages, onChunk);
      }
      let usedTokens = r.usage?.totalTokens || (inTok + limits.estTokens(r.text) + limits.estTokens(JSON.stringify(r.toolCalls || [])));

      // Automatic seamless continuation when a code/file response hits the output token cap.
      let continued = 0;
      const maxCont = opts.autoContinue ? (opts.maxContinues ?? 2) : 0;
      let accText = r.text || '';
      let lastReason = r.finishReason;
      let contMsgs = [...opts.messages];
      while (continued < maxCont && lastReason === 'length' && accText.length > 0 && !r.toolCalls?.length && !opts.signal?.aborted) {
        continued++;
        contMsgs = [...contMsgs, { role: 'assistant', content: accText }, { role: 'user', content: CONTINUE_PROMPT }];
        try {
          const next = await callOne(contMsgs, (d) => { accText += d; opts.onDelta?.(d, accText); });
          if (!next.text) break;
          // If the provider didn't stream deltas (application/json fallback), append next.text here.
          if (!accText.endsWith(next.text)) accText += next.text;
          lastReason = next.finishReason;
          usedTokens += next.usage?.totalTokens || limits.estTokens(next.text);
        } catch { break; }
      }
      r = { ...r, text: accText, finishReason: lastReason, continued };
      limits.noteTokens(p, usedTokens);
      return { ...r, provider: p.id, providerName: p.name, errors };
    } catch (e) {
      if (!retriable(e) || (streamed && !opts.allowStreamRetry)) throw e;
      if (e.status === 429 && /day|daily|token/i.test(e.message || '')) limits.exhaustToday(p);
      if (/context_length|too many tokens|maximum context|prompt is too long/i.test(e.message || '')) {
        // Cache discovered context limit so we don't repeat oversized calls to this model
        p.modelMeta = { ...(p.modelMeta || {}), [model]: { ...(p.modelMeta?.[model] || {}), ctx: Math.max(4096, inTok - 512) } };
      }
      noteFailure(p.id, model, e);
      errors.push(e.message);
      opts.onFallback?.({ provider: p, model, error: e });
    } finally {
      limits.endFlight(p.id);
    }
  }
  const err = new Error('All models failed:\n• ' + (errors.join('\n• ') || 'no candidates configured. Add an API key in Settings.'));
  err.errors = errors;
  throw err;
}
