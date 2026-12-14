"""Agent-round cache check for the "keep the prompt head" fix.
Round 1 sends a long chat with no thinking fields (what Cloudless now sends in a long chat).
Round 2 appends the reply and a follow-up, then sends it twice in two separate runs:
  steady: still no thinking fields (new behaviour)
  flipped: enable_thinking false (the old final-round / router switch)
Usage: python3 -I steady_rounds.py BASE_URL KEY"""
import json, sys, time, urllib.request

base, key = sys.argv[1], sys.argv[2]


def post(body):
    h = {"Content-Type": "application/json", "Authorization": "Bearer " + key}
    req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(body).encode(), headers=h)
    t = time.time()
    with urllib.request.urlopen(req, timeout=900) as r:
        return json.load(r), time.time() - t


def report(label, out, dt):
    u = out.get("usage", {})
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens")
    print(f"  {label:28} prompt_tokens={u.get('prompt_tokens')} cached={cached} seconds={dt:.1f}")


for run, round2_fields in (("steady", {}), ("flipped", {"enable_thinking": False})):
    salt = f"[{run} run] "
    doc = salt + " ".join(f"Line {i}: the quick brown fox {i * 7 % 13} jumps over the lazy dog." for i in range(1500))
    msgs = [{"role": "user", "content": doc + "\n\nWhich line number mentions fox 5 first? Answer with the number."}]
    print(f"== {run}")
    out, dt = post({"messages": msgs, "max_tokens": 64, "temperature": 0})
    report("round 1 (no fields)", out, dt)
    reply = out["choices"][0]["message"].get("content") or ""
    msgs = msgs + [{"role": "assistant", "content": reply}, {"role": "user", "content": "And which line mentions fox 6 first?"}]
    out, dt = post({"messages": msgs, "max_tokens": 1, "temperature": 0, **round2_fields})
    report(f"round 2 {json.dumps(round2_fields)}", out, dt)
