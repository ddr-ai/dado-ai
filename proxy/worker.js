// Dado CORS proxy: a tiny Cloudflare Worker.
// Usage from the app: https://<your-worker>.workers.dev/?url=<encoded target URL>
// Deploy: see README ("CORS proxy"). Optional environment variables:
//   ALLOWED_ORIGINS  comma-separated origins allowed to use the proxy, e.g. "https://ddr-ai.github.io,http://localhost:8080"
//   ALLOWED_HOSTS    comma-separated target hostnames allowed (empty = any), e.g. "github.com,api.notion.com,slack.com"

const HOP = ['host', 'origin', 'referer', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip'];

function cors(origin, extra = {}) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'mcp-session-id, www-authenticate, content-type, x-ratelimit-remaining, retry-after',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
    ...extra,
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowedOrigins = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowedOrigins.length && !allowedOrigins.includes(origin)) {
      return new Response('Origin not allowed', { status: 403 });
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });

    const target = new URL(request.url).searchParams.get('url');
    if (!target) return new Response('Missing ?url=', { status: 400, headers: cors(origin) });
    let t;
    try { t = new URL(target); } catch { return new Response('Bad url', { status: 400, headers: cors(origin) }); }
    if (!/^https?:$/.test(t.protocol)) return new Response('Only http(s) targets', { status: 400, headers: cors(origin) });
    const allowedHosts = (env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowedHosts.length && !allowedHosts.some((h) => t.hostname === h || t.hostname.endsWith('.' + h))) {
      return new Response('Target host not allowed', { status: 403, headers: cors(origin) });
    }

    const headers = new Headers();
    for (const [k, v] of request.headers) if (!HOP.includes(k.toLowerCase())) headers.set(k, v);
    const init = { method: request.method, headers, redirect: 'follow' };
    if (!['GET', 'HEAD'].includes(request.method)) init.body = request.body;

    const upstream = await fetch(t.href, init);
    const out = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(cors(origin))) out.set(k, v);
    out.delete('content-security-policy');
    // Streams (SSE) pass straight through.
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
  },
};
