// Kilo Code (kilo.ai) AI Gateway: OpenAI-compatible, free models without an account, and
// "Sign in with Kilo" (OAuth 2.1 + PKCE, Client ID Metadata Document) for the user's own Kilo models/credits.
import * as oauth from './oauth.js';
import { getProvider, saveProvider } from './providers.js';

export const GATEWAY = 'https://ai-gateway.kilo.ai/api/v1';
export const FREE_MODEL = 'kilo-auto/free';
// Kilo fetches this JSON (hosted with the app on GitHub Pages) as the app's client_id. Its redirect URI is the Pages callback.
export const CLIENT_ID = 'https://ddr-ai.github.io/dado-ai/kilo-client.json';
export const CFG = {
  authUrl: 'https://uts.kiloapps.io/authorize', tokenUrl: 'https://uts.kiloapps.io/token', clientId: CLIENT_ID,
  scopes: 'kilo-gateway:inference', resource: 'https://ai-gateway.kilo.ai',
};

export const signedIn = (p) => !!p?.secrets?.kilo?.refresh_token || !!p?.secrets?.kilo?.access_token;

/** Opens Kilo's sign-in (popup, or a full redirect in the installed app) and stores the tokens on the Kilo provider. */
export async function signIn() {
  const tokens = await oauth.authorize(CFG, { kilo: true });
  return storeTokens(tokens);
}
export async function storeTokens(tokens) {
  const p = await getProvider('kilo');
  if (!p) throw new Error('Kilo provider missing');
  p.secrets = { ...(p.secrets || {}), kilo: tokens };
  p.enabled = true;
  return saveProvider(p);
}
export async function signOut() {
  const p = await getProvider('kilo');
  const t = p?.secrets?.kilo;
  if (t?.refresh_token) fetch('https://uts.kiloapps.io/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refresh_token, token_type_hint: 'refresh_token', client_id: CLIENT_ID }) }).catch(() => {});
  if (p) { const s = { ...(p.secrets || {}) }; delete s.kilo; p.secrets = s; await saveProvider(p); }
}

// Kilo rotates refresh tokens on every use and revokes the whole sign-in if an old one is reused,
// so refreshes are serialized and the new token is saved before it is used.
let refreshing = null;
export async function accessToken(p) {
  const t = p?.secrets?.kilo;
  if (!t) return null;
  if (t.access_token && (!t.expires_at || Date.now() < t.expires_at - 30e3)) return t.access_token;
  if (!t.refresh_token) return null;
  if (!refreshing) refreshing = (async () => {
    try {
      const fresh = await getProvider('kilo'); // another tab/request may already have rotated it
      const cur = fresh?.secrets?.kilo || t;
      if (cur.access_token && cur.expires_at && Date.now() < cur.expires_at - 30e3) return cur.access_token;
      try {
        const nt = await oauth.refresh(CFG, cur);
        const saved = await storeTokens(nt);
        Object.assign(p, { secrets: saved.secrets });
        return nt.access_token;
      } catch (e) {
        if (/invalid_grant|400/.test(String(e.message))) { await signOut(); throw Object.assign(new Error('Kilo sign-in expired. Sign in with Kilo again (Settings → Providers → Kilo Code). Free models still work.'), { status: 401 }); }
        throw e;
      }
    } finally { setTimeout(() => { refreshing = null; }, 0); }
  })();
  return refreshing;
}
