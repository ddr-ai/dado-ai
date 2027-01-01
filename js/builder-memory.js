// Dado Builder memory: everything the builder learns from errors and per-model performance stats,
// in its own local database ("dado-builder") and its own Supabase project, separate from Dado's chat/connector data.
import { uid, now, toast } from './util.js';

const CKEY = 'dado.builderdb';
// Dado Builder's own Supabase project (publishable key: safe in the browser; rows are protected by Row Level Security).
export const DEFAULT_CFG = { url: 'https://gnxtrdsyrmbpdbebtkzz.supabase.co', anonKey: 'sb_publishable_8bxhuMpGWvlkx5Kzztn7yQ_9bzbLF5o' };
const STORES = { lessons: 'builder_lessons', errors: 'builder_errors', runs: 'builder_runs' };
let dbp = null, client = null, user = null, initP = null;
let modelStatsCache = {}; // "providerId|model" -> { provider, model, calls, ok, fmtFail, trunc, clean, dirty, msTotal, byTask: {} }
const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach((f) => { try { f(); } catch {} });

// ---------- local database ----------
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open('dado-builder', 1);
    r.onupgradeneeded = () => { for (const s of Object.keys(STORES)) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: 'id' }); if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv'); };
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
  return dbp;
}
const P = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function store(name, mode = 'readonly') { return (await open()).transaction(name, mode).objectStore(name); }
export async function list(name) { return P((await store(name)).getAll()); }
async function getRec(name, id) { return P((await store(name)).get(id)); }
async function putLocal(name, rec) { await P((await store(name, 'readwrite')).put(rec)); return rec; }
async function kv(k, v) { const s = await store('kv', v === undefined ? 'readonly' : 'readwrite'); return v === undefined ? P(s.get(k)) : P(s.put(v, k)); }

async function loadModelStats() {
  try {
    const saved = await kv('model_stats');
    if (saved && typeof saved === 'object') modelStatsCache = saved;
  } catch {}
  return modelStatsCache;
}

async function put(name, rec) {
  rec = { ...rec, id: rec.id || uid(), updated_at: now(), created_at: rec.created_at || now(), _dirty: true };
  await putLocal(name, rec);
  pushOne(name, rec).catch(() => {});
  emit();
  return rec;
}
export async function remove(name, id) {
  await P((await store(name, 'readwrite')).delete(id));
  const tomb = (await kv('tombstones')) || []; tomb.push({ name, id }); await kv('tombstones', tomb);
  if (client && user) await flushTombstones().catch(() => {});
  emit();
}

// ---------- Supabase (separate project) ----------
export const getConfig = () => { try { const raw = localStorage.getItem(CKEY); if (raw === 'off') return null; const c = raw ? JSON.parse(raw) : { ...DEFAULT_CFG }; return c.url ? c : null; } catch { return null; } };
export function setConfig(cfg) { localStorage.setItem(CKEY, cfg?.url ? JSON.stringify(cfg) : 'off'); client = null; user = null; initP = null; emit(); }
export const getUser = () => user;
export const isCloud = () => !!(client && user);

export function init() {
  if (initP) return initP;
  initP = (async () => {
    await loadModelStats();
    const cfg = getConfig();
    if (!cfg) return null;
    try {
      const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
      client = createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, detectSessionInUrl: false, storageKey: 'dado-builder-auth' } });
      user = (await client.auth.getSession()).data.session?.user || null;
      client.auth.onAuthStateChange((_e, s) => { const was = user?.id; user = s?.user || null; if (user && user.id !== was) sync().catch(() => {}); emit(); });
      if (user) sync().catch(() => {});
      emit();
      return client;
    } catch (e) { console.warn('Builder DB init failed', e); return null; }
  })();
  return initP;
}
/** Signs in to the builder database with the given email + password, creating the account the first time. */
export async function connect(email, password) {
  await init();
  if (!client) throw new Error('Builder database is not configured');
  let { error } = await client.auth.signInWithPassword({ email, password });
  if (error && /invalid login|not found|invalid credentials/i.test(error.message)) {
    const r = await client.auth.signUp({ email, password });
    if (r.error) throw r.error;
    ({ error } = await client.auth.signInWithPassword({ email, password }));
  }
  if (error) throw error;
  await sync();
}
/** Called when the user signs in to Dado's main Supabase, so builder memory follows the same account. */
export async function mirrorAuth(email, password) { try { if (getConfig()) await connect(email, password); } catch (e) { console.warn('Builder memory sign-in', e); } }
export async function disconnect() { if (client) await client.auth.signOut(); user = null; emit(); }

