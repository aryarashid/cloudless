import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimeScheduler } from "../routes/api.js";

const minute = 60_000;
const GiB = 1024 ** 3;
const idlePolicy = (ram = 8) => ({
  totalBytes: ram * GiB,
  availableBytes: vi.fn(async () => 0.25 * GiB),
  activeModel: vi.fn((): string | null => "swift"),
  release: vi.fn(async () => {}),
});

describe("memory pressure between requests", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([8, 16])("keeps the model warm on a %i GiB profile until memory runs low", async ram => {
    const policy = idlePolicy(ram);
    policy.availableBytes.mockResolvedValueOnce(3 * GiB);
    const schedule = createRuntimeScheduler(policy);
    await schedule(async () => {});
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(policy.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(policy.release).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4 * minute);
    expect(policy.availableBytes).toHaveBeenCalledTimes(2);
  });

  it("discards a stale reading when a new request arrives and never unloads mid-stream", async () => {
    const policy = idlePolicy();
    let resolveProbe!: (available: number) => void;
    policy.availableBytes.mockImplementationOnce(() => new Promise(resolve => { resolveProbe = resolve; }));
    const schedule = createRuntimeScheduler(policy);
    await schedule(async () => {});
    await vi.advanceTimersByTimeAsync(2 * minute);
    let finish!: () => void;
    const active = schedule(() => new Promise<void>(resolve => { finish = resolve; }));
    resolveProbe(100);
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(policy.release).not.toHaveBeenCalled();
    finish();
    await active;
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(policy.release).toHaveBeenCalledOnce();
  });

  it("serializes the next load behind an unload, even after a failed turn", async () => {
    const policy = idlePolicy();
    let finish!: () => void;
    policy.release.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const schedule = createRuntimeScheduler(policy);
    await expect(schedule(async () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
    await vi.advanceTimersByTimeAsync(2 * minute);
    const load = vi.fn(async () => "ready");
    const next = schedule(load);
    await vi.advanceTimersByTimeAsync(100);
    expect(load).not.toHaveBeenCalled();
    finish();
    await expect(next).resolves.toBe("ready");
  });
});
