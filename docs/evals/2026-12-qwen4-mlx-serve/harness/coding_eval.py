"""Quick coding comparison: real tasks with runnable tests, against one OpenAI-style server.

Usage: python3 -I coding_eval.py BASE_URL TAG OUT_JSONL [--samples N] [--key KEY]
Each answer's first ```python block is written to a fresh temp folder with the task's tests and run
with `python3 -I` under a time limit. Thinking stays on (the model's default), Cloudless sampling.
"""
import argparse
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.request

TASKS = [
    {
        "id": "lru",
        "prompt": "Write a Python class LRUCache(capacity: int) with get(key) -> value or -1 and put(key, value), both O(1). "
                  "put on a full cache evicts the least recently used key; get and put both count as use. Only the code.",
        "tests": """
c = LRUCache(2)
c.put(1, 1); c.put(2, 2)
assert c.get(1) == 1
c.put(3, 3)
assert c.get(2) == -1
c.put(4, 4)
assert c.get(1) == -1 and c.get(3) == 3 and c.get(4) == 4
c.put(3, 30); c.put(5, 5)
assert c.get(4) == -1 and c.get(3) == 30
z = LRUCache(1); z.put(1, 1); z.put(1, 2); assert z.get(1) == 2; z.put(2, 2); assert z.get(1) == -1
""",
    },
    {
        "id": "calc",
        "prompt": "Write a Python function evaluate(expr: str) -> float that evaluates arithmetic with + - * /, parentheses, "
                  "unary minus and decimal numbers, with normal precedence and left associativity. Do not use eval, exec or ast. "
                  "Raise ValueError on malformed input. Only the code.",
        "tests": """
assert evaluate("1 + 2 * 3") == 7
assert evaluate("(1 + 2) * 3") == 9
assert evaluate("10 / 4 - 1") == 1.5
assert evaluate("-(2 + 3) * -2") == 10
assert evaluate("2 - 3 - 4") == -5
assert evaluate("8 / 2 / 2") == 2
assert abs(evaluate("3.5 * 2") - 7.0) < 1e-9
assert evaluate("--4") == 4
for bad in ["1 +", "(1 + 2", "1 2", "", "2 * )"]:
    try:
        evaluate(bad)
    except ValueError:
        pass
    else:
        raise AssertionError(bad)
""",
    },
    {
        "id": "justify",
        "prompt": "Write a Python function full_justify(words: list[str], max_width: int) -> list[str]. Pack words greedily into lines "
                  "of exactly max_width characters. Spread spaces as evenly as possible between words, giving extra spaces to the "
                  "left gaps first. A line with one word is left-justified and padded. The last line is left-justified with single "
                  "spaces and padded on the right. Only the code.",
        "tests": """
assert full_justify(["This", "is", "an", "example", "of", "text", "justification."], 16) == [
    "This    is    an", "example  of text", "justification.  "]
assert full_justify(["What","must","be","acknowledgment","shall","be"], 16) == [
    "What   must   be", "acknowledgment  ", "shall be        "]
assert full_justify(["a"], 3) == ["a  "]
assert full_justify(["a", "b", "c", "d"], 3) == ["a b", "c d"]
""",
    },
    {
        "id": "toposort",
        "prompt": "Write a Python function build_order(tasks: list[str], deps: list[tuple[str, str]]) -> list[str] | None. "
                  "Each (a, b) in deps means a must come before b. Return an order containing every task once that respects all "
                  "deps, choosing the alphabetically smallest available task at each step; return None if there is a cycle. "
                  "Deps may name tasks missing from tasks: ignore those deps. Only the code.",
        "tests": """
assert build_order(["c", "b", "a"], []) == ["a", "b", "c"]
assert build_order(["a", "b", "c", "d"], [("b", "a"), ("c", "a"), ("d", "c")]) == ["b", "d", "c", "a"]
assert build_order(["a", "b"], [("a", "b"), ("b", "a")]) is None
assert build_order(["a", "b"], [("x", "a"), ("a", "b")]) == ["a", "b"]
assert build_order(["a"], [("a", "a")]) is None
""",
    },
    {
        "id": "fix_window",
        "prompt": "This Python function should return the maximum of every window of size k in nums, in O(n), but it is wrong. "
                  "Find the bugs and give the fixed function, only the code.\n\n```python\nfrom collections import deque\n\n"
                  "def max_windows(nums, k):\n    q = deque()\n    out = []\n    for i, x in enumerate(nums):\n"
                  "        while q and nums[q[-1]] < x:\n            q.pop()\n        q.append(i)\n"
                  "        if q[0] < i - k:\n            q.popleft()\n        if i >= k:\n            out.append(nums[q[0]])\n"
                  "    return out\n```",
        "tests": """
assert max_windows([1, 3, -1, -3, 5, 3, 6, 7], 3) == [3, 3, 5, 5, 6, 7]
assert max_windows([4, 2], 1) == [4, 2]
assert max_windows([9, 8, 7, 6], 2) == [9, 8, 7]
assert max_windows([1, 2, 3], 3) == [3]
import random
r = random.Random(7)
for _ in range(200):
    n = r.randint(1, 30); k = r.randint(1, n); a = [r.randint(-5, 5) for _ in range(n)]
    assert max_windows(a, k) == [max(a[i:i + k]) for i in range(n - k + 1)]
""",
    },
    {
        "id": "intervals",
        "prompt": "Write a Python function insert_interval(intervals: list[list[int]], new: list[int]) -> list[list[int]]. "
                  "intervals are sorted and non-overlapping; insert new and merge so the result is sorted and non-overlapping. "
                  "Intervals that only touch ([1,2] and [2,3]) merge. Do not mutate the input. Only the code.",
        "tests": """
src = [[1, 3], [6, 9]]
assert insert_interval(src, [2, 5]) == [[1, 5], [6, 9]]
assert src == [[1, 3], [6, 9]]
assert insert_interval([[1,2],[3,5],[6,7],[8,10],[12,16]], [4,8]) == [[1,2],[3,10],[12,16]]
assert insert_interval([], [5, 7]) == [[5, 7]]
assert insert_interval([[1, 2]], [2, 3]) == [[1, 3]]
assert insert_interval([[3, 4]], [0, 1]) == [[0, 1], [3, 4]]
""",
    },
]


