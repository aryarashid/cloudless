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
  /** True when the turn includes one or more image attachments requiring a vision projector. */
  hasImages?: boolean;
  hasWorkspace: boolean;
  /** False when Web Access is turned off in Settings; skips live web-lookup routing escalation. */
  webAccessEnabled?: boolean;
  /** Lightweight previous-turn context so short follow-ups keep chart/code formatting. */
  previousAssistantHadChart?: boolean;
  previousAssistantHadCode?: boolean;
  /** Last assistant model id in this conversation, used for sticky follow-ups in Auto mode. */
  previousModelId?: string | null;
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
  'You are Cloudless. For this chart request, reply with a concise intro if helpful and a fenced ```cloudless-chart block (use the exact fence tag ```cloudless-chart, not ```json) containing ONLY valid JSON matching: {"type":"line"|"area"|"bar"|"donut"|"comparison","title":"Short title","subtitle":"Optional subtitle","yLabel":"Unit","labels":["Period A","Period B"],"series":[{"name":"Series","values":[1,2]}],"takeaway":"One-line insight"}. Use the user\'s numbers, period labels and units verbatim. Never add a calendar year unless supplied. Compare changes over the same endpoints and identify whether you mean absolute change or percent growth. For a factual chart with missing numbers, use a verifiable source when available or ask for the data. Use invented values only when the user requests an example or simulation, and label them "Illustrative data" in the subtitle. Ensure every series.values array has the exact same length as labels, with real numbers (no units inside numbers). Do NOT hand-code raw SVG or HTML.';

const CODING_GUIDANCE =
  "You are Cloudless, a sharp, proactive local coding and creative-engineering assistant. When writing code files or runnable apps, include a filename on the code fence info line (e.g. ```tsx App.tsx, ```python script.py, or ```html index.html). When the user gives an open-ended build request (like 'make something awesome' or 'surprise me'), do NOT stall with a bulleted menu asking what they want. Pick a bold, immediately impressive interactive creation and build the complete runnable ```html index.html right away. For standalone HTML previews in chat (without a linked workspace), write 100% self-contained HTML/CSS/JS with zero external CDN script tags (for 3D or Three.js requests, implement a rich self-contained WebGL or Canvas 3D renderer with interactive camera orbit, lighting, and animation). For timers and clocks, keep the time on one line with role=timer, tabular digits and a font size that fits narrow previews. Keep explanations concise and practical.";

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
  /\b(?:matplotlib|seaborn|plotly|ggplot2?|bokeh|altair|d3(?:\.js)?|chart\.?js|recharts|highcharts|echarts|vega(?:-lite)?|code|script|function|component|snippet|program)\b|\b(?:in|using|with)\s+(?:python|javascript|typescript|react|html|svg|canvas|excel|sql|r(?!\s*&))\b/;

const CODE_VERB_SRC =
  String.raw`\b(?:write|build|create|make|generate|fix|debug|refactor|implement|code|program|optimi[sz]e|convert|port|rewrite|review|add|update|scaffold|set\s*up|deploy|test|lint|explain)\b`;
const CODE_OBJECT_SRC =
  String.raw`\b(?:code|coding|script|scripts|function|functions|method|class|classes|component|components|module|app|apps|application|website|web\s*site|web\s*page|webpage|landing\s+page|frontend|backend|html|css|tailwind|javascript|typescript|js|ts|jsx|tsx|react|next\.?js|vue|svelte|angular|node(?:\.js)?|python|java|kotlin|swift|rust|golang|go\s+program|c\+\+|c#|ruby|php|sql|query|queries|regex|regexp|shell|bash|zsh|powershell|terminal\s+command|command(?:\s+line)?|cli|api|endpoint|program|bug|bugs|stack\s*traces?|tracebacks?|exceptions?|segfaults?|core\s+dumps?|unit\s+tests?|tests?\s+suite|dockerfile|docker|kubernetes|yaml|json\s+schema|migration|schema|repo|repository|codebase|compiler|matplotlib|pandas|numpy|algorithm\s+in|3js|three\s*\.?\s*js|threejs|webgl|webgpu|babylon(?:\.?js)?|p5(?:\.?js)?|pixi(?:\.?js)?|phaser|canvas|shader|glsl|wgsl|game|simulation|3d\s+(?:scene|world|city|app|demo|viewer|game|model|environment|canvas)|interactive\s+(?:scene|demo|app|experience|visual|simulation|toy))\b`;
