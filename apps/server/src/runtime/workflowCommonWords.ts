/**
 * The words the workflow picker gives no weight.
 *
 * A message is taken to be about a workflow when it holds words that workflow's name and
 * description hold. Some words are in almost every request and almost every description, so
 * sharing them says nothing. They are listed here, in one place, so the list can be read and
 * changed without reading the rule. The tests read this file.
 */

/**
 * Common task words. "Write", "fix" and "page" turn up whatever the task is, so they never count
 * as a sign that a message is about one workflow. Other forms of a word ("fixes", "fixing",
 * "fixed") are covered by the one entry.
 */
export const WORKFLOW_COMMON_WORDS: readonly string[] = Object.freeze([
  // What people ask for.
  "add", "apply", "begin", "build", "call", "change", "check", "choose", "clean", "close", "come", "compare",
  "complete", "continue", "copy", "create", "delete", "describe", "draft", "edit", "end", "explain", "fail", "find",
  "finish", "fix", "follow", "format", "generate", "handle", "help", "improve", "include", "keep", "know", "learn",
  "list", "load", "look", "make", "manage", "move", "open", "pass", "pick", "plan", "prepare", "print",
  "provide", "put", "read", "remove", "rename", "replace", "return", "review", "rewrite", "run", "save", "search",
  "see", "send", "set", "share", "show", "sort", "start", "stop", "summarize", "summarise", "take", "tell",
  "test", "think", "try", "turn", "update", "work", "write",
  // What they ask about.
  "answer", "app", "bug", "case", "code", "content", "data", "detail", "doc", "document", "error", "example",
  "feature", "file", "function", "idea", "information", "issue", "item", "kind", "line", "message", "name", "note",
  "number", "option", "output", "page", "part", "people", "person", "point", "problem", "project", "question", "reason",
  "report", "request", "result", "step", "summary", "task", "team", "text", "thing", "time", "title", "tool",
  "type", "value", "way", "word",
  // How they describe it.
  "bad", "best", "better", "big", "different", "easy", "fast", "good", "great", "hard", "high", "large",
  "long", "low", "new", "old", "quick", "right", "short", "simple", "slow", "small", "whole", "wrong",
]);

/**
 * Small words that hold a sentence together, and the words a description uses to say when it
 * applies ("Use when the user asks ..."). They are skipped when two words are checked for
 * standing together, and they never count for anything. Written without apostrophes, the way the
 * picker reads them: "don't" is "dont".
 */
export const WORKFLOW_FUNCTION_WORDS: readonly string[] = Object.freeze([
  "a", "an", "the", "this", "that", "these", "those", "some", "any", "each", "every", "all", "both", "either",
  "neither", "no", "not", "none", "other", "another", "such", "same", "own", "more", "most", "less", "few", "fewer",
  "many", "much", "several", "enough",
  "i", "me", "my", "mine", "myself", "we", "us", "our", "ours", "you", "your", "yours", "u", "he", "him", "his",
  "she", "her", "hers", "it", "its", "they", "them", "their", "theirs", "who", "whom", "whose", "which", "what",
  "whatever", "someone", "anyone", "everyone", "something", "anything", "everything", "nothing",
  "one", "ones", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "first", "second", "third",
  "last", "next",
  "am", "is", "are", "was", "were", "be", "been", "being", "do", "does", "did", "done", "doing", "have", "has", "had",
  "having", "can", "could", "will", "would", "shall", "should", "may", "might", "must", "cant", "couldnt", "wont",
  "wouldnt", "shouldnt", "dont", "doesnt", "didnt", "isnt", "arent", "wasnt", "werent", "im", "ive", "ill", "youre",
  "youve", "theyre", "thats", "whats", "let", "lets",
  "and", "or", "but", "nor", "so", "yet", "if", "then", "than", "because", "while", "when", "whenever", "where",
  "why", "how", "whether", "although", "though", "unless", "until", "since", "as",
  "of", "in", "on", "at", "to", "for", "from", "by", "with", "without", "about", "into", "onto", "over", "under",
  "between", "through", "during", "before", "after", "above", "below", "up", "down", "out", "off", "again", "against",
  "across", "around", "near", "behind", "per", "via", "upon", "within", "along",
  "here", "there", "now", "just", "only", "also", "too", "very", "really", "quite", "still", "even", "ever", "never",
  "always", "already", "maybe", "perhaps", "please", "pls", "thanks", "thank", "ok", "okay", "yes", "hey", "hi", "hello",
  "use", "uses", "used", "using", "user", "users", "say", "says", "said", "ask", "asks", "asked", "asking", "want",
  "wants", "wanted", "need", "needs", "needed", "like", "get", "gets", "getting", "got", "give", "gives", "given",
  "go", "goes", "going", "etc",
]);
