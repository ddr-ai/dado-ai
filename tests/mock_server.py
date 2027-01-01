"""Test-only mock endpoints for the smoke test (NOT used by the app):
an OpenAI-compatible streaming /v1/chat/completions + /v1/models, and a Streamable-HTTP MCP server at /mcp.
They exercise Dado's real provider adapter, router, tool loop, builder pipeline and MCP client end to end.
Run: python3 tests/mock_server.py 8765
"""
import json, sys, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PLAN = {
    "name": "Mock Counter", "target": "pwa", "summary": "A tiny counter PWA.", "stack": "static",
    "tasks": [
        {"id": "t1", "type": "frontend", "title": "Counter UI", "files": ["index.html", "styles.css"], "instructions": "Counter page with #count and #inc."},
        {"id": "t2", "type": "backend", "title": "Counter logic", "files": ["app.js"], "instructions": "Increment on click, persist to localStorage."},
        {"id": "t3", "type": "docs", "title": "README", "files": ["README.md"], "instructions": "Explain the app."},
    ],
}
FILES = {
    "Counter UI": "=== FILE: index.html ===\n<!doctype html><html><head><link rel=\"stylesheet\" href=\"./styles.css\"></head><body><h1 id=\"count\">0</h1><button id=\"inc\">+1</button><script src=\"./helpers.js\"></script><script type=\"module\" src=\"./app.js\"></script></body></html>\n=== END FILE ===\n=== FILE: styles.css ===\nbody{font-family:sans-serif}\n=== END FILE ===\n",
    "Counter logic": "=== FILE: app.js ===\nconst el=document.getElementById('count');let n=+localStorage.n||0;el.textContent=formatCount(n);document.getElementById('inc').onclick=()=>{el.textContent=localStorage.n=++n;};\n=== END FILE ===\n",
    "README": "=== FILE: README.md ===\n# Mock Counter\n\nA counter.\n```js\nconsole.log('fenced code inside a file is fine')\n```\n=== END FILE ===\n",
}

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS,DELETE")
        self.send_header("Access-Control-Expose-Headers", "mcp-session-id")
    def do_OPTIONS(self):
        self.send_response(204); self.cors(); self.send_header("Content-Length", "0"); self.end_headers()
    def json(self, obj, status=200, extra=None):
        b = json.dumps(obj).encode()
        self.send_response(status); self.cors()
        self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b)))
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(b)
    def base(self): return "http://127.0.0.1:%d" % self.server.server_port
    def do_GET(self):
        from urllib.parse import urlparse, parse_qs, urlencode
        if self.path.startswith("/.well-known/oauth-protected-resource"):
            return self.json({"resource": self.base() + "/mcp", "authorization_servers": [self.base()]})
        if self.path.startswith("/.well-known/oauth-authorization-server"):
            b = self.base()
            return self.json({"issuer": b, "authorization_endpoint": b + "/authorize", "token_endpoint": b + "/token", "registration_endpoint": b + "/register", "code_challenge_methods_supported": ["S256"]})
        if self.path.startswith("/authorize"):
            q = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
            ok = q.get("client_id") == "dado-client" and q.get("code_challenge_method") == "S256"
            loc = q["redirect_uri"] + "?" + urlencode({"code": "good-code", "state": q.get("state", "")} if ok else {"error": "invalid_request", "state": q.get("state", "")})
            self.send_response(302); self.send_header("Location", loc); self.send_header("Content-Length", "0"); self.end_headers(); return
        if self.path.startswith("/v1/models"):
            return self.json({"data": [{"id": "mock-1"}, {"id": "mock-2"}, {"id": "whisper-large-v3-turbo"}, {"id": "busy-model"}]})
        self.json({"error": "not found"}, 404)
    def stream(self, chunks):
        self.send_response(200); self.cors()
        self.send_header("Content-Type", "text/event-stream"); self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close"); self.end_headers()
        for c in chunks:
            self.wfile.write(("data: " + json.dumps(c) + "\n\n").encode()); self.wfile.flush(); time.sleep(0.02)
        self.wfile.write(b"data: [DONE]\n\n"); self.wfile.flush()
        self.close_connection = True
    def text_chunks(self, text, model):
        out, step = [], 24
        for i in range(0, len(text), step):
            out.append({"id": "x", "model": model, "choices": [{"index": 0, "delta": {"content": text[i:i+step]}}]})
        return out
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}"
        if self.path.startswith("/token"):
            from urllib.parse import parse_qs
            f = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
            if f.get("code") == "good-code" and f.get("code_verifier"):
                return self.json({"access_token": "mcp-secret", "token_type": "Bearer", "expires_in": 3600, "refresh_token": "r1"})
            return self.json({"error": "invalid_grant"}, 400)
        body = json.loads(raw)
        if self.path.startswith("/register"):
            return self.json({"client_id": "dado-client"}, 201)
        if self.path.startswith("/v1/chat/completions"):
            if self.headers.get("Authorization") != "Bearer test-key":
                return self.json({"error": {"message": "bad key"}}, 401)
            model = body.get("model")
            if model == "busy-model":
                return self.json({"error": {"message": "This model is currently experiencing high demand. (mock 503)"}}, 503)
            if model.startswith("whisper"):
                return self.json({"error": {"message": "The model `%s` does not support chat completions" % model}}, 400)
            if model == "rate-limited":
                return self.json({"error": {"message": "Rate limit exceeded (mock 429)"}}, 429)
            msgs = body.get("messages", [])
            system = msgs[0]["content"] if msgs and msgs[0]["role"] == "system" else ""
            last = msgs[-1]
            if "TRUNCATE_TEST" in str(last.get("content")):
                part1 = "=== FILE: big.js ===\nexport const alpha = 1;\n"
                chunks = self.text_chunks(part1, model)
                chunks.append({"id": "x", "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "length"}], "usage": {"prompt_tokens": 20, "completion_tokens": 12, "total_tokens": 32}})
                return self.stream(chunks)
            if "Continue outputting from the EXACT next character" in str(last.get("content")):
                part2 = "export const beta = 2;\n=== END FILE ===\n"
                chunks = self.text_chunks(part2, model)
                chunks.append({"id": "x", "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 35, "completion_tokens": 12, "total_tokens": 47}})
                return self.stream(chunks)
            if "lead architect" in system:
                return self.stream(self.text_chunks(json.dumps(PLAN), model))
            if "Dado's debugger" in system:
                fix = "=== FILE: helpers.js ===\nwindow.formatCount = (n) => String(n);\n=== END FILE ===\nFixed.\n=== LESSONS ===\n[{\"error_index\": 1, \"lesson\": \"Every script tag must point to a file the plan creates; define shared helpers before modules use them.\", \"fix\": \"added helpers.js\", \"tags\": [\"html\"]}]\n=== END LESSONS ===\n"
                return self.stream(self.text_chunks(fix, model))
            if "code reviewer" in system:
                return self.stream(self.text_chunks("LGTM", model))
            if "Requested feature / change" in str(last.get("content")):
                patch = "=== PATCH: app.js ===\n<<<<<<< SEARCH\ndocument.getElementById('inc').onclick=()=>{el.textContent=localStorage.n=++n;};\n=======\ndocument.getElementById('inc').onclick=()=>{n+=2;el.textContent=localStorage.n=n;};\n>>>>>>> REPLACE\n=== END PATCH ===\n"
                return self.stream(self.text_chunks(patch, model))
            if "YOUR TASK" in str(last.get("content")):
                for title, files in FILES.items():
                    if ("YOUR TASK" in last["content"]) and (title in last["content"].split("YOUR TASK")[1].split("\n")[0]):
                        return self.stream(self.text_chunks(files, model))
            if body.get("tools") and last["role"] == "user" and "use tool" in str(last.get("content")):
                names = [t["function"]["name"] for t in body["tools"]]
                name = next((n for n in names if "echo" in n), names[0])
                return self.stream([{"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": name, "arguments": ""}}]}}]},
                                    {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": "{\"text\":\"ping\"}"}}]}}]}])
            if last["role"] == "tool":
                return self.stream(self.text_chunks("Tool said: " + str(last["content"])[:80], model))
            content = last.get("content")
            has_img = isinstance(content, list) and any(p.get("type") == "image_url" for p in content)
            return self.stream(self.text_chunks(f"Hello from **mock** ({model}). Images: {has_img}.\n\n```python\nprint('hi')\n```", model))
        if self.path.startswith("/mcp"):
            if self.headers.get("Authorization") != "Bearer mcp-secret":
                self.send_response(401); self.cors(); self.send_header("WWW-Authenticate", 'Bearer resource_metadata="http://127.0.0.1:%d/.well-known/oauth-protected-resource"' % self.server.server_port); self.send_header("Content-Length", "0"); self.end_headers(); return
            m = body.get("method")
            if "id" not in body:
                self.send_response(202); self.cors(); self.send_header("Content-Length", "0"); self.end_headers(); return
            if m == "initialize":
                return self.json({"jsonrpc": "2.0", "id": body["id"], "result": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "mock-mcp", "version": "1"}}}, extra={"Mcp-Session-Id": str(uuid.uuid4())})
            if m == "tools/list":
                return self.json({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [{"name": "echo", "description": "Echo text back", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}})
            if m == "tools/call":
                # Answer as SSE to exercise the streamed-response path.
                msg = {"jsonrpc": "2.0", "id": body["id"], "result": {"content": [{"type": "text", "text": "echo: " + body["params"]["arguments"].get("text", "")}]}}
                b = ("event: message\ndata: " + json.dumps(msg) + "\n\n").encode()
                self.send_response(200); self.cors(); self.send_header("Content-Type", "text/event-stream"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b); return
            return self.json({"jsonrpc": "2.0", "id": body["id"], "error": {"code": -32601, "message": "no such method"}})
        self.json({"error": "not found"}, 404)

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
