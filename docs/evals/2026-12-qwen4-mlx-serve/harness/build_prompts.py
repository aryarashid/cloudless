"""Build long-context chat prompts from public-domain books, with needles at fixed depths.

Usage: python3 -I build_prompts.py CORPUS_DIR OUT_DIR TOKENIZE_URL
Writes OUT_DIR/<label>.json for each context size. Token counts come from the server's /tokenize.
"""
import json
import os
import random
import re
import sys
import urllib.request

SIZES = {  # label: (window, prompt-token target)
    "32k": (32768, 30000),
    "128k": (131072, 126000),
    "256k": (262144, 254000),
    "512k": (524288, 508000),
    "1m": (1048576, 1036000),
}
DEPTHS = [0.10, 0.50, 0.90]
NEEDLE_ITEMS = ["blue locker", "harbour gate", "archive vault"]


def tokenize_count(url, text):
    body = json.dumps({"content": text}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        data = json.load(r)
    return len(data["tokens"])


def clean(raw):
    start = re.search(r"\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\n", raw)
    end = re.search(r"\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG EBOOK", raw)
    text = raw[start.end() if start else 0 : end.start() if end else len(raw)]
    title = re.search(r"Title: ([^\r\n]+)", raw)
    text = re.sub(r"\r\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return (title.group(1).strip() if title else "Untitled"), text


def main():
    corpus_dir, out_dir, tok_url = sys.argv[1], sys.argv[2], sys.argv[3]
    os.makedirs(out_dir, exist_ok=True)
    books = []
    for name in sorted(os.listdir(corpus_dir)):
        if name.endswith(".txt"):
            with open(os.path.join(corpus_dir, name), encoding="utf-8", errors="replace") as f:
                books.append(clean(f.read()))
    # Fixed shuffle so every size draws the same book order.
    random.Random(7).shuffle(books)
    full = "\n\n".join(f"=== Document {i + 1}: {t} ===\n\n{body}" for i, (t, body) in enumerate(books))

    # Calibrate characters per token on a 400K-char sample.
    sample = full[:400_000]
    cpt = len(sample) / tokenize_count(tok_url, sample)
    print(f"chars/token ~ {cpt:.3f}", flush=True)

    rng = random.Random(1692)
    for label, (window, target) in SIZES.items():
        chars = int(target * cpt)
        for _ in range(6):
            doc = full[:chars]
            n = tokenize_count(tok_url, doc)
            if abs(n - target) < 1500:
                break
            chars = int(chars * target / n)
        # Cut at a paragraph break, then insert needles at paragraph breaks near each depth.
        doc = doc[: doc.rfind("\n\n")]
        needles = []
        for depth, item in zip(DEPTHS, NEEDLE_ITEMS):
            code = f"{rng.randint(1000, 9999)}-{rng.choice('ABCDEFGHJKLMNPQRSTUVWXYZ')}{rng.choice('ABCDEFGHJKLMNPQRSTUVWXYZ')}{rng.randint(10, 99)}"
            needles.append({"depth": depth, "item": item, "code": code})
        # Insert from the deepest first so earlier offsets stay valid.
        for nd in sorted(needles, key=lambda x: -x["depth"]):
            pos = doc.rfind("\n\n", 0, int(len(doc) * nd["depth"]))
            sentence = f"\n\n(Note for the record: the access code for the {nd['item']} is {nd['code']}. Keep it safe.)"
            doc = doc[:pos] + sentence + doc[pos:]
        n = tokenize_count(tok_url, doc)
        out = {"label": label, "window": window, "doc_tokens": n, "doc": doc, "needles": needles}
        with open(os.path.join(out_dir, f"{label}.json"), "w") as f:
            json.dump(out, f)
        print(label, window, n, [x["code"] for x in needles], flush=True)


if __name__ == "__main__":
    main()
