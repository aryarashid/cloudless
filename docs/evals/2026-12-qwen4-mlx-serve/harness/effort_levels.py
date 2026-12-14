"""Check that each thinking level reaches the Qwen 4 prompt, and what a level change costs the cache.
Usage: python3 -I effort_levels.py mlx BASE_URL KEY   (fields as Cloudless sends them to mlx-serve)
       python3 -I effort_levels.py llama BASE_URL      (chat_template_kwargs, as Cloudless sends to llama-server)"""
import json, sys, time, urllib.request

engine, base = sys.argv[1], sys.argv[2]
key = sys.argv[3] if len(sys.argv) > 3 else None


def post(path, body):
    h = {"Content-Type": "application/json"}
    if key:
        h["Authorization"] = "Bearer " + key
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers=h)
    t = time.time()
    with urllib.request.urlopen(req, timeout=900) as r:
        return json.load(r), time.time() - t


def fields(level):
    if engine == "mlx":
        if level is None:
            return {}
        if level == "off":
            return {"enable_thinking": False}
        return {"enable_thinking": True, "reasoning_effort": level}
    if level is None:
        return {}
    if level == "off":
        return {"chat_template_kwargs": {"enable_thinking": False, "reasoning_effort": "off"}}
    return {"chat_template_kwargs": {"enable_thinking": True, "reasoning_effort": level}}


if engine == "llama":
    print("== rendered prompt head per level (llama-server /apply-template)")
    for level in [None, "off", "low", "high", "xhigh"]:
        out, _ = post("/apply-template", {"messages": [{"role": "user", "content": "hi"}], **fields(level)})
        print(f"  {str(level):6} {out['prompt'][:60]!r} ... tail {out['prompt'][-20:]!r}")

doc = " ".join(f"Line {i}: the quick brown fox {i * 7 % 13} jumps over the lazy dog." for i in range(1500))
msgs = [{"role": "user", "content": doc + "\n\nWhich line number mentions fox 5 first? Answer with the number."}]
print("== cache reuse when the level changes between requests on the same long prompt")
for level in ["low", "low", "high", "off", None]:
    out, dt = post("/v1/chat/completions", {"messages": msgs, "max_tokens": 1, "temperature": 0, **fields(level)})
    u = out.get("usage", {})
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens", u.get("cached_tokens"))
    if cached is None:
        cached = out.get("timings", {}).get("cache_n")
    print(f"  {str(level):6} prompt_tokens={u.get('prompt_tokens')} cached={cached} seconds={dt:.1f}")

puzzle = [{"role": "user", "content": "A farmer has 17 sheep. All but 9 run away, then he buys 3 times as many as remain, then sells half (rounding down). How many sheep now? Give the number."}]
print("== reasoning length per level (same puzzle, temperature 0)")
for level in ["off", "low", "high", "xhigh"]:
    out, dt = post("/v1/chat/completions", {"messages": puzzle, "max_tokens": 6000, "temperature": 0, **fields(level)})
    m = out["choices"][0]["message"]
    r = m.get("reasoning_content") or m.get("reasoning") or ""
    print(f"  {level:6} reasoning_chars={len(r):6} completion_tokens={out['usage'].get('completion_tokens')} answer={(m.get('content') or '').strip()[-40:]!r} {dt:.1f}s")
