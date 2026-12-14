import type { IncomingMessage, ServerResponse } from "node:http";

const ignore = () => undefined;

/**
 * A client that disconnects mid-reply can make a request or response emit "error". An "error" event
 * with no listener throws, and from an event handler that ends the whole server, so every running chat
 * would stop because one browser tab closed. The request handler still sees the failure through its
 * own reads and writes; these listeners only keep it from escaping as an uncaught exception.
 */
export function guardHttpErrors(req: IncomingMessage, res: ServerResponse): void {
  req.on("error", ignore);
  res.on("error", ignore);
}

let installed = false;

/**
 * Node ends the process on a promise rejection nobody handled. For Cloudless that is a background task
 * failing (a probe, a cleanup, a stream that closed early), not a broken server, so it is logged and the
 * server keeps answering. Uncaught exceptions keep Node's default: the process exits and the desktop
 * app restarts it.
 */
export function installProcessGuards(log: (message: string, error: unknown) => void = console.error): void {
  if (installed) return;
  installed = true;
  process.on("unhandledRejection", (reason) => log("Cloudless ignored a failed background task:", reason));
}
