"""One long-chat benchmark cell: a cold turn on a fresh server, then warm follow-ups.

Usage: python3 -I bench.py ENGINE BASE_URL PROMPT_JSON SERVER_PID OUT_JSONL [--turns N] [--max-tokens N] [--tag TAG]
ENGINE is mlx-serve or llama. The server must already be up (load time is measured by run_cell.sh).
"""
import argparse
import json
import re
import subprocess
import threading
import time
import urllib.request

import os
BASE_USED = int(os.environ.get("BASE_USED", "0"))
UNITS = {"B": 1, "KB": 1024, "MB": 1024**2, "GB": 1024**3, "TB": 1024**4}


def footprint_bytes(pid):
    try:
        out = subprocess.run(["footprint", "-p", str(pid)], capture_output=True, text=True, timeout=30).stdout
    except Exception:
        return None
    m = re.search(r"Footprint: ([\d.]+) (B|KB|MB|GB|TB)", out)
    return float(m.group(1)) * UNITS[m.group(2)] if m else None


def swap_used_mb():
    out = subprocess.run(["sysctl", "-n", "vm.swapusage"], capture_output=True, text=True).stdout
    m = re.search(r"used = ([\d.]+)M", out)
    return float(m.group(1)) if m else None


def sys_used_bytes():
    """Activity Monitor's Memory Used: app (anonymous - purgeable) + wired + compressed."""
    out = subprocess.run(["vm_stat"], capture_output=True, text=True).stdout
    page = int(re.search(r"page size of (\d+)", out).group(1))
    g = lambda k: int(re.search(k + r":\s+(\d+)", out).group(1))
    return (g("Anonymous pages") - g("Pages purgeable") + g("Pages wired down") + g("Pages occupied by compressor")) * page


class Sampler(threading.Thread):
    def __init__(self, pid):
        super().__init__(daemon=True)
        self.pid, self.peak, self.sys_peak, self.stop_flag = pid, 0.0, 0, False

    def run(self):
        while not self.stop_flag:
            v = footprint_bytes(self.pid)
            if v:
                self.peak = max(self.peak, v)
            self.sys_peak = max(self.sys_peak, sys_used_bytes())
            time.sleep(1.0)


def question(turn, needles):
    by_depth = {n["depth"]: n for n in needles}
    if turn == 0:
        n = by_depth[0.5]
        q = (f"First, what is the access code for the {n['item']}? Give just the code on its own line. "
             "Then write a detailed summary of the last document above. Write at least 400 words.")
    elif turn == 1:
        n = by_depth[0.1]
        q = (f"What is the access code for the {n['item']}? Give just the code on its own line. "
             "Then compare the first two documents in detail. Write at least 400 words.")
    else:
        n = by_depth[0.9]
        q = (f"What is the access code for the {n['item']}? Give just the code on its own line. "
             "Then name five characters from the third document and describe each in a full paragraph. Write at least 400 words.")
    return n, q


