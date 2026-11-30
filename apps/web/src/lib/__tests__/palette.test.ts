import { describe, expect, it, vi } from "vitest";

import { dictationProblem, dictationSupport, joinDictation, transcriptOf } from "../dictation";
import { selfContainedHtml } from "../download";
import { matchScore, rankMatches } from "../paletteSearch";

describe("command palette search", () => {
  it("needs every typed word to appear somewhere", () => {
    expect(matchScore("trip plan", "Plan a trip to Lisbon")).toBeGreaterThan(0);
    expect(matchScore("trip budget", "Plan a trip to Lisbon")).toBe(0);
    expect(matchScore("trip budget", "Plan a trip to Lisbon", "a budget of 900")).toBeGreaterThan(0);
  });

  it("ignores case and accents", () => {
    expect(matchScore("resume", "Résumé review")).toBeGreaterThan(0);
    expect(matchScore("RÉSUMÉ", "resume review")).toBeGreaterThan(0);
  });

  it("puts a title that starts with the words ahead of one that only contains them", () => {
    const rows = ["Subthemes list", "Notes on theme colours", "Theme ideas", "Unrelated"];
    expect(rankMatches("theme", rows, (title) => ({ title }))).toEqual([
      "Theme ideas",
      "Notes on theme colours",
      "Subthemes list",
    ]);
  });

  it("keeps the order it was given when nothing is typed or rows tie", () => {
    const rows = ["b chat", "a chat"];
    expect(rankMatches("  ", rows, (title) => ({ title }))).toEqual(rows);
    expect(rankMatches("chat", rows, (title) => ({ title }))).toEqual(rows);
  });
});

describe("dictation", () => {
  it("joins spoken words to typed ones with exactly one space", () => {
    expect(joinDictation("", "hello")).toBe("hello");
    expect(joinDictation("Dear Sam,", "hello")).toBe("Dear Sam, hello");
    expect(joinDictation("Dear Sam, ", "hello")).toBe("Dear Sam, hello");
    expect(joinDictation("typed", "")).toBe("typed");
  });

  it("reads everything heard so far as one tidy line", () => {
    const results = [
      { isFinal: true, 0: { transcript: "Hello  there" } },
      { isFinal: false, 0: { transcript: " how are" } },
    ];
    expect(transcriptOf(results)).toBe("Hello there how are");
    expect(transcriptOf([])).toBe("");
  });

  it("says nothing when listening simply ends, and explains a blocked microphone", () => {
    expect(dictationProblem("aborted")).toBeNull();
    expect(dictationProblem("no-speech")).toBeNull();
    expect(dictationProblem("not-allowed")).toMatch(/microphone/);
    expect(dictationProblem("anything-else")).toMatch(/Try again/);
  });

  it("is offered inside the desktop app only when speech stays on this computer", async () => {
    const scope = globalThis as { SpeechRecognition?: unknown };
    expect(await dictationSupport(false)).toBe("none");
    try {
      scope.SpeechRecognition = class {};
      expect(await dictationSupport(true)).toBe("none");
      expect(await dictationSupport(false)).toBe("browser");
      scope.SpeechRecognition = Object.assign(class {}, { available: async () => "available" });
      expect(await dictationSupport(true)).toBe("local");
      scope.SpeechRecognition = Object.assign(class {}, { available: async () => "downloadable" });
      expect(await dictationSupport(true)).toBe("none");
    } finally {
      delete scope.SpeechRecognition;
    }
  });
});

describe("saving a page as one file", () => {
  const page = '<img src="/api/images/img_1">';

  it("leaves a page with no local pictures alone", async () => {
    const inline = vi.fn(async () => "changed");
    expect(await selfContainedHtml("<p>Hi</p>", inline)).toBe("<p>Hi</p>");
    expect(inline).not.toHaveBeenCalled();
  });

  it("packs the pictures in when the app can", async () => {
    expect(await selfContainedHtml(page, async () => '<img src="data:image/png;base64,AA==">')).toBe(
      '<img src="data:image/png;base64,AA==">',
    );
  });

  it("saves the page as it was when packing fails, answers with nothing, or takes too long", async () => {
    expect(await selfContainedHtml(page, async () => Promise.reject(new Error("offline")))).toBe(page);
    expect(await selfContainedHtml(page, async () => "  ")).toBe(page);
    const slow = (_html: string, signal?: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    expect(await selfContainedHtml(page, slow, 10)).toBe(page);
  });
});
