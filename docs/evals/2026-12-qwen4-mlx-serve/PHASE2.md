# Qwen 4 35B-A3B long context in Cloudless: Phase 2

Branch `feat/qwen4-long-context`, built on the Phase 1 eval (`REPORT.md`). Not merged, not released, no version bump.

## What was added

- **mlx-serve as the long-context engine for Qwen 4 35B-A3B on Macs with 64 GB or more.** Cloudless downloads the pinned mlx-serve v26.12.4 release (checked against its sha256) and starts it with:
  - loopback only;
  - a random API key that is required even from localhost;
  - one chat at a time;
  - `--metrics`, so the watchdog can see a long prefill making progress instead of killing it;
  - a 1-hour stall limit (its default of 5 minutes is shorter than a cold 1M read).
  
  MTP drafting, prompt lookup and the in-memory prefix cache are on (mlx-serve defaults).
- **MLX weights per tier, each pinned to one revision with a file list.**
  - `mlx-community/Qwen4-35B-A3B-oQ4e-mtp` (35.2 GB) for 64 GB Macs.
  - `oQ6e-mtp` (48.7 GB) for 96 GB and 128 GB Macs.
  
  Both keep the MTP head. Until the pack has fully downloaded, turns run on llama.cpp.
- **llama.cpp stays the fallback.** It handles:
  - macOS before 26.2;
  - picture turns;
  - turns while the MLX pack is still downloading.
  
  It runs the same windows, and its KV cache is quantized to 8 bits above each tier's threshold.
- **Per-tier windows** in the context menu and the automatic choice. A chosen window can never go past what that Mac's memory holds.
- **A plain-language note per tier** in the model list (Settings > Models), giving measured read times.
  - The note matches the engine that Mac will use.
  - Before macOS 26.2, the note gives llama.cpp's read times (for example "about 21 minutes" for 1M) and says macOS 26.2 or later reads about 4 times faster.
- **Sampling** follows the model's generation config: top-p 0.95, top-k 20. Temperature stays the person's choice.
- **Thinking.** Off, low, high and xhigh all work on both engines. The template's first line is "Reasoning effort is set to <level>.", and the model thinks longer at each step up (see "Thinking levels" below). Because that line comes first, any change re-reads the whole chat, so Cloudless now keeps the setting steady in long chats (see "Prompt cache and thinking").
- **Mac App Store build.** It carries the pinned mlx-serve as a sandboxed helper, so it gets the same engine and read times as the direct download (see "Mac App Store helper").

## Defaults per RAM tier

| Mac memory | Weights (MLX) | Automatic window | Largest window | mlx-serve KV cache | llama.cpp KV cache |
|---|---|---|---|---|---|
| 128 GB+ | oQ6e (48.7 GB) | 1M | 1M | unquantized | f16 |
| 96 GB | oQ6e | 512K | 1M | 8-bit above 768K | 8-bit above 512K |
| 64 GB | oQ4e (35.2 GB) | 256K | 512K | 8-bit above 256K | 8-bit above 256K |
| 48 GB and below | none (ordinary catalog model, llama.cpp) | ordinary | 64K | n/a | n/a |

The catalog minimum stays 48 GB.

Notes shown in the app:
- 128 GB: "Reads up to 1M tokens. On an M5 Max a cold 1M-token read took 5 to 8 minutes and a 128K read under a minute. Other chips may be slower."
- 96 GB: "512K tokens by default, up to 1M. On an M5 Max a cold 512K-token read took 2 to 3 minutes and 1M up to 9 minutes. Other chips may be slower."
- 64 GB: "256K tokens by default, up to 512K. On an M5 Max a cold 256K-token read took 1 to 1.5 minutes and 512K 2 to 2.5 minutes. Other chips may be slower."
- Below 64 GB: "Up to 64K tokens on this Mac. Reading 100K tokens or more needs 64 GB of memory."

On llama.cpp (macOS before 26.2) the notes become:
- 128 GB: "Reads up to 1M tokens. On this Mac it runs on llama.cpp, where a cold 1M-token read took about 21 minutes on an M5 Max and 128K about 1.5 minutes. On macOS 26.2 or later Cloudless reads about 4 times faster."
- 96 GB: "512K tokens by default, up to 1M. On this Mac it runs on llama.cpp, where a cold 512K-token read took about 8 minutes on an M5 Max and 1M over 20 minutes. On macOS 26.2 or later Cloudless reads about 4 times faster."
- 64 GB: "256K tokens by default, up to 512K. On this Mac it runs on llama.cpp, where a cold 256K-token read took 3.5 to 4 minutes on an M5 Max and 512K 8 to 10 minutes. On macOS 26.2 or later Cloudless reads about 3 times faster."

