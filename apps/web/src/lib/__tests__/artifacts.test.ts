import type { ChatMessage } from "@cloudless/shared";
import { describe, expect, it } from "vitest";

import {
  composePreview,
  extractArtifacts,
  findArtifactByCode,
  isInlineVisual,
  isPlainLanguage,
  isProseBlock,
  isSubstantial,
  latestCode,
  parseFences,
  previousCode,
  visualTitle,
} from "../artifacts";

let clock = 0;
function assistant(content: string): ChatMessage {
  clock += 1;
  return {
    id: `m${clock}`,
    conversationId: "c1",
    role: "assistant",
    content,
    createdAt: clock,
  } as unknown as ChatMessage;
}

const lines = (count: number, prefix = "line") =>
  Array.from({ length: count }, (_value, index) => `const ${prefix}${index} = ${index};`).join("\n");

describe("parseFences", () => {
  it("reads the language and a file name from the info line", () => {
    const [block] = parseFences("Here:\n```tsx App.tsx\nexport const a = 1;\n```\n");
    expect(block).toMatchObject({ language: "tsx", filename: "App.tsx", closed: true, code: "export const a = 1;" });
  });

  it("accepts a file name as the language, a title, and a leading comment", () => {
    expect(parseFences("```styles.css\nbody{}\n```")[0]).toMatchObject({ language: "css", filename: "styles.css" });
    expect(parseFences('```cloudless-viz title="Energy mix"\n<svg></svg>\n```')[0]).toMatchObject({
      language: "cloudless-viz",
      title: "Energy mix",
    });
    expect(parseFences("```python\n# rename_photos.py\nprint(1)\n```")[0]?.filename).toBe("rename_photos.py");
  });

  it("marks a fence that is still being written and reports where it starts", () => {
    const text = "Intro\n\n```html\n<div>";
    const [block] = parseFences(text);
    expect(block).toMatchObject({ closed: false, language: "html", code: "<div>" });
    expect(text.slice(block?.start)).toMatch(/^```html/);
  });

  it("keeps a shorter fence inside a longer one", () => {
    const blocks = parseFences("````md\n```js\nx\n```\n````\n");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.code).toBe("```js\nx\n```");
  });
});

describe("extractArtifacts", () => {
  it("ignores passing snippets, plain text and the user's own code", () => {
    const user = { ...assistant("```js\n" + lines(20) + "\n```"), role: "user" } as ChatMessage;
    const found = extractArtifacts([
      user,
      assistant("```js\nconst a = 1;\n```\n```text\n" + lines(12) + "\n```\n```\n" + lines(12) + "\n```"),
    ]);
    expect(found).toEqual([]);
  });

  it("turns a rewritten named file into a second version", () => {
    const first = lines(8);
    const second = `${lines(8)}\nconst extra = true;`;
    const found = extractArtifacts([
      assistant("```ts timer.ts\n" + first + "\n```"),
      assistant("Updated:\n```ts timer.ts\n" + second + "\n```"),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ filename: "timer.ts", named: true, kind: "code" });
    expect(found[0]?.versions).toHaveLength(2);
    expect(previousCode(found[0]!)).toBe(first);
    expect(latestCode(found[0]!)).toBe(second);
  });

  it("matches an unnamed rewrite by its text and keeps unrelated blocks apart", () => {
    const first = lines(10);
    const rewrite = `${lines(10)}\nconsole.log("done");`;
    const other = lines(10, "other");
    const found = extractArtifacts([
      assistant("```python\n" + first + "\n```"),
      assistant("```py\n" + rewrite + "\n```\n\n```python\n" + other + "\n```"),
    ]);
    expect(found.map((artifact) => artifact.filename)).toEqual(["script.py", "script-2.py"]);
    expect(found[0]?.versions).toHaveLength(2);
    expect(found[1]?.versions).toHaveLength(1);
  });

  it("adopts a file name given on a later rewrite without changing the id", () => {
    const found = extractArtifacts([
      assistant("```js\n" + lines(9) + "\n```"),
      assistant("```js app.js\n" + lines(9) + "\nstart();\n```"),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: "code:snippet.js", filename: "app.js", named: true });
  });

  it("keeps visuals of any length and names them after their title", () => {
    const found = extractArtifacts([
      assistant('```cloudless-viz\n<h2>Renewable growth</h2><svg viewBox="0 0 10 10"></svg>\n```'),
      assistant("```svg\n<svg><title>Lighthouse</title></svg>\n```"),
    ]);
    expect(found.map((artifact) => [artifact.kind, artifact.filename, artifact.title])).toEqual([
      ["viz", "renewable-growth.html", "Renewable growth"],
      ["svg", "lighthouse.svg", "Lighthouse"],
    ]);
    expect(found.some(isSubstantial)).toBe(false);
  });

  it("finds an artifact from the code a block shows", () => {
    const code = lines(7);
    const found = extractArtifacts([assistant("```go main.go\n" + code + "\n```")]);
    expect(findArtifactByCode(found, `${code}\n`)?.filename).toBe("main.go");
  });

  it("opens the Workbench for a page or a real file, not for a short helper", () => {
    const found = extractArtifacts([
      assistant(
        "```html\n<!doctype html><html><body><button>Start</button>\n<p>Timer</p></body></html>\n```\n" +
          "```ts short.ts\n" + lines(7) + "\n```\n```ts long.ts\n" + lines(30, "long") + "\n```",
      ),
    ]);
    expect(found.map(isSubstantial)).toEqual([true, false, true]);
  });
});

describe("visuals", () => {
  it("draws charts inline but leaves plain pages as code", () => {
    expect(isInlineVisual("cloudless-viz", "<div>hi</div>")).toBe(true);
    expect(isInlineVisual("svg", "<svg></svg>")).toBe(true);
    expect(isInlineVisual("html", "<canvas id=c></canvas><script>draw()</script>")).toBe(true);
    expect(isInlineVisual("html", "<style>.bar{}</style><div class=bar>Bar chart</div>")).toBe(true);
    expect(isInlineVisual("html", "<form><input name=email></form>")).toBe(false);
    expect(isInlineVisual("python", "print('chart')")).toBe(false);
  });

  it("reads a title and drops the markup inside it", () => {
    expect(visualTitle("<title>Sales &amp; costs</title>")).toBe("Sales & costs");
    expect(visualTitle("<h1>Hello <em>there</em></h1>")).toBe("Hello there");
    expect(visualTitle("<div></div>")).toBeNull();
  });

  it("folds sibling stylesheets and scripts into a page", () => {
    const found = extractArtifacts([
      assistant(
        '```html index.html\n<html><head><link rel="stylesheet" href="./styles.css"></head>' +
          '<body><script src="app.js" defer></script><script src="https://cdn.example/x.js"></script></body></html>\n```\n' +
          "```css styles.css\n" + Array.from({ length: 6 }, (_v, i) => `.a${i}{color:red}`).join("\n") + "\n```\n" +
          "```js app.js\n" + lines(6) + '\nconst tag = "</script>";\n```',
      ),
    ]);
    const page = composePreview(found[0]!, found);
    expect(page).toContain("<style>\n.a0{color:red}");
    expect(page).toContain("const line0 = 0;");
    expect(page).toContain('"<\\/script>"');
    expect(page).not.toContain('src="app.js"');
    expect(page).toContain("https://cdn.example/x.js");
  });
});