const toRow = (name, r) => { const o = { ...r, user_id: user.id }; for (const k of Object.keys(o)) if (k.startsWith('_')) delete o[k]; if (name === 'runs') { const { id, user_id, project_id, project_name, target, status, errors, fixed, rounds, created_at, updated_at, ...rest } = o; return { id, user_id, project_id, project_name, target, status, errors, fixed, rounds, created_at, updated_at, data: rest }; } return o; };
const fromRow = (name, r) => { const o = { ...r }; delete o.user_id; if (name === 'runs' && o.data) { Object.assign(o, o.data); delete o.data; } return o; };
async function pushOne(name, rec) {
  if (!client || !user) return;
  const { error } = await client.from(STORES[name]).upsert(toRow(name, rec), { onConflict: 'user_id,id' });
  if (error) throw error;
  await putLocal(name, { ...rec, _dirty: false });
}
async function flushTombstones() {
  const tomb = (await kv('tombstones')) || [];
  for (const t of tomb) await client.from(STORES[t.name]).delete().eq('id', t.id);
  await kv('tombstones', []);
}
let syncing = null;
export function sync() {
  if (syncing) return syncing;
  syncing = (async () => {
    if (!client || !user) throw new Error('Connect builder memory first');
    await flushTombstones();
    let pulled = 0, pushed = 0;
    for (const name of Object.keys(STORES)) {
      const { data, error } = await client.from(STORES[name]).select('*').limit(5000);
      if (error) throw new Error(`${STORES[name]}: ${error.message}`);
      const local = new Map((await list(name)).map((r) => [r.id, r]));
      const remote = new Map(data.map((r) => [r.id, r]));
      for (const r of data) { const l = local.get(r.id); if (!l || (!l._dirty && new Date(r.updated_at) > new Date(l.updated_at))) { await putLocal(name, { ...fromRow(name, r), _dirty: false }); pulled++; } }
      const up = [...local.values()].filter((l) => l._dirty || !remote.has(l.id));
      for (let i = 0; i < up.length; i += 200) {
        const { error: e2 } = await client.from(STORES[name]).upsert(up.slice(i, i + 200).map((r) => toRow(name, r)), { onConflict: 'user_id,id' });
        if (e2) throw new Error(`${STORES[name]}: ${e2.message}`);
        for (const r of up.slice(i, i + 200)) await putLocal(name, { ...r, _dirty: false });
      }
      pushed += up.length;
    }
    emit();
    return { pulled, pushed };
  })().finally(() => { syncing = null; });
  return syncing;
}

// ---------- model performance leaderboard ----------
/** Records how a (provider, model) performed on a builder task so the router promotes reliable coders. */
export async function recordModelOutcome({ provider, providerName, model, task = 'backend', ok = true, fmtFail = false, truncated = false, cleanCheck = null, ms = 0 }) {
  if (!provider || !model) return;
  await loadModelStats();
  const key = `${provider}|${model}`;
  const cur = modelStatsCache[key] || { provider, providerName: providerName || provider, model, calls: 0, ok: 0, fmtFail: 0, trunc: 0, clean: 0, dirty: 0, msTotal: 0, byTask: {} };
  if (providerName) cur.providerName = providerName;
  if (cleanCheck === null) {
    cur.calls += 1;
    if (ok && !fmtFail) cur.ok += 1;
    if (fmtFail) cur.fmtFail += 1;
    if (truncated) cur.trunc += 1;
    if (ms > 0) cur.msTotal += ms;
    const bt = cur.byTask[task] || { calls: 0, ok: 0, fmtFail: 0 };
    bt.calls += 1;
    if (ok && !fmtFail) bt.ok += 1;
    if (fmtFail) bt.fmtFail += 1;
    cur.byTask[task] = bt;
  } else if (cleanCheck === true) {
    cur.clean += 1;
  } else if (cleanCheck === false) {
    cur.dirty += 1;
  }
  cur.updated_at = now();
  modelStatsCache[key] = cur;
  await kv('model_stats', modelStatsCache).catch(() => {});
  emit();
}

/** Synchronous score adjustment (-8 to +6) from observed Builder performance for (provider, model, task). */
export function modelBonus(provider, model, task) {
  const s = modelStatsCache[`${provider}|${model}`];
  if (!s || !s.calls) return 0;
  const bt = (task && s.byTask?.[task]) || s;
  const rate = bt.calls ? (bt.ok - bt.fmtFail * 1.5) / bt.calls : 0;
  const checkTotal = (s.clean || 0) + (s.dirty || 0);
  const checkBonus = checkTotal ? ((s.clean - s.dirty * 0.8) / checkTotal) * 3 : 0;
  const raw = rate * 3 + checkBonus - (s.trunc ? Math.min(2, s.trunc * 0.5) : 0);
  return Math.max(-8, Math.min(6, raw));
}

