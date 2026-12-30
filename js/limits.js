// Client-side rate limits per provider: requests per minute and tokens per (local) day.
// Free tiers like Vaaya (30 req/min, 200k tokens/day) return 429 when exceeded, so the router skips a provider before it hits the wall.
const KEY = 'dado:usage';
const DEFAULT_LIMITS = { vaaya: { rpm: 30, tpd: 200000 } };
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

/** Returns null when the provider may be called now, else a reason string. */
export function blocked(p, estimate = 0) {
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
