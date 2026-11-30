import { useCallback, useEffect, useRef, useState } from "react";

// The browser's speech recogniser, described by hand because its types are not in every TypeScript
// library version and its name still carries a prefix in some browsers.
interface RecognitionResult {
  readonly isFinal: boolean;
  readonly [index: number]: { readonly transcript: string } | undefined;
}
interface RecognitionEvent {
  readonly results: ArrayLike<RecognitionResult>;
}
interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  /** Keeps the audio on this computer, where the browser offers that. */
  processLocally?: boolean;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
interface RecognizerClass {
  new (): Recognizer;
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string>;
}

/**
 * How speech can be turned into text here. "local" stays on this computer. "browser" is the
 * browser's own recogniser, which may send audio to its maker. "none" means there is no recogniser.
 */
export type DictationSupport = "local" | "browser" | "none";

function recognizerClass(): RecognizerClass | null {
  const scope = globalThis as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

function spokenLanguage(): string {
  return (globalThis.navigator?.language || "en-US").trim() || "en-US";
}

/**
 * Finds out what dictation can be offered. Inside the desktop app the answer is always none: the
 * app keeps the microphone locked, so a recogniser that looks available there would only be refused
 * the moment it was used. No button is better than one that cannot work.
 */
export async function dictationSupport(insideDesktopApp: boolean): Promise<DictationSupport> {
  if (insideDesktopApp) return "none";
  const Recognition = recognizerClass();
  if (!Recognition) return "none";
  if (typeof Recognition.available === "function") {
    try {
      const status = await Recognition.available({ langs: [spokenLanguage()], processLocally: true });
      if (status === "available") return "local";
    } catch {
      // Unknown language or an older browser: fall through to what the browser offers by itself.
    }
  }
  return "browser";
}

/** Everything heard so far, in order. Earlier phrases are final; the last may still change. */
export function transcriptOf(results: ArrayLike<RecognitionResult>): string {
  let text = "";
  for (let index = 0; index < results.length; index += 1) text += results[index]?.[0]?.transcript ?? "";
  return text.replace(/\s+/g, " ").trim();
}

/** Adds dictated words after what was already typed, with exactly one space between them. */
export function joinDictation(typed: string, spoken: string): string {
  if (!spoken) return typed;
  if (!typed || /\s$/.test(typed)) return typed + spoken;
  return `${typed} ${spoken}`;
}

/** What to tell the person when listening ends badly. Null for endings that need no words. */
export function dictationProblem(code: string): string | null {
  if (code === "aborted" || code === "no-speech") return null;
  if (code === "not-allowed" || code === "service-not-allowed") {
    return "Cloudless isn't allowed to use the microphone. You can allow it in your system or browser settings.";
  }
  if (code === "audio-capture") return "No microphone was found.";
  if (code === "language-not-supported") return "Dictation isn't available in your language here.";
  if (code === "network") return "Dictation couldn't reach a speech service. Typing still works.";
  return "Dictation stopped unexpectedly. Try again.";
}

export interface Dictation {
  support: DictationSupport;
  listening: boolean;
  start: () => void;
  /** Stops listening and keeps the words still on their way. */
  stop: () => void;
  /** Stops listening and drops anything not yet delivered, for when the person takes over by typing. */
  cancel: () => void;
}

/**
 * Dictation into a text field. `onText` receives everything heard since `start`, again each time it
 * grows or is corrected, so the caller places it after whatever was typed before.
 */
export function useDictation({
  insideDesktopApp,
  onText,
  onProblem,
}: {
  insideDesktopApp: boolean;
  onText: (spoken: string) => void;
  onProblem: (message: string) => void;
}): Dictation {
  const [support, setSupport] = useState<DictationSupport>("none");
  const [listening, setListening] = useState(false);
  const active = useRef<Recognizer | null>(null);
  const handlers = useRef({ onText, onProblem });
  handlers.current = { onText, onProblem };

  useEffect(() => {
    let current = true;
    void dictationSupport(insideDesktopApp).then((found) => {
      if (current) setSupport(found);
    });
    return () => {
      current = false;
    };
  }, [insideDesktopApp]);

  const release = useCallback((recognizer: Recognizer) => {
    recognizer.onresult = null;
    recognizer.onerror = null;
    recognizer.onend = null;
    if (active.current === recognizer) {
      active.current = null;
      setListening(false);
    }
  }, []);

  const cancel = useCallback(() => {
    const recognizer = active.current;
    if (!recognizer) return;
    release(recognizer);
    try {
      recognizer.abort();
    } catch {
      // Already stopped.
    }
  }, [release]);

  const stop = useCallback(() => {
    try {
      active.current?.stop();
    } catch {
      cancel();
    }
  }, [cancel]);

  const start = useCallback(() => {
    const Recognition = recognizerClass();
    if (!Recognition || support === "none" || active.current) return;
    const recognizer = new Recognition();
    recognizer.lang = spokenLanguage();
    recognizer.continuous = true;
    recognizer.interimResults = true;
    if (support === "local") recognizer.processLocally = true;
    recognizer.onresult = (event) => handlers.current.onText(transcriptOf(event.results));
    recognizer.onerror = (event) => {
      const problem = dictationProblem(event.error);
      if (problem) handlers.current.onProblem(problem);
    };
    recognizer.onend = () => release(recognizer);
    try {
      recognizer.start();
    } catch {
      handlers.current.onProblem("Dictation couldn't start. Try again.");
      return;
    }
    active.current = recognizer;
    setListening(true);
  }, [support, release]);

  // Leaving the screen ends the session, so the microphone is never left on.
  useEffect(() => cancel, [cancel]);

  return { support, listening, start, stop, cancel };
}
