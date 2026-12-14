# Qwen 4 35B A3B at long context: mlx-serve (after #1692) vs Cloudless's llama.cpp

Evaluation only. Nothing here changes what users get.

- **When:** 2026-12-13.
- **Mac:** Mac17,7, Apple M5 Max, 128 GB, macOS 27.2.1.
- **mlx-serve:** `main` at `4d99b991`, which includes #1692 and #1752. #1727 is still open with NeedsWork. Built from source with the NAX kernels in (`--version` prints a stale 26.11.4).
- **mlx-serve weights:** `mlx-community/Qwen4-35B-A3B-oQ4e-mtp` at `b2ba2a33`, 35.2 GB. MTP is on by default, as are PLD and the GPU n-gram table.
- **Baseline (Cloudless today):** llama-server b12973 (pinned, sha verified) with `lmstudio-community/Qwen4-35B-A3B-Q4_K_M.gguf` (36.1 GB, Cloudless's pinned sha). Flags as `buildServerArgs` sets them: `--jinja -ngl 99 --flash-attn on --parallel 1 --cache-reuse 256 --cache-ram 4096`, f16 KV. No speculation: Cloudless turns ngram-mod off when the vision projector is attached, and for Qwen 4 it is.

## Verdict

mlx-serve is clearly faster than Cloudless's llama.cpp path for one long Qwen 4 chat:
- **Cold prompt processing:** 3-4x faster.
- **Decode:** 2-3x faster.
- **Memory:** about the same.
- **Follow-up first token:** already sub-second on both engines at every size. llama.cpp's own slot reuse handles one user's follow-ups well, so #1692's shared-prefix gain (aimed at several users) adds little for Cloudless.

The real gains are:
- first answers on a long paste: 1M in about 5 min instead of 21;
- typing speed: about 90-130 tok/s instead of 33-75.

1M is usable, not just possible. Every needle at 10/50/90% depth came back at every size on both engines, cold and in follow-ups.

Who it helps:
- Only Macs with 64 GB or more get to 100K+ context with this model on either engine.
- 64 GB: about 256K.
- 96-128 GB: 1M.
- 48 GB and below: under 100K or no load at all.
- M5 chips get the measured speeds. M1-M4 will be slower, mainly in prompt processing (see below).

## Results (quiet machine, load average 1-10; 32K omitted per Arya's 100K floor)

| Context | Engine | Cold first token | Follow-up first token | Decode tok/s | Peak memory | Needles |
|---|---|---|---|---|---|---|
| 128K | mlx-serve | 26-29 s | 0.10 s | 141-145 | 40 GB | 3/3 |
| 128K | llama.cpp | 83-87 s | 0.18 s | 70-75 | ~40 GB | 3/3 |
| 256K | mlx-serve | 58 s | 0.12-0.26 s | 127-137 | 43 GB | 3/3 |
| 256K | llama.cpp | 205 s | 0.25 s | 52-58 | ~43 GB | 3/3 |
| 512K | mlx-serve | 122-131 s | 0.15-0.17 s | 109-134 | 51 GB | 3/3 |
| 512K | llama.cpp | 474-486 s | 0.30 s | 45-46 | ~50 GB | 3/3 |
| 1M | mlx-serve | 286-304 s | 0.21-0.26 s | 89-122 | 61 GB | 3/3 |
| 1M | llama.cpp | 1,260 s (21 min) | 0.44 s | 33-34 | ~63 GB | 3/3 |

How the numbers were taken:
- **Load time:** a fresh server takes 4-6 s on both engines with weights in the page cache. mlx-serve's first-ever load of a new build takes about 30 s more to compile kernels.
- **Memory, mlx-serve:** process `phys_footprint`, which includes the weights.
- **Memory, llama.cpp:** 36 GB of memory-mapped weights plus the process footprint, an upper bound. The system-wide "memory used" increase reads 4-10 GB lower.
- **Swap:** stayed at 25 MB in every cell.

Extra runs:
- **mlx-serve `--no-mtp`:**
  - 128K: 112 tok/s.
  - 512K: 80-103 tok/s.
  - 1M: 55-82 tok/s.
  - MTP adds roughly 25-50%. At 1M its adaptive planner often falls back to serial rounds.
- **llama.cpp `--spec-type draft-mtp`** (b12973 can use the GGUF's own MTP head):
  - 128K: 70-71 tok/s against 70-75 without it, so no gain.
  - 32K: noisy (65-82 vs 69-77).
  - Not worth turning on.
- **mlx-serve with its own NAX lanes off** (`MLX_SERVE_DIAG=force-gpu-family-fallback=1`, still on M5):
  - 128K: 40 s cold against 26-29 s, and 110 tok/s against 141-145.
  - This is not an M1-M4 number. MLX's stock kernels still use the M5 accelerators, and the memory bandwidth is still the M5 Max's.
- **First pass:** run under load average 60-160 from other sessions, and thrown out. Decode swung 12-164 tok/s between identical runs. Decode on this stack is very sensitive to CPU contention, which matters on users' busy Macs.

## What each Mac can run (100K floor)

- **Method:** mlx-serve's own memory planner under `--gpu-ceiling-gib` set to RAM minus 16 GB, plus one real 256K run under the 48 GiB ceiling.
- **Ceilings:** 48 GiB for a 64 GB Mac, 32 GiB for 48 GB, 16 GiB for 32 GB.

| Mac RAM | Max context the planner allows | Realistic default | Notes |
|---|---|---|---|
| 128 GB | 1M | 1M (opt-in), 256K default | 61 GB peak at 1M |
| 96 GB | 1M | 512K-1M | 1M needs 61 GB of an 80 GiB ceiling (not run) |
| 64 GB | 354K | 256K | 256K ran at 43 GB under a 48 GiB ceiling; 512K (51 GB) does not fit |
| 48 GB | 27K | none | below 100K |
| 32 GB | does not load | none | the 3-bit pack is 25 GB, still too big for a 16 GiB ceiling |
| 16 GB | does not load | none | |

llama.cpp has the same memory shape (36 GB weights + KV): 256K fits on 64 GB, 512K does not.

**M1-M4 (no NAX), extrapolated, not measured.** mlx-serve issue #1512 has an M4 Max 128 GB on the same pack:
- Prefill: about 1,500 tok/s at 24K, against about 5,900 here at 30K.
- Decode: 134-142 tok/s on short prompts.

So an M4 Max should land around:
- 128K cold: 1.5-2 min.
- 1M cold: 20-30 min.
- Decode: close to M5 on short context, falling with length.
- Follow-ups: the cache reuse holds, so they stay sub-second.

M1-M3 Pro/Max will be slower again. A llama.cpp vs mlx-serve run on a non-NAX Mac is still owed. The PR's `needs-nonnax-benchmark` label is still open.

## Cloudless today (code read)

**Engines.** `AdaptiveInferenceRouter` (`apps/server/src/runtime/backendRouter.ts`) picks per request:
- **Apple MLX:** `mlx_lm.server` from a pinned `mlx-lm==0.32.2` venv; in the Store build, a bundled Python 3.12 helper. Used when the Mac is Apple silicon, MLX is installed and the model has an MLX build.
- **llama.cpp:** `llama-server` b12973. Used for everything else, and as the fallback after any MLX failure.

**Qwen 4.** `qwen4-35b-a3b` is in the catalog: 1M native, minRamGB 48, recommended 64. It is in `MLX_UNLOADABLE_MODEL_IDS`, because mlx-lm 0.32.2 has no `qwen4_moe` loader. So it always runs on llama.cpp today.

**Context.** `effectiveContextLength` (`apps/server/src/hardware/profiler.ts`) caps it by tier:
- 4K up to 10 GB.
- 8K up to 20 GB.
- 16K up to 44 GB.
- 32K above that.
- 64K on 60 GB+ workstations.

A window the person picks in the model controls (2K-1M) replaces the tier cap. So this 128 GB Mac runs Qwen 4 at 64K unless the user raises it.

## Integration plan (if we switch)

1. **Engine.** Add `MlxServeRuntime` as a third engine behind the router, with the same interface as `MlxRuntime`. It spawns `mlx-serve --model <dir> --host 127.0.0.1 --port <free> --ctx-size <window> --max-concurrent 1 --log-file <Cloudless logs> --timeout 3600`. It speaks the OpenAI API Cloudless already uses: `enable_thinking`, tools, `cached_tokens` and vision for Qwen 4. Route Qwen 4 to it when all of these hold; otherwise use llama.cpp as today:
   - arm64,
   - macOS 26.2 or later,
   - 64 GB or more,
   - pack present.
2. **Build.** Build mlx-serve from a pinned commit in Cloudless CI. The payload:
   - the binary (43 MB),
   - `libmlx`, `libmlxc`, `libllama` and `libwebp`/`libsharpyuv` (about 40 MB),
   - `mlx.metallib` (227 MB).

   That is about 310 MB unpacked, about 100 MB compressed. Do not ship ddalcu's notarized release: the Store needs our own team signature.
3. **Direct download.** Ship it under `runtime/` like the llama.cpp ladder, or fetch it on demand with a sha check.
4. **Mac App Store.** A helper app `mlxserve-arm64.app` inheriting the sandbox (`Child.entitlements`), assembled by `apps/ios/scripts/assemble-mac-store.py` like `llama-server`. Drop upstream's `disable-library-validation`, because Cloudless needs no runtime plugins. With `--log-file` set, nothing was written to `~/.mlx-serve`. Still to check in the sandbox: `model-settings.json` and the ANE cache paths.
5. **Weights.** It needs the `oQ4e-mtp` MLX pack, a new 35 GB download beside or instead of the GGUF. Cloudless's existing MLX repo for Qwen 4 (`mlx-community/Qwen4-35B-A3B-4bit`) is a different pack, and its MTP and n-gram support was not tested.
6. **Effort.**
   - Prototype behind a flag: 2-3 days.
   - Production: 7-10 days (CI build and signing for both channels, router and download plumbing, tests, Store review).
   - Then ongoing upkeep: upstream ships near daily.
7. **Lighter alternative.** Bump `mlx-lm` past `qwen4_moe` support (ml-explore/mlx-lm#2141) and drop Qwen 4 from `MLX_UNLOADABLE_MODEL_IDS`. Not measured. mlx-lm likely lacks QSA sparse attention and MTP, so expect much less of the gain.

## Open risks

- **macOS 26.2 minimum.** mlx-serve's MLX is built at deployment target 26.2. Cloudless ships for 13.3 (direct) and 14.0 (Store), so llama.cpp stays as the fallback. A lower deployment target drops the NAX kernels and was not tried.
- **Sandboxed launch never tried.** Untested: Metal kernel compiling, the GPU n-gram table mmap and `~/.mlx-serve` reads.
- **Upstream maturity.** #1692 merged with `needs-hw-test` and `needs-nonnax-benchmark` still open and CI still running. #1752 fixed a shared-prefix correctness bug the next day. #1727 (burst prefill slowdown) is still NeedsWork. `docs/known-issues.md` lists `qwen4_exp` prefix resume as "resumed, unverified". The release cadence is near daily.
- **Load sensitivity.** Decode collapsed under heavy CPU load from other apps (12-60 tok/s). Users with busy Macs will see less than this table.
- **Disk and first load.** It adds a new 35 GB pack. The first load of each new mlx-serve build spends about 30 s compiling kernels, and is longer cold from SSD.
- **One Mac.** Everything was measured on one M5 Max. No M1-M4 and no 64 GB hardware run: the 64 GB row is a ceiling emulation plus one real 256K run under it.