Why 16 and 32 GB get no long-context tier:
- The weights alone are 22-36 GB.
- I measured a 32 GB candidate on llama.cpp: Unsloth UD-Q4_K_M, 128K, 8-bit KV, lazy engram loading. It needed about 24 GB of GPU memory, which is above the roughly 21-22 GB a 32 GB Mac lets the GPU use.
- Lazy engram loading saved about 9.5 GB of process memory, but not GPU memory.

## Speed: before and after

All runs used an M5 Max with 128 GB, oQ4e, unquantized KV, and a needle-in-a-haystack prompt filling the window.

"Before" is llama.cpp, which is what Cloudless ran before this branch. These are the clean Phase 1 numbers:

| Context | mlx-serve cold first token | mlx-serve decode (tok/s) | llama.cpp cold first token | llama.cpp decode (tok/s) |
|---|---|---|---|---|
| 128K | 26-29 s | 141-145 | 83-87 s | 70-75 |
| 256K | 58 s | 127-137 | 205 s | 52-58 |
| 512K | 122-131 s | 109-134 | 474-486 s | 45-46 |
| 1M | 286-304 s | 89-122 | 1,260 s | 33-34 |

Phase 2 tier runs measured each tier's real settings: the weights, a simulated GPU ceiling via `--gpu-ceiling-gib`, and the KV setting.
- Another project's VM held the GPU at about 40% throughout, so these runs are slower than a quiet Mac.
- A quiet reference run (oQ4e, 128K) gave 29.7 s cold and 129-146 tok/s.
- The same cell gave 36.7 s and 88-99 tok/s at the start of the tier run, and 44.2 s and 47-52 tok/s at the end.
- So read these numbers for fit, memory and retrieval. Prefill is about 25-50% slow and decode is not reliable.

| Cell | Cold first token | Decode (tok/s) | Peak memory | Needles |
|---|---|---|---|---|
| 64 GB: oQ4e 256K, unquantized | 79 s | 50-73 | 43 GB | all found |
| 64 GB: oQ4e 512K, 8-bit KV | 152 s | 41-96 | 46 GB | all found |
| 96 GB: oQ6e 512K, unquantized | 162 s | 63-75 | 64 GB | all found |
| 96 GB: oQ6e 1M, 8-bit KV | 514 s | 51-77 | 68-70 GB | all found |
| 128 GB: oQ6e 1M, unquantized | 452 s | 27-69 | 74 GB | all found |
| oQ6e 128K, unquantized | 39.8 s | 92-114 | 53 GB | all found |
| oQ4e 128K, 8-bit KV | 35.0 s | 58-63 | 39 GB | all found |
| llama.cpp 256K, 8-bit KV | 234 s | 52-56 | +26 GB | found* |
| llama.cpp 512K, 8-bit KV | 579 s | 33-35 | +42 GB | found* |

\* Some llama.cpp turns refused to answer and called the prompt an injection. Where it did answer, it found the needles.

What this shows:
- **8-bit KV does not slow the read.** Next to the unquantized cell run just before it, decode was about a third slower (58-63 vs 88-99 tok/s). Load was drifting, so treat that gap as a sign, not a measurement. Each tier turns 8-bit KV on only above the window that fits unquantized.
- **oQ6e reads about 8% slower than oQ4e** at the same window.
- **Follow-up turns reuse the prompt cache at every size,** as long as thinking stays in the same mode. In each cell, the two follow-up questions on the same document started in:
  - 0.1-0.3 s at 128K and 256K;
  - 0.2-0.5 s at 512K;
  - 0.3-1.2 s at 1M.
  
  They reused all but about 50 tokens of the prompt. Changing the thinking level breaks this; see "Prompt cache and thinking".

### In-app check

I drove the real `MlxRuntime` through a simulated 64 GB Mac with a 512K window:
- It started mlx-serve with the expected flags.
- A cold 508K-token turn with thinking streamed reasoning, then the answer, and found the needle. The first chunk took 241 s under load, and the watchdog did not kill it.
- The next turn, with thinking off and a tool offered, took 200 s.
  - It reused nothing from the cache: the orchestrator had turned thinking off for that round. This is now fixed; see "Prompt cache and thinking".
  - The model answered in text instead of calling the tool.
