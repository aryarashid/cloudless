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

it("explains a dropped response body without exposing the browser's transport error", async () => {
  const body = new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  await expect(api.getConversation("chat")).rejects.toMatchObject({
    name: "ApiError", status: 0,
    message: "Cloudless isn't responding right now. Give it a moment and try again.",
  });
});

it("explains malformed JSON without displaying raw parser errors", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('<html>Bad gateway</html>')));
  await expect(api.getConversation("chat")).rejects.toMatchObject({
    name: "ApiError", status: 200,
    message: "Cloudless sent an unreadable response. Please try again.",
  });
});

it("explains an unreadable dictation response without displaying raw parser errors", async () => {
  const unreadable = {
    name: "ApiError", status: 200,
    message: "Cloudless sent an unreadable response. Please try again.",
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>Bad gateway</html>")));
  await expect(api.transcribeAudio(new Uint8Array(4))).rejects.toMatchObject(unreadable);
  // Cut off after a few characters, or with nothing in it at all.
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('{"text":"hel')));
  await expect(api.transcribeAudio(new Uint8Array(4))).rejects.toMatchObject(unreadable);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("")));
  await expect(api.transcribeAudio(new Uint8Array(4))).rejects.toMatchObject(unreadable);

  const dropped = new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(dropped)));
  await expect(api.transcribeAudio(new Uint8Array(4))).rejects.toMatchObject({
    name: "ApiError", status: 0,
    message: "Cloudless isn't responding right now. Give it a moment and try again.",
  });
});

it("still reads a dictation response, passes on the server's reason and preserves cancellation", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ text: "hello there", engine: "whisper", durationMs: 12 })));
  await expect(api.transcribeAudio(new Uint8Array(4), "en")).resolves.toEqual({
    text: "hello there", engine: "whisper", durationMs: 12,
  });

  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "The speech model isn't installed." }, { status: 503 })));
  await expect(api.transcribeAudio(new Uint8Array(4))).rejects.toMatchObject({
    name: "ApiError", status: 503, message: "The speech model isn't installed.",
  });

  const error = new DOMException("The operation was aborted.", "AbortError");
  const body = new ReadableStream({ start(controller) { controller.error(error); } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  await expect(api.transcribeAudio(new Uint8Array(4))).rejects.toBe(error);
});

it("preserves cancellation while reading a successful response body", async () => {
  const error = new DOMException("The operation was aborted.", "AbortError");
  const body = new ReadableStream({ start(controller) { controller.error(error); } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  await expect(api.getConversation("chat")).rejects.toBe(error);
});

it("preserves cancellation while reading an error response body", async () => {
  const error = new DOMException("The operation was aborted.", "AbortError");
  const body = new ReadableStream({ start(controller) { controller.error(error); } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 500 })));
  await expect(api.getConversation("chat")).rejects.toBe(error);
});

it("reads the workflows found on this computer, and hides them when the server will not share the list", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({
      enabled: true,
      counts: { ready: 1, setAside: 0, folders: 1 },
      folders: [],
      workflows: [
        { id: "roasting", title: "Roasting", description: "Pick a plan apart.", source: "shared", status: "ready", enabled: true, path: "/home/sam/steps/roasting" },
      ],
    }))
    // Refused for a session with no token, and missing on a server from before this was built.
    .mockResolvedValueOnce(Response.json({ error: "Not available here." }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ error: "The list could not be read." }, { status: 500 }))
    .mockResolvedValueOnce(Response.json(["not", "a", "list"]));
  vi.stubGlobal("fetch", fetchMock);

  const found = await api.listFoundWorkflows();
  expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/api\/found-workflows$/);
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "GET" });
  expect(found?.workflows).toEqual([
    { id: "roasting", title: "Roasting", description: "Pick a plan apart.", source: "shared", status: "ready", enabled: true },
  ]);
  expect(found?.counts).toEqual({ ready: 1, setAside: 0, folders: 1 });

  // A refusal is an answer, not a failure: the section is left out.
  await expect(api.listFoundWorkflows()).resolves.toBeNull();
  await expect(api.listFoundWorkflows()).resolves.toBeNull();
  // Anything else that goes wrong is still a failure.
  await expect(api.listFoundWorkflows()).rejects.toThrow("The list could not be read.");
  await expect(api.listFoundWorkflows()).resolves.toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(5);
});