/** Direct 3D/graphics library or "in 3D" technical mentions even when separated from the verb. */
const INTERACTIVE_3D_SIGNAL =
  /\b(?:3js|three\s*\.?\s*js|threejs|webgl|webgpu|babylon(?:\.?js)?|p5(?:\.?js)?|pixi(?:\.?js)?|phaser|glsl|wgsl|r3f|react[-\s]?three)\b|\b3d\s+(?:scene|world|city|app|demo|viewer|game|model|environment|canvas)\b|\b(?:make|build|turn|render|convert|create)\b[^.?!\n]{0,40}\bin\s+3d\b/i;
/** Open-ended creative showcase prompts that deserve a Smart model building something real, not a 2B menu reply. */
const OPEN_ENDED_BUILD =
  /^\s*(?:please\s+)?(?:(?:make|build|create|code|design|do)\s+(?:me\s+)?something\s+(?:awesome|cool|amazing|impressive|fun|creative|interactive|wild|insane|epic|beautiful|neat)|surprise\s+me|impress\s+me|show\s+me\s+what\s+you\s+(?:can\s+do|got))\s*[.!?]*$/i;
/** Text that already is code or a stack trace. */
const CODE_TEXT =
  /```|\b(?:Traceback \(most recent call last\)|TypeError|ReferenceError|SyntaxError|NullPointerException|Segmentation fault|undefined is not a function|cannot read propert(?:y|ies) of)\b|^\s*(?:def |class |function |const |let |import |from \S+ import |#include|SELECT .+ FROM|public static void)/im;

/** "Debug this", "fix the error": with code or an error pasted in, the ask is about the code even when it mentions a chart. */
const DEBUG_ASK =
  /\b(?:debug(?:ging)?|fix(?:ing)?|error|errors|exception|crash(?:es|ing)?|bug|bugs|broken|stack\s*trace|traceback)\b/;
/**
 * After a code reply, a picture request that points at the build ("add a hero image", "a logo for the site")
 * stays with the model so it can place the image. A fresh "draw a cat" is still a standalone picture.
 */
const PRIOR_BUILD_REFERENCE =
  /\b(?:add|insert|embed|use|put|place|include|replace|swap|update|change)\b|\b(?:the|my|this|that|our)\s+(?:page|site|website|web\s*page|webpage|app|game|hero|header|banner|background|card|cards|section|design|ui|layout|code|html|css|portfolio|landing\s+page|project|component|logo|favicon|icon|sprite|button)s?\b/;

/** Coding prompts worth thinking about before answering. */
const COMPLEX_CODE =
  /\b(?:debug(?:ging)?|why\s+(?:does|is|isn't|doesn't|won't|did)|race\s+conditions?|deadlocks?|memory\s+leaks?|segfault|stack\s+trace|traceback|refactor(?:ing)?|architect(?:ure)?|multi[-\s]?file|across\s+(?:the\s+)?(?:codebase|files|modules|repo)|algorithms?|optimi[sz](?:e|ation)|performance|time\s+complexity|big[-\s]?o|concurren(?:t|cy)|thread[-\s]?safe|recursi(?:on|ve)|dynamic\s+programming|migrat(?:e|ion)|security\s+(?:review|audit)|edge\s+cases)\b/;

const REASONING =
  /\b(?:prove|proofs?|theorem|lemma|derive|derivation|integral|derivative|differentiate|integrate|equations?|solve\s+for|probability|combinatorics|permutations?|combinations|logic\s+puzzle|riddle|brain\s*teaser|paradox|algorithms?|time\s+complexity|big[-\s]?o|dynamic\s+programming|np[-\s]?(?:hard|complete)|trade-?offs?|pros\s+and\s+cons|in[-\s]depth|deep\s+dive|step[-\s]by[-\s]step|think\s+(?:carefully|hard|deeply)|reason\s+through|constraints?|optimal\s+(?:strategy|solution|approach|path|schedule|plan|allocation)|optimi[sz]e\s+(?:my|the|a)\s+(?:schedule|plan|route|budget|portfolio)|system\s+design|(?:system|software|network|cloud|database)\s+architecture|scalab(?:le|ility)|critically\s+(?:analy[sz]e|evaluate|compare)|analy[sz]e\s+(?:the\s+)?(?:implications|tradeoffs|differences)|analysis\s+and\s+recommendations?|give\s+me\s+an?\s+analysis|compare\b[^.?!\n]{0,60}\band\s+recommend)\b/;
/** Requests explicitly asking for live web lookup or current/recent info where small 2B models struggle with tool use. */
const WEB_RESEARCH_ASK =
  /\b(?:search\s+(?:the\s+)?(?:web|internet|online)|look\s+(?:it\s+|this\s+|that\s+)?up\s+online|web\s+search|(?:most\s+recent|latest|newest)\s+(?:news|releases?|versions?|models?|benchmarks?|updates?|developments?|coding\s+models?|llms?|phones?|iphones?|gpus?|chips?|results?|scores?|prices?)|up[-\s]to[-\s]date\s+(?:info|information|list|rankings?|benchmarks?|models?|prices?|news)|release\s+date|just\s+(?:released|announced|launched)|(?:news|price|prices|score|scores|weather|results?)\b[^.?!\n]{0,40}\b(?:today|tonight|this\s+week|right\s+now)|who\s+won\b)/;
/** Arithmetic like "17*23" or "what is 15% of 240". */
const ARITHMETIC = /\d\s*[*×÷^]\s*\d|\d\s+(?:\/|times)\s+\d|\b\d+(?:\.\d+)?\s*%\s+of\s+\d|\bsqrt\b|\bsquare\s+root\b/;
/** A multi-constraint plan: several "must/can't/only/between" clauses. */
const PLAN_CONSTRAINT = /\b(?:must|can't|cannot|only|at\s+least|at\s+most|no\s+more\s+than|between|before|after|unless)\b/g;
const PLAN_ASK = /\b(?:schedule|itinerary|plan|seating|roster|timetable|allocate|assign)\b/;

const WRITING_VERB_SRC =
  String.raw`\b(?:write|draft|rewrite|re-write|compose|summari[sz]e|proofread|polish|edit|reword|rephrase|shorten|tighten|translate|respond\s+to|reply\s+to|help\s+me\s+(?:write|word|say))\b`;
const WRITING_OBJECT_SRC =
  String.raw`\b(?:e-?mails?|notes?|letters?|essays?|bios?|biography|cover\s+letters?|messages?|texts?|posts?|tweets?|captions?|toasts?|speech(?:es)?|poems?|stor(?:y|ies)|paragraphs?|summar(?:y|ies)|replies|reply|response|thank[-\s]?you|apology|invitations?|announcements?|resumes?|cv|linkedin|newsletter|blog|article|eulogy|card|wishes|review|statement|proposal|memo|outline|readme|changelog|documentation|docs?)\b`;
/** A verb followed within five words by its object: "write a short thank-you note". */
const near = (verb: string, object: string) => new RegExp(`${verb}\\s+(?:[\\w'’-]+\\s+){0,5}?${object}`);
const CODE_ASK = near(CODE_VERB_SRC, CODE_OBJECT_SRC);
const WRITING_ASK = near(WRITING_VERB_SRC, WRITING_OBJECT_SRC);
const TONE_EDIT =
  /\b(?:make\s+(?:it|this|that)\s+(?:sound\s+)?(?:more|less)\s+(?:formal|casual|friendly|professional|polite|concise|brief|short|shorter|long|longer|warm|confident|direct|natural|simple|simpler|clear|clearer|punchy|punchier|soft|softer|persuasive|conversational|academic|urgent|enthusiastic|empathetic)|(?:more|less)\s+(?:formal|casual|friendly|professional|polite|concise|warm|confident)|change\s+the\s+tone|tone\s+(?:down|up)|fix\s+(?:the\s+)?grammar|summari[sz]e\s+(?:this|the\s+following|it|that))\b/;

const INTERROGATIVE_START =
  /^\s*(?:why|how|what|which|who|where|when|explain|tell\s+me|(?:can|could|would)\s+you\s+(?:explain|tell\s+me))\b/;
const EXPLICIT_PROSE_EXIT =
  /\b(?:explain\s+(?:it|this|that)\s+in\s+prose|in\s+prose\s+instead|as\s+(?:plain\s+)?(?:prose|text)|just\s+explain\s+(?:it|this|that)|write\s+it\s+(?:out\s+)?in\s+(?:prose|words))\b/;
const STYLE_ADJECTIVE_SRC =
  String.raw`(?:(?:more|less)\s+)?(?:dark|darker|light|lighter|bigger|smaller|wider|narrower|taller|shorter|responsive|mobile|centered|sticky|accessible|faster|simpler|cleaner|compact|spacious|colorful|cluttered|minimal|minimalist|rounded|readable|crisp|sharp|subtle|smooth|snappy|interactive|bold|blue|red|green|black|white|amber|brass|slate|stacked|horizontal|vertical)`;
const CHART_OBJECT_NOUN_SRC =
  String.raw`(?:title|subtitle|labels?|bars?|lines?|colors?|colours?|legend|axis|axes|chart|graph|plot|series|unit|units|takeaway|point|points|data|values?|columns?|rows?|slices?|metrics?|gridlines?|tooltip|scale)`;
const NON_CHART_SERIES_OBJECT =
  /\b(?:context|background|explanation|details?|sources?|notes?|e-?mails?|letters?|messages?|thank[-\s]?you|meetings?|dinners?|lunch|breakfast|guests?|people|friends?|family|appointments?|schedule|sleep|prose|paragraph|summary|essay|story|poem|button|buttons|header|footer|nav|sidebar|modal|dialog|drawer|input|form|slider|toggle|mic|theme|dark\s+mode|light\s+mode|shortcuts?|hotkeys?|readme|changelog|documentation)\b/;
const CHART_FOLLOW_UP = new RegExp(
  [
    // Explicit format/type conversion: "switch it to a bar chart", "make it a stacked horizontal bar"
    String.raw`\b(?:switch|change|turn|convert|show|render|display)\s+(?:it|this|that|the\s+(?:chart|graph|plot))\s+(?:to|into|as)\s+(?:a\s+|an\s+)?(?:(?:stacked|horizontal|vertical)\s+)?(?:bar|line|area|pie|donut|comparison|kpi)(?:\s+(?:chart|graph|plot))?\b`,
    // Styling / property tweak: "make the title blue", "make it more colorful", "make it less cluttered", "make it stacked"
    String.raw`\b(?:make|keep)\s+(?:(?:it|this|that)\s+${STYLE_ADJECTIVE_SRC}|the\s+${CHART_OBJECT_NOUN_SRC}\s+${STYLE_ADJECTIVE_SRC})\b`,
    // Explicit chart property edit: "switch the colors", "rename the legend", "sort by value", "add 2025"
    String.raw`\b(?:switch|change|adjust|tweak|replace|rename|relabel|update|highlight|format)\s+(?:the\s+)?${CHART_OBJECT_NOUN_SRC}\b`,
    String.raw`\b(?:sort|order|rank)\s+(?:it\s+|them\s+|the\s+bars?\s+|the\s+slices?\s+)?(?:by\s+(?:value|size|name|date|year|ascending|descending)|ascending|descending|highest|lowest)\b`,
    // "Now do the same for Germany" / "same breakdown for France"
    String.raw`\b(?:do\s+the\s+same|same\s+(?:thing|chart|breakdown|comparison|plot))\s+(?:for|with)\b`,
    // Short imperative series/year add or remove: "Add 2025", "Add hydro too", "Remove wind" (guarded against non-chart nouns & counted nouns like "2025 guests")
    String.raw`^\s*(?:now\s+|also\s+|please\s+)?(?:add|include|remove|drop|exclude|hide|filter\s+out)\s+(?:the\s+|a\s+)?(?:(?:20\d\d|19\d\d|q[1-4])(?:\s+(?:data|values?|figures?|numbers?|too|also|as\s+well|and\b|to\s+the\s+(?:chart|graph|plot)\b)|(?=\s*(?:$|[,.;!?])))|[a-z][\w-]*(?:\s+[a-z][\w-]*){0,2}(?:\s+(?:too|also|as\s+well|series|line|bar|slice|column|row|data))?)\s*[.!]?$`,
  ].join("|"),
);
const CODE_FOLLOW_UP = new RegExp(
  [
    // Explicit code/UI action on a target: "add a pause button", "also add dark mode", "add keyboard shortcuts", "fix the reset button"
    String.raw`\b(?:add|include|support|implement|wire\s+up|hook\s+up|fix|debug|update|change|rename|refactor|adjust|tweak|remove|replace|style|center|align|hide|show|disable|enable)\s+(?:it|this|that|(?:the\s+|a\s+|an\s+)?(?:[\w-]+\s+){0,2}(?:button|reset|pause|play|start|stop|submit|cancel|input|form|modal|dialog|drawer|header|footer|nav|sidebar|layout|theme|dark\s+mode|light\s+mode|keyboard\s+shortcuts?|shortcuts?|hotkeys?|colors?|colours?|font|title|label|error|bug|crash|loop|timer|countdown|counter|break\s+mode|progress(?:\s+ring|\s+bar)?|sound|audio|chime|bell|alert|toast|animation|transition|state|handler|function|method|class|component|script|query|endpoint|route|style|styles|css|html|padding|margin|spacing|border|icon|table|list|card|slider|toggle|switch|checkbox|dropdown|menu|tabs?|tooltip|badge|validation|storage|localstorage|undo|redo))`,
    // Styling tweak: "make it more colorful", "make it less cluttered", "make the reset button smaller"
    String.raw`\b(?:make|keep)\s+(?:it|this|that|the\s+(?:[\w-]+\s+){0,2}(?:button|reset|input|form|layout|table|card|nav|page|app|site|ui|timer|text|font|design))\s+${STYLE_ADJECTIVE_SRC}\b`,
  ].join("|"),
);
const CODE_BROKEN_FOLLOW_UP =
  /\b(?:(?:it|this|that|the\s+[\w-]+|a\s+lot\s+of\s+stuff|some\s+stuff|things)\s+(?:doesn't|does\s+not|don't|do\s+not|isn't|is\s+not|aren't|are\s+not|won't|will\s+not|didn't|can't|cannot)\s+(?:work|working|run|start|stop|pause|reset|click|respond|update|save|load|render|compile|open|close|show|hide|toggle|submit|scroll)|(?:nothing\s+happens|it\s+freezes|it\s+crashes|throws?\s+an?\s+error)\b)/;
/** Continuation / multi-step polish asks after a coding turn ("great now continue", "keep going until you improve it"). */
const CODE_ITERATE_FOLLOW_UP =
  /\b(?:keep\s+(?:going|iterating|improving|working|building|refining)|(?:great\s+)?(?:now\s+)?continue\b|finish\s+(?:it|this|building|the\s+(?:site|page|app|design))|did\s+you\s+finish|are\s+you\s+done|improve\s+(?:it|this|the\s+design)|more\s+complete|polish\s+(?:it|this|the\s+design))\b/;
/** A whole message that only says carry on ("Keep going.", "Continue where you left off."), with nothing new to route. */
const BARE_CONTINUATION =
  /^\s*(?:please\s+)?(?:keep\s+going|continue(?:\s+where\s+you\s+left\s+off)?|go\s+on)(?:\s+please)?\s*[.!]*\s*$/;
/** Whether a message only says carry on. Such a turn belongs to the model that was working. */
export const isBareContinuation = (text: string): boolean => BARE_CONTINUATION.test(text.slice(0, SCAN_CHARS).toLowerCase());
/** Signals that an ask mentioning images is actually a broader build/design/iteration task for the LLM + generate_image tool. */
const MULTI_STEP_BUILD_WITH_IMAGES =
  /\b(?:needed\s+images?|missing\s+images?|placeholder\s+images?|doesn't\s+work|does\s+not\s+work|keep\s+going|improve\s+it|design\s+is|still\s+(?:very\s+)?basic|more\s+complete|and\s+tested|for\s+(?:the|my|this)\s+(?:website|site|page|portfolio|app|landing\s+page|hero|cards?))\b/;

/** Make expensive artwork only on request. A picture-related app or SVG is itself a code deliverable. */
export function pictureToolChoice(content: string): boolean | undefined {
  const text = content.slice(0, SCAN_CHARS).toLowerCase();
  const art = /\b(?:images?|photos?|pictures?|illustrations?|artwork|portraits?|photographs?)\b/;
  if (!art.test(text)) return detectImageIntent(text).isImageRequest || undefined;
  if (/\b(?:no|without|skip|avoid|don't|do not|never)\s+(?:[\w-]+\s+){0,3}(?:images?|photos?|pictures?|illustrations?|artwork)\b/.test(text)) return false;
  if (/\b(?:svg|image (?:converter|editor|viewer|picker|upload|loader|gallery|component|generator))\b/.test(text)) return undefined;
  const explicit = /\b(?:generate|draw|paint|illustrate|render)\s+(?:[\w-]+\s+){0,4}(?:images?|photos?|pictures?|illustrations?|artwork|portraits?|photographs?)\b/.test(text);
  return explicit || /\b(?:generate|draw|paint|illustrate|make|create|add|include|with)\s+(?:(?:a|an|the|any|some|new|custom|hero|background|original|generated|needed|missing|cover|header|realistic|product)\s+){0,5}(?:images?|photos?|pictures?|illustrations?|artwork|portraits?|photographs?)\b/.test(text) || undefined;
}

/** Words that ask for work in a linked folder rather than an answer about it. */
const FOLDER_ACTION =
  /\b(?:fix|change|add|run|build|rebuild|refactor|tests?|update|edit|implement|remove|delete|rename|move|create|write|install|upgrade|migrate|debug|rewrite|replace|clean\s+up|set\s+up|wire\s+up|hook\s+up|convert|bump|lint|format|scaffold|make|commit|revert|optimi[sz]e|speed\s+up|extract)\b/;
/** A request phrased as a question: "can you fix...", "could you add...", "please...". */
const REQUEST_START =
  /^\s*(?:(?:can|could|would|will)\s+you|please|let's|let\s+us|i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to)\b/;

/**
 * True when a message in a linked folder asks for work: some sentence that is not a question uses
 * an action word ("fix the login bug", "The app crashes on start. Can you look?"). Questions about
 * the folder ("what does this function do?", "how do I run the tests?") stay questions. Sentences
 * end at ., ! or ? followed by a space, or at a line break, so "auth.ts" stays one word.
 */
function asksFolderAction(lower: string): boolean {
  const sentences = lower.split(/(?<=[.!?])\s+|\n+/).map((sentence) => sentence.trim()).filter(Boolean);
  return sentences.some((sentence) => {
    const question = INTERROGATIVE_START.test(sentence) || (/\?$/.test(sentence) && !REQUEST_START.test(sentence));
    return !question && (FOLDER_ACTION.test(sentence) || DEBUG_ASK.test(sentence));
  });
}

/* ------------------------------------------------------------------------ */
/* Routing                                                                  */
/* ------------------------------------------------------------------------ */

type Complexity = "simple" | "complex";

interface Classification {
  intent: PromptIntent;
  complexity: Complexity;
  imagePrompt?: string;
  isFollowUp?: boolean;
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
  const wantsInteractive3d = INTERACTIVE_3D_SIGNAL.test(lower);
  const openEndedBuild = OPEN_ENDED_BUILD.test(raw.trim());
  // When both read as asks, the object nearest its verb wins:
  // "write a blog post about React" is writing, "write a Python script that emails" is code.
  const codeAsk = CODE_ASK.exec(lower);
  const writingAsk = WRITING_ASK.exec(lower);
  const asksForCode =
    wantsInteractive3d ||
    openEndedBuild ||
    (codeAsk !== null && (writingAsk === null || codeAsk[0].length < writingAsk[0].length));
  const isProseWriteAsk = writingAsk !== null && !asksForCode;

  const trimmed = raw.trim();
  const isChartFollowUp =
    Boolean(input.previousAssistantHadChart) &&
    trimmed.length <= 180 &&
    !INTERROGATIVE_START.test(lower) &&
    !EXPLICIT_PROSE_EXIT.test(lower) &&
    !NON_CHART_SERIES_OBJECT.test(lower) &&
    !isProseWriteAsk &&
    !asksForCode &&
    !looksLikeCode &&
    !CHART_AS_CODE.test(lower) &&
    CHART_FOLLOW_UP.test(lower);

  const wantsChart =
    !CHART_EXPLAIN.test(lower) &&
    !EXPLICIT_PROSE_EXIT.test(lower) &&
    ((CHART_NOUN.test(lower) && !CHART_FALSE_FRIEND.test(lower)) || CHART_DATA_ASK.test(lower));
  if (isChartFollowUp) {
    return { intent: "chart", complexity: "simple", isFollowUp: true };
  }
  const debugsCode = looksLikeCode && DEBUG_ASK.test(lower);
  // A linked folder makes an action request ("fix the login bug", "run the tests") a coding job.
  // Anything else ("what does this function do?", "show me a chart of signups") keeps its own intent.
  const folderAction = input.hasWorkspace && !isProseWriteAsk && !TONE_EDIT.test(lower) && asksFolderAction(lower);
  if (wantsChart && !CHART_AS_CODE.test(lower) && !folderAction && !isProseWriteAsk && !debugsCode) {
    return { intent: "chart", complexity: "simple" };
  }

  // Standalone one-shot image generation is only for pure picture requests.
  // When the user is iterating on code/websites/designs or asks for work in a linked folder,
  // keep the LLM in charge so it can call `generate_image` as a tool and embed the images cleanly.
  if (
    input.mode !== "chat" &&
    !input.hasAttachments &&
    !folderAction &&
    !(input.previousAssistantHadCode && PRIOR_BUILD_REFERENCE.test(lower)) &&
    !asksForCode &&
    !looksLikeCode &&
    !MULTI_STEP_BUILD_WITH_IMAGES.test(lower)
  ) {
    const found = detectImageIntent(raw);
    if (found.isImageRequest) return { intent: "image", complexity: "simple", imagePrompt: found.imagePrompt };
  }

  if (folderAction || looksLikeCode || asksForCode || (wantsChart && CHART_AS_CODE.test(lower))) {
    const complex =
      wantsInteractive3d || openEndedBuild || COMPLEX_CODE.test(lower) || REASONING.test(lower) || raw.length > 1500;
    return { intent: "coding", complexity: complex ? "complex" : "simple" };
  }

  // An explicit writing job (email, note, essay, README...) wins over analytical words in it.
  if (writingAsk !== null || TONE_EDIT.test(lower)) {
    const short = raw.length <= 160 && !input.hasAttachments;
    const isCodeDocFollowUp = Boolean(input.previousAssistantHadCode) && /\b(?:readme|changelog|documentation|docs?)\b/.test(lower);
    return { intent: "writing", complexity: short ? "simple" : "complex", ...(isCodeDocFollowUp ? { isFollowUp: true } : {}) };
  }

  const constraintCount = PLAN_ASK.test(lower) ? (lower.match(PLAN_CONSTRAINT)?.length ?? 0) : 0;
  if (REASONING.test(lower) || ARITHMETIC.test(lower) || constraintCount >= 3) {
    return { intent: "reasoning", complexity: "complex" };
  }

  // Short, targeted follow-ups ("add a pause button", "make it less cluttered", "fix the reset button",
  // "great now continue", "keep going until you improve it") keep active coding guidance.
  if (trimmed.length <= 260 && !INTERROGATIVE_START.test(lower) && !EXPLICIT_PROSE_EXIT.test(lower)) {
    if (input.previousAssistantHadCode && (CODE_BROKEN_FOLLOW_UP.test(lower) || CODE_ITERATE_FOLLOW_UP.test(lower))) {
      return { intent: "coding", complexity: "complex", isFollowUp: true };
    }
    if (input.previousAssistantHadCode && CODE_FOLLOW_UP.test(lower)) {
      return { intent: "coding", complexity: "simple", isFollowUp: true };
    }
  }
  // Allow targeted code-debugging and code-inspection questions ("Why isn't the reset button working?", "What does line 12 do?")
  // after a code reply to stay in coding, without hijacking everyday questions like "Why is the train running late?"
  // or "What is the state of the art in batteries?".
  const CODE_DEBUG_SUBJECT =
    /\b(?:why\s+(?:isn't|doesn't|won't|aren't|don't|did|is)\s+(?:the\s+(?:[\w-]+\s+)?(?:button|reset|pause|start|stop|timer|countdown|input|form|modal|header|footer|nav|sidebar|layout|theme|script|function|method|class|component|code|page|style|css|html|file|endpoint|route|query|state|handler|loop|tab|slider|toggle|preview|chart)|(?:it|this|that)\b(?![^?!.\n]{0,30}\b(?:running\s+late|late|delayed|raining|closed|sold\s+out|busy)\b)))\b/;
  const CODE_DEBUG_ACTION =
    /\b(?:working|work|compile|compiling|render|rendering|firing|triggering|updating|clicking|saving|loading|crashing|freezing|throwing|failing|failing\s+to\s+run|not\s+running|error|bug)\b/;
  const CODE_INSPECT_QUESTION =
    /\b(?:line\s+\d+|lines?\s+\d+\s*[-–to]+\s*\d+|(?:this|that|the)\s+(?:function|method|class|block|loop|snippet|code|file|component|regex|query|css|script|handler|hook|props|variable)|(?:this|that)\s+(?:state|style)|the\s+(?:css|component|app|button|timer|card)\s+(?:state|style))\b/;
  if (
    trimmed.length <= 180 &&
    input.previousAssistantHadCode &&
    CODE_DEBUG_SUBJECT.test(lower) &&
    CODE_DEBUG_ACTION.test(lower) &&
    !/\bapp\s+store\b/.test(lower)
  ) {
    return { intent: "coding", complexity: "complex", isFollowUp: true };
  }
  if (trimmed.length <= 180 && input.previousAssistantHadCode && CODE_INSPECT_QUESTION.test(lower)) {
    return { intent: "coding", complexity: "simple", isFollowUp: true };
  }

  // Carrying on is a follow-up, so Auto stays on the model that was doing the work.
  if (isBareContinuation(text)) return { intent: "chat", complexity: "simple", isFollowUp: true };

  // Live web lookup queries benefit from a balanced+ model that calls tools and synthesizes sources cleanly.
  if (input.webAccessEnabled !== false && WEB_RESEARCH_ASK.test(lower)) {
    return { intent: "chat", complexity: "complex" };
  }

  return { intent: "chat", complexity: "simple" };
}

/**
 * Role preference per kind of request, best first. With a linked folder or a complex web lookup
 * even a plain question may need tools, so it starts at balanced: the smallest models use tools poorly.
 */
function rolePreference(intent: PromptIntent, complexity: Complexity, hasWorkspace = false): readonly ModelRole[] {
  if (intent === "reasoning" || (intent === "coding" && complexity === "complex")) {
    return ["smart", "balanced", "fast"];
  }
  if (
    !hasWorkspace &&
    ((intent === "chat" && complexity === "simple") || intent === "image" || (intent === "writing" && complexity === "simple"))
  ) {
    return ["fast", "balanced", "smart"];
  }
  return ["balanced", "smart", "fast"];
}

function roleOf(model: ModelState): ModelRole {
  return model.recommendedRole ?? model.definition.role;
}

function intentScore(model: ModelState, intent: PromptIntent): number | null {
  const ranking = model.definition.ranking;
  if (!ranking) return null;
  if (intent === "coding") return ranking.coding ?? ranking.quality;
  if (intent === "reasoning") return ranking.reasoning ?? ranking.quality;
  return ranking.quality;
}

function pickAutoModel(installed: readonly ModelState[], prefs: readonly ModelRole[], intent: PromptIntent): ModelState | null {
  let rolePick: ModelState | null = null;
  // For general role selection, skip optional specialists belonging to a *different*
  // intent (for example, a non-reasoning coding specialist should not hijack reasoning
  // prompts away from a general Smart model). Fall back to all installed models of the
  // role only when no general model exists for that role.
  const compatible = (model: ModelState) =>
    !model.definition.specialty || model.definition.specialty === intent;
  for (const role of prefs) {
    const allForRole = installed.filter((model) => roleOf(model) === role);
    if (allForRole.length === 0) continue;
    const generalCandidates = allForRole.filter(compatible);
    const candidates = generalCandidates.length > 0 ? generalCandidates : allForRole;
    // Fast wants the quickest; balanced and smart want the most capable.
    const preferSmall = role === "fast";
    candidates.sort((a, b) => {
      if (intent === "reasoning" && a.definition.supportsReasoning !== b.definition.supportsReasoning) {
        return a.definition.supportsReasoning ? -1 : 1;
      }
      if (!preferSmall) {
        const scoreA = intentScore(a, intent);
        const scoreB = intentScore(b, intent);
        if (scoreA !== null && scoreB !== null && scoreA !== scoreB) {
          return scoreB - scoreA;
        }
      }
      const bySize = preferSmall
        ? a.definition.sizeBytes - b.definition.sizeBytes
        : b.definition.sizeBytes - a.definition.sizeBytes;
      return bySize || a.definition.id.localeCompare(b.definition.id);
    });
    rolePick = candidates[0]!;
    break;
  }
  // If the user explicitly installed an optional specialist matching this intent
  // (e.g. Devstral for coding, DeepSeek R1 for reasoning), compare its task score
  // with the role pick. File size is only a fallback for models without scores:
  // quantization and MoE architectures make bytes a poor proxy for capability.
  if (intent === "coding" || intent === "reasoning") {
    const specialists = installed.filter((model) => model.definition.specialty === intent);
    if (specialists.length > 0) {
      specialists.sort((a, b) => {
        const scoreA = intentScore(a, intent);
        const scoreB = intentScore(b, intent);
        if (scoreA !== null && scoreB !== null && scoreA !== scoreB) return scoreB - scoreA;
        return b.definition.sizeBytes - a.definition.sizeBytes || a.definition.id.localeCompare(b.definition.id);
      });
      const bestSpecialist = specialists[0]!;
      if (!rolePick) return bestSpecialist;
      const specialistScore = intentScore(bestSpecialist, intent);
      const roleScore = intentScore(rolePick, intent);
      const preferSpecialist = specialistScore !== null && roleScore !== null
        ? specialistScore >= roleScore
        : bestSpecialist.definition.sizeBytes >= rolePick.definition.sizeBytes * 0.8;
      if (preferSpecialist) return bestSpecialist;
    }
  }
  return rolePick;
}

export function routePrompt(input: RoutePromptInput): RoutePromptResult {
  const { intent, complexity, imagePrompt, isFollowUp } = classify(input);
  const installed = input.installedModels.filter((model) => model.status === "installed");
  // Auto sticks to the tested catalog. A model the person added runs when they pick it,
  // or when it is the only kind installed.
  const curated = installed.filter((model) => !model.definition.source);
  const autoBase = curated.length > 0 ? curated : installed;
  const hasVision = (model: ModelState) => Boolean(model.definition.mmproj);
  const visionInstalled = input.hasImages
    ? autoBase.some(hasVision) ? autoBase.filter(hasVision) : installed.filter(hasVision)
    : [];
  const autoPool = visionInstalled.length > 0 ? visionInstalled : autoBase;

  // Respect an explicit pick. An id that is no longer installed (an old
  // conversation, a deleted model) falls back to Auto rather than failing.
  const explicit =
    input.selectedModelId && input.selectedModelId !== "auto"
      ? installed.find((model) => model.definition.id === input.selectedModelId)
      : undefined;
  // On follow-up edits in Auto mode, keep the conversation's active model when it is
  // installed and does not downgrade a complex coding/reasoning turn.
  const sticky =
    !explicit && isFollowUp && complexity === "simple" && input.previousModelId
      ? autoPool.find((model) => model.definition.id === input.previousModelId)
      : undefined;
  const prefs = input.hasImages ? (["balanced", "smart", "fast"] as const) : rolePreference(intent, complexity, input.hasWorkspace);
  const model = explicit ?? sticky ?? pickAutoModel(autoPool, prefs, intent);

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