describe("plain text, Markdown and chart blocks", () => {
  const prose = [
    "Dear team,",
    "",
    "Thank you for the work you put into the launch this week. It went better than any of us hoped,",
    "and the notes from our first customers have been warm and specific about what they liked.",
    "",
    "Next week we will look at the feedback together and decide what to take on first.",
    "Please bring one thing you would change and one thing you would keep exactly as it is.",
    "",
    "With thanks,",
    "Sam",
  ].join("\n");

  const chart = JSON.stringify(
    {
      type: "line",
      title: "Renewable capacity",
      labels: ["2010", "2012", "2014", "2016", "2018", "2020", "2022", "2024"],
      series: [
        { name: "Solar", values: [40, 100, 180, 300, 490, 720, 1050, 1600] },
        { name: "Wind", values: [180, 280, 370, 470, 560, 730, 900, 1100] },
      ],
      takeaway: "Solar overtook wind after 2022.",
    },
    null,
    2,
  );

  it("knows which languages are words, not code", () => {
    for (const language of ["text", "TXT", "plaintext", "md", "markdown", "cloudless-chart", "chart"]) {
      expect(isPlainLanguage(language)).toBe(true);
    }
    for (const language of ["ts", "tsx", "py", "html", "css", "sql", "sh", "rs", "go", "json", "yaml", "svg"]) {
      expect(isPlainLanguage(language)).toBe(false);
    }
  });

  it("wraps labelled text and unlabelled prose, and leaves code alone", () => {
    expect(isProseBlock("text", prose)).toBe(true);
    expect(isProseBlock("markdown", "# Title\n\nSome words.")).toBe(true);
    expect(isProseBlock("", prose)).toBe(true);
    expect(isProseBlock("", lines(12))).toBe(false);
    expect(isProseBlock("ts", prose)).toBe(false);
    expect(isProseBlock("", "npm install\nnpm run build\nnpm test")).toBe(false);
    expect(isProseBlock("", "brew install node\nnpm install -g pnpm\npnpm install --frozen-lockfile")).toBe(false);
    expect(isProseBlock("", "src/\n  index.ts\n  lib/\n    utils.ts")).toBe(false);
    expect(isProseBlock("", "Name      Age   City\nAda       36    London\nGrace     45    New York")).toBe(false);
    expect(
      isProseBlock("", "A short note that is long enough to run past the right edge of a narrow code block."),
    ).toBe(true);
  });

  it("never opens the Workbench for text, Markdown or a chart", () => {
    for (const language of ["text", "plaintext", "txt", "md", "markdown", ""]) {
      const fence = "```" + language + "\n" + prose + "\n```";
      expect(extractArtifacts([assistant(`Here is the letter.\n\n${fence}`)])).toEqual([]);
    }
    for (const language of ["cloudless-chart", "chart"]) {
      const fence = "```" + language + "\n" + chart + "\n```";
      expect(extractArtifacts([assistant(`Here is the chart.\n\n${fence}`)])).toEqual([]);
    }
  });

  it("still opens the Workbench for real code", () => {
    const fence = "```ts\n" + lines(20) + "\n```";
    const artifacts = extractArtifacts([assistant(fence)]);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.kind).toBe("code");
  });

  it("does not draw a chart block as an inline visual", () => {
    expect(isInlineVisual("cloudless-chart", chart)).toBe(false);
  });
});
