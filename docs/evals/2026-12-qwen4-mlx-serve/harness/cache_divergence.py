"""Which follow-up turns reuse mlx-serve's prefix cache on Qwen4 (hybrid SSM)?
Usage: python3 -I cache_divergence.py BASE_URL PROMPT_JSON LOGFILE
Sends turn 1 with thinking on, then follow-ups that differ in thinking mode and in whether the
prior reasoning is kept in history, and prints the server's hot-cache lines for each."""
import json, sys, time, urllib.request

base, prompt_path, logfile = sys.argv[1], sys.argv[2], sys.argv[3]
p = json.load(open(prompt_path))
doc = p["doc"][: 60000]  # about 15K tokens
tools = [{"type": "function", "function": {"name": "save_note", "description": "Save a note.",
          "parameters": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}}]
system = {"role": "system", "content": "You are a helpful assistant. Answer from the documents the user shares."}
ask = {"role": "user", "content": doc + "\n\nIn one line, who is the first character named?"}


def chat(messages, think):
    body = {"messages": messages, "tools": tools, "max_tokens": 400, "stream": False, "temperature": 0.7,
            "top_p": 0.95, "top_k": 20}
    body.update({"reasoning_effort": "low"} if think else {"enable_thinking": False})
    req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    t = time.time()
    with urllib.request.urlopen(req, timeout=600) as r:
        out = json.load(r)
    return out, time.time() - t


def log_since(mark):
    with open(logfile, errors="replace") as f:
        f.seek(mark)
        lines = [l.rstrip() for l in f if "hot-cache" in l and ("reused" in l or "miss" in l or "no reuse" in l)]
    return lines


def mark():
    with open(logfile, errors="replace") as f:
        f.seek(0, 2)
        return f.tell()


m = mark()
first, s = chat([system, ask], True)
msg = first["choices"][0]["message"]
print("turn1 think=low", round(s, 1), "s", log_since(m))
follow = {"role": "user", "content": "Now say it again in five words."}
cases = [
    ("think=off, history without reasoning (Cloudless today)", False, False),
    ("think=low, history without reasoning", True, False),
    ("think=low, history with reasoning_content", True, True),
    ("think=off, history with reasoning_content", False, True),
]
for label, think, keep in cases:
    prior = {"role": "assistant", "content": msg.get("content") or ""}
    if keep:
        prior["reasoning_content"] = msg.get("reasoning_content") or msg.get("reasoning") or ""
    m = mark()
    out, s = chat([system, ask, prior, follow], think)
    print(label, "|", round(s, 1), "s | prompt", out.get("usage", {}).get("prompt_tokens"), "|", log_since(m) or ["(no reuse line)"])
