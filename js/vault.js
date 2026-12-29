// Client-side secret encryption: AES-GCM 256 with a key derived by PBKDF2-SHA256 from the user's passphrase.
// Only ciphertext ever leaves the device. The passphrase itself is never stored.
import { b64FromBytes, bytesFromB64 } from './util.js';

const ITER = 310000;
const CHECK = 'dado-vault-check-v1';
let key = null;
let meta = null; // { salt, check, iter }
let kvGet, kvSet;

export function bindKV(get, set) { kvGet = get; kvSet = set; }

export async function loadVault() {
  meta = (await kvGet('vault.meta')) || null;
  const remembered = await kvGet('vault.key');
  if (remembered && meta) {
    try { if ((await decryptRaw(meta.check, remembered)) === CHECK) key = remembered; } catch { /* stale */ }
  }
  return status();
}
export const status = () => ({ setup: !!meta, unlocked: !!key });
export const getMeta = () => meta;
export async function setMeta(m) { meta = m; await kvSet('vault.meta', m); }

async function derive(pass, saltB64, iter = ITER) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: bytesFromB64(saltB64), iterations: iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptRaw(text, k) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(text)));
  return 'v1.' + b64FromBytes(iv) + '.' + b64FromBytes(ct);
}
async function decryptRaw(blob, k) {
  const [, iv, ct] = String(blob).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytesFromB64(iv) }, k, bytesFromB64(ct));
  return new TextDecoder().decode(pt);
}

export async function setup(pass, remember = true) {
  if (!pass || pass.length < 8) throw new Error('Use a passphrase of at least 8 characters.');
  const salt = b64FromBytes(crypto.getRandomValues(new Uint8Array(16)));
  const k = await derive(pass, salt);
  await setMeta({ salt, iter: ITER, check: await encryptRaw(CHECK, k) });
  key = k;
  if (remember) await kvSet('vault.key', k); // non-extractable CryptoKey, stored via structured clone
}
export async function unlock(pass, remember = true) {
  if (!meta) throw new Error('No passphrase set yet.');
  const k = await derive(pass, meta.salt, meta.iter || ITER);
  try { if ((await decryptRaw(meta.check, k)) !== CHECK) throw 0; } catch { throw new Error('Wrong passphrase.'); }
  key = k;
  if (remember) await kvSet('vault.key', k);
}
export async function lock() { key = null; await kvSet('vault.key', null); }
export async function encrypt(obj) { if (!key) throw new Error('Vault locked'); return encryptRaw(JSON.stringify(obj), key); }
export async function decrypt(blob) { if (!key) throw new Error('Vault locked'); return JSON.parse(await decryptRaw(blob, key)); }
export const isUnlocked = () => !!key;
