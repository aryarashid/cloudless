import type { UpdateState } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import { updatePill, updateStatusLine } from "../updates";

describe("updatePill", () => {
  it("stays out of the way when there is nothing to install", () => {
    const quiet: (UpdateState | null)[] = [
      null,
      { status: "idle" },
      { status: "checking" },
      { status: "up-to-date", version: "1.2.0" },
      { status: "error", message: "Could not check for updates. Try again later." },
    ];
    for (const state of quiet) expect(updatePill(state)).toBeNull();
  });

  it("says an update is available and can be pressed", () => {
    const pill = updatePill({ status: "available", version: "1.3.0" });
    expect(pill?.label).toBe("Update available");
    expect(pill?.detail).toContain("Cloudless 1.3.0");
    expect(pill?.actionable).toBe(true);
  });

  it("passes on the reason when the update has to be fetched by hand", () => {
    const pill = updatePill({ status: "available", version: "1.3.0", message: "Download the update from GitHub Releases." });
    expect(pill?.detail).toBe("Download the update from GitHub Releases.");
  });

  it("shows progress while downloading and cannot be pressed", () => {
    expect(updatePill({ status: "downloading", version: "1.3.0", progress: 41.6 })).toMatchObject({
      label: "Downloading update 42%",
      actionable: false,
    });
    expect(updatePill({ status: "downloading", progress: 0 })?.label).toBe("Downloading update");
  });

  it("asks for a restart once the update is ready", () => {
    expect(updatePill({ status: "ready", version: "1.3.0", progress: 100 })).toMatchObject({
      label: "Restart to update",
      actionable: true,
    });
  });
});

describe("updateStatusLine", () => {
  it("names the current version when nothing is known yet", () => {
    expect(updateStatusLine(null, "1.2.0")).toBe("You have Cloudless 1.2.0.");
    expect(updateStatusLine({ status: "idle" }, undefined)).toBe("You have Cloudless.");
  });

  it("describes each state in one line", () => {
    expect(updateStatusLine({ status: "checking" }, "1.2.0")).toBe("Checking for updates…");
    expect(updateStatusLine({ status: "up-to-date", version: "1.2.0" }, "1.2.0")).toBe(
      "Cloudless 1.2.0 is the latest version.",
    );
    expect(updateStatusLine({ status: "available", version: "1.3.0" }, "1.2.0")).toBe("Cloudless 1.3.0 is available.");
    expect(updateStatusLine({ status: "downloading", version: "1.3.0", progress: 50 }, "1.2.0")).toBe(
      "Downloading version 1.3.0 50%…",
    );
    expect(updateStatusLine({ status: "ready", version: "1.3.0" }, "1.2.0")).toBe(
      "Cloudless 1.3.0 is ready. Restart to finish.",
    );
  });

  it("prefers what the desktop app said went wrong", () => {
    expect(updateStatusLine({ status: "error", message: "No connection." }, "1.2.0")).toBe("No connection.");
    expect(updateStatusLine({ status: "error" }, "1.2.0")).toBe("Could not check for updates. Try again later.");
  });
});
