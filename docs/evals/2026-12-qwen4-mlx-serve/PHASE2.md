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
  - the Mac App Store build;
  - macOS before 26.2;
  - picture turns;
  - turns while the MLX pack is still downloading.
  
  It runs the same windows, and its KV cache is quantized to 8 bits above each tier's threshold.
- **Per-tier windows** in the context menu and the automatic choice. A chosen window can never go past what that Mac's memory holds.
- **A plain-language note per tier** in the model list (Settings > Models), giving measured read times.
  - The note matches the engine that Mac will use.
  - On the Mac App Store build or before macOS 26.2, the note gives llama.cpp's read times (for example "about 21 minutes" for 1M) and says the direct download reads about 4 times faster.
- **Sampling** follows the model's generation config: top-p 0.95, top-k 20. Temperature stays the person's choice.
- **Thinking.** The toggle is on/off, with effort levels low/high/xhigh. They keep the turn on mlx-serve, but its pinned Qwen 4 template treats low and high the same as plain thinking (checked by prompt token counts). Only on and off change anything.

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

On llama.cpp (Mac App Store build, or macOS before 26.2) the notes become:
- 128 GB: "Reads up to 1M tokens. On this Mac it runs on llama.cpp, where a cold 1M-token read took about 21 minutes on an M5 Max and 128K about 1.5 minutes. The direct download on macOS 26.2 or later reads about 4 times faster."
- 96 GB: "512K tokens by default, up to 1M. On this Mac it runs on llama.cpp, where a cold 512K-token read took about 8 minutes on an M5 Max and 1M over 20 minutes. The direct download on macOS 26.2 or later reads about 4 times faster."
- 64 GB: "256K tokens by default, up to 512K. On this Mac it runs on llama.cpp, where a cold 256K-token read took 3.5 to 4 minutes on an M5 Max and 512K 8 to 10 minutes. The direct download on macOS 26.2 or later reads about 3 times faster."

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
  
  They reused all but about 50 tokens of the prompt. See item 1 under "Things that need Arya" for the case that breaks this.

### In-app check

I drove the real `MlxRuntime` through a simulated 64 GB Mac with a 512K window:
- It started mlx-serve with the expected flags.
- A cold 508K-token turn with thinking streamed reasoning, then the answer, and found the needle. The first chunk took 241 s under load, and the watchdog did not kill it.
- The next turn, with thinking off and a tool offered, took 200 s.
  - It reused nothing from the cache: the thinking flip in item 1 below.
  - The model answered in text instead of calling the tool.
- Changing the window to 256K restarted mlx-serve in about 10 s.
- A prompt bigger than the window gets a clear 400 error.

Without the key, every mlx-serve route except `/health` returns 401.

Not checked in-app: the llama.cpp fallback at 256K and above. It was measured with llama-server directly (above and in Phase 1), not through Cloudless's `LlamaRuntime` and its watchdog.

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

1. **Flipping thinking on and off throws away the prompt cache. This is the biggest open problem.**
   - The template diverges early, so the next turn re-reads everything: about 2+ minutes at 512K and 5+ at 1M.
   - The orchestrator turns thinking off by itself in these cases: final and repair rounds, context at 85% or more, and late rounds at high context. So ordinary agent chats at long context will hit this, and the in-app check above did.
   - Measured on mlx-serve: same mode reused 15,160 of 15,239 tokens in 1.2 s; a flipped mode reused none and took 8.0 s.
   - Fixing it is an orchestrator change I did not make here. One option is to keep thinking on for this model and send an empty thinking budget instead of turning it off.
2. **Mac App Store build.** It cannot download and run the mlx-serve binary, so it stays on llama.cpp: about 3-4× slower to read and 2-3× slower to decode at long context. Shipping mlx-serve there needs a bundled, signed helper.
3. **Two downloads on 64 GB+ Macs.** These Macs fetch the GGUF (36 GB) and the MLX pack (35-49 GB). Options:
   - keep both (the current branch; llama.cpp covers pictures and the time while the pack downloads);
   - fetch the pack only and accept no picture turns for this model;
   - decide per Mac.
4. **macOS 26.2 minimum** for mlx-serve. Older macOS stays on llama.cpp.
5. **Effort levels are cosmetic on mlx-serve.** Low/high/xhigh render the same. Should the UI show only on/off for this model?
6. **The 64 GB and 96 GB tiers were simulated** on a 128 GB Mac with a GPU ceiling. Before release, a real 64 GB Mac run would confirm the fit.
7. **Contention.** The Phase 2 tier runs shared the GPU with another project's VM, which I did not stop. If you want clean tier numbers, pause it and I can rerun the matrix in about 90 minutes.
8. **Fable distill.** Not added, for the reasons above.
9. **Test runner quirk on this Mac.** Three command-approval tests fail under `pnpm test` here because pnpm currently puts a relative `./node_modules/.bin` on PATH, which the approval code correctly refuses. They pass when vitest runs directly, along with the rest of the server suite (2,279 passed).

## Files

- `phase2/matrix.jsonl`: the tier run. `phase2/clean_reference.jsonl`: the quiet reference cell.
- `phase2/fable_coding.jsonl`, `phase2/fable_coding_contended.jsonl`: the coding comparison.
- `harness/`: the scripts, including:
  - `p2_matrix.sh`, `p2_fable.sh`;
  - `quiet.sh` (waits for a quiet machine);
  - `runtime_turn.mts` (the in-app check);
  - `cache_divergence.py`, `effort_auth_check.py`.
