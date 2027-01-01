// Client-side rate limits, live x-ratelimit header tracking, and in-flight load balancing per provider.
// Free tiers like Vaaya (30 req/min, 200k tokens/day) or Groq/Cerebras return 429 when exceeded, so the router skips busy providers early.
import { parseRetryMs } from './util.js';

const KEY = 'dado:usage';
const DEFAULT_LIMITS = { vaaya: { rpm: 30, tpd: 200000 } };
const liveBuckets = new Map(); // pid -> { remReq, remTok, resetAt }
const flight = new Map(); // pid -> active concurrent request count

const today = () => new Date().toLocaleDateString('en-CA');
function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function save(u) { try { localStorage.setItem(KEY, JSON.stringify(u)); } catch {} }
function entry(u, pid) {
  const e = u[pid] || (u[pid] = { day: today(), tokens: 0, reqs: [] });
  if (e.day !== today()) { e.day = today(); e.tokens = 0; }
  e.reqs = (e.reqs || []).filter((t) => t > Date.now() - 60e3);
  return e;
}
export function limitsOf(p) { return p?.limits || DEFAULT_LIMITS[p?.id] || null; }
export const estTokens = (s) => Math.ceil(String(s || '').length / 4);

/** Records live rate-limit headers from a provider HTTP response so we proactively avoid 429s. */
export function noteRateHeaders(p, headers) {
  if (!p?.id || !headers?.get) return;
  const remReq = headers.get('x-ratelimit-remaining-requests') ?? headers.get('x-ratelimit-remaining');
  const remTok = headers.get('x-ratelimit-remaining-tokens');
  if (remReq == null && remTok == null) return;
  const waitMs = parseRetryMs(headers) || 15000;
  liveBuckets.set(p.id, {
    remReq: remReq != null ? Number(remReq) : null,
    remTok: remTok != null ? Number(remTok) : null,
    resetAt: Date.now() + Math.min(waitMs, 120000),
  });
}

/** Returns null when the provider may be called now, else a reason string. */
export function blocked(p, estimate = 0) {
  const live = liveBuckets.get(p?.id);
  if (live && live.resetAt > Date.now()) {
    if (live.remReq != null && live.remReq <= 0) return `${p.name}: rate limit reached, cooling down`;
    if (live.remTok != null && live.remTok >= 0 && live.remTok < Math.min(estimate, 2000)) return `${p.name}: token-per-minute budget low (${live.remTok} left)`;
  }
  const L = limitsOf(p); if (!L) return null;
  const e = entry(load(), p.id);
  if (L.rpm && e.reqs.length >= L.rpm) return `${p.name}: ${L.rpm} requests/min reached, waiting`;
  if (L.tpd && e.tokens + estimate > L.tpd) return `${p.name}: daily ${L.tpd.toLocaleString()} token limit reached (resets at midnight)`;
  return null;
}
export function noteRequest(p) { if (!limitsOf(p)) return; const u = load(); entry(u, p.id).reqs.push(Date.now()); save(u); }
export function noteTokens(p, n) { if (!limitsOf(p)) return; const u = load(); entry(u, p.id).tokens += Math.max(0, n | 0); save(u); }
export function usage(p) { const L = limitsOf(p); if (!L) return null; const e = entry(load(), p.id); return { ...L, tokens: e.tokens, reqsLastMin: e.reqs.length }; }
export function exhaustToday(p) { const L = limitsOf(p); if (!L?.tpd) return; const u = load(); entry(u, p.id).tokens = L.tpd; save(u); }

export function inFlight(pid) { return flight.get(pid) || 0; }
export function beginFlight(pid) { if (pid) flight.set(pid, (flight.get(pid) || 0) + 1); }
export function endFlight(pid) { if (!pid) return; const n = (flight.get(pid) || 1) - 1; if (n <= 0) flight.delete(pid); else flight.set(pid, n); }