def ask(base, key, prompt, max_tokens):
    body = {"model": "default_model", "messages": [{"role": "user", "content": prompt}], "max_tokens": max_tokens,
            "stream": False, "temperature": 0.7, "top_p": 0.95, "top_k": 20}
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    req = urllib.request.Request(base + "/v1/chat/completions", data=json.dumps(body).encode(), headers=headers)
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=1800) as r:
        out = json.load(r)
    return out, time.time() - t0


def extract(text):
    blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", text, re.S)
    return blocks[-1] if blocks else text


def run_tests(code, tests):
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.py")
        with open(path, "w") as f:
            f.write(code + "\n\n" + tests + "\nprint('PASS')\n")
        try:
            p = subprocess.run(["python3", "-I", path], cwd=d, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            return False, "timeout"
        return p.returncode == 0 and "PASS" in p.stdout, (p.stderr or p.stdout)[-300:]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("base"); ap.add_argument("tag"); ap.add_argument("out")
    ap.add_argument("--samples", type=int, default=2)
    ap.add_argument("--key", default="")
    ap.add_argument("--max-tokens", type=int, default=16384)
    a = ap.parse_args()
    for task in TASKS:
        for s in range(a.samples):
            try:
                out, secs = ask(a.base, a.key, task["prompt"], a.max_tokens)
            except Exception as e:  # noqa: BLE001
                rec = {"tag": a.tag, "task": task["id"], "sample": s, "error": str(e)[:200]}
            else:
                msg = out["choices"][0]["message"]
                ok, detail = run_tests(extract(msg.get("content") or ""), task["tests"])
                usage = out.get("usage", {})
                rec = {"tag": a.tag, "task": task["id"], "sample": s, "pass": ok, "seconds": round(secs, 1),
                       "completion_tokens": usage.get("completion_tokens"),
                       "finish": out["choices"][0].get("finish_reason"), "decode_tps": (out.get("timings") or {}).get("predicted_per_second"), "detail": "" if ok else detail}
            print(json.dumps(rec), flush=True)
            with open(a.out, "a") as f:
                f.write(json.dumps(rec) + "\n")


if __name__ == "__main__":
    main()