def stream_turn(engine, base, messages, max_tokens, timeout):
    body = {
        "model": "default",
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": 0,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if engine == "llama":
        body["chat_template_kwargs"] = {"enable_thinking": False}
    else:
        body["enable_thinking"] = False
    req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    t0 = time.time()
    t_first = t_last = None
    text, usage, timings, finish = [], None, None, None
    with urllib.request.urlopen(req, timeout=timeout) as r:
        for raw in r:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                break
            ev = json.loads(payload)
            if ev.get("usage"):
                usage = ev["usage"]
            if ev.get("timings"):
                timings = ev["timings"]
            for ch in ev.get("choices") or []:
                d = ch.get("delta") or {}
                piece = (d.get("content") or "") + (d.get("reasoning_content") or d.get("reasoning") or "")
                if piece:
                    now = time.time()
                    t_first = t_first or now
                    t_last = now
                    text.append(piece)
                if ch.get("finish_reason"):
                    finish = ch["finish_reason"]
    t_end = time.time()
    return {
        "ttft_s": (t_first - t0) if t_first else None,
        "gen_s": (t_last - t_first) if t_first else None,
        "total_s": t_end - t0,
        "text": "".join(text),
        "usage": usage,
        "timings": timings,
        "finish": finish,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("engine")
    ap.add_argument("base")
    ap.add_argument("prompt_json")
    ap.add_argument("pid", type=int)
    ap.add_argument("out")
    ap.add_argument("--turns", type=int, default=3)
    ap.add_argument("--max-tokens", type=int, default=512)
    ap.add_argument("--timeout", type=int, default=7200)
    ap.add_argument("--tag", default="")
    a = ap.parse_args()

    with open(a.prompt_json) as f:
        p = json.load(f)
    swap0 = swap_used_mb()
    idle_fp = footprint_bytes(a.pid)
    messages = [{"role": "system", "content": "You are a helpful assistant. Answer from the documents the user shares."}]
    sampler = Sampler(a.pid)
    sampler.start()
    for turn in range(a.turns):
        needle, q = question(turn, p["needles"])
        content = ("Here is a collection of documents.\n\n" + p["doc"] + "\n\n" + q) if turn == 0 else q
        messages.append({"role": "user", "content": content})
        sampler.peak = footprint_bytes(a.pid) or 0.0
        sampler.sys_peak = sys_used_bytes()
        try:
            res = stream_turn(a.engine, a.base, messages, a.max_tokens, a.timeout)
            err = None
        except Exception as e:  # an OOM or crash is a result too
            res, err = None, repr(e)
        rec = {"engine": a.engine, "tag": a.tag, "label": p["label"], "window": p["window"], "doc_tokens": p["doc_tokens"],
               "turn": turn, "kind": "cold" if turn == 0 else "warm", "needle_depth": needle["depth"],
               "idle_footprint_gb": round(idle_fp / 1024**3, 2) if idle_fp else None,
               "peak_footprint_gb": round(sampler.peak / 1024**3, 2) if sampler.peak else None,
               "sys_used_delta_peak_gb": round((sampler.sys_peak - BASE_USED) / 1024**3, 2) if BASE_USED and sampler.sys_peak else None,
               "loadavg": subprocess.run(["sysctl", "-n", "vm.loadavg"], capture_output=True, text=True).stdout.strip(), "swap_used_mb_before": swap0, "swap_used_mb_after": swap_used_mb(), "error": err,
               "time": time.strftime("%Y-%m-%dT%H:%M:%S")}
        if res:
            u = res["usage"] or {}
            ct = u.get("completion_tokens")
            rec.update({
                "ttft_s": round(res["ttft_s"], 3) if res["ttft_s"] else None,
                "decode_tok_s": round((ct - 1) / res["gen_s"], 1) if ct and res["gen_s"] else None,
                "prompt_tokens": u.get("prompt_tokens"),
                "cached_tokens": (u.get("prompt_tokens_details") or {}).get("cached_tokens"),
                "completion_tokens": ct,
                "finish": res["finish"],
                "needle_code": needle["code"],
                "needle_found": needle["code"] in res["text"],
                "answer_head": res["text"][:300],
            })
            t = res["timings"]
            if t:
                rec["server_timings"] = {k: t.get(k) for k in ("cache_n", "prompt_n", "prompt_ms", "predicted_n", "predicted_per_second")}
            messages.append({"role": "assistant", "content": res["text"]})
        rec["peak_footprint_gb"] = round(max(sampler.peak, footprint_bytes(a.pid) or 0) / 1024**3, 2)
        rec["sys_used_delta_peak_gb"] = round((max(sampler.sys_peak, sys_used_bytes()) - BASE_USED) / 1024**3, 2) if BASE_USED else None
        with open(a.out, "a") as f:
            f.write(json.dumps(rec) + "\n")
        print(json.dumps({k: rec.get(k) for k in ("engine", "label", "kind", "ttft_s", "decode_tok_s", "prompt_tokens", "cached_tokens", "peak_footprint_gb", "sys_used_delta_peak_gb", "needle_found", "error")}), flush=True)
        if err:
            break
    sampler.stop_flag = True


if __name__ == "__main__":
    main()