export async function getModelStats() {
  await loadModelStats();
  return Object.values(modelStatsCache).sort((a, b) => (modelBonus(b.provider, b.model) - modelBonus(a.provider, a.model)) || (b.ok - a.ok));
}

// ---------- learning ----------
/** Normalizes an error so the same mistake matches across projects: no line numbers, URLs, quoted names or numbers. */
export function signature(msg) {
  return String(msg || '').split('\n')[0].toLowerCase()
    .replace(/https?:\/\/\S+|blob:\S+/g, 'URL').replace(/__preview\/[^\s/]+\//g, '')
    .replace(/(['"`]).*?\1/g, "'x'").replace(/\b[\w./-]+\.(js|mjs|css|html|json|png|svg)\b/g, 'FILE')
    .replace(/:\d+(:\d+)?/g, '').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 160);
}
const words = (s) => new Set(String(s || '').toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) || []);
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'not', 'use', 'when', 'app', 'file', 'files']);

export async function recordError(e) { return put('errors', { fixed: false, ...e, signature: e.signature || signature(e.message) }); }
export async function markErrorFixed(err, lessonId) { return put('errors', { ...err, fixed: true, lesson_id: lessonId || err.lesson_id }); }
export async function saveRun(run) { return put('runs', run); }

/** Adds a lesson, or strengthens the existing one for the same error signature. */
export async function learn({ signature: sig, error, lesson, fix_summary, target, kind = 'error_fix', tags = [] }) {
  if (!lesson || lesson.length < 8) return null;
  sig = sig || (error ? signature(error) : null);
  const all = await list('lessons');
  const same = all.find((l) => (sig && l.signature === sig) || l.lesson.trim().toLowerCase() === lesson.trim().toLowerCase());
  if (same) return put('lessons', { ...same, lesson: lesson.length > 12 ? lesson : same.lesson, fix_summary: fix_summary || same.fix_summary, hits: (same.hits || 0) + 1, target: same.target || target, tags: [...new Set([...(same.tags || []), ...tags])] });
  return put('lessons', { kind, signature: sig, error: error ? String(error).slice(0, 500) : null, lesson: lesson.slice(0, 600), fix_summary: fix_summary ? String(fix_summary).slice(0, 400) : null, target, tags, hits: 1, successes: 0, failures: 0 });
}
export async function outcome(lessonIds, ok) {
  for (const id of new Set(lessonIds)) { const l = await getRec('lessons', id); if (l) await put('lessons', { ...l, [ok ? 'successes' : 'failures']: (l[ok ? 'successes' : 'failures'] || 0) + 1 }); }
}
/** The lessons most relevant to some text (a prompt, a task, an error), best first. */
export async function relevant({ text = '', target, errors = [], limit = 10 }) {
  const all = (await list('lessons')).filter((l) => (l.failures || 0) <= (l.successes || 0) + 2);
  const q = new Set([...words(text), ...errors.flatMap((e) => [...words(e)])].filter((w) => !STOP.has(w)));
  const sigs = new Set(errors.map(signature));
  const scored = all.map((l) => {
    let s = 0;
    if (l.signature && sigs.has(l.signature)) s += 20;
    const lw = words(`${l.lesson} ${l.error || ''} ${(l.tags || []).join(' ')}`);
    for (const w of lw) if (q.has(w)) s += 1;
    if (l.kind === 'rule' || l.kind === 'preference') s += 3;
    if (target && l.target === target) s += 1.5;
    s += Math.min(4, (l.successes || 0)) - Math.min(4, (l.failures || 0)) * 0.7 + Math.min(2, (l.hits || 0) * 0.3);
    return { l, s };
  }).filter((x) => x.s > 2).sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.l);
}
export function lessonsPrompt(lessons) {
  if (!lessons.length) return '';
  return `\n\nLESSONS FROM PAST BUILDS (learned from real errors; follow them):\n${lessons.map((l, i) => `${i + 1}. ${l.lesson}${l.error ? ` (seen as: ${l.error.split('\n')[0].slice(0, 120)})` : ''}`).join('\n')}`;
}
export async function stats() {
  await loadModelStats();
  const [lessons, errors, runs] = await Promise.all([list('lessons'), list('errors'), list('runs')]);
  return { lessons: lessons.length, errors: errors.length, fixed: errors.filter((e) => e.fixed).length, runs: runs.length, modelsTracked: Object.keys(modelStatsCache).length, cloud: isCloud(), email: user?.email, configured: !!getConfig() };
}
export async function exportAll() { return { lessons: await list('lessons'), errors: await list('errors'), runs: await list('runs'), modelStats: await getModelStats() }; }
export const notify = (m) => toast('🧠 ' + m, 'ok', 3500);
