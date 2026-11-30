import { expect, it } from "vitest";
import { readSse, type SseMessage } from "../api";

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
