// One-tap sign-in catalog. Each entry is an official remote MCP server that supports OAuth with
// dynamic client registration, so signing in is all it takes: no client ID, no keys. After the
// sign-in, Dado lists the server's tools and gives them to the agent.
// Verified Dec 30, 2026: each server answered 401 + OAuth metadata and accepted Dado's redirect URI.
export const SIGN_IN_CATALOG = [
  { id: 'zapier', name: 'Zapier', icon: '⚡', url: 'https://mcp.zapier.com/api/mcp/mcp', blurb: '8,000+ apps: Gmail, Google Calendar, Slack, Sheets and more' },
  { id: 'notion', name: 'Notion', icon: '📝', url: 'https://mcp.notion.com/mcp', blurb: 'Search, read and write pages and databases' },
  { id: 'linear', name: 'Linear', icon: '📐', url: 'https://mcp.linear.app/mcp', blurb: 'Issues, projects and comments' },
  { id: 'atlassian', name: 'Jira & Confluence', icon: '🧭', url: 'https://mcp.atlassian.com/v1/sse', blurb: 'Atlassian issues and docs' },
  { id: 'supabase', name: 'Supabase', icon: '🟢', url: 'https://mcp.supabase.com/mcp', blurb: 'Projects, SQL, tables and edge functions' },
  { id: 'cloudflare', name: 'Cloudflare', icon: '☁️', url: 'https://bindings.mcp.cloudflare.com/mcp', blurb: 'Workers, KV, R2 and D1' },
  { id: 'neon', name: 'Neon', icon: '🐘', url: 'https://mcp.neon.tech/mcp', blurb: 'Serverless Postgres' },
  { id: 'sentry', name: 'Sentry', icon: '🛡️', url: 'https://mcp.sentry.dev/mcp', blurb: 'Errors and issues' },
  { id: 'huggingface', name: 'Hugging Face', icon: '🤗', url: 'https://huggingface.co/mcp', blurb: 'Models, datasets, Spaces' },
  { id: 'stripe', name: 'Stripe', icon: '💳', url: 'https://mcp.stripe.com', blurb: 'Customers, payments, invoices' },
  { id: 'paypal', name: 'PayPal', icon: '🅿️', url: 'https://mcp.paypal.com/mcp', blurb: 'Invoices, orders, payments' },
  { id: 'canva', name: 'Canva', icon: '🎨', url: 'https://mcp.canva.com/mcp', blurb: 'Designs and assets' },
  { id: 'webflow', name: 'Webflow', icon: '🌊', url: 'https://mcp.webflow.com/mcp', blurb: 'Sites, CMS and pages' },
  { id: 'wix', name: 'Wix', icon: '🧱', url: 'https://mcp.wix.com/mcp', blurb: 'Sites and business apps' },
  { id: 'monday', name: 'monday.com', icon: '📅', url: 'https://mcp.monday.com/mcp', blurb: 'Boards and items' },
  { id: 'granola', name: 'Granola', icon: '🥣', url: 'https://mcp.granola.ai/mcp', blurb: 'Meeting notes' },
  // Public servers: no account needed, tools load right away.
  { id: 'context7', name: 'Context7 docs', icon: '📚', url: 'https://mcp.context7.com/mcp', blurb: 'Up-to-date library docs (no sign-in)' },
  { id: 'deepwiki', name: 'DeepWiki', icon: '🔎', url: 'https://mcp.deepwiki.com/mcp', blurb: 'Ask about any GitHub repo (no sign-in)' },
];

// Named tools for OAuth sign-ins that have no MCP server Dado can use with their token.
// Each op is a REST call on the connector's API base, run with the signed-in account's token.
const T = (name, description, method, path, params = [], extra = {}) => {
  const properties = {}; const required = [];
  for (const p of params) {
    const [n, where, opt] = p.split(':');
    properties[n] = { type: 'string', description: `${where} parameter` };
    if (!opt) required.push(n);
  }
  if (extra.body) { properties.body = { type: 'object', description: extra.body }; required.push('body'); }
  return { name, description, inputSchema: { type: 'object', properties, required }, op: { method, path, params: params.map((p) => { const [n, w] = p.split(':'); return { name: n, in: w }; }) } };
};

