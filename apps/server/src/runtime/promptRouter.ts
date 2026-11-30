import type { ModelRole, ModelState, PromptIntent } from "@cloudless/shared";
import { detectImageIntent } from "./imageRuntime.js";

/**
 * The invisible prompt router. For each message it decides, in well under a
 * millisecond and without a model call:
 *   - what kind of request it is (chat, writing, chart, image, coding, reasoning)
 *   - the system guidance that kind of request needs, and only that
 *   - whether the model should think first (hard problems) or answer at once
 *   - which installed model answers, when the user left the choice on Auto
 *
 * Plain regular expressions over the first few thousand characters keep it
 * deterministic and cheap; long pastes only count toward "complex".
 */

export interface RoutePromptInput {
  content: string;
  hasAttachments: boolean;
  hasWorkspace: boolean;
  /** "image" forces image generation; "chat" never generates an image. */
  mode?: "auto" | "chat" | "image";
  installedModels: ModelState[];
  /** An installed model id, or null / "auto" to let the router pick. */
  selectedModelId: string | null;
}

export interface RoutePromptResult {
  intent: PromptIntent;
  imagePrompt?: string;
  enableThinking: boolean;
  systemGuidance: string;
  resolvedModelId: string | null;
}

/* ------------------------------------------------------------------------ */
/* Guidance                                                                 */
/* ------------------------------------------------------------------------ */

const PROSE_GUIDANCE =
  "You are Cloudless, a warm, clear, private local AI assistant. Reply naturally in clean prose. Never wrap letters, notes, emails, or ordinary prose in code blocks. Never mention CSS variables or formatting instructions.";

const CHART_GUIDANCE =
  'You are Cloudless. For this chart request, reply with a concise intro if helpful and a fenced ```cloudless-chart block (use the exact fence tag ```cloudless-chart, not ```json) containing ONLY valid JSON matching: {"type":"line"|"area"|"bar"|"donut"|"comparison","title":"Short title","subtitle":"Optional subtitle","yLabel":"Unit","labels":["2010","2015","2020","2024"],"series":[{"name":"Solar","values":[40,230,760,1800]}],"takeaway":"One-line insight"}. Ensure every series.values array has the exact same length as labels, with real numbers (no units inside numbers). Do NOT hand-code raw SVG or HTML.';

const CODING_GUIDANCE =
  "You are Cloudless, a helpful local coding assistant. When writing code files or runnable apps, include a filename on the code fence info line (e.g. ```tsx App.tsx, ```python script.py, or ```html index.html). Keep explanations concise and practical.";

const REASONING_GUIDANCE =
  "You are Cloudless, a thoughtful local AI assistant. Think carefully step by step, verify your work, and give a clear, structured answer.";

export const SYSTEM_GUIDANCE: Readonly<Record<PromptIntent, string>> = Object.freeze({
  chat: PROSE_GUIDANCE,
  writing: PROSE_GUIDANCE,
  image: PROSE_GUIDANCE,
  chart: CHART_GUIDANCE,
  coding: CODING_GUIDANCE,
  reasoning: REASONING_GUIDANCE,
});

/* ------------------------------------------------------------------------ */
/* Signals                                                                  */
/* ------------------------------------------------------------------------ */

/** Only the start of a huge paste is scanned; the ask is almost always there. */
const SCAN_CHARS = 4000;

