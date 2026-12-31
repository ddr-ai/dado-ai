# Dado

Dado is an AI agent and app builder that runs entirely in your browser as an installable PWA. It's a static site with no build step and no backend of its own.

- **Chat**: streaming replies, markdown and code blocks with a Copy button, and file and image attachments. Images go to the model as vision input when the model supports it, and text files are inlined. You can pick **Auto (router)** or one specific provider and model. Conversations are saved.
- **Builder**: a planner model breaks a build request into tasks (plan, UI/frontend, backend, review/debug, docs, vision). Each task goes to the model set for that task type, and Dado falls back to the next one on 429, quota or any other error. The output is a project file tree with a viewer and editor. You can export it as a **ZIP** or **Push to GitHub**. Targets: PWA/website, Android/iOS (Capacitor), and desktop (Tauri or Electron). Each target comes with a GitHub Actions workflow.
- **Connectors**: remote **MCP** servers (Streamable HTTP or legacy SSE, with OAuth discovery, dynamic client registration and PKCE), **REST APIs** (API key, bearer or basic auth, plus OpenAPI → tools) and **OAuth 2.0 sign-in** (presets for GitHub, Google, Notion, Slack, Spotify, Microsoft, Discord, Dropbox and GitLab). You can add as many as you like. Each connector has an "Allow without asking" toggle, which is ON by default, and there's a global kill switch.
- **Skills**: create your own markdown skills, or install them from a URL (a raw SKILL.md, a GitHub folder or repo, or a JSON registry). Enabled skills are added to the system prompt when they're relevant. You can also pin a skill as "Always on" or call it with `/skill-name`.
- **Persistence**: data lives in IndexedDB on your device by default. Optional **Supabase** adds auth, per-user rows with RLS, and two-way sync. Secrets are encrypted in the browser (AES-GCM + PBKDF2) before they're stored.

> Hosted on GitHub Pages at `https://ddr-ai.github.io/dado-ai/`. Every path is relative, so the app works under any subpath.

---

## 1. Run locally

```bash
cd dado-ai            # this folder
python3 -m http.server 8080
# open http://localhost:8080/
```

Service workers and WebCrypto need `localhost` or HTTPS.

## 2. Free API keys

Paste the keys in **Settings → Providers**, then press **Test**. You can edit every model ID. If an ID is wrong, Dado shows the provider's error and the router moves on to the next model.

| Provider | Where | Default models | Default role |
|---|---|---|---|
| Google Gemini | https://aistudio.google.com/app/apikey | `gemini-3.8-flash`, `gemini-4-hydrogen` | planning, vision, long files |
| Cerebras | https://cloud.cerebras.ai/ | `qwen-3.8-27b`, `gpt-oss-120b` | code generation |
| Groq | https://console.groq.com/keys | `openai/gpt-oss-120b`, `qwen/qwen3.8-27b` | review / reasoning |
| OpenRouter | https://openrouter.ai/settings/keys | `auto:free` (picks the largest-context `:free` model) | fallback / long context |
| Mistral (optional) | https://console.mistral.ai/api-keys | `mistral-small-latest`, `codestral-latest` | off by default |
| Custom | any OpenAI-compatible base URL | anything | add more free tiers |

**Fetch models** pulls each provider's live model list: Gemini `/models`, and `/v1/models` for the others. OpenRouter's list is filtered to free models. Gemini uses its native API (`streamGenerateContent`, `functionDeclarations`, `inlineData` images). The rest use OpenAI-style `/chat/completions` with function calling.

To change which model handles which task, use **Settings → Routing**. Each task type has its own ordered list, and the `fallback` list is tried after every other list.

## 3. Supabase (optional, for sync across devices)

1. Create a free project at https://supabase.com.
2. Open **SQL Editor → New query**, paste `supabase/schema.sql` (or use **Settings → Supabase sync → Copy SQL**), and run it. This creates `connectors, provider_keys, skills, conversations, messages, projects, project_files, routing, user_meta`. Every table gets `user_id` and RLS policies `auth.uid() = user_id`.
3. Go to **Project Settings → API** and copy the **Project URL** and the **anon / publishable key** into **Settings → Supabase sync**. These are kept in localStorage only.
4. Under **Authentication → URL Configuration**, set the Site URL / redirect URL to your app URL (for example `https://ddr-ai.github.io/dado-ai/`) so magic links and confirmations come back to Dado.
5. Sign in (email + password, or a magic link), then press **Sync to Supabase**. After that, changes are written through as you work. Sync merges both ways and the newest change wins.

**Secrets**: set a passphrase in **Settings → Security**. API keys and OAuth tokens are then encrypted with AES-GCM-256, using a key derived with PBKDF2-SHA256 (310k iterations), and only ciphertext (`secrets_enc`) is stored or synced. Without a passphrase, keys stay in plain text in local IndexedDB and are **never** synced. The vault salt is synced in `user_meta`, so the same passphrase unlocks your secrets on every device. If you forget the passphrase, you'll need to re-enter your keys.

## 4. GitHub Pages hosting (repo `ddr-ai/dado-ai`)

