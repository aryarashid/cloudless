import { describe, expect, it, vi } from "vitest";
import { openRecorderGraph } from "../dictation";

function fakeStream() {
  const track = { stop: vi.fn() };
  return { track, stream: { getTracks: () => [track] } as unknown as MediaStream };
}

function fakeContext(failAt: "source" | "processor" | null) {
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const close = vi.fn(async () => undefined);
  const context = {
    sampleRate: 48_000,
    destination: {},
    close,
    createMediaStreamSource: vi.fn(() => {
      if (failAt === "source") throw new Error("NotSupportedError");
      return node();
    }),
    createScriptProcessor: vi.fn(() => {
      if (failAt === "processor") throw new Error("NotSupportedError");
      return { ...node(), onaudioprocess: null };
    }),
    createGain: vi.fn(() => ({ ...node(), gain: { value: 1 } })),
  };
  return { close, context: context as unknown as AudioContext };
}

describe("openRecorderGraph", () => {
  it("releases the microphone and closes the context when the audio graph can't be built", () => {
    const { track, stream } = fakeStream();
    const { close, context } = fakeContext("processor");
    expect(() => openRecorderGraph(stream, () => context, () => undefined)).toThrow("NotSupportedError");
    expect(track.stop).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("releases the microphone when the audio context itself can't start", () => {
    const { track, stream } = fakeStream();
    expect(() =>
      openRecorderGraph(
        stream,
        () => {
          throw new Error("AudioContext blocked");
        },
        () => undefined,
      ),
    ).toThrow("AudioContext blocked");
    expect(track.stop).toHaveBeenCalled();
  });

  it("keeps the microphone open and the sink silent when the graph builds", () => {
    const { track, stream } = fakeStream();
    const { close, context } = fakeContext(null);
    const graph = openRecorderGraph(stream, () => context, () => undefined);
    expect(graph.sink.gain.value).toBe(0);
    expect(track.stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});
