"""Headless smoke test for Dado. Serves the app under a /dado-ai/ subpath (like GitHub Pages),
plus tests/mock_server.py as a stand-in OpenAI-compatible provider and MCP server.
Run from the project root:  python3 tests/smoke_test.py
"""
import json, os, sys, subprocess, time, zipfile, io, json, shutil, tempfile
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_PORT, MOCK_PORT = 8771, 8765
results, errors = [], []

def ok(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + (f" – {detail}" if detail else ""), flush=True)

def main():
    site = tempfile.mkdtemp()
    os.symlink(ROOT, os.path.join(site, "dado-ai"))
    srv = subprocess.Popen([sys.executable, "-m", "http.server", str(APP_PORT), "--bind", "127.0.0.1"], cwd=site, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    mock = subprocess.Popen([sys.executable, os.path.join(ROOT, "tests", "mock_server.py"), str(MOCK_PORT)])
    time.sleep(1.2)
    base = f"http://127.0.0.1:{APP_PORT}/dado-ai/"
    shots = os.path.join(ROOT, "tests", "screenshots"); os.makedirs(shots, exist_ok=True)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            ctx = browser.new_context(viewport={"width": 1280, "height": 860}, accept_downloads=True)
            ctx.add_init_script("try { if (!localStorage.getItem('dado.supabase')) localStorage.setItem('dado.supabase', 'off'); } catch {}")  # local-only for tests
            page = ctx.new_page()
            # Kilo Code gateway mock: the planner request gets the mock plan plus a design; anything else is "busy".
            kilo_calls = []
            def kilo_route(route):
                req = route.request
                if req.url.endswith("/models"):
                    return route.fulfill(status=200, headers={"access-control-allow-origin": "*", "content-type": "application/json"}, body='{"data":[{"id":"kilo-auto/free","name":"Auto Free"}]}')
                if req.method == "OPTIONS":
                    return route.fulfill(status=204, headers={"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, GET, OPTIONS"})
                body = json.loads(req.post_data or "{}")
                system = " ".join(m.get("content") if isinstance(m.get("content"), str) else "" for m in body.get("messages", []) if m.get("role") == "system")
                kilo_calls.append(body.get("model"))
                if "lead architect" in system and '"design"' in system:
                    import importlib.util
                    spec = importlib.util.spec_from_file_location("mock_server", os.path.join(ROOT, "tests", "mock_server.py")); ms = importlib.util.module_from_spec(spec); spec.loader.exec_module(ms)
                    plan = dict(ms.PLAN); plan["design"] = {"style": "Bold minimal", "colors": {"background": "#101014", "primary": "#7c5cff"}, "typography": "System UI", "layout": "Single screen", "screens": [{"name": "Counter", "purpose": "Count taps", "layout": "Big number centred", "components": ["count", "plus button"], "ids": ["count", "inc"]}], "components": [{"name": "Plus button", "description": "Round", "states": ["idle", "pressed"]}], "data": "localStorage", "interactions": "Tap to increment"}
                    return route.fulfill(status=200, headers={"access-control-allow-origin": "*", "content-type": "application/json"}, body=json.dumps({"choices": [{"message": {"role": "assistant", "content": json.dumps(plan)}}]}))
                return route.fulfill(status=503, headers={"access-control-allow-origin": "*", "content-type": "application/json"}, body='{"error":{"message":"busy"}}')
            ctx.route("https://ai-gateway.kilo.ai/**", kilo_route)
            page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
            page.on("pageerror", lambda e: None if "formatCount" in str(e) else errors.append(f"pageerror: {e}"))  # the mock build has a deliberate bug the builder must fix
            page.goto(base, wait_until="networkidle")
            if os.environ.get("HIDE_TOASTS"): page.add_style_tag(content=".toasts{display:none!important}")
            ok("app loads with title Dado", "Dado" in page.title(), page.title())
            ok("chat view renders", page.locator("text=what are we making").count() > 0)

            # Navigation
            for view, marker in [("builder", "h1:has-text('Builder')"), ("connectors", "h1:has-text('Connectors')"), ("skills", "h1:has-text('Skills')"), ("settings", "h1:has-text('Settings')"), ("chat", ".composer")]:
                page.click("#fab"); page.wait_for_selector("#nav.show", timeout=3000)
                page.click(f"#nav a[data-view={view}]")
                page.wait_for_selector(marker, timeout=5000)
                ok(f"navigate to {view}", page.locator(f"#nav a[data-view={view}].active").count() == 1)
            for t in ["Routing", "Security", "Supabase sync", "Network", "General", "Providers"]:
                page.goto(base + "#/settings"); page.click(f".tabs button:has-text('{t}')"); page.wait_for_timeout(250)
            ok("settings tabs render", page.locator("text=Fetch models").count() > 0)

            # Custom provider pointing at the mock + routing (via the app's own modules)
            page.evaluate("""async (mock) => {
                const P = await import('./js/providers.js'); const R = await import('./js/routing.js');
                await P.saveProvider({ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: mock, models: ['rate-limited', 'mock-1'], visionModels: 'mock', enabled: true, secrets: { apiKey: 'test-key' } });
                const routes = {}; for (const k of Object.keys(R.TASKS)) routes[k] = [['mock', 'rate-limited'], ['mock', 'mock-1']];
                await R.saveRoutes(routes);
            }""", f"http://127.0.0.1:{MOCK_PORT}/v1")
            page.goto(base + "#/settings/providers"); page.reload(wait_until="networkidle"); page.wait_for_selector("summary:has-text('Mock')")
            page.locator("details.card", has_text="Mock").locator("summary").click()
            page.locator("details.card", has_text="Mock").locator("button:has-text('Fetch models')").click()
            page.wait_for_selector("text=mock-2", timeout=5000)
            ok("fetch models from provider /models", True)
            ok("fetch models hides speech models", page.locator("details.card", has_text="Mock").locator("text=whisper-large-v3-turbo").count() == 0)
            r = page.evaluate("""async (mock) => {
                const P = await import('./js/providers.js'); const R = await import('./js/routing.js');
                await P.saveProvider({ id: 'mock2', name: 'Mock2', kind: 'openai', baseUrl: mock, models: ['whisper-large-v3-turbo', 'busy-model'], enabled: true, secrets: { apiKey: 'test-key' } });
                const res = await P.findWorkingModels(await P.getProvider('mock2'));
                await R.rebuildRoutesFromWorking();
                const routes = await R.getRoutes();
                const saved = (await P.listProviders(true)).find(p => p.id === 'mock2');
                const flat = Object.values(routes).flat().map(([p, m]) => m);
                await P.deleteProvider('mock2');
                const fresh = {}; for (const k of Object.keys(R.TASKS)) fresh[k] = [['mock', 'rate-limited'], ['mock', 'mock-1']];
                await R.saveRoutes(fresh);
                return { models: saved.models.sort(), failed: res.failed.map(f => f.id), badInRoutes: flat.filter(m => /whisper|busy/.test(m)).length };
            }""", f"http://127.0.0.1:{MOCK_PORT}/v1")
            ok("find working models keeps only answering chat models", r["models"] == ["mock-1", "mock-2"] and "busy-model" in r["failed"] and r["badInRoutes"] == 0, json.dumps(r))
            page.reload(wait_until="networkidle")

            # Skill: create via UI, persists in IndexedDB across reload
            page.goto(base + "#/skills"); page.click("button:has-text('New skill')")
            page.fill(".modal input[placeholder^='e.g.']", "test-skill")
            page.fill(".modal input[placeholder^='When']", "Testing smoke skill")
            page.fill(".modal textarea", "# Smoke\nAlways say hi.")
            page.click(".modal #saveSkill"); page.wait_for_timeout(400)
            page.reload(wait_until="networkidle")
            try: page.wait_for_selector(".skill-card[data-skill='test-skill']", timeout=5000)
            except Exception: pass
            ok("custom skill persists after reload", page.locator(".skill-card[data-skill='test-skill']").count() == 1)
            n = page.evaluate("async () => (await (await import('./js/db.js')).all('skills')).length")
            ok("skill stored in IndexedDB", n == 1, f"{n} skill(s)")

            # Connectors: dummy REST (save only) and a real MCP connection to the mock server
            page.goto(base + "#/connectors"); page.click("button:has-text('Add connector')")
            page.click(".modal button.card:has-text('REST API')")
            page.fill(".modal label.f:has-text('Name') input", "Dummy API")
            page.fill(".modal input[placeholder='https://api.example.com/v1']", "https://example.invalid/api")
            page.click(".modal button:has-text('Save only')"); page.wait_for_timeout(400)
            page.click("button:has-text('Add connector')"); page.click(".modal button.card:has-text('MCP server')")
            page.fill(".modal label.f:has-text('Name') input", "Mock MCP")
            page.fill(".modal input[placeholder='https://example.com/mcp']", f"http://127.0.0.1:{MOCK_PORT}/mcp")
            page.fill(".modal label.f:has-text('Bearer token') input", "mcp-secret")
            page.click(".modal button:has-text('Save & connect')")
            page.wait_for_selector(".card:has-text('Mock MCP') >> text=1 tools", timeout=8000)
            ok("MCP initialize + tools/list via Streamable HTTP", True)
            # Sign-in is the connection: an MCP server that needs OAuth (discovery -> registration -> PKCE popup -> tools)
            page.click("button:has-text('Add connector')")
            ok("sign-in catalog shown in Add connector", page.locator(".modal button.card:has-text('Notion')").count() == 1 and page.locator(".modal button.card:has-text('Zapier')").count() == 1)
            page.click(".modal button.card:has-text('MCP server')")
            page.fill(".modal label.f:has-text('Name') input", "OAuth MCP")
            page.fill(".modal input[placeholder='https://example.com/mcp']", f"http://127.0.0.1:{MOCK_PORT}/mcp")
            page.click(".modal button:has-text('Save & connect')")
            page.wait_for_selector(".card:has-text('OAuth MCP') >> text=1 tools", timeout=15000)
            ok("signing in (popup) loads the server's tools", page.locator(".card:has-text('OAuth MCP') .pill:has-text('signed in')").count() == 1)
            page.locator(".card:has-text('OAuth MCP') button:has-text('Sign out')").click()
            page.click(".modal button:has-text('Sign out')"); page.wait_for_timeout(500)
            ok("sign out removes tools", page.locator(".card:has-text('OAuth MCP') >> text=0 tools").count() == 1)
            # Installed-app mode: the sign-in redirects the app itself and finishes when Dado loads again
            page.evaluate("Object.defineProperty(navigator, 'standalone', { value: true, configurable: true })")
            page.locator(".card:has-text('OAuth MCP') button:has-text('Sign in')").click()
            page.wait_for_selector(".card:has-text('OAuth MCP') >> text=1 tools", timeout=15000)
            ok("redirect sign-in (installed app) returns and loads tools", "connectors" in page.url and page.evaluate("localStorage.getItem('dado-oauth-pending')") is None)
            # Built-in connectors: one tap, tools run inside Dado
            page.locator("details.card:has-text('Built into Dado') button[data-catalog='b-devtools']").first.click()
            page.wait_for_selector(".card:has-text('Developer tools') >> text=11 tools", timeout=8000)
            ok("built-in Developer tools added in one tap", True)
            r = page.evaluate("async () => { const b = await import('./js/builtins.js'); return [await b.runBuiltin('devtools','run_javascript',{code:'console.log(\\'hi\\'); return 6*7'}), await b.runBuiltin('devtools','hash_text',{text:'abc',op:'sha256'}), await b.runBuiltin('markets','loan_payment',{principal:10000,annual_rate:6,years:5})] }")
            ok("built-in tools run (JS sandbox, hashing, finance math)", "result: 42" in r[0] and "hi" in r[0] and r[1].startswith("ba7816bf") and '193.33' in r[2], r[0].replace("\n"," | "))
            r = page.evaluate("async () => { const b = await import('./js/builtins.js'); return [await b.runBuiltin('videograb','save_video_file',{url:'https://archive.org/download/sex_madness/sex_madness_512kb.mp4'}), (await b.extractVideoUrls('https://www.youtube.com/watch?v=x')).note] }")
            ok("video saver offers a Save button and refuses protected sites", "Save video" in r[0] and page.locator(".toast button:has-text('Save video')").count() >= 1 and "won't" in r[1])
            page.evaluate("document.querySelectorAll('.toast').forEach(t => t.remove())")
            page.reload(wait_until="networkidle")
            ok("connectors persist after reload", page.locator(".card:has-text('Dummy API')").count() == 1 and page.locator(".card:has-text('Mock MCP')").count() == 1)

            # Chat: streaming through the router (first candidate 429s -> fallback), markdown + code copy button
            page.goto(base + "#/chat"); page.fill(".composer textarea", "hello there")
            page.keyboard.press("Enter")
            page.wait_for_selector(".bubble:has-text('Hello from')", timeout=15000)
            page.wait_for_timeout(500)
            ok("chat streams a reply (with 429 fallback)", page.locator(".meta:has-text('mock-1')").count() > 0)
            ok("markdown code block with copy", page.locator(".codeblock .cb-copy").count() > 0)
            # Tool call through MCP
            page.fill(".composer textarea", "please use tool echo"); page.keyboard.press("Enter")
            page.wait_for_selector(".bubble:has-text('Tool said: echo: ping')", timeout=15000)
            ok("tool calling loop executes MCP tool", True)
            # Image attachment as vision input
            img = os.path.join(ROOT, "icons", "icon-192.png")
            page.set_input_files(".composer input[type=file]", img)
            page.fill(".composer textarea", "what is this image"); page.keyboard.press("Enter")
            page.wait_for_selector(".bubble:has-text('Images: True')", timeout=15000)
            ok("image sent as vision input", True)
            page.reload(wait_until="networkidle")
            ok("conversation saved and listed", page.locator(".conv").count() >= 1)

            # Builder: plan -> tasks -> review, then ZIP export
            page.goto(base + "#/builder"); page.fill("input[placeholder^='e.g. Gym']", "Mock Counter")
            page.fill("textarea", "A counter PWA"); page.click("button:has-text('Plan & build')")
            page.wait_for_selector(".pill.ok:has-text('done')", timeout=40000)
            files = page.locator(".tree .node[data-path]").count()
            ok("builder plans, routes tasks and writes files", files >= 8, f"{files} files")
            logtxt = page.locator(".log").inner_text()
            print("BUILD LOG:\n" + logtxt[-2500:])
            ok("builder finds errors, fixes them and confirms the fix", "Missing file" in logtxt and "fixed and confirmed" in logtxt and page.locator(".tree .node[data-path='helpers.js']").count() == 1)
            ok("Kilo Code plans and designs; builder builds from it (DESIGN.md)", "Kilo Code planned" in logtxt and "designed 1 screen" in logtxt and page.locator(".tree .node[data-path='DESIGN.md']").count() == 1, str(kilo_calls[:3]))
            ok("builder learns a lesson and stores it in its own database", "learned 1 lesson" in logtxt and page.evaluate("async () => (await (await import('./js/builder-memory.js')).list('lessons')).length") >= 1)
            # Inline Split Live Preview + surgical PATCH change + Undo checkpoint
            page.click(".seg button:has-text('Split')")
            page.wait_for_selector(".preview-pane iframe", timeout=5000)
            ok("inline Split preview renders live generated PWA", page.locator(".preview-pane iframe").count() == 1)
            page.fill(".iterate-bar input", "Increment by 2 on tap")
            page.keyboard.press("Enter")
            page.wait_for_selector(".log >> text=Updated: app.js", timeout=20000)
            page.wait_for_selector(".pill.ok:has-text('done')", timeout=20000)
            patched_js = page.evaluate("""async () => {
                const D = await import('./js/db.js');
                const rows = await D.all('project_files');
                return {
                    app: rows.find(r => r.path === 'app.js')?.content || '',
                    sw: rows.find(r => r.path === 'sw.js')?.content || ''
                };
            }""")
            ok("surgical PATCH updates app.js while keeping untouched code", "n+=2" in patched_js["app"] and "formatCount" in patched_js["app"])
            ok("generated PWA sw.js SHELL auto-syncs new modules", "./helpers.js" in patched_js["sw"], patched_js["sw"][:160])
            page.click("button:has-text('Undo')")
            page.wait_for_timeout(400)
            restored_js = page.evaluate("async () => { const D = await import('./js/db.js'); return (await D.all('project_files')).find(r => r.path === 'app.js')?.content || ''; }")
            ok("undo checkpoint restores pre-change code in one click", "++n" in restored_js and "n+=2" not in restored_js)
            # Deep static checks, Project Symbol Map, DAG waves, capability ranking, model leaderboard, and auto-continue
            adv = page.evaluate("""async () => {
                const C = await import('./js/builder-check.js');
                const PC = await import('./js/project-context.js');
                const P = await import('./js/providers.js');
                const R = await import('./js/routing.js');
                const M = await import('./js/builder-memory.js');
                const badFiles = {
                    'index.html': '<!doctype html><body><div id="real"></div><script type="module" src="./app.js"></script></body>',
                    'store.js': 'export function loadItems() { return []; }',
                    'app.js': 'import { wrongExport } from "./store.js";\\ndocument.getElementById("ghost").textContent = "x";\\n// ... rest of code\\n',
                    'broken.js': 'export function oops() { if (true) { return 1; }'
                };
                const errs = C.staticCheck(badFiles, '.').map(e => e.message).join(' | ');
                const pmap = PC.buildProjectMap({ 'index.html': '<div id="hero"></div>', 'store.js': 'export function saveItem(){ localStorage.setItem("items","[]"); }' });
                const ctx = PC.smartFilesContext({ 'index.html': '<div id="hero"></div>', 'DESIGN.md': '# dup' }, { webDir: '.', includeDesignMd: false });
                const waves = PC.scheduleTaskWaves([
                    { id: 't1', type: 'backend', files: ['store.js'], dependsOn: [] },
                    { id: 't2', type: 'frontend', files: ['ui.js'], dependsOn: ['t1'] },
                    { id: 't3', type: 'backend', files: ['stats.js'], dependsOn: ['t1'] },
                    { id: 't4', type: 'docs', files: ['README.md'], dependsOn: ['t2', 't3'] }
                ]).map(w => w.map(t => t.id));
                const fitStrong = P.modelFitness({}, 'openai/gpt-oss-120b', 'backend');
                const fitTiny = P.modelFitness({}, 'llama-3-8b-instant', 'backend');
                const cont = await R.routedChat({ task: 'backend', messages: [{ role: 'user', content: 'TRUNCATE_TEST' }], autoContinue: true });
                const parsedCont = PC.parseFileBlocks(cont.text);
                const mstats = await M.getModelStats();
                return {
                    hasImportErr: errs.includes('wrongExport') && errs.includes('loadItems'),
                    hasDomErr: errs.includes('#ghost'),
                    hasStubErr: errs.includes('Elided placeholder'),
                    hasBraceErr: errs.includes('Unclosed "{"'),
                    mapOk: pmap.includes('saveItem') && pmap.includes('#hero') && !ctx.includes('# dup'),
                    waves,
                    fitBetter: fitStrong > fitTiny,
                    continued: cont.continued === 1 && (parsedCont['big.js'] || '').includes('alpha = 1') && (parsedCont['big.js'] || '').includes('beta = 2'),
                    trackedModels: mstats.length >= 1
                };
            }""")
            ok("staticCheck catches ES module export mismatch, missing DOM ID, elided stub, and unclosed braces",
               adv["hasImportErr"] and adv["hasDomErr"] and adv["hasStubErr"] and adv["hasBraceErr"], json.dumps(adv))
            ok("project symbol map, smart context deduplication, and parallel DAG waves work",
               adv["mapOk"] and adv["waves"] == [["t1"], ["t2", "t3"], ["t4"]], str(adv["waves"]))
            ok("capability-based modelFitness, leaderboard tracking, and finish_reason=length autoContinue work",
               adv["fitBetter"] and adv["continued"] and adv["trackedModels"], json.dumps(adv))
            with page.expect_download() as dl:
                page.click("button:has-text('Export ZIP')")
            page.goto(base + "#/builder"); page.wait_for_selector("#builderMemory:has-text('1 lessons learned')", timeout=5000)
            ok("builder memory card shows lessons", True)
            # GitHub access card: prefilled token URL with all scopes, paste saves a full-permission GitHub connector
            page.route("https://api.github.com/user", lambda r: r.fulfill(status=200, headers={"x-oauth-scopes": "repo, workflow, delete_repo, admin:org", "access-control-allow-origin": "*", "access-control-expose-headers": "x-oauth-scopes", "content-type": "application/json"}, body='{"login":"ddr-ai"}'))
            gh = page.evaluate("""async () => { const G = await import('./js/github-access.js'); const T = await import('./js/tools.js');
                const u = new URL(G.newTokenUrl()); const info = await G.saveToken('ghp_testtoken123');
                return { scopes: u.searchParams.get('scopes'), host: u.host, path: u.pathname, login: info.login, tok: await T.findGithubToken(), allow: (await G.githubConnector()).allowWithoutAsking }; }""")
            ok("GitHub access: token page pre-ticks repo/workflow/delete_repo", gh["host"] == "github.com" and gh["path"] == "/settings/tokens/new" and all(x in gh["scopes"].split(",") for x in ["repo","workflow","delete_repo","admin:org"]), str(gh))
            ok("GitHub access: pasted token saved as full-permission connector the builder uses", gh["login"] == "ddr-ai" and gh["tok"] == "ghp_testtoken123" and gh["allow"] is True)
            page.goto(base + "#/chat"); page.goto(base + "#/builder"); page.wait_for_timeout(500); page.wait_for_selector("#githubAccess:has-text('Full access')", timeout=5000)
            ok("GitHub access card shows Full access", True)
            # Mobile targets: workflow always present (APK + unsigned IPA + release); push is ONE commit; watcher returns downloads
            commits = []
            def gh_api(route):
                u, m = route.request.url, route.request.method
                hdr = {"access-control-allow-origin": "*", "content-type": "application/json"}
                body = None
                if u.endswith("/user"): body = {"login": "ddr-ai"}
                elif u.endswith("/repos/ddr-ai/mob"): body = {"default_branch": "main"}
                elif "/git/ref/heads/main" in u: body = {"object": {"sha": "p1"}}
                elif u.endswith("/git/commits/p1"): body = {"tree": {"sha": "t0"}}
                elif u.endswith("/git/trees"): body = {"sha": "t1"}
                elif u.endswith("/git/commits") and m == "POST": commits.append(1); body = {"sha": "c1"}
                elif "/git/refs/heads/main" in u: body = {"ref": "refs/heads/main"}
                elif "/workflows/build-native.yml/runs" in u: body = {"workflow_runs": [{"id": 7, "run_number": 3, "status": "completed", "conclusion": "success", "html_url": "https://github.com/ddr-ai/mob/actions/runs/7", "created_at": "2099-01-01T00:00:00Z"}]}
                elif u.endswith("/actions/runs/7/jobs"): body = {"jobs": [{"name": "android", "status": "completed", "conclusion": "success"}, {"name": "ios", "status": "completed", "conclusion": "success"}]}
                elif u.endswith("/releases/tags/build-3"): body = {"html_url": "https://github.com/ddr-ai/mob/releases/tag/build-3", "assets": [{"name": "mob.apk", "browser_download_url": "https://github.com/ddr-ai/mob/releases/download/build-3/mob.apk", "size": 5}, {"name": "mob-unsigned.ipa", "browser_download_url": "https://github.com/ddr-ai/mob/releases/download/build-3/mob-unsigned.ipa", "size": 5}]}
                if body is None: return route.fulfill(status=404, headers=hdr, body='{"message":"Not Found"}')
                route.fulfill(status=200, headers=hdr, body=json.dumps(body))
            page.unroute("https://api.github.com/user")
            page.route("https://api.github.com/**", gh_api)
            mob = page.evaluate("""async () => { const T = await import('./js/templates.js'); const G = await import('./js/github.js');
                const fixed = T.ensureNativeBuild('mobile', 'Mob', { 'index.html': '<h1>hi</h1>', 'app.js': 'x()', 'package.json': '{"name":"mob","dependencies":{"lodash":"1"}}' });
                const wf = fixed['.github/workflows/build-native.yml'] || '';
                const p = await G.pushProject({ token: 't', repo: 'mob', files: { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' } });
                const w = await G.watchNativeBuild({ token: 't', owner: 'ddr-ai', name: 'mob', sha: p.sha, pollMs: 10 });
                return { apk: wf.includes('.apk') && wf.includes('assembleDebug'), ipa: wf.includes('-unsigned.ipa') && wf.includes('iphoneos'), rel: wf.includes('action-gh-release'), www: !!fixed['www/index.html'], keepDeps: JSON.parse(fixed['package.json']).dependencies.lodash === '1' && !!JSON.parse(fixed['package.json']).dependencies['@capacitor/ios'], sha: p.sha, assets: w.assets.map(a => a.name), concl: w.conclusion }; }""")
            ok("iOS/Android projects always get the APK + IPA workflow with a release", mob["apk"] and mob["ipa"] and mob["rel"] and mob["www"] and mob["keepDeps"], str(mob))
            ok("push sends the whole project as one commit", mob["sha"] == "c1" and len(commits) == 1, f"{len(commits)} commits")
            ok("build watcher returns the APK and IPA downloads", mob["concl"] == "success" and mob["assets"] == ["mob.apk", "mob-unsigned.ipa"], str(mob["assets"]))
            page.unroute("https://api.github.com/**")
            page.goto(base + "#/builder")
            data = open(dl.value.path(), "rb").read()
            z = zipfile.ZipFile(io.BytesIO(data))
            names = z.namelist()
            ok("ZIP export is a valid archive", "mock-counter/index.html" in names and "mock-counter/.github/workflows/pages.yml" in names, f"{len(names)} entries")
            ok("generated app.js content in ZIP", "localStorage" in z.read("mock-counter/app.js").decode())

            # Vault: passphrase encrypts secrets at rest; lock hides them; unlock restores them
            v = page.evaluate("""async () => {
                const V = await import('./js/vault.js'); const D = await import('./js/db.js'); const P = await import('./js/providers.js');
                await V.setup('correct horse battery', true); await D.resealAll(); P.invalidate();
                const raw = (await D.rawAll('provider_keys')).find(r => r.id === 'mock');
                const enc = !!raw.secrets_enc && !raw.secrets && !JSON.stringify(raw).includes('test-key');
                await V.lock(); const locked = (await D.get('provider_keys', 'mock')).locked === true;
                let wrong = false; try { await V.unlock('nope nope nope'); } catch { wrong = true; }
                await V.unlock('correct horse battery', true); const back = (await D.get('provider_keys', 'mock')).secrets.apiKey === 'test-key';
                return { enc, locked, wrong, back };
            }""")
            ok("vault: secrets AES-GCM encrypted at rest", v["enc"], str(v))
            ok("vault: lock / wrong passphrase / unlock", v["locked"] and v["wrong"] and v["back"])
            md = page.evaluate("""async () => { const M = await import('./js/markdown.js'); return M.mdToHtml('<img src=x onerror=alert(1)> **b**').html; }""")
            ok("markdown escapes raw HTML", "<img src=x" not in md and "<strong>b</strong>" in md, md)

            # Responsive layouts
            for w, hgt, name in [(390, 844, "phone"), (820, 1180, "tablet"), (1280, 860, "desktop")]:
                page.set_viewport_size({"width": w, "height": hgt})
                page.goto(base + "#/chat"); page.wait_for_timeout(400)
                page.screenshot(path=os.path.join(shots, f"chat-{name}.png"))
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(300)
            ok("phone: no bottom tab bar (menu hidden until tapped)", not page.locator("#nav").is_visible())
            fb = page.locator("#fab").bounding_box()
            page.mouse.move(fb["x"] + fb["width"] / 2, fb["y"] + fb["height"] / 2); page.mouse.down()
            page.mouse.move(120, 300, steps=8); page.mouse.move(60, 200, steps=8); page.mouse.up()
            fb2 = page.evaluate("(() => { const f = document.getElementById('fab'); return { x: f.offsetLeft, y: f.offsetTop, big: f.classList.contains('big') }; })()")
            ok("phone: menu button drags anywhere", abs(fb2["x"] - 31) < 6 and abs(fb2["y"] - 171) < 6 and not page.locator("#nav").is_visible(), str(fb2))
            ok("menu button grows while dragging", fb2["big"])
            page.wait_for_timeout(1400)
            ok("menu button shrinks to half when idle", page.locator("#fab").bounding_box()["width"] < 35)
            page.click("#fab"); page.wait_for_timeout(400)
            ok("menu button full size while menu open", page.locator("#fab").bounding_box()["width"] > 50)
            nb = page.locator("#nav").bounding_box()
            ok("phone: tap opens menu on screen", page.locator("#nav").is_visible() and nb["x"] >= 0 and nb["x"] + nb["width"] <= 390 and nb["y"] >= 0 and nb["y"] + nb["height"] <= 844, str(nb))
            page.screenshot(path=os.path.join(shots, "menu-phone.png"))
            page.reload(wait_until="networkidle"); page.wait_for_timeout(300)
            fb3 = page.evaluate("(() => { const f = document.getElementById('fab'); return { x: f.offsetLeft, y: f.offsetTop }; })()")
            ok("phone: menu position remembered", abs(fb3["x"] - fb2["x"]) < 3 and abs(fb3["y"] - fb2["y"]) < 3, str(fb3))
            vf = os.path.join(ROOT, "version.json"); orig = open(vf).read()
            page.goto(base + "#/chat"); page.wait_for_timeout(800)
            page.evaluate("window.__marker = 1")
            open(vf, "w").write('{"version":"smoke-test-bump"}')
            page.evaluate("window.dispatchEvent(new Event('focus'))"); page.wait_for_timeout(2500)
            reloaded = page.evaluate("typeof window.__marker === 'undefined'")
            open(vf, "w").write(orig)
            ok("live update: new version.json reloads the app", reloaded)
            page.wait_for_timeout(500)
            page.click("button[aria-label=Conversations]"); page.wait_for_timeout(300)
            opened = page.locator(".chat.show-list").count() == 1
            page.click("button[aria-label='Close conversations']"); page.wait_for_timeout(300)
            closed_x = page.locator(".chat.show-list").count() == 0
            page.click("button[aria-label=Conversations]"); page.wait_for_timeout(300)
            page.mouse.click(370, 500); page.wait_for_timeout(300)
            closed_back = page.locator(".chat.show-list").count() == 0
            ok("phone: conversation list opens and closes (X and tap outside)", opened and closed_x and closed_back, f"{opened} {closed_x} {closed_back}")
            page.goto(base + "#/builder"); page.wait_for_timeout(300); page.screenshot(path=os.path.join(shots, "builder-phone.png"))
            page.set_viewport_size({"width": 1280, "height": 860})
            page.wait_for_timeout(300)
            page.click("#fab"); page.wait_for_timeout(200)
            ok("desktop: same floating menu", page.locator("#nav").is_visible() and page.locator("#fab").is_visible())
            page.screenshot(path=os.path.join(shots, "menu-desktop.png"))
            page.click("#menuBack"); page.wait_for_timeout(150)
            for v in ["connectors", "skills", "settings"]:
                page.goto(base + f"#/{v}"); page.wait_for_timeout(300); page.screenshot(path=os.path.join(shots, f"{v}-desktop.png"))

            # PWA: manifest + service worker + offline shell
            ok("manifest linked", page.evaluate("fetch('./manifest.webmanifest').then(r=>r.json()).then(j=>j.name)") == "Dado")
            page.evaluate("navigator.serviceWorker.ready.then(()=>true)")
            ok("service worker active", page.evaluate("navigator.serviceWorker.ready.then(r => !!r.active)"))
            page.reload(wait_until="networkidle")  # let the SW control the page
            ctx.set_offline(True)
            page.reload(wait_until="domcontentloaded"); page.wait_for_timeout(800)
            ok("offline reload shows app shell", page.locator("#fab").count() == 1 and page.locator(".view").count() == 1)
            ctx.set_offline(False)
            browser.close()
    finally:
        srv.terminate(); mock.terminate(); shutil.rmtree(site, ignore_errors=True)

    benign = [e for e in errors if "429" in e or "401" in e or "503" in e or "Failed to load resource" in e]
    real = [e for e in errors if e not in benign]
    ok("no unexpected console errors", not real, "; ".join(real)[:800])
    if benign: print("expected network errors (429 fallback test etc.):", len(benign))
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    json.dump([{"check": n, "pass": c, "detail": d} for n, c, d in results], open(os.path.join(ROOT, "tests", "results.json"), "w"), indent=1)
    sys.exit(1 if failed else 0)

if __name__ == "__main__":
    main()