1. Push this folder's contents to the root of `ddr-ai/dado-ai`.
2. Go to **Settings → Pages → Build and deployment**, choose *Deploy from a branch*, then `main` / `/ (root)`.
3. Open `https://ddr-ai.github.io/dado-ai/`. Install it from the browser menu ("Install app" or "Add to Home Screen").

The OAuth redirect URI comes from the page location, so on Pages it's `https://ddr-ai.github.io/dado-ai/oauth-callback.html`. Register that exact URI with each OAuth app. The Add-connector dialog shows it with a Copy button.

## 5. Connectors

- **MCP**: enter the server URL, plus a bearer token or headers if needed. If the server answers 401, Dado reads `/.well-known/oauth-protected-resource`, then the authorization server's metadata (`oauth-authorization-server` / `openid-configuration`). It registers a client dynamically if the server offers that, and signs you in with PKCE in a popup. Transports: Streamable HTTP (2025-06-18), which falls back automatically to legacy HTTP+SSE.
- **REST API**: enter a base URL and an auth type (API-key header, API-key query, bearer, basic). An optional **OpenAPI JSON** URL turns each operation into a tool (up to 80). There's always a generic `request` tool as well. For GitHub, use the *GitHub token preset* with a personal access token. **Push to GitHub** picks this token up automatically.
- **OAuth sign-in**: choose a preset and paste **your own client ID** (plus a secret if the provider requires one). Choose *Use an account I already have*, or *Create a new account* (this opens the provider's sign-up page, then continues to sign in). Tokens refresh automatically when a refresh token is provided.

Tools from every enabled connector go to the model. "Allow without asking" is ON by default. Turn it off for a connector if you want a confirmation dialog before each of its calls. The **global kill switch** turns all tools off at once.

### Vaaya (free)
Vaaya gives a free OpenAI-compatible API: base `https://vaaya.ai/api/llm/v1`, models `vaaya/free`, `openai/gpt-oss-120b:free`, `deepseek/deepseek-v4.1-flash:free`, `google/gemma-4-26b-a4b-it:free`, `openai/gpt-oss-20b:free`. Limits: 200,000 tokens/day and 30 requests/min; Dado tracks both on the device and skips Vaaya when either is reached. Get a key at https://vaaya.ai/free-llm-api/key (GitHub sign-in, account 90+ days old). Its chat endpoint sends no CORS headers, so Vaaya ships with **Use CORS proxy** on: deploy `proxy/worker.js` (section 6) and put its URL in Settings → Network. Dado's own proxy is deployed at `https://dado-proxy.ddr-ai.workers.dev` (Cloudflare Worker `dado-proxy`, ALLOWED_ORIGINS = ddr-ai.github.io + localhost:8080) and is the default.

## 6. CORS proxy (Cloudflare Worker)

Browsers block calls to APIs that don't send CORS headers. Examples: GitHub's OAuth token endpoint, Notion, Slack, and some MCP servers. Deploy the tiny proxy in `proxy/worker.js`:

```bash
npm i -g wrangler
wrangler login
mkdir dado-proxy && cd dado-proxy && cp ../proxy/worker.js .
printf 'name = "dado-proxy"\nmain = "worker.js"\ncompatibility_date = "2025-01-01"\n[vars]\nALLOWED_ORIGINS = "https://ddr-ai.github.io,http://localhost:8080"\n' > wrangler.toml
wrangler deploy
```

Or paste `worker.js` straight into the Cloudflare dashboard (Workers → Create → Edit code). Then put the worker URL in **Settings → Network**, and tick **Use CORS proxy** on each provider or connector that needs it (or proxy everything). Requests go out as `PROXY/?url=<encoded target>`. The proxy sees your keys in transit, so only use one you deployed yourself, and keep `ALLOWED_ORIGINS` set. `ALLOWED_HOSTS` optionally restricts which hosts the proxy can reach.

## 7. Builder → native apps

The builder writes a complete project: a starter template, the model-generated code, `BUILDING.md`, and a CI workflow.

| Target | Template | CI workflow |
|---|---|---|
| PWA / website | static HTML/CSS/JS + manifest + SW | `.github/workflows/pages.yml` deploys to Pages |
| Android | Capacitor 7 (`www/`) | builds a debug APK artifact |
| iOS | Capacitor 7 (`www/`) | unsigned simulator build on macOS |
| Android + iOS | Capacitor 7 | both |
| Desktop: Tauri | Tauri 2 (`dist/` + `src-tauri/`) | Windows/macOS/Linux bundles |
| Desktop: Electron | Electron + electron-builder (`app/`) | .exe / .dmg / .AppImage |

**Native binaries are built by GitHub Actions, not in the browser.** Push the project, then download the artifacts from the repo's **Actions** tab. Store-signed releases need your own signing keys. Pushing `.github/workflows/*` needs a token with the `workflow` scope.

## Project layout

```
index.html  oauth-callback.html  manifest.webmanifest  sw.js
css/app.css
icons/ (192, 512, maskable 512, apple-touch)
js/app.js        shell, router, vault unlock
js/util.js       DOM, toasts, modals, settings, SSE parser, proxy-aware fetch
js/db.js         IndexedDB store, secret sealing, Supabase write-through hook
js/vault.js      AES-GCM + PBKDF2 passphrase vault
js/supabase.js   supabase-js v2 (CDN), auth, two-way sync
js/schema.js     schema SQL for the Copy button (mirrors supabase/schema.sql)
js/providers.js  Gemini native + OpenAI-compatible streaming, tool calls, model lists
js/routing.js    task routing table + automatic fallback
js/tools.js      connectors → agent tools (MCP, REST/OpenAPI, OAuth), execution
js/mcp.js        MCP JSON-RPC client (Streamable HTTP + SSE)
js/oauth.js      PKCE popup flow, refresh, MCP auth discovery, presets
js/skills.js     skills CRUD, URL install, relevance selection
js/templates.js  builder starter templates + CI workflows
js/github.js     push via the GitHub contents API
js/zip.js        JSZip (CDN) with a built-in fallback writer
js/markdown.js   safe markdown renderer
js/views/*.js    Chat, Builder, Connectors, Skills, Settings
supabase/schema.sql
proxy/worker.js
tests/           smoke test (Playwright) + mock provider/MCP server used only by the test
```

## Testing

```bash
pip install playwright && python -m playwright install chromium
python3 tests/smoke_test.py
```

The test serves the app under `/dado-ai/` and starts `tests/mock_server.py`, which stands in for an OpenAI-compatible provider and an MCP server. These test doubles exist only in `tests/`. The app has no mocked responses. The test checks navigation, provider model listing, skill and connector persistence, real MCP initialize/tools/list/tools/call, streaming chat with 429 fallback, vision attachments, the tool-call loop, the full builder pipeline, ZIP export, responsive layout, the service worker and offline reload.

## Known limitations (prototype)

- Calls go directly from the browser, so APIs without CORS need the proxy. GitHub OAuth also needs a client secret, which a browser can't keep truly secret. For GitHub, a PAT through a REST connector is simpler.
- OpenAPI import accepts JSON only, not YAML.
- MCP: tools only (no resources, prompts or sampling), and no server→client requests.
- Builder output is only as good as the models. The review pass catches some problems, not all. Large projects are trimmed to roughly 60 to 90k characters of context per call.
- Supabase sync resolves conflicts per record (last write wins). Image attachments are stored inline in messages, which makes rows large.
- Default model IDs follow your list. If a provider renames a model, edit it in Settings or use **Fetch models**.

## Sign in to connect

Connectors → **Sign in to connect** lists official app servers (Zapier, Notion, Linear, Jira & Confluence, Supabase, Cloudflare, Neon, Sentry, Hugging Face, Stripe, PayPal, Canva, Webflow, Wix, monday.com, Granola, plus Context7 and DeepWiki with no account). Tap one and sign in: Dado registers itself with the app automatically (no client ID or key), stores the sign-in, and loads that account's tools for the agent. Signing out removes the tools; Sign in brings them back. In the installed app the sign-in opens in the same window and returns to Dado to finish. OAuth-app sign-ins (GitHub, Google, Slack, Spotify, Microsoft, Notion, Discord, Dropbox, GitLab) also load named tools after sign-in; GitHub uses GitHub's own MCP server with your token.

### More connectors (Dec 30, 2026)
- **Built into Dado** (no account): Developer tools (npm, PyPI, crates, GitHub, Stack Overflow, MDN, sandboxed JavaScript, HTTP, hashing), Web browser (search, open page, links, find in page, media, Wayback), Markets & money (stocks, crypto, currency, Treasury rates, loan and growth math), Free movies & TV (Internet Archive classics and public-domain films with direct files, where to watch newer titles free on Tubi, Pluto TV, Plex, Roku, Kanopy, Hoopla), Video link & file saver (direct MP4/WebM/MOV/HLS URLs from a page, full-file save to the device; DRM and sites whose terms forbid downloads are refused).
- **Sign in**: 50+ official app servers grouped as Developer, Browser & web, Finance, Movies & video, Productivity. **API key** entries (Firecrawl, Alpha Vantage) ask for the key once.

### Builder: self-fixing, with its own memory (Dec 30, 2026)
- After every build, change, or tap on **🩺 Check & fix**, the builder checks references, JSON and syntax, then runs the app in a hidden preview (served from IndexedDB by the service worker at `__preview/<project>/…`) and catches runtime errors, failed loads and blank pages.
- Errors go to the review model with the relevant past lessons. It rewrites the files, re-checks (up to 3 rounds), and writes a general lesson for each error. A lesson's track record (worked / missed) decides how often it's reused.
- Every future plan, task, review and fix gets the most relevant lessons in its prompt. You can add your own rules with **✍️ Teach a rule**.
- **Builder memory** has its own local database (`dado-builder`) and its own Supabase project, **dado-builder** (`gnxtrdsyrmbpdbebtkzz`, schema in `supabase/builder-schema.sql`). It isn't mixed with Dado's chat data. Signing in to Dado's Supabase also signs in to the builder database with the same email and password, or tap **Connect database** on the Builder page.
- **👁 Preview** opens the generated app in a new tab.