- Changing the window to 256K restarted mlx-serve in about 10 s.
- A prompt bigger than the window gets a clear 400 error.

Without the key, every mlx-serve route except `/health` returns 401.

Not checked in-app: the llama.cpp fallback at 256K and above. It was measured with llama-server directly (above and in Phase 1), not through Cloudless's `LlamaRuntime` and its watchdog.

## Thinking levels

An earlier draft of this report said low and high did nothing on mlx-serve. That was wrong: I had compared prompt token counts, and "low" and "high" are one token each. Checked properly on a 28K-token prompt (`phase2/effort_levels.txt`, `harness/effort_levels.py`), sending the fields exactly as Cloudless does:

| Level | mlx-serve reasoning (chars) | llama.cpp reasoning (chars) |
|---|---|---|
| off | 0 | 0 |
| low | 194 | 142 |
| high | 412 | 289 |
| xhigh | 553 | 421 |

- llama-server's `/apply-template` shows the first line changing per level ("Reasoning effort is set to low." and so on), with `<think></think>` closing the prompt when off.
- The same level twice reused the whole prompt (27,741 of 27,772 tokens, 0.1 s). Any change of level reused nothing (6-8 s on mlx-serve, about 20 s on llama.cpp at 28K).
- The model controls offer Off, Low, High and XHigh for Qwen 4. They come from reading the template, and a test pins them.

## Prompt cache and thinking

The orchestrator used to switch thinking off by itself in final and repair rounds, at 85% context, and in late rounds at high context. The router also picks thinking per message ("Hi" gets none). For Qwen 4 each switch rewrote the prompt's first line and re-read the whole chat: about 2 minutes at 512K and 5 at 1M.

The fix:
- Cloudless now reads from the template whether it prints the thinking setting before the messages (`promptHead` in `gguf.ts`). Both Qwen 4 GGUFs are marked; Qwen 3, Qwen 2.5-VL and Inkling 2 mini are not, so they keep the old behaviour.
- For a marked model, once a chat holds 16K tokens or more and still has 8K free, every round of every turn uses the model's default setting. The router and the late-round switches no longer flip it.
- A setting the person chose (the composer toggle or the saved level) still wins.
- The final-round instruction is a note at the end of the prompt, and tools stay in the prompt in every round, so neither breaks the cache.
- `databaseAndApi.test.ts` sends "Hi" into a short chat (thinking off, as before) and into a 20K-token chat (setting left alone), and fails if the fix is removed.
- In the kept case Cloudless sends no thinking fields at all, to either engine, so every round renders the same first line. On mlx-serve (`harness/steady_rounds.py`, `phase2/steady_rounds.txt`), a second agent round on a 27.8K-token chat:

| Round 2 sends | Reused | Time |
|---|---|---|
| nothing (now) | 27,745 of 27,790 tokens | 0.4 s |
| `enable_thinking: false` (before) | 0 | 11.1 s |

## Mac App Store helper

The Store app may not download code, so the build now carries the pinned release:
- `scripts/build-mac-store-mlx-serve.py` reads the URL and sha256 from `PINNED_MLX_SERVE` in the server, downloads the tarball, checks the hash and every path in it, and stages it. `prepare-mac-store.sh` runs it.
- `assemble-mac-store.py` builds `Helpers/mlxserve-arm64.app`: the binary in `MacOS`, its libraries and `mlx.metallib` in `Resources/lib`, and a `MacOS/lib` link to them, since the binary loads `@executable_path/lib`. Its licence, NOTICE and Apache 2.0 text sit in `Resources`. It is signed like the other helpers, with the inherited sandbox, and its `LSMinimumSystemVersion` is read from the binary (26.2).
- The weights come down the same way as other Store MLX models: the bundled Python fetches the pinned revision into the app's container.
- The desktop app sets `CLOUDLESS_MLX_SERVE_PATH` to the helper on Apple silicon. The server runs mlx-serve in the Store build only when that is set, and never downloads it there.

Proof on this Mac, in two steps.

First, I ran the real `assemble-mac-store.py` on a tree with stub engines and the staged mlx-serve, signing with the development identity. The helper passed `codesign --verify --strict --deep` and carries `app-sandbox`, `inherit` and `allow-jit`. I then made the stub main app a small sandboxed launcher (network client and server, plus a read-only exception for the model folder) and had it start the helper the way the Store app does. The helper inherited the sandbox, loaded the oQ4e pack, passed `/health` in 37 s and answered 17×23 correctly with reasoning.

