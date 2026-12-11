import { describe, expect, it } from "vitest";
import type { ModelRole, ModelState } from "@cloudless/shared";
import { getModelDefinition } from "../models/catalog.js";
import { detectImageIntent } from "../runtime/imageRuntime.js";
import { routePrompt, SYSTEM_GUIDANCE, type RoutePromptInput } from "../runtime/promptRouter.js";

function installed(id: string, recommendedRole: ModelRole | null = null): ModelState {
  const definition = getModelDefinition(id)!;
  return {
    definition,
    recommended: recommendedRole !== null,
    recommendedRole,
    status: "installed",
    downloadedBytes: definition.sizeBytes,
    totalBytes: definition.sizeBytes,
    progress: 1,
    speedBytesPerSec: 0,
    etaSeconds: null,
    error: null,
    isActive: false,
    isLoading: false,
    localPath: `/models/${definition.hfFile}`,
  };
}

/** The standard-tier trio, as the model manager labels it. */
const TRIO = [installed("qwen3.5-2b", "fast"), installed("gemma4-e4b", "balanced"), installed("qwen3.5-9b", "smart")];

function route(content: string, overrides: Partial<RoutePromptInput> = {}) {
  return routePrompt({
    content,
    hasAttachments: false,
    hasWorkspace: false,
    installedModels: TRIO,
    selectedModelId: null,
    ...overrides,
  });
}

