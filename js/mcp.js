// Minimal remote MCP client: Streamable HTTP (2025-06-18) with fallback to the legacy HTTP+SSE transport.
import { pfetch, httpError, sse, corsHint } from './util.js';

const PROTOCOL = '2025-06-18';
const sessions = new Map(); // connectorId -> client

export class McpAuthError extends Error {
  constructor(msg, wwwAuth) { super(msg); this.code = 'auth'; this.wwwAuth = wwwAuth; }
}

export class McpClient {
  /** opts: { url, headers, useProxy, transport: 'auto'|'http'|'sse', getAuth: async () => headerObj } */
  constructor(opts) {
    this.o = opts; this.id = 0; this.sessionId = null; this.protocol = null; this.mode = null;
    this.pending = new Map(); this.sseEndpoint = null; this.sseAbort = null; this.serverInfo = null;
  }
  async headers(extra = {}) {
    const h = { ...(this.o.headers || {}), ...extra };
    Object.assign(h, (await this.o.getAuth?.()) || {});
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    if (this.protocol) h['MCP-Protocol-Version'] = this.protocol;
    return h;
  }
  async connect() {
    if (this.serverInfo) return this.serverInfo;
    const t = this.o.transport || 'auto';
    if (t === 'sse') await this.openSse();
    else {
      this.mode = 'http';
      try { await this.initialize(); return this.serverInfo; }
      catch (e) {
        if (t === 'http' || e.code === 'auth' || !(e.status === 404 || e.status === 405 || e.status === 400)) throw e;
        await this.openSse(); // legacy server
      }
    }
    await this.initialize();
    return this.serverInfo;
  }
  async initialize() {
    const r = await this.rpc('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'Dado', version: '0.1.0' } });
    this.protocol = r.protocolVersion || PROTOCOL;
    this.serverInfo = r;
    await this.notify('notifications/initialized');
  }
  async rpc(method, params) {
    const msg = { jsonrpc: '2.0', id: ++this.id, method, params };
    const res = this.mode === 'sse' ? await this.sendSse(msg) : await this.sendHttp(msg);
    if (res.error) { const e = new Error(`MCP ${method}: ${res.error.message || JSON.stringify(res.error)}`); e.rpc = res.error; throw e; }
    return res.result;
  }
  async notify(method, params) {
    const msg = { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
    if (this.mode === 'sse') return this.postSse(msg);
    const r = await pfetch(this.o.url, { method: 'POST', headers: await this.headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }), body: JSON.stringify(msg) }, this.o.useProxy);
    try { await r.body?.cancel(); } catch {}
  }
  async sendHttp(msg, retried = false) {
    let res;
    try {
      res = await pfetch(this.o.url, { method: 'POST', headers: await this.headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }), body: JSON.stringify(msg) }, this.o.useProxy);
    } catch (e) { e.message = `MCP request failed: ${e.message}${corsHint(e)}`; throw e; }
    if (res.status === 401 || res.status === 403) throw new McpAuthError(`MCP server requires authorization (HTTP ${res.status})`, res.headers.get('www-authenticate'));
    if (res.status === 404 && this.sessionId && !retried) { // session expired: start over
      this.sessionId = null; this.protocol = null; this.serverInfo = null;
      if (msg.method !== 'initialize') { await this.initialize(); return this.sendHttp(msg, true); }
    }
    if (!res.ok) throw await httpError(res, 'MCP');
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/event-stream')) {
      for await (const ev of sse(res)) {
        let j; try { j = JSON.parse(ev.data); } catch { continue; }
        for (const m of Array.isArray(j) ? j : [j]) if (m.id === msg.id && (m.result !== undefined || m.error)) return m;
      }
      throw new Error('MCP stream ended without a response');
    }
    const j = await res.json();
    const arr = Array.isArray(j) ? j : [j];
    return arr.find((m) => m.id === msg.id) || arr[0];
  }
  // ----- legacy HTTP+SSE transport -----
  async openSse() {
    this.mode = 'sse';
    this.sseAbort = new AbortController();
    const res = await pfetch(this.o.url, { headers: await this.headers({ Accept: 'text/event-stream' }), signal: this.sseAbort.signal }, this.o.useProxy);
    if (res.status === 401 || res.status === 403) throw new McpAuthError(`MCP server requires authorization (HTTP ${res.status})`, res.headers.get('www-authenticate'));
    if (!res.ok) throw await httpError(res, 'MCP SSE');
    let gotEndpoint;
    const endpointP = new Promise((r) => { gotEndpoint = r; });
    (async () => {
      try {
        for await (const ev of sse(res, this.sseAbort.signal)) {
          if (ev.event === 'endpoint') { this.sseEndpoint = new URL(ev.data, this.o.url).href; gotEndpoint(); continue; }
          let j; try { j = JSON.parse(ev.data); } catch { continue; }
          const p = this.pending.get(j.id);
          if (p) { this.pending.delete(j.id); p(j); }
        }
      } catch (e) { if (e.name !== 'AbortError') console.warn('MCP SSE closed', e); }
    })();
    await Promise.race([endpointP, new Promise((_, rej) => setTimeout(() => rej(new Error('MCP SSE: no endpoint event')), 15000))]);
  }
  async postSse(msg) {
    const r = await pfetch(this.sseEndpoint, { method: 'POST', headers: await this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(msg) }, this.o.useProxy);
    if (r.status === 401) throw new McpAuthError('MCP server requires authorization', r.headers.get('www-authenticate'));
    if (!r.ok) throw await httpError(r, 'MCP');
  }
  sendSse(msg) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(msg.id); reject(new Error('MCP request timed out')); }, 120000);
      this.pending.set(msg.id, (m) => { clearTimeout(timer); resolve(m); });
      this.postSse(msg).catch((e) => { clearTimeout(timer); this.pending.delete(msg.id); reject(e); });
    });
  }
  // ----- API -----
  async listTools() {
    await this.connect();
    const tools = [];
    let cursor;
    do {
      const r = await this.rpc('tools/list', cursor ? { cursor } : {});
      tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor && tools.length < 1000);
    return tools;
  }
  async callTool(name, args) {
    await this.connect();
    return this.rpc('tools/call', { name, arguments: args || {} });
  }
  close() { try { this.sseAbort?.abort(); } catch {} }
}

export function getClient(key, opts) {
  let c = sessions.get(key);
  if (!c) { c = new McpClient(opts); sessions.set(key, c); }
  else c.o = { ...c.o, ...opts };
  return c;
}
export function dropClient(key) { const c = sessions.get(key); if (c) c.close(); sessions.delete(key); }

/** Flattens an MCP tools/call result into text for the model. */
export function resultToText(r) {
  if (!r) return '';
  const parts = [];
  for (const c of r.content || []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'image') parts.push(`[image ${c.mimeType}, ${Math.round((c.data || '').length * 0.75)} bytes]`);
    else if (c.type === 'resource') parts.push(c.resource?.text || `[resource ${c.resource?.uri}]`);
    else if (c.type === 'resource_link') parts.push(`[resource ${c.uri}] ${c.name || ''}`);
    else parts.push(JSON.stringify(c));
  }
  if (!parts.length && r.structuredContent) parts.push(JSON.stringify(r.structuredContent));
  return (r.isError ? 'ERROR: ' : '') + parts.join('\n');
}