Second, earlier, I built the same layout by hand and signed it with a stand-alone App Sandbox (network client and server, plus a read-only exception for the model folder, since the shell cannot write into an app container). `codesign --verify --strict --deep` passed. Under the sandbox it:
- created its container and wrote its log there;
- loaded the oQ4e pack with Metal and passed `/health` in 22 s;
- answered 17×23 correctly at low and high, with longer reasoning at high (12 vs 60 chars);
- returned 401 without the key.

The `ios-check` CI job builds the universal Store app through the same scripts and verifies the signature, so it covers the build on every PR.

Not proven: a signed Store archive through App Store review, including whether review accepts a nested helper whose minimum macOS (26.2) is above the app's (14.0). An ad-hoc signature fails library validation at run time (no Team ID), so the run needed a real identity; Xcode Cloud signs with the team's.

## Fable-5 coding distill: rejected, not added

`Qwen4-35B-A3B-Fable-5-Coding-Distilled-GGUF`, as linked from the HuggingModels post.

Provenance:
- It was uploaded by a personal account that posted several "distills" within hours. The repo kept changing while I looked at it.
- The model card describes a LoRA trained for 50 steps on about 400 Claude Fable 5 outputs, from an anonymous mirror dataset, with no evals.

License:
- It claims Apache-2.0 on its own, with no basis shown for that.
- It was trained on Claude outputs. Anthropic's terms restrict using outputs to build competing models. I did not re-read the current terms live, so a lawyer should confirm before anyone relies on this.
- The "Fable 5" name suggests an Anthropic link that does not exist.
- Listing it in a commercial app carries real risk and no clear right to redistribute.

Technical:
- It keeps the MTP head.
- It ships without the engram (PLE) table, so it only loads with `--ple` pointing at Unsloth's base release file.

Coding: 6 Python tasks × 2 samples, each checked by its own asserts. Both models ran on llama.cpp at Q4_K_M.

| Run | Base (Unsloth UD-Q4_K_M) | Fable distill |
|---|---|---|
| Quiet | 11/12 | 10/12 |
| Under load | 11/12 | 9/12 |
| Total | 22/24 | 19/24 |

- The distill writes shorter answers (911 vs 1,187 tokens on average) but fails more often.
- On a 128K needle test it found all three needles, while the base refused two. This is the same refusal pattern seen on llama.cpp above, not a retrieval gap.

Nothing here makes up for the provenance and license problems.

## Things that need Arya

1. **Two downloads on 64 GB+ Macs.** These Macs fetch the GGUF (36 GB) and the MLX pack (35-49 GB). Options:
   - keep both (the current branch; llama.cpp covers pictures and the time while the pack downloads);
   - fetch the pack only and accept no picture turns for this model;
   - decide per Mac.
2. **macOS 26.2 minimum** for mlx-serve. Older macOS stays on llama.cpp.
3. **Store helper size.** It adds about 290 MB to the Mac App Store download (215 MB of that is `mlx.metallib`).
4. **The 64 GB and 96 GB tiers were simulated** on a 128 GB Mac with a GPU ceiling. Before release, a real 64 GB Mac run would confirm the fit.
5. **Contention.** The Phase 2 tier runs shared the GPU with another project's VM, which I did not stop. If you want clean tier numbers, pause it and I can rerun the matrix in about 90 minutes.
6. **Fable distill.** Not added, for the reasons above.
7. **Test runner quirk on this Mac.** Three command-approval tests fail under `pnpm test` here because pnpm currently puts a relative `./node_modules/.bin` on PATH, which the approval code correctly refuses. They pass when vitest runs directly, along with the rest of the server suite (2,279 passed).

## Files

- `phase2/matrix.jsonl`: the tier run. `phase2/clean_reference.jsonl`: the quiet reference cell.
- `phase2/fable_coding.jsonl`, `phase2/fable_coding_contended.jsonl`: the coding comparison.
- `harness/`: the scripts, including:
  - `p2_matrix.sh`, `p2_fable.sh`;
  - `quiet.sh` (waits for a quiet machine);
  - `runtime_turn.mts` (the in-app check);
  - `cache_divergence.py`, `effort_auth_check.py`;
  - `effort_levels.py`, `effort_run.sh` (the thinking-level check; output in `phase2/effort_levels.txt`);
  - `steady_rounds.py` (the agent-round cache check; output in `phase2/steady_rounds.txt`).
