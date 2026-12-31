// Optional Supabase persistence: auth, write-through upserts and a full two-way sync. URL + anon key live in localStorage only.
import * as db from './db.js';
import * as vault from './vault.js';
import { toast } from './util.js';

const CKEY = 'dado.supabase';
let client = null;
let user = null;
const listeners = new Set();

// Dado's own Supabase project (publishable key: safe in the browser, data is protected by Row Level Security).
const DEFAULT_CFG = { url: 'https://dvijnjrtvusfjaepeprw.supabase.co', anonKey: 'sb_publishable_DHVTbAYNVE76vMXpu7dHvw_KMipLljw' };
export const getConfig = () => { try { const raw = localStorage.getItem(CKEY); if (raw === 'off') return null; return raw ? JSON.parse(raw) : { ...DEFAULT_CFG }; } catch { return null; } };
export function setConfig(cfg) { if (cfg && cfg.url) localStorage.setItem(CKEY, JSON.stringify(cfg)); else localStorage.setItem(CKEY, 'off'); client = null; user = null; db.setRemote(null); }
export const getUser = () => user;
export const getClient = () => client;
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach((f) => { try { f(user); } catch {} });

function toRow(store, rec) {
  const data = { ...rec };
  const secrets_enc = data.secrets_enc || null;
  delete data.secrets; delete data.secrets_enc; delete data.locked; // plaintext secrets never leave the device
  for (const k of Object.keys(data)) if (k.startsWith('_')) delete data[k];
  return { user_id: user?.id, id: rec.id, data, secrets_enc, updated_at: rec.updated_at, conversation_id: rec.conversation_id || null, project_id: rec.project_id || null };
}
const fromRow = (r) => ({ ...r.data, id: r.id, updated_at: r.updated_at, ...(r.secrets_enc ? { secrets_enc: r.secrets_enc } : {}) });

const adapter = {
  async upsert(store, rec) {
    if (!client || !user) return;
    const { error } = await client.from(store).upsert(toRow(store, rec), { onConflict: 'user_id,id' });
    if (error) throw new Error(error.message);
  },
  async remove(store, id) {
    if (!client || !user) return;
    const { error } = await client.from(store).delete().eq('id', id);
    if (error) throw new Error(error.message);
  },
};

export async function init() {
  const cfg = getConfig();
  if (!cfg?.url || !cfg?.anonKey) return null;
  try {
    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
    client = createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, detectSessionInUrl: true, storageKey: 'dado-sb-auth' } });
    const { data } = await client.auth.getSession();
    user = data.session?.user || null;
    db.setRemote(user ? adapter : null);
    client.auth.onAuthStateChange((_ev, session) => {
      const was = user?.id;
      user = session?.user || null;
      db.setRemote(user ? adapter : null);
      if (user && user.id !== was) sync().catch((e) => toast('Sync failed: ' + e.message, 'err'));
      emit();
    });
    emit();
    return client;
  } catch (e) {
    console.warn('Supabase init failed', e);
    toast('Supabase could not load: ' + e.message, 'err');
    return null;
  }
}

export async function signIn(email, password) { const { error } = await client.auth.signInWithPassword({ email, password }); if (error) throw error; import('./builder-memory.js').then((m) => m.mirrorAuth(email, password)).catch(() => {}); }
export async function signUp(email, password) {
  const { data, error } = await client.auth.signUp({ email, password, options: { emailRedirectTo: location.href.split('#')[0] } });
  if (error) throw error;
  import('./builder-memory.js').then((m) => m.mirrorAuth(email, password)).catch(() => {});
  return data;
}
export async function magicLink(email) { const { error } = await client.auth.signInWithOtp({ email, options: { emailRedirectTo: location.href.split('#')[0] } }); if (error) throw error; }
export async function signOut() { await client.auth.signOut(); user = null; db.setRemote(null); emit(); }

/** Two-way sync: newest updated_at wins per record; local deletions are pushed as deletes. */
export async function sync(onProgress) {
  if (!client || !user) throw new Error('Sign in to Supabase first');
  // Vault meta (salt + check) so the same passphrase unlocks secrets on every device.
  const { data: metaRows, error: me } = await client.from('user_meta').select('*').eq('id', 'vault');
  if (me) throw new Error(me.message + (/relation|does not exist/i.test(me.message) ? ' (run supabase/schema.sql first)' : ''));
  const localMeta = vault.getMeta();
  const remoteMeta = metaRows?.[0]?.data;
  if (remoteMeta && !localMeta) await vault.setMeta(remoteMeta);
  else if (localMeta && !remoteMeta) await client.from('user_meta').upsert({ user_id: user.id, id: 'vault', data: localMeta }, { onConflict: 'user_id,id' });
  else if (localMeta && remoteMeta && localMeta.salt !== remoteMeta.salt) toast('This device uses a different passphrase vault than your account. Secrets from the other device will stay locked.', 'err', 8000);

  const tomb = (await db.kvGet('tombstones')) || [];
  for (const t of tomb) await client.from(t.store).delete().eq('id', t.id);
  await db.kvSet('tombstones', []);
  const tombIds = new Set(tomb.map((t) => t.store + '|' + t.id));

  let pulled = 0, pushed = 0;
  for (const store of db.STORES) {
    onProgress?.(store);
    const remote = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await client.from(store).select('*').range(from, from + 999);
      if (error) throw new Error(`${store}: ${error.message}`);
      remote.push(...data);
      if (data.length < 1000) break;
    }
    const local = await db.rawAll(store);
    const lmap = new Map(local.map((r) => [r.id, r]));
    const rmap = new Map(remote.map((r) => [r.id, r]));
    const toLocal = [];
    for (const r of remote) {
      if (tombIds.has(store + '|' + r.id)) continue;
      const l = lmap.get(r.id);
      if (!l || new Date(r.updated_at) > new Date(l.updated_at)) {
        const rec = fromRow(r);
        if (l?.secrets && !rec.secrets_enc) rec.secrets = l.secrets; // keep local-only plaintext secrets
        toLocal.push(rec);
      }
    }
    if (toLocal.length) { await db.putRaw(store, toLocal); pulled += toLocal.length; }
    const toRemote = local.filter((l) => { const r = rmap.get(l.id); return !r || new Date(l.updated_at) > new Date(r.updated_at); });
    for (let i = 0; i < toRemote.length; i += 200) {
      const { error } = await client.from(store).upsert(toRemote.slice(i, i + 200).map((r) => toRow(store, r)), { onConflict: 'user_id,id' });
      if (error) throw new Error(`${store}: ${error.message}`);
    }
    pushed += toRemote.length;
  }
  return { pulled, pushed };
}
