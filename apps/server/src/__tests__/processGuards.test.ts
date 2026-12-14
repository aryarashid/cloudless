import { createServer, request, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { guardHttpErrors, installProcessGuards } from "../processGuards.js";

async function openStream(guard: boolean): Promise<{ res: ServerResponse; close: () => Promise<void> }> {
  let resolveRes!: (res: ServerResponse) => void;
  const got = new Promise<ServerResponse>((resolve) => (resolveRes = resolve));
  const server = createServer((req, res) => {
    if (guard) guardHttpErrors(req, res);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: first\n\n");
    resolveRes(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = request({ host: "127.0.0.1", port, path: "/stream" }, (incoming) => incoming.once("data", () => client.destroy()));
  client.on("error", () => undefined);
  client.end();
  const res = await got;
  return { res, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe("server error guards", () => {
  it("an error on a reply whose client left does not escape the request handler", async () => {
    const bare = await openStream(false);
    // Without a listener an "error" event throws: from a socket callback that ends the server.
    expect(() => bare.res.emit("error", new Error("write EPIPE"))).toThrow("write EPIPE");
    await bare.close();

    const guarded = await openStream(true);
    expect(() => guarded.res.emit("error", new Error("write EPIPE"))).not.toThrow();
    expect(() => guarded.res.req.emit("error", new Error("aborted"))).not.toThrow();
    await guarded.close();
  });

  it("logs a background task that failed with nobody waiting, instead of ending the server", () => {
    const log = vi.fn();
    const before = process.listenerCount("unhandledRejection");
    installProcessGuards(log);
    installProcessGuards(log);
    expect(process.listenerCount("unhandledRejection")).toBe(before + 1);
    const reason = new Error("probe failed");
    process.emit("unhandledRejection", reason, Promise.resolve());
    expect(log).toHaveBeenCalledWith("Cloudless ignored a failed background task:", reason);
  });
});