export const TOOL_PACKS = {
  github: [
    T('me', 'The signed-in GitHub user', 'get', '/user'),
    T('list_my_repos', 'List repositories of the signed-in user', 'get', '/user/repos', ['per_page:query:o', 'sort:query:o']),
    T('get_file', 'Read a file or folder in a repo', 'get', '/repos/{owner}/{repo}/contents/{path}', ['owner:path', 'repo:path', 'path:path', 'ref:query:o']),
    T('list_issues', 'List issues in a repo', 'get', '/repos/{owner}/{repo}/issues', ['owner:path', 'repo:path', 'state:query:o']),
    T('create_issue', 'Open an issue (body: {title, body})', 'post', '/repos/{owner}/{repo}/issues', ['owner:path', 'repo:path'], { body: '{ "title": "...", "body": "..." }' }),
    T('search_code', 'Search code across GitHub', 'get', '/search/code', ['q:query']),
  ],
  google: [
    T('me', 'The signed-in Google account', 'get', '/oauth2/v3/userinfo'),
    T('drive_search', 'Search Google Drive files (q uses Drive query syntax, e.g. name contains \'notes\')', 'get', '/drive/v3/files', ['q:query:o', 'pageSize:query:o']),
    T('drive_get_file', 'Get a Drive file\'s metadata', 'get', '/drive/v3/files/{fileId}', ['fileId:path']),
    T('gmail_search', 'Search Gmail messages (needs a Gmail scope)', 'get', '/gmail/v1/users/me/messages', ['q:query:o', 'maxResults:query:o']),
    T('gmail_get', 'Read a Gmail message', 'get', '/gmail/v1/users/me/messages/{id}', ['id:path', 'format:query:o']),
    T('calendar_events', 'List upcoming events on the primary calendar (needs a Calendar scope)', 'get', '/calendar/v3/calendars/primary/events', ['timeMin:query:o', 'maxResults:query:o', 'singleEvents:query:o', 'orderBy:query:o']),
  ],
  slack: [
    T('list_channels', 'List Slack channels', 'get', '/conversations.list', ['limit:query:o']),
    T('channel_history', 'Read recent messages in a channel', 'get', '/conversations.history', ['channel:query', 'limit:query:o']),
    T('post_message', 'Send a message (body: {channel, text})', 'post', '/chat.postMessage', [], { body: '{ "channel": "C123", "text": "..." }' }),
    T('search_messages', 'Search messages', 'get', '/search.messages', ['query:query']),
  ],
  spotify: [
    T('me', 'The signed-in Spotify user', 'get', '/me'),
    T('now_playing', 'What is playing now', 'get', '/me/player/currently-playing'),
    T('search', 'Search tracks, artists, albums or playlists (type: track,artist,album,playlist)', 'get', '/search', ['q:query', 'type:query', 'limit:query:o']),
    T('my_playlists', 'List my playlists', 'get', '/me/playlists', ['limit:query:o']),
  ],
  microsoft: [
    T('me', 'The signed-in Microsoft account', 'get', '/me'),
    T('list_mail', 'Recent Outlook messages', 'get', '/me/messages', ['$top:query:o', '$search:query:o']),
    T('send_mail', 'Send an email (body: Graph sendMail payload)', 'post', '/me/sendMail', [], { body: '{ "message": { "subject": "...", "body": { "contentType": "Text", "content": "..." }, "toRecipients": [{ "emailAddress": { "address": "..." } }] } }' }),
    T('calendar_events', 'Upcoming calendar events', 'get', '/me/events', ['$top:query:o']),
    T('onedrive_root', 'List OneDrive root files', 'get', '/me/drive/root/children'),
  ],
  notion: [
    T('search', 'Search pages and databases (body: {query})', 'post', '/search', [], { body: '{ "query": "..." }' }),
    T('get_page', 'Read a page', 'get', '/pages/{page_id}', ['page_id:path']),
    T('get_blocks', 'Read a page\'s content blocks', 'get', '/blocks/{block_id}/children', ['block_id:path']),
  ],
  discord: [
    T('me', 'The signed-in Discord user', 'get', '/users/@me'),
    T('my_servers', 'Servers I am in', 'get', '/users/@me/guilds'),
  ],
  dropbox: [
    T('list_folder', 'List a folder (body: {path: "" for root})', 'post', '/files/list_folder', [], { body: '{ "path": "" }' }),
    T('search', 'Search files (body: {query})', 'post', '/files/search_v2', [], { body: '{ "query": "..." }' }),
  ],
  gitlab: [
    T('me', 'The signed-in GitLab user', 'get', '/user'),
    T('my_projects', 'My projects', 'get', '/projects', ['membership:query:o', 'per_page:query:o']),
    T('project_issues', 'Issues in a project (id is the numeric id or url-encoded path)', 'get', '/projects/{id}/issues', ['id:path', 'state:query:o']),
  ],
};
