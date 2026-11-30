import { describe, expect, it, vi } from "vitest";

import { dictationProblem, dictationSupport, joinDictation, transcriptOf } from "../dictation";
import { bundleHtml, PICTURES_NOT_BUNDLED, saveHtmlFile, selfContainedHtml } from "../download";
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

  it("is never offered inside the desktop app, which keeps the microphone locked", async () => {
    const scope = globalThis as { SpeechRecognition?: unknown };
    expect(await dictationSupport(false)).toBe("none");
    expect(await dictationSupport(true)).toBe("none");
    try {
      scope.SpeechRecognition = class {};
      expect(await dictationSupport(true)).toBe("none");
      expect(await dictationSupport(false)).toBe("browser");

      // Even a recogniser that says it can work on this computer is not asked, let alone offered.
      const available = vi.fn(async () => "available");
      scope.SpeechRecognition = Object.assign(class {}, { available });
      expect(await dictationSupport(true)).toBe("none");
      expect(available).not.toHaveBeenCalled();
      expect(await dictationSupport(false)).toBe("local");
      expect(available).toHaveBeenCalledTimes(1);

      scope.SpeechRecognition = Object.assign(class {}, { available: async () => "downloadable" });
      expect(await dictationSupport(true)).toBe("none");
      expect(await dictationSupport(false)).toBe("browser");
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

describe("saying so when a saved page could not take its pictures along", () => {
  const page = '<img src="/api/images/img_1"><img src="/api/images/img_2">';
  const packed = '<img src="data:image/png;base64,AA=="><img src="data:image/png;base64,AQ==">';
  const slow = (_html: string, signal?: AbortSignal) =>
    new Promise<string>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });

  /** Saves with the given packer and reports what was written and what the person was told. */
  async function save(html: string, inline: (html: string, signal?: AbortSignal) => Promise<string>) {
    const saved: unknown[][] = [];
    const told: string[][] = [];
    const bundled = await saveHtmlFile("page.html", html, {
      inline,
      save: (...written) => void saved.push(written),
      notify: (...words) => void told.push(words),
      timeoutMs: 10,
    });
    return { bundled, saved, told };
  }

  it("knows whether the page it hands back still leans on this app", async () => {
    expect(await bundleHtml("<p>Hi</p>", async () => "unused")).toEqual({ html: "<p>Hi</p>", bundled: true });
    expect(await bundleHtml(page, async () => packed)).toEqual({ html: packed, bundled: true });
    expect(await bundleHtml(page, async () => Promise.reject(new Error("offline")))).toEqual({ html: page, bundled: false });
    expect(await bundleHtml(page, async () => "  ")).toEqual({ html: page, bundled: false });
    expect(await bundleHtml(page, slow, 10)).toEqual({ html: page, bundled: false });
  });

  it("saves quietly when the pictures were packed in, or there were none", async () => {
    expect(await save(page, async () => packed)).toEqual({
      bundled: true,
      saved: [["page.html", packed, "text/html"]],
      told: [],
    });
    const inline = vi.fn(async () => "unused");
    expect(await save("<p>Hi</p>", inline)).toEqual({
      bundled: true,
      saved: [["page.html", "<p>Hi</p>", "text/html"]],
      told: [],
    });
    expect(inline).not.toHaveBeenCalled();
  });

  it("still saves the page, and says once that its pictures stayed behind, when packing fails or runs out of time", async () => {
    const notice = [PICTURES_NOT_BUNDLED.message, PICTURES_NOT_BUNDLED.detail];
    for (const inline of [async () => Promise.reject(new Error("offline")), async () => "", slow]) {
      expect(await save(page, inline)).toEqual({
        bundled: false,
        saved: [["page.html", page, "text/html"]],
        told: [notice],
      });
    }
    expect(PICTURES_NOT_BUNDLED.detail).toMatch(/couldn't be bundled/);
    expect(`${PICTURES_NOT_BUNDLED.message} ${PICTURES_NOT_BUNDLED.detail}`).not.toMatch(/—/);
  });

  it("says so when only some of the pictures were packed in", async () => {
    const half = '<img src="data:image/png;base64,AA=="><img src="/api/images/img_2">';
    expect(await save(page, async () => half)).toMatchObject({
      bundled: false,
      saved: [["page.html", half, "text/html"]],
      told: [[PICTURES_NOT_BUNDLED.message, PICTURES_NOT_BUNDLED.detail]],
    });
  });
});
