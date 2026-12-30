import { BUILTINS } from './builtins.js';
// One-tap sign-in catalog. Each entry is an official remote MCP server that supports OAuth with
// dynamic client registration, so signing in is all it takes: no client ID, no keys. After the
// sign-in, Dado lists the server's tools and gives them to the agent.
// Verified Dec 30, 2026: each server answered 401 + OAuth metadata and accepted Dado's redirect URI.
// kind: 'oauth' (sign in), 'public' (no account), 'key' (paste an API key; {key} in keyUrl), 'builtin' (runs inside Dado).
export const GROUPS = ['Built into Dado', 'Popular apps', 'Developer', 'Browser & web', 'Finance', 'Movies & video', 'Productivity'];
const O = (group, id, name, icon, url, blurb) => ({ kind: 'oauth', group, id, name, icon, url, blurb });
const P = (group, id, name, icon, url, blurb) => ({ kind: 'public', group, id, name, icon, url, blurb });
const K = (group, id, name, icon, keyUrl, blurb, keyLink) => ({ kind: 'key', group, id, name, icon, keyUrl, blurb, keyLink });
export const SIGN_IN_CATALOG = [
  { kind: 'builtin', group: 'Built into Dado', id: 'b-devtools', builtin: 'devtools' },
  { kind: 'builtin', group: 'Built into Dado', id: 'b-browser', builtin: 'browser' },
  { kind: 'builtin', group: 'Built into Dado', id: 'b-markets', builtin: 'markets' },
  { kind: 'builtin', group: 'Built into Dado', id: 'b-freemovies', builtin: 'freemovies' },
  { kind: 'builtin', group: 'Built into Dado', id: 'b-videograb', builtin: 'videograb' },

  O('Popular apps', 'zapier', 'Zapier', '⚡', 'https://mcp.zapier.com/api/mcp/mcp', '8,000+ apps: Gmail, Google Calendar, Slack, Sheets and more'),
  O('Popular apps', 'notion', 'Notion', '📝', 'https://mcp.notion.com/mcp', 'Search, read and write pages and databases'),
  O('Popular apps', 'atlassian', 'Jira & Confluence', '🧭', 'https://mcp.atlassian.com/v1/sse', 'Atlassian issues and docs'),
  O('Popular apps', 'canva', 'Canva', '🎨', 'https://mcp.canva.com/mcp', 'Designs and assets'),
  O('Popular apps', 'airtable', 'Airtable', '🗂️', 'https://mcp.airtable.com/mcp', 'Bases, tables and records'),

  O('Developer', 'linear', 'Linear', '📐', 'https://mcp.linear.app/mcp', 'Issues, projects and comments'),
  O('Developer', 'gitlab', 'GitLab', '🦊', 'https://gitlab.com/api/v4/mcp', 'Projects, issues, merge requests, pipelines'),
  O('Developer', 'supabase', 'Supabase', '🟢', 'https://mcp.supabase.com/mcp', 'Projects, SQL, tables and edge functions'),
  O('Developer', 'cloudflare', 'Cloudflare Workers', '☁️', 'https://bindings.mcp.cloudflare.com/mcp', 'Workers, KV, R2 and D1'),
  O('Developer', 'cf-builds', 'Cloudflare Builds', '🏗️', 'https://builds.mcp.cloudflare.com/mcp', 'Workers build logs and status'),
  O('Developer', 'cf-observability', 'Cloudflare Logs', '🔭', 'https://observability.mcp.cloudflare.com/mcp', 'Worker logs and analytics'),
  O('Developer', 'netlify', 'Netlify', '🚀', 'https://netlify-mcp.netlify.app/mcp', 'Sites, deploys, env vars'),
  O('Developer', 'railway', 'Railway', '🚂', 'https://mcp.railway.com/mcp', 'Services, deploys, logs'),
  O('Developer', 'neon', 'Neon', '🐘', 'https://mcp.neon.tech/mcp', 'Serverless Postgres'),
  O('Developer', 'prisma', 'Prisma Postgres', '🔺', 'https://mcp.prisma.io/mcp', 'Databases, migrations, backups'),
  O('Developer', 'postman', 'Postman', '📮', 'https://mcp.postman.com/mcp', 'Collections, requests, APIs'),
  O('Developer', 'sentry', 'Sentry', '🛡️', 'https://mcp.sentry.dev/mcp', 'Errors and issues'),
  O('Developer', 'posthog', 'PostHog', '🦔', 'https://mcp.posthog.com/mcp', 'Product analytics, flags, experiments'),
  O('Developer', 'semgrep', 'Semgrep', '🔍', 'https://mcp.semgrep.ai/mcp', 'Code security scanning'),
  O('Developer', 'socket', 'Socket', '🧦', 'https://mcp.socket.dev/', 'Dependency security scores'),
  O('Developer', 'buildkite', 'Buildkite', '🧱', 'https://mcp.buildkite.com/mcp', 'CI pipelines and builds'),
  O('Developer', 'launchdarkly', 'LaunchDarkly', '🚩', 'https://mcp.launchdarkly.com/mcp', 'Feature flags'),
  O('Developer', 'grafana', 'Grafana', '📊', 'https://mcp.grafana.com/mcp', 'Dashboards, metrics, alerts'),
  O('Developer', 'honeycomb', 'Honeycomb', '🍯', 'https://mcp.honeycomb.io/mcp', 'Traces and observability'),
  O('Developer', 'axiom', 'Axiom', '📈', 'https://mcp.axiom.co/mcp', 'Logs and queries'),
  O('Developer', 'jam', 'Jam', '🐞', 'https://mcp.jam.dev/mcp', 'Bug reports with console and network logs'),
  O('Developer', 'huggingface', 'Hugging Face', '🤗', 'https://huggingface.co/mcp', 'Models, datasets, Spaces'),
  P('Developer', 'context7', 'Context7 docs', '📚', 'https://mcp.context7.com/mcp', 'Up-to-date library docs (no sign-in)'),
  P('Developer', 'deepwiki', 'DeepWiki', '🔎', 'https://mcp.deepwiki.com/mcp', 'Ask about any GitHub repo (no sign-in)'),
  P('Developer', 'clerk', 'Clerk', '🔐', 'https://mcp.clerk.com/mcp', 'Auth SDK snippets and apps'),
  P('Developer', 'convex', 'Convex', '🧪', 'https://mcp.convex.dev/mcp', 'Convex guides and setup (no sign-in)'),
  O('Developer', 'globalping', 'Globalping', '📡', 'https://mcp.globalping.dev/mcp', 'Ping, traceroute, DNS from worldwide probes'),

  O('Browser & web', 'cf-browser', 'Cloudflare Browser', '🖥️', 'https://browser.mcp.cloudflare.com/mcp', 'Real headless browser: render pages, screenshots, markdown'),
  O('Browser & web', 'hyperbrowser', 'Hyperbrowser', '🕸️', 'https://mcp.hyperbrowser.ai/mcp', 'Cloud browser agents, scraping, crawling'),
  O('Browser & web', 'apify', 'Apify', '🐝', 'https://mcp.apify.com', 'Thousands of scrapers and browser actors'),
  O('Browser & web', 'brightdata', 'Bright Data', '💡', 'https://mcp.brightdata.com/mcp', 'Unblocked scraping and search'),
  O('Browser & web', 'tavily', 'Tavily', '🧭', 'https://mcp.tavily.com/mcp', 'AI web search and extract'),
  P('Browser & web', 'exa', 'Exa search', '🔦', 'https://mcp.exa.ai/mcp', 'Web search and page fetch (no sign-in)'),
  K('Browser & web', 'firecrawl', 'Firecrawl', '🔥', 'https://mcp.firecrawl.dev/{key}/v2/mcp', 'Scrape, crawl and search any site', 'https://www.firecrawl.dev/app/api-keys'),
  O('Browser & web', 'cf-radar', 'Cloudflare Radar', '🛰️', 'https://radar.mcp.cloudflare.com/mcp', 'Internet traffic, outages, URL scans'),

  P('Finance', 'coingecko', 'CoinGecko', '🪙', 'https://mcp.api.coingecko.com/mcp', 'Crypto prices, markets, history (no sign-in)'),
  K('Finance', 'alphavantage', 'Alpha Vantage', '💹', 'https://mcp.alphavantage.co/mcp?apikey={key}', 'Stocks, forex, crypto, fundamentals, indicators', 'https://www.alphavantage.co/support/#api-key'),
  O('Finance', 'financialdatasets', 'Financial Datasets', '🧾', 'https://mcp.financialdatasets.ai/mcp', 'Statements, prices, filings, news'),
  O('Finance', 'stripe', 'Stripe', '💳', 'https://mcp.stripe.com', 'Customers, payments, invoices'),
  O('Finance', 'paypal', 'PayPal', '🅿️', 'https://mcp.paypal.com/mcp', 'Invoices, orders, payments'),
  O('Finance', 'plaid', 'Plaid', '🏦', 'https://api.dashboard.plaid.com/mcp/sse', 'Plaid developer dashboard and Link diagnostics'),
  O('Finance', 'mercury', 'Mercury', '☿️', 'https://mcp.mercury.com/mcp', 'Business bank accounts and transactions'),
  O('Finance', 'ramp', 'Ramp', '📉', 'https://mcp.ramp.com/mcp', 'Spend, cards, bills'),

  O('Movies & video', 'vimeo', 'Vimeo', '🎥', 'https://mcp.vimeo.com/mcp', 'Your Vimeo videos, folders and showcases'),

  O('Productivity', 'monday', 'monday.com', '📅', 'https://mcp.monday.com/mcp', 'Boards and items'),
  O('Productivity', 'clickup', 'ClickUp', '✅', 'https://mcp.clickup.com/mcp', 'Tasks, docs, spaces'),
  O('Productivity', 'todoist', 'Todoist', '☑️', 'https://ai.todoist.net/mcp', 'Tasks and projects'),
  O('Productivity', 'cal', 'Cal.com', '🗓️', 'https://mcp.cal.com/mcp', 'Bookings and availability'),
  O('Productivity', 'granola', 'Granola', '🥣', 'https://mcp.granola.ai/mcp', 'Meeting notes'),
  O('Productivity', 'webflow', 'Webflow', '🌊', 'https://mcp.webflow.com/mcp', 'Sites, CMS and pages'),
  O('Productivity', 'wix', 'Wix', '🧱', 'https://mcp.wix.com/mcp', 'Sites and business apps'),
  O('Productivity', 'attio', 'Attio', '👥', 'https://mcp.attio.com/mcp', 'CRM records and lists'),
  O('Productivity', 'close', 'Close', '📞', 'https://mcp.close.com/mcp', 'Sales CRM'),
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

// Fill built-in entries from their definitions.
for (const x of SIGN_IN_CATALOG) if (x.kind === 'builtin') Object.assign(x, { name: BUILTINS[x.builtin].name, icon: BUILTINS[x.builtin].icon, blurb: BUILTINS[x.builtin].blurb });
