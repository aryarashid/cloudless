import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

/**
 * The local engine went away during a reply: its process ended, or it dropped the connection.
 * Replaces the raw "terminated" or "fetch failed" that fetch reports, which say nothing to a person.
 */
export class EngineStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineStoppedError";
  }
}

/** Connection codes that mean the engine's end of the socket is gone. */
const LOST_CONNECTION_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CLOSED"]);

/**
 * True when fetch failed because the engine's socket closed or refused, not for any other error.
 * Undici reports a refused or reset request as TypeError("fetch failed") with the socket error as
 * its cause, and a body cut off part way as TypeError("terminated"). A "fetch failed" for any
 * other cause (a bad header, say) is a bug here, not a lost engine, and keeps its own message.
 */
export function isLostEngineConnection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as { cause?: unknown }).cause as { code?: unknown; message?: unknown } | undefined;
  const code = typeof cause?.code === "string" ? cause.code : (error as { code?: unknown }).code;
  if (typeof code === "string" && LOST_CONNECTION_CODES.has(code)) return true;
  if (error instanceof TypeError && error.message === "terminated") return true;
  return typeof cause?.message === "string" && /other side closed/i.test(cause.message);
}

/** How long to wait for the engine's exit to be reported after its socket closes. */
const EXIT_GRACE_MS = 1_000;

/**
 * Says why the engine stopped answering, in words a person can act on. Waits briefly for the
 * process to exit, since the socket usually closes a moment before the exit is reported.
 */
export async function describeLostEngine(child: ChildProcess | undefined): Promise<EngineStoppedError> {
  const running = () => child !== undefined && child.exitCode === null && child.signalCode === null;
  if (running()) {
    const grace = new AbortController();
    await Promise.race([
      once(child!, "exit", { signal: grace.signal }).catch(() => undefined),
      delay(EXIT_GRACE_MS, undefined, { signal: grace.signal }).catch(() => undefined),
    ]);
    grace.abort();
  }
  if (child && !running()) {
    // The system ends a process this way when memory runs out (the macOS and Linux out-of-memory killers).
    if (child.signalCode === "SIGKILL") {
      return new EngineStoppedError(
        "The local AI engine stopped unexpectedly while writing this reply, probably because the computer ran low on memory. " +
        "Close other apps or choose a smaller model, then send your message again.",
      );
    }
    return new EngineStoppedError(
      "The local AI engine stopped unexpectedly while writing this reply. Send your message again to restart it.",
    );
  }
  return new EngineStoppedError(
    "The local AI engine lost its connection while writing this reply. Send your message again to restart it.",
  );
}

/**
 * A worker can survive sleep with a dead listener. After a minute idle, check
 * the same endpoint used at startup before sending the next generation. Only
 * the health request can time out here, so replacing the worker cannot replay
 * a prompt or tool call. Recent turns skip the extra round trip.
 */
export async function canReuseEngine(server: { port: number; lastUsedAt?: number }, signal?: AbortSignal): Promise<boolean> {
  if (server.lastUsedAt === undefined || Date.now() - server.lastUsedAt < 60_000) return true;
  const timeout = AbortSignal.timeout(2_000);
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
    void response.body?.cancel().catch(() => undefined);
    return response.status === 200;
  } catch {
    return false;
  }
}
