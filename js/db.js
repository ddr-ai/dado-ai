// Local-first persistence in IndexedDB, with optional write-through to Supabase (see supabase.js).
import { now, uid } from './util.js';
import * as vault from './vault.js';

export const STORES = ['connectors', 'provider_keys', 'skills', 'conversations', 'messages', 'projects', 'project_files', 'routing'];
const DB_NAME = 'dado';
const DB_VERSION = 1;
let dbp = null;
let remote = null; // { upsert(store, rec), remove(store, id) }

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      for (const s of STORES) {
        if (d.objectStoreNames.contains(s)) continue;
        const os = d.createObjectStore(s, { keyPath: 'id' });
        if (s === 'messages') os.createIndex('conversation_id', 'conversation_id');
        if (s === 'project_files') os.createIndex('project_id', 'project_id');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
function tx(store, mode, fn) {
  return open().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const os = t.objectStore(store);
    let out;
    Promise.resolve(fn(os)).then((r) => { out = r; });
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

// ---------- key/value ----------
export async function kvGet(k) { return tx('kv', 'readonly', (os) => reqP(os.get(k))); }
export async function kvSet(k, v) { return tx('kv', 'readwrite', (os) => { os.put(v, k); }); }
vault.bindKV(kvGet, kvSet);

// ---------- secrets ----------
async function seal(rec) {
  const r = { ...rec };
  delete r.locked;
  if (r.secrets && Object.keys(r.secrets).length && vault.isUnlocked()) {
    r.secrets_enc = await vault.encrypt(r.secrets);
    delete r.secrets;
  } else if (r.secrets && !Object.keys(r.secrets).length) {
    delete r.secrets;
  }
  return r;
}
async function unseal(rec) {
  if (!rec) return rec;
  const r = { ...rec };
  if (r.secrets_enc) {
    if (vault.isUnlocked()) { try { r.secrets = await vault.decrypt(r.secrets_enc); } catch { r.secrets = {}; r.locked = true; } }
    else { r.secrets = {}; r.locked = true; }
  } else r.secrets = r.secrets || {};
  return r;
}

// ---------- records ----------
export async function get(store, id) { return unseal(await tx(store, 'readonly', (os) => reqP(os.get(id)))); }
export async function all(store, index, value) {
  const rows = await tx(store, 'readonly', (os) => reqP(index ? os.index(index).getAll(value) : os.getAll()));
  return Promise.all(rows.map(unseal));
}
export async function put(store, rec, { sync = true } = {}) {
  const r = { ...rec, id: rec.id || uid(), updated_at: now() };
  if (!r.created_at) r.created_at = r.updated_at;
  const sealed = await seal(r);
  await tx(store, 'readwrite', (os) => { os.put(sealed); });
  if (sync && remote) remote.upsert(store, sealed).catch((e) => console.warn('[sync]', store, e.message));
  return { ...r, secrets: r.secrets || {} };
}
/** Bulk write raw (already sealed) records; used by sync pulls. */
export async function putRaw(store, recs) { return tx(store, 'readwrite', (os) => { for (const r of recs) os.put(r); }); }
export async function rawAll(store) { return tx(store, 'readonly', (os) => reqP(os.getAll())); }
export async function del(store, id, { sync = true } = {}) {
  await tx(store, 'readwrite', (os) => { os.delete(id); });
  const tomb = (await kvGet('tombstones')) || [];
  tomb.push({ store, id, at: now() });
  await kvSet('tombstones', tomb.slice(-2000));
  if (sync && remote) remote.remove(store, id).catch((e) => console.warn('[sync]', e.message));
}
export async function delWhere(store, index, value) {
  const rows = await tx(store, 'readonly', (os) => reqP(os.index(index).getAll(value)));
  for (const r of rows) await del(store, r.id);
}

export function setRemote(r) { remote = r; }
export const hasRemote = () => !!remote;

/** After a passphrase is set (or changed), encrypt any plaintext secrets that are stored locally. */
export async function resealAll() {
  for (const s of ['connectors', 'provider_keys']) {
    for (const r of await all(s)) if (r.secrets && Object.keys(r.secrets).length) await put(s, r);
  }
}
