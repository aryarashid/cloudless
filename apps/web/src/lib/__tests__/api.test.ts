import { afterEach, expect, it, vi } from "vitest";
import { api, readSse, readVisionAvailable, type SseMessage } from "../api";

afterEach(() => vi.unstubAllGlobals());

it("offers pictures only when the server says the model can look at them", () => {
  expect(readVisionAvailable({ hardware: {}, paths: {}, visionAvailable: true })).toBe(true);
  expect(readVisionAvailable({ hardware: {}, paths: {}, visionAvailable: false })).toBe(false);
  // An older server leaves it out, and anything that is not a plain yes is a no.
  expect(readVisionAvailable({ hardware: {}, paths: {} })).toBe(false);
  expect(readVisionAvailable({ visionAvailable: "true" })).toBe(false);
  expect(readVisionAvailable(null)).toBe(false);
  expect(readVisionAvailable(undefined)).toBe(false);
});

it("says a message was taken once the server answers, and not when it turns the message away", async () => {
  const accepted = vi.fn();
  const events: string[] = [];
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response('data: {"type":"content_delta","delta":"hi"}\n\n'))
    .mockResolvedValueOnce(Response.json({ error: "Too many files" }, { status: 400 }))
    .mockRejectedValueOnce(new TypeError("unreachable")));

  await api.streamMessage("chat", { content: "one" }, (event) => {
    // The server has the message before the first word of its reply arrives.
    expect(accepted).toHaveBeenCalledTimes(1);
    events.push(event.type);
  }, undefined, accepted);
  expect(events).toEqual(["content_delta"]);

  await expect(api.streamMessage("chat", { content: "two" }, () => undefined, undefined, accepted)).rejects.toThrow("Too many files");
  await expect(api.streamMessage("chat", { content: "three" }, () => undefined, undefined, accepted)).rejects.toThrow();
  expect(accepted).toHaveBeenCalledTimes(1);
});

it("keeps event names and multiline data together across split CRLF delimiters", async () => {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of ["event: image_status\r", "\ndata: first\r", "\ndata: second\r", "\n\r", "\ndata: next\r\r"]) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
  const events: SseMessage[] = [];
  await readSse(new Response(body), event => events.push(event));
  expect(events).toEqual([{ event: "image_status", data: "first\nsecond" }, { event: "message", data: "next" }]);
});