const CHART_NOUN =
  /\b(?:charts?|graphs?|visuali[sz]ations?|infographics?|histograms?|sparklines?|(?:scatter|line|bar|box|area|dot)\s+plots?)\b|\bplot(?:ted|ting)?\s+(?:[\w'-]+\s+){0,4}?(?:data|numbers|values|sales|revenue|growth|trends?|population|prices?|temperatures?|scores|results|metrics|against|over|by|vs\.?|versus)\b|\bvisuali[sz](?:e|ing)\b[^.?!\n]{0,60}\b(?:data|numbers|stats|statistics|figures|sales|revenue|growth|trends?|population|share|spending|budget|results|metrics|kpis?|\d)/;
/** "graph" and "plot" that are not about data. */
const CHART_FALSE_FRIEND =
  /\b(?:graph\s+(?:theory|algorithms?|databases?|traversal|neural|nodes?|edges?|search)|knowledge\s+graphs?|graphql|scene\s+graph|call\s+graph|dependency\s+graph|plot\s+(?:twists?|holes?|lines?|summary|points?|of\s+(?:the|this|that|a)\s+(?:movie|book|story|novel|film|show|series|play|game|episode))|(?:movie|book|story|novel|film|show|series|game)(?:'s)?\s+plot|plot\s+(?:against|to\s+(?:kill|overthrow|steal))|garden\s+plot|plot\s+of\s+land|burial\s+plot|org\s*chart|chart\s+(?:a|the|my|our)\s+(?:course|path|future)|flow\s*chart|seating\s+chart)\b/;
/** Explanatory questions asking about charts as a concept, not asking to render one. */
const CHART_EXPLAIN =
  /^\s*(?:(?:can|could|would)\s+you\s+|please\s+)?(?:what\s+(?:is|are|'s)|when\s+(?:should|do|to)\s+(?:i|you|we)\s+use|why\s+(?:use|is|are)|explain(?:\s+(?:what|how|why))?|define|describe|tell\s+me\s+about|how\s+(?:does|do)\s+(?:a|an)?)\b[^.?!\n]{0,60}\b(?:charts?|graphs?|visuali[sz]ations?|infographics?|histograms?|sparklines?|plots?)\b/;
/** Data comparisons that read best as a chart, without saying "chart". */
const CHART_DATA_ASK =
  /\b(?:(?:compare|comparison|trend|growth|change|breakdown)\b[^.?!\n]{0,80}\b(?:over|across|between|by|from)\s+(?:the\s+)?(?:years?|decades?|months?|quarters?|time|categories|regions?|countries|\d{4}))|\bkpis?\b[^.?!\n]{0,40}\bbreakdown\b|\bbreakdown\b[^.?!\n]{0,40}\bkpis?\b/;
/** "write matplotlib code", "build a chart component": a coding job, not a chart. */
const CHART_AS_CODE =
  /\b(?:matplotlib|seaborn|plotly|ggplot2?|bokeh|altair|d3(?:\.js)?|chart\.?js|recharts|highcharts|echarts|vega(?:-lite)?|code|script|function|component|snippet|program)\b|\b(?:in|using|with)\s+(?:python|javascript|typescript|react|html|svg|canvas|excel|sql|r)\b/;

const CODE_VERB_SRC =
  String.raw`\b(?:write|build|create|make|generate|fix|debug|refactor|implement|code|program|optimi[sz]e|convert|port|rewrite|review|add|update|scaffold|set\s*up|deploy|test|lint|explain)\b`;
const CODE_OBJECT_SRC =
  String.raw`\b(?:code|coding|script|scripts|function|functions|method|class|classes|component|components|module|app|apps|application|website|web\s*site|web\s*page|webpage|landing\s+page|frontend|backend|html|css|tailwind|javascript|typescript|js|ts|jsx|tsx|react|next\.?js|vue|svelte|angular|node(?:\.js)?|python|java|kotlin|swift|rust|golang|go\s+program|c\+\+|c#|ruby|php|sql|query|queries|regex|regexp|shell|bash|zsh|powershell|terminal\s+command|command(?:\s+line)?|cli|api|endpoint|program|bug|bugs|unit\s+tests?|tests?\s+suite|dockerfile|docker|kubernetes|yaml|json\s+schema|migration|schema|repo|repository|codebase|compiler|matplotlib|pandas|numpy|algorithm\s+in)\b`;
/** Text that already is code or a stack trace. */
const CODE_TEXT =
  /```|\b(?:Traceback \(most recent call last\)|TypeError|ReferenceError|SyntaxError|NullPointerException|Segmentation fault|undefined is not a function|cannot read propert(?:y|ies) of)\b|^\s*(?:def |class |function |const |let |import |from \S+ import |#include|SELECT .+ FROM|public static void)/im;

/** Coding prompts worth thinking about before answering. */
const COMPLEX_CODE =
  /\b(?:debug(?:ging)?|why\s+(?:does|is|isn't|doesn't|won't|did)|race\s+conditions?|deadlocks?|memory\s+leaks?|segfault|stack\s+trace|traceback|refactor(?:ing)?|architect(?:ure)?|multi[-\s]?file|across\s+(?:the\s+)?(?:codebase|files|modules|repo)|algorithms?|optimi[sz](?:e|ation)|performance|time\s+complexity|big[-\s]?o|concurren(?:t|cy)|thread[-\s]?safe|recursi(?:on|ve)|dynamic\s+programming|migrat(?:e|ion)|security\s+(?:review|audit)|edge\s+cases)\b/;

const REASONING =
  /\b(?:prove|proofs?|theorem|lemma|derive|derivation|integral|derivative|differentiate|integrate|equations?|solve\s+for|probability|combinatorics|permutations?|combinations|logic\s+puzzle|riddle|puzzle|brain\s*teaser|paradox|algorithms?|time\s+complexity|big[-\s]?o|dynamic\s+programming|np[-\s]?(?:hard|complete)|trade-?offs?|pros\s+and\s+cons|in[-\s]depth|deep\s+dive|step[-\s]by[-\s]step|think\s+(?:carefully|hard|deeply)|reason\s+through|constraints?|optimal|optimi[sz]e\s+(?:my|the|a)\s+(?:schedule|plan|route|budget|portfolio)|system\s+design|architecture|scalab(?:le|ility)|critically\s+(?:analy[sz]e|evaluate|compare)|analy[sz]e\s+(?:the\s+)?(?:implications|tradeoffs|differences))\b/;
/** Arithmetic like "17*23" or "what is 15% of 240". */
const ARITHMETIC = /\d\s*[*×÷^]\s*\d|\d\s+(?:\/|times)\s+\d|\b\d+(?:\.\d+)?\s*%\s+of\s+\d|\bsqrt\b|\bsquare\s+root\b/;
/** A multi-constraint plan: several "must/can't/only/between" clauses. */
const PLAN_CONSTRAINT = /\b(?:must|can't|cannot|only|at\s+least|at\s+most|no\s+more\s+than|between|before|after|unless)\b/g;
const PLAN_ASK = /\b(?:schedule|itinerary|plan|seating|roster|timetable|allocate|assign)\b/;

const WRITING_VERB_SRC =
  String.raw`\b(?:write|draft|rewrite|re-write|compose|summari[sz]e|proofread|polish|edit|reword|rephrase|shorten|tighten|translate|respond\s+to|reply\s+to|help\s+me\s+(?:write|word|say))\b`;
const WRITING_OBJECT_SRC =
  String.raw`\b(?:e-?mails?|notes?|letters?|essays?|bios?|biography|cover\s+letters?|messages?|texts?|posts?|tweets?|captions?|toasts?|speech(?:es)?|poems?|stor(?:y|ies)|paragraphs?|summar(?:y|ies)|replies|reply|response|thank[-\s]?you|apology|invitations?|announcements?|resumes?|cv|linkedin|newsletter|blog|article|eulogy|card|wishes|review|statement|proposal|memo|outline)\b`;
/** A verb followed within five words by its object: "write a short thank-you note". */
const near = (verb: string, object: string) => new RegExp(`${verb}\\s+(?:[\\w'’-]+\\s+){0,5}?${object}`);
const CODE_ASK = near(CODE_VERB_SRC, CODE_OBJECT_SRC);
const WRITING_ASK = near(WRITING_VERB_SRC, WRITING_OBJECT_SRC);
const TONE_EDIT =
  /\b(?:make\s+(?:it|this|that)\s+(?:sound\s+)?(?:more|less)\s+\w+|(?:more|less)\s+(?:formal|casual|friendly|professional|polite|concise|warm|confident)|change\s+the\s+tone|tone\s+(?:down|up)|fix\s+(?:the\s+)?grammar|summari[sz]e\s+(?:this|the\s+following|it|that))\b/;

/* ------------------------------------------------------------------------ */
/* Routing                                                                  */
/* ------------------------------------------------------------------------ */

type Complexity = "simple" | "complex";

interface Classification {
  intent: PromptIntent;
  complexity: Complexity;
  imagePrompt?: string;
}

function classify(input: RoutePromptInput): Classification {
  const raw = input.content ?? "";
  const text = raw.slice(0, SCAN_CHARS);
  const lower = text.toLowerCase();

  if (input.mode === "image") {
    const found = detectImageIntent(raw);
    return {
      intent: "image",
      complexity: "simple",
      imagePrompt: (found.isImageRequest && found.imagePrompt ? found.imagePrompt : raw).trim(),
    };
  }

  const looksLikeCode = CODE_TEXT.test(text);
  // When both read as asks, the object nearest its verb wins:
  // "write a blog post about React" is writing, "write a Python script that emails" is code.
  const codeAsk = CODE_ASK.exec(lower);
  const writingAsk = WRITING_ASK.exec(lower);
  const asksForCode = codeAsk !== null && (writingAsk === null || codeAsk[0].length < writingAsk[0].length);
  const isProseWriteAsk = writingAsk !== null && !asksForCode;

  const wantsChart =
    !CHART_EXPLAIN.test(lower) &&
    ((CHART_NOUN.test(lower) && !CHART_FALSE_FRIEND.test(lower)) || CHART_DATA_ASK.test(lower));
  if (wantsChart && !CHART_AS_CODE.test(lower) && !input.hasWorkspace && !isProseWriteAsk) {
    return { intent: "chart", complexity: "simple" };
  }

  if (input.mode !== "chat" && !input.hasAttachments) {
    const found = detectImageIntent(raw);
    if (found.isImageRequest) return { intent: "image", complexity: "simple", imagePrompt: found.imagePrompt };
  }

  if (input.hasWorkspace || looksLikeCode || asksForCode || (wantsChart && CHART_AS_CODE.test(lower))) {
    const complex = COMPLEX_CODE.test(lower) || REASONING.test(lower) || raw.length > 1500;
    return { intent: "coding", complexity: complex ? "complex" : "simple" };
  }

  // An explicit writing job (email, note, essay...) wins over analytical words in it.
  if (writingAsk !== null || TONE_EDIT.test(lower)) {
    const short = raw.length <= 160 && !input.hasAttachments;
    return { intent: "writing", complexity: short ? "simple" : "complex" };
  }

  const constraintCount = PLAN_ASK.test(lower) ? (lower.match(PLAN_CONSTRAINT)?.length ?? 0) : 0;
  if (REASONING.test(lower) || ARITHMETIC.test(lower) || constraintCount >= 3) {
    return { intent: "reasoning", complexity: "complex" };
  }

  return { intent: "chat", complexity: "simple" };
}

/** Role preference per kind of request, best first. */
function rolePreference(intent: PromptIntent, complexity: Complexity): readonly ModelRole[] {
  if (intent === "reasoning" || (intent === "coding" && complexity === "complex")) {
    return ["smart", "balanced", "fast"];
  }
  if (intent === "chat" || intent === "image" || (intent === "writing" && complexity === "simple")) {
    return ["fast", "balanced", "smart"];
  }
  return ["balanced", "smart", "fast"];
}

function roleOf(model: ModelState): ModelRole {
  return model.recommendedRole ?? model.definition.role;
}

function pickAutoModel(installed: readonly ModelState[], prefs: readonly ModelRole[]): ModelState | null {
  for (const role of prefs) {
    const candidates = installed.filter((model) => roleOf(model) === role);
    if (candidates.length === 0) continue;
    // Fast wants the quickest; balanced and smart want the most capable.
    const preferSmall = role === "fast";
    candidates.sort((a, b) => {
      const bySize = preferSmall
        ? a.definition.sizeBytes - b.definition.sizeBytes
        : b.definition.sizeBytes - a.definition.sizeBytes;
      return bySize || a.definition.id.localeCompare(b.definition.id);
    });
    return candidates[0]!;
  }
  return null;
}

export function routePrompt(input: RoutePromptInput): RoutePromptResult {
  const { intent, complexity, imagePrompt } = classify(input);
  const installed = input.installedModels.filter((model) => model.status === "installed");

  // Respect an explicit pick. An id that is no longer installed (an old
  // conversation, a deleted model) falls back to Auto rather than failing.
  const explicit =
    input.selectedModelId && input.selectedModelId !== "auto"
      ? installed.find((model) => model.definition.id === input.selectedModelId)
      : undefined;
  const model = explicit ?? pickAutoModel(installed, rolePreference(intent, complexity));

  const wantsThinking = intent === "reasoning" || (intent === "coding" && complexity === "complex");
  const enableThinking = wantsThinking && model?.definition.supportsReasoning === true;

  return {
    intent,
    ...(imagePrompt ? { imagePrompt } : {}),
    enableThinking,
    systemGuidance: SYSTEM_GUIDANCE[intent],
    resolvedModelId: model?.definition.id ?? null,
  };
}