describe("routePrompt intent", () => {
  it.each([
    ["hi there!", "chat"],
    ["What's the capital of France?", "chat"],
    ["Explain the plot of Inception", "chat"],
    ["What is a pie chart?", "chat"],
    ["Explain how a scatter plot works", "chat"],
    ["Write a thank-you note to my neighbor for watering my plants.", "writing"],
    ["Write a thank-you note to Alex for making the chart.", "writing"],
    ["Write a thank-you note to my team for the app launch", "writing"],
    ["Draft an email to my landlord about the broken heater", "writing"],
    ["Make this sound more professional: hey can u send the file", "writing"],
    ["Write a blog post about React hooks", "writing"],
    ["Make a bar chart of US solar capacity from 2010 to 2024", "chart"],
    ["Show me a pie chart of my monthly budget: rent 1500, food 600, fun 300", "chart"],
    ["Compare EV sales across countries over the years", "chart"],
    ["Plot revenue by quarter for 2023", "chart"],
    ["Write matplotlib code to plot sales by month", "coding"],
    ["Write a Python script that emails me every morning", "coding"],
    ["Build a landing page for my bakery", "coding"],
    ["Fix this bug: TypeError: cannot read properties of undefined", "coding"],
    ["Generate an image of a cat in a spacesuit", "image"],
    ["Draw a picture of a pie on a windowsill", "image"],
    ["What is 17*23?", "reasoning"],
    ["Prove that the square root of 2 is irrational", "reasoning"],
    ["What are the tradeoffs between Postgres and MongoDB for a chat app?", "reasoning"],
  ] as const)("%s -> %s", (content, intent) => {
    expect(route(content).intent).toBe(intent);
  });

  it("keeps questions about a linked folder as questions", () => {
    for (const content of [
      "what does this do?", "What does the parseConfig function do?", "How do I run the tests?", "Why does the build take so long?",
      "Explain how the router works", "Where is the login handled?", "Could you explain how the router works?", "is there a bug in auth.ts?",
      "What does this do? I am new to the project.",
      "which file sets up the database?", "Hi", "thanks!",
    ]) {
      expect(route(content, { hasWorkspace: true }).intent, content).not.toBe("coding");
    }
    expect(route("Summarize the README", { hasWorkspace: true }).intent).toBe("writing");
  });

  it("still routes action requests in a linked folder as coding", () => {
    for (const content of [
      "fix the login bug", "Change the header color to blue", "add a dark mode toggle", "run the tests", "Build the project",
      "refactor the auth module", "test the parser", "Can you fix the failing test?", "Could you add input validation to the signup form?",
      "please update the README with the new setup steps", "rename getUser to fetchUser everywhere", "remove the unused imports",
      "write tests for utils.ts", "The tests fail with a TypeError", "the signup page is broken", "make the header sticky",
    ]) {
      expect(route(content, { hasWorkspace: true }).intent, content).toBe("coding");
    }
  });

  it("lets charts and pictures keep their own intent in a linked folder unless they ask for work there", () => {
    expect(route("Show me a chart of US solar capacity from 2010 to 2024", { hasWorkspace: true }).intent).toBe("chart");
    expect(route("Draw a picture of a cat in a spacesuit", { hasWorkspace: true }).intent).toBe("image");
    expect(route("add a chart of signups to the dashboard page", { hasWorkspace: true }).intent).toBe("coding");
    expect(route("add a hero image to the landing page", { hasWorkspace: true }).intent).toBe("coding");
  });

  it("does not treat the same action words as coding without a folder", () => {
    expect(route("run the numbers on my budget for me").intent).not.toBe("coding");
    expect(route("Change the tone of this paragraph").intent).not.toBe("coding");
  });

  it("answers folder questions with a model that can use tools, not the smallest one", () => {
    expect(route("what does this do?", { hasWorkspace: true }).resolvedModelId).toBe("gemma4-e4b");
    expect(route("hi there!").resolvedModelId).toBe("qwen3.5-2b");
    expect(route("refactor the auth module across the codebase", { hasWorkspace: true }).resolvedModelId).toBe("qwen3.5-9b");
  });

  it("keeps chart and coding guidance on targeted edit follow-ups without hijacking plain questions or prose", () => {
    expect(route("Add 2025 and switch the colors", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Make the title blue", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Make it more colorful", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Make it less cluttered", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Add hydro too", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Remove wind", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Sort by value", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Now do the same for Germany", { previousAssistantHadChart: true }).intent).toBe("chart");
    expect(route("Make the title blue", { previousAssistantHadChart: true, hasWorkspace: true }).intent).toBe("chart");
    expect(route("Make the reset button smaller", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("Make it more colorful", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("Make it less cluttered", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("Add a pause button", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("Also add dark mode", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("Add keyboard shortcuts", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("It doesn't work when I click start", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("Why isn't the reset button working?", { previousAssistantHadCode: true }).intent).toBe("coding");
    expect(route("What does line 12 do?", { previousAssistantHadCode: true }).intent).toBe("coding");
    // Negative cases: plain questions and unrelated prose/notes must NOT inherit chart or coding.
    expect(route("Thanks!", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Why did wind change so little after 2020?", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Can you add some context to this?", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Which source should I include?", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Add a thank-you note for the neighbor", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Update: the meeting moved to 3", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Make it to dinner on time", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("The bar was closed", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Lets get a pie after this", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("This area grew quietly", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Add 2025 guests to dinner", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Remove the takeaway and explain it in prose instead", { previousAssistantHadChart: true }).intent).toBe("chat");
    expect(route("Add a pause button", { previousAssistantHadChart: true }).intent).not.toBe("chart");
    expect(route("Remove the header", { previousAssistantHadChart: true }).intent).not.toBe("chart");
    expect(route("Drop the mic", { previousAssistantHadChart: true }).intent).not.toBe("chart");
    expect(route("How do I fix my sleep schedule?", { previousAssistantHadCode: true }).intent).toBe("chat");
    expect(route("Why is the train running late?", { previousAssistantHadCode: true }).intent).toBe("chat");
    expect(route("Why is it running late?", { previousAssistantHadCode: true }).intent).toBe("chat");
    expect(route("Why did the app store reject my app?", { previousAssistantHadCode: true }).intent).toBe("chat");
    expect(route("What is the state of the art in batteries?", { previousAssistantHadCode: true }).intent).toBe("chat");
    expect(route("What is the style of this poem?", { previousAssistantHadCode: true }).intent).toBe("chat");
    expect(route("Make it to dinner on time", { previousAssistantHadCode: true }).intent).toBe("chat");
    // "in R&D" must not trigger the "in R" code rule.
    expect(route("Chart our spending in R&D from 2020 to 2024").intent).toBe("chart");
  });

  it("keeps the active model sticky on short follow-up edits and code-doc follow-ups in Auto mode", () => {
    const first = route("Add 2025 and switch the colors", {
      previousAssistantHadChart: true,
      previousModelId: "qwen3.5-9b",
    });
    expect(first.intent).toBe("chart");
    expect(first.resolvedModelId).toBe("qwen3.5-9b");

    const readme = route("Now write a short README for it", {
      previousAssistantHadCode: true,
      previousModelId: "qwen3.5-9b",
    });
    expect(readme.intent).toBe("writing");
    expect(readme.resolvedModelId).toBe("qwen3.5-9b");
  });

  it("keeps the working model when the person says keep going or continue", () => {
    // The first two are what the Keep going and Continue buttons send. The paused reply ended in prose.
    for (const content of ["Keep going.", "Continue where you left off.", "keep going", "Continue", "Go on!", "please continue"]) {
      const inFolder = route(content, { hasWorkspace: true, previousAssistantHadCode: false, previousModelId: "qwen3.5-9b" });
      expect(inFolder.resolvedModelId, content).toBe("qwen3.5-9b");
      expect(route(content, { previousModelId: "qwen3.5-9b" }).resolvedModelId, content).toBe("qwen3.5-9b");
    }
    // A longer message that only starts the same way is a new request.
    expect(route("Continue the story about the dragon", { previousModelId: "qwen3.5-9b" }).resolvedModelId).toBe("qwen3.5-2b");
    expect(route("Go on a walk with me through the plot", { previousModelId: "qwen3.5-9b" }).resolvedModelId).toBe("qwen3.5-2b");
    // With no earlier model there is nothing to keep, and after a code reply it still thinks.
    expect(route("Keep going.").resolvedModelId).toBe("qwen3.5-2b");
    expect(route("Keep going.", { previousAssistantHadCode: true, previousModelId: "gemma4-e4b" })).toMatchObject({
      intent: "coding", resolvedModelId: "qwen3.5-9b", enableThinking: true,
    });
  });

  it("forces image mode, and never makes images in chat mode or from attachments", () => {
    const forced = route("a lighthouse at dusk, watercolor", { mode: "image" });
    expect(forced.intent).toBe("image");
    expect(forced.imagePrompt).toBe("a lighthouse at dusk, watercolor");
    expect(route("Generate an image of a cat in a spacesuit").imagePrompt).toBe("a cat in a spacesuit");
    expect(route("Generate an image of a cat in a spacesuit", { mode: "chat" }).intent).not.toBe("image");
    expect(route("Generate an image of a cat in a spacesuit", { hasAttachments: true }).intent).not.toBe("image");
  });

  it("routes in well under 5 ms, even for a long paste", () => {
    const paste = `Summarize this:\n${"lorem ipsum dolor sit amet ".repeat(4000)}`;
    const start = performance.now();
    for (let i = 0; i < 50; i += 1) route(paste);
    expect((performance.now() - start) / 50).toBeLessThan(5);
  });
});

describe("routePrompt guidance", () => {
  it("never gives a thank-you note chart, code or CSS-formatting instructions beyond the plain prose rules", () => {
    const result = route("Write a thank-you note to my neighbor for watering my plants.");
    expect(result.systemGuidance).toBe(SYSTEM_GUIDANCE.writing);
    expect(result.systemGuidance).not.toContain("cloudless-chart");
    expect(result.systemGuidance).not.toContain("```");
    expect(result.systemGuidance).not.toMatch(/var\(--|svg|html/i);
    expect(result.systemGuidance).toContain("Never wrap letters, notes, emails, or ordinary prose in code blocks");
  });

  it("asks charts for a cloudless-chart JSON block, not raw SVG", () => {
    const { systemGuidance } = route("Make a bar chart of US solar capacity from 2010 to 2024");
    expect(systemGuidance).toContain("```cloudless-chart");
    expect(systemGuidance).toContain("exact same length as labels");
    expect(systemGuidance).toContain("use a verifiable source when available or ask for the data");
    expect(systemGuidance).toContain("Never add a calendar year unless supplied.");
    expect(systemGuidance).toContain("Do NOT hand-code raw SVG or HTML");
  });

  it("asks coding for filenames on code fences and reasoning to verify its work", () => {
    expect(route("Build a landing page for my bakery").systemGuidance).toContain("filename on the code fence");
    expect(route("Prove that the square root of 2 is irrational").systemGuidance).toContain("step by step");
  });
});

describe("routePrompt thinking", () => {
  it("thinks for reasoning and hard coding, and answers at once otherwise", () => {
    expect(route("What is 17*23?").enableThinking).toBe(true);
    expect(route("Debug why my recursive function overflows the stack").enableThinking).toBe(true);
    expect(route("Write a function that reverses a string").enableThinking).toBe(false);
    expect(route("hi there!").enableThinking).toBe(false);
    expect(route("Write a thank-you note to my neighbor for watering my plants.").enableThinking).toBe(false);
    expect(route("Make a bar chart of US solar capacity from 2010 to 2024").enableThinking).toBe(false);
  });

  it("never thinks on a model that can't", () => {
    const noReasoning = { ...installed("qwen3.5-9b", "smart") };
    noReasoning.definition = { ...noReasoning.definition, supportsReasoning: false };
    expect(route("What is 17*23?", { installedModels: [noReasoning] }).enableThinking).toBe(false);
  });
});

describe("routePrompt Auto model", () => {
  it("picks fast for chat, balanced for charts and writing, smart for reasoning", () => {
    expect(route("hi there!").resolvedModelId).toBe("qwen3.5-2b");
    expect(route("Write a thank-you note to my neighbor for watering my plants.").resolvedModelId).toBe("qwen3.5-2b");
    expect(route("Make a bar chart of US solar capacity from 2010 to 2024").resolvedModelId).toBe("gemma4-e4b");
    expect(route("Build a landing page for my bakery").resolvedModelId).toBe("gemma4-e4b");
    expect(route(`Write a cover letter for this job posting:\n${"Senior designer role. ".repeat(20)}`).resolvedModelId).toBe(
      "gemma4-e4b",
    );
    expect(route("What is 17*23?", { selectedModelId: "auto" }).resolvedModelId).toBe("qwen3.5-9b");
    expect(route("Debug why my recursive function overflows the stack").resolvedModelId).toBe("qwen3.5-9b");
  });

  it("falls back along the role order when a role is missing", () => {
    const fastOnly = [installed("qwen3.5-0.8b", "fast")];
    expect(route("What is 17*23?", { installedModels: fastOnly }).resolvedModelId).toBe("qwen3.5-0.8b");
    const noFast = [installed("gemma4-e4b", "balanced"), installed("qwen3.5-9b", "smart")];
    expect(route("hi there!", { installedModels: noFast }).resolvedModelId).toBe("gemma4-e4b");
    const smartOnly = [installed("qwen3.8-27b")];
    expect(route("hi there!", { installedModels: smartOnly }).resolvedModelId).toBe("qwen3.8-27b");
  });

  it("prefers stronger coding or reasoning specialists without downgrading a Workstation Smart model", () => {
    const withSpecialists = [...TRIO, installed("devstral-small-2507"), installed("deepseek-r1-8b")];
    expect(route("Build a landing page for my bakery", { installedModels: withSpecialists }).resolvedModelId).toBe(
      "devstral-small-2507",
    );
    expect(route("Prove that the square root of 2 is irrational", { installedModels: withSpecialists }).resolvedModelId).toBe(
      "deepseek-r1-8b",
    );
    expect(route("hi there!", { installedModels: withSpecialists }).resolvedModelId).toBe("qwen3.5-2b");

    // DeepSeek R1's reasoning score (83) must not displace Inkling 2 Mini (91).
    const workstationWithSmallSpecialist = [
      installed("qwen3.5-2b", "fast"),
      installed("gpt-oss-20b", "balanced"),
      installed("inkling-2-mini", "smart"),
      installed("deepseek-r1-8b"),
    ];
    expect(
      route("Prove that the square root of 2 is irrational", { installedModels: workstationWithSmallSpecialist }).resolvedModelId,
    ).toBe("inkling-2-mini");
  });

  it("does not let a lower-scoring coding specialist displace a stronger Smart model", () => {
    const models = [installed("inkling-2-mini", "smart"), installed("devstral-small-2507")];
    for (const installedModels of [models, [...models].reverse()]) {
      expect(route("Refactor the auth module", { installedModels, hasWorkspace: true }).resolvedModelId)
        .toBe("inkling-2-mini");
    }
    expect(route("Refactor the auth module", {
      installedModels: models, selectedModelId: "devstral-small-2507",
    }).resolvedModelId).toBe("devstral-small-2507");
  });

  it("uses a higher-scoring compact specialist instead of judging its capability by file size", () => {
    const models = [installed("gemma4-26b-a4b", "balanced"), installed("mimo-v2.6-distill-9b")];
    for (const installedModels of [models, [...models].reverse()]) {
      expect(route("Build a landing page for my bakery", { installedModels }).resolvedModelId)
        .toBe("mimo-v2.6-distill-9b");
    }
  });

  it("uses the trio role over the catalog role", () => {
    // On a performance machine the 26B MoE is the smart pick, though the catalog calls it balanced.
    const performance = [installed("qwen3.5-2b", "fast"), installed("qwen3.5-9b", "balanced"), installed("gemma4-26b-a4b", "smart")];
    expect(route("Prove that the square root of 2 is irrational", { installedModels: performance }).resolvedModelId).toBe(
      "gemma4-26b-a4b",
    );
  });

  it("respects an explicit installed pick, and ignores a stale one", () => {
    const pick = route("What is 17*23?", { selectedModelId: "qwen3.5-2b" });
    expect(pick.resolvedModelId).toBe("qwen3.5-2b");
    expect(pick.enableThinking).toBe(true);
    expect(route("hi there!", { selectedModelId: "qwen3-8b" }).resolvedModelId).toBe("qwen3.5-2b");
  });

  it("returns no model when nothing is installed", () => {
    const result = route("hi there!", { installedModels: [] });
    expect(result.resolvedModelId).toBeNull();
    expect(result.enableThinking).toBe(false);
  });
});

describe("routing fixes from the v2.2 review", () => {
  it("treats a debug ask with a pasted error as code even when it mentions a chart", () => {
    const res = route("Debug this error from my chart: TypeError: cannot read properties of undefined");
    expect(res.intent).toBe("coding");
    expect(res.enableThinking).toBe(true);
    // Data pasted in a fenced block and asked to be charted is still a chart.
    expect(route("Chart this data:\n```\n2020,4\n2021,7\n```").intent).toBe("chart");
  });

  it("sends 'debug this stack trace' to the Smart model with thinking on", () => {
    const res = route("Debug this stack trace");
    expect(res.intent).toBe("coding");
    expect(res.resolvedModelId).toBe("qwen3.5-9b");
    expect(res.enableThinking).toBe(true);
  });

  it("lets a fresh picture request make an image after an unrelated code reply", () => {
    expect(route("Draw a cat", { previousAssistantHadCode: true }).intent).toBe("image");
    // Picture asks that point at the build stay with the model so it can place the image.
    expect(route("Add a hero image of a cat", { previousAssistantHadCode: true }).intent).not.toBe("image");
    expect(route("Generate a logo for the site", { previousAssistantHadCode: true }).intent).not.toBe("image");
  });
});

describe("questions and writing asks that mention a picture", () => {
  it.each([
    "Is a photo of my passport enough for the visa?",
    "Does a picture of an ID count as valid ID?",
    "Why is the picture of the black hole orange?",
    "Summarize The Picture of Dorian Gray",
    "Explain the art of negotiation",
    "Describe the painting of the Last Supper",
    "What does the portrait of Dorian Gray symbolize?",
    "Has the photo of the suspect been released?",
    "Do photos of receipts count as proof of purchase?",
    "Then is a photo of my passport enough?",
    "I have a photo of my grandmother. What year do you think it is from?",
  ])("answers %j in words", (text) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: false, imagePrompt: "" });
    expect(route(text).intent).not.toBe("image");
  });

  it("sends the passport question to the chat model", () => {
    expect(route("Is a photo of my passport enough for the visa?").intent).toBe("chat");
  });

  it.each([
    ["an image of a tiny house on a cliff please", "a tiny house on a cliff"],
    ["Can I get a picture of a cat?", "a cat"],
    ["i want a wallpaper of mountains", "a wallpaper of mountains"],
    ["a cute cartoon picture of a dog", "a cute cartoon picture of a dog"],
    ["the best possible photo of a mountain at dawn", "the best possible photo of a mountain at dawn"],
    ["Do a sketch of my dog", "Do a sketch of my dog"],
    ["do me a picture of a cat", "do me a picture of a cat"],
    ["do two sketches of a dog", "do two sketches of a dog"],
    ["do me 3 pictures of cats", "do me 3 pictures of cats"],
  ])("still paints %j", (text, prompt) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: true, imagePrompt: prompt });
    expect(route(text).intent).toBe("image");
  });

  // "do" opens a request far more often than a question, also without "a" or a number after it.
  it.each([
    "do pixel art of a dragon",
    "Can you do pixel art of a dragon?",
    "Would you do pixel art of a dragon?",
    "do concept art of a spaceship",
    "do fan art of Pikachu",
    "hey, do fan art of Pikachu please",
    "do five sketches of a dog",
    "do several sketches of a dog",
    "do more pictures of the fox",
    "do cute stickers of a corgi",
    "do portraits of my three cats",
    "Would love a picture of a fox",
    "Why not a picture of a fox?",
    "Wouldn't mind a picture of a fox",
    "Wouldn't hate a logo of a fox",
    // A question word inside a hyphenated word describes the picture.
    "a how-to poster showing knots",
    "the what-if comic of Spiderman",
    "a tell-tale heart illustration of Poe",
    "has-been rockstar portrait of Elvis",
    "a had-to-be-there photo of a party",
  ])("paints the request %j", (text) => {
    expect(detectImageIntent(text).isImageRequest).toBe(true);
    expect(route(text).intent).toBe("image");
  });

  it.each([
    "Isn't a photo of my passport enough?",
    "Isn’t a photo of my passport enough?",
    "Doesn't a picture of an ID count as valid ID?",
    "Wouldn't a photo of the receipt be enough?",
    "Don't photos of receipts count as proof?",
    "Can't a photo of the receipt count as proof?",
    "Won't a picture of the damage be enough for the claim?",
    // Typed without the apostrophe.
    "isnt a photo of my passport enough?",
    "doesnt a picture of an ID count?",
    "dont photos of receipts count as proof?",
    "cant a photo of the receipt work?",
    "wont a picture of the form do?",
    "wouldnt a photo of the receipt be enough?",
    "arent photos of documents accepted?",
  ])("answers the negated question %j in words", (text) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: false, imagePrompt: "" });
    expect(route(text).intent).not.toBe("image");
  });

  // "do I", "do you", "do we" and "do they" open a question whether or not a question mark follows.
  it.each([
    "do I need photos of my receipts",
    "Do you like paintings of the sea",
    "do they accept photos of documents",
    "do people buy paintings of dogs",
    "Do we need pictures of the damage",
  ])("answers the question %j in words", (text) => {
    expect(detectImageIntent(text)).toEqual({ isImageRequest: false, imagePrompt: "" });
    expect(route(text).intent).not.toBe("image");
  });

  it.each([
    "Do photos of receipts count?)",
    "Do photos of receipts count as proof of purchase?\"",
    "Do photos of receipts count as proof of purchase? \u{1F914}",
    "Do photos of receipts count as proof of purchase?!",
  ])("sees the question mark in %j though something follows it", (text) => {
    expect(detectImageIntent(text).isImageRequest).toBe(false);
  });

  // What the question mark decides for "do", for better and for worse.
  it("reads a bare \"do\" as a question only when the sentence ends with a question mark", () => {
    expect(detectImageIntent("Do photos of receipts count as proof of purchase?").isImageRequest).toBe(false);
    // Left over: without the question mark this question paints.
    expect(detectImageIntent("Do photos of receipts count as proof of purchase").isImageRequest).toBe(true);
    // Left over: a request typed with a question mark is answered in words.
    expect(detectImageIntent("do pixel art of a dragon?").isImageRequest).toBe(false);
    // Left over: a number after "do" still reads as a request, question mark or not.
    expect(detectImageIntent("Do two photos of the same person need to match?").isImageRequest).toBe(true);
  });
});
