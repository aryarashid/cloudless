import { describe, expect, it } from "vitest";
import { buildServerArgs, parseRuntimeFeatures, type ServerArgsInput } from "../runtime/llamaRuntime.js";

// Help lines copied from llama-server b12973, the pinned Apple silicon runtime.
const CURRENT_HELP = `
-fa,   --flash-attn [on|off|auto]       set Flash Attention use ('on', 'off', or 'auto', default: 'auto')
-np,   --parallel N                     number of server slots (default: -1, -1 = auto)
--cache-reuse N                         min chunk size to attempt reusing from the cache via KV shifting
-cram, --cache-ram N                    set the maximum cache size in MiB (default: 8192, -1 - no limit, 0 - disable)
--mmproj FILE                           path to a multimodal projector file. see tools/mtmd/README.md
--api-key KEY                           API key to use for authentication, multiple keys can be provided as a
--no-webui                              Disable the Web UI (default: enabled)
--spec-type none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,draft-dspark,draft-dflash2,draft-lilicorr,ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod,ngram-cache
                                        comma-separated list of types of speculative decoding to use (default:
                                        none)
--spec-ngram-mod-n-min N                minimum number of ngram tokens to use for ngram-based speculative
--spec-ngram-mod-n-match N              ngram-mod lookup length (default: 24)
`;

// An older build: the n-gram flags exist, but --spec-type has no ngram-mod value.
const OLDER_HELP = `
--flash-attn [on|off|auto]              set Flash Attention use
--parallel N                            number of server slots
--spec-type [none|ngram-cache|ngram-simple|ngram-map-k]
                                        type of speculative decoding to use when no draft model is provided
--spec-ngram-mod-n-min N                minimum number of ngram tokens (unused here)
`;

function input(overrides: Partial<ServerArgsInput> = {}): ServerArgsInput {
  return {
    modelPath: "/models/m.gguf",
    mmprojPath: null,
    port: 1234,
    contextSize: 8192,
    tier: "performance",
    gpuOffload: true,
    backend: "metal",
    backendConfirmed: true,
    features: parseRuntimeFeatures(CURRENT_HELP),
    ...overrides,
  };
}

const specTypeOf = (args: string[]) => {
  const at = args.indexOf("--spec-type");
  return at === -1 ? null : args[at + 1];
};

describe("draftless speculative decoding", () => {
  it("reads ngram-mod support from the --spec-type value list only", () => {
    expect(parseRuntimeFeatures(CURRENT_HELP).ngramModSpeculation).toBe(true);
    expect(parseRuntimeFeatures(OLDER_HELP).ngramModSpeculation).toBe(false);
    expect(parseRuntimeFeatures("").ngramModSpeculation).toBe(false);
    // A short alias before the flag still counts; a longer value with the same start does not.
    expect(parseRuntimeFeatures("-st,   --spec-type none,ngram-mod,ngram-cache\n").ngramModSpeculation).toBe(true);
    expect(parseRuntimeFeatures("--spec-type none,ngram-mod-v2,ngram-cache\n").ngramModSpeculation).toBe(false);
    expect(parseRuntimeFeatures(CURRENT_HELP).ngramModMatch).toBe(true);
    expect(parseRuntimeFeatures(OLDER_HELP).ngramModMatch).toBe(false);
  });

  it("leaves the match length at the server default when the build lacks the flag", () => {
    const features = { ...parseRuntimeFeatures(CURRENT_HELP), ngramModMatch: false };
    const args = buildServerArgs(input({ features }));
    expect(specTypeOf(args)).toBe("ngram-mod");
    expect(args).not.toContain("--spec-ngram-mod-n-match");
  });

  it("turns ngram-mod on for Metal, CUDA and a confirmed CPU build", () => {
    expect(specTypeOf(buildServerArgs(input({ backend: "metal" })))).toBe("ngram-mod");
    expect(specTypeOf(buildServerArgs(input({ backend: "cuda" })))).toBe("ngram-mod");
    // A downloaded CPU build: Intel Macs and PCs without a usable GPU.
    expect(specTypeOf(buildServerArgs(input({ backend: "cpu", gpuOffload: false })))).toBe("ngram-mod");
    // A CUDA machine whose CUDA download failed and fell back to the CPU build.
    expect(specTypeOf(buildServerArgs(input({ backend: "cpu", gpuOffload: true })))).toBe("ngram-mod");
  });

  it("keeps it off where checking guesses is not measured or the build lacks it", () => {
    // A PATH build on a machine without a GPU may still be a Vulkan build.
    expect(specTypeOf(buildServerArgs(input({ backend: "cpu", gpuOffload: false, backendConfirmed: false })))).toBeNull();
    expect(specTypeOf(buildServerArgs(input({ backend: "vulkan" })))).toBeNull();
    expect(specTypeOf(buildServerArgs(input({ backend: "rocm" })))).toBeNull();
    expect(specTypeOf(buildServerArgs(input({ gpuOffload: false })))).toBeNull();
    expect(specTypeOf(buildServerArgs(input({ features: parseRuntimeFeatures(OLDER_HELP) })))).toBeNull();
    // A PATH build on an NVIDIA machine may not be a CUDA build.
    expect(specTypeOf(buildServerArgs(input({ backend: "cuda", backendConfirmed: false })))).toBeNull();
    // Vision projector loaded: keep the load that works everywhere.
    const vision = buildServerArgs(input({ mmprojPath: "/models/p.gguf" }));
    expect(vision).toContain("--mmproj");
    expect(specTypeOf(vision)).toBeNull();
  });

  it("keeps the other launch flags as they were", () => {
    expect(buildServerArgs(input())).toEqual([
      "--model", "/models/m.gguf",
      "--host", "127.0.0.1",
      "--port", "1234",
      "--ctx-size", "8192",
      "--jinja",
      "-ngl", "99",
      "--flash-attn", "on",
      "--parallel", "1",
      "--cache-reuse", "256",
      "--cache-ram", "2048",
      "--spec-type", "ngram-mod",
      "--spec-ngram-mod-n-match", "32",
      "--no-webui",
    ]);
  });
});
