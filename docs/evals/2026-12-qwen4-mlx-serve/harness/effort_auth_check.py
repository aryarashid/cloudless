"""Effort levels and key checks against mlx-serve started with --api-key-env K --api-key-strict.
Usage: python3 -I effort_auth_check.py BASE_URL KEY"""
import json, sys, urllib.request, urllib.error

base, key = sys.argv[1], sys.argv[2]


def post(path, body, auth=True, origin=None):
    h = {"Content-Type": "application/json"}
    if auth:
        h["Authorization"] = "Bearer " + key
    if origin:
        h["Origin"] = origin
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers=h)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, json.load(r), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, None, dict(e.headers)


def get(path, auth=False, origin=None):
    h = {"Authorization": "Bearer " + key} if auth else {}
    if origin:
        h["Origin"] = origin
    req = urllib.request.Request(base + path, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read(200), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, None, dict(e.headers)


msgs = [{"role": "user", "content": "Say OK."}]
print("== prompt_tokens per effort (max_tokens 1): a level the template ignores matches 'none'")
for label, extra in [("none", {}), ("off-flag", {"enable_thinking": False}), ("low", {"reasoning_effort": "low"}),
                     ("medium", {"reasoning_effort": "medium"}), ("high", {"reasoning_effort": "high"}),
                     ("xhigh", {"reasoning_effort": "xhigh"}), ("bogus", {"reasoning_effort": "zzz"})]:
    s, out, _ = post("/v1/chat/completions", {"messages": msgs, "max_tokens": 1, **extra})
    print(f"  {label:9} status={s} prompt_tokens={(out or {}).get('usage', {}).get('prompt_tokens')}")

print("== routes without the key (strict mode)")
for path in ["/health", "/v1/models", "/metrics.json", "/metrics", "/props", "/slots", "/v1/recall", "/"]:
    s, body, h = get(path, origin="https://evil.example")
    print(f"  GET {path:14} {s} ACAO={h.get('Access-Control-Allow-Origin')} body={(body or b'')[:80]!r}")
for path, body in [("/v1/chat/completions", {"messages": msgs, "max_tokens": 1}), ("/v1/completions", {"prompt": "hi", "max_tokens": 1}),
                   ("/tokenize", {"content": "hi"}), ("/v1/messages", {"model": "x", "max_tokens": 1, "messages": msgs}),
                   ("/v1/responses", {"input": "hi", "max_output_tokens": 1}), ("/v1/embeddings", {"input": "hi"})]:
    s, _, h = post(path, body, auth=False, origin="https://evil.example")
    print(f"  POST {path:22} {s} ACAO={h.get('Access-Control-Allow-Origin')}")
