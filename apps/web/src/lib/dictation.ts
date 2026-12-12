import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "./api";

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
 * How speech can be turned into text here. "local" stays on this computer (either Cloudless's
 * on-device Whisper engine or on-device browser speech). "browser" is the browser's own
 * recogniser, which may send audio to its maker. "none" means there is no recogniser.
 */
export type DictationSupport = "local" | "browser" | "none";

type DictationBackend = "server" | "speech-api-local" | "speech-api-browser" | "none";

const TARGET_SAMPLE_RATE = 16_000;
/** Cap a single recording at 3 minutes (~5.7 MB as 16 kHz mono 16-bit PCM WAV). */
const MAX_RECORDING_SECONDS = 180;

function recognizerClass(): RecognizerClass | null {
  const scope = globalThis as { SpeechRecognition?: RecognizerClass; webkitSpeechRecognition?: RecognizerClass };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

function hasMicrophoneCapture(): boolean {
  return (
    typeof globalThis.navigator?.mediaDevices?.getUserMedia === "function" &&
    typeof (globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown }).AudioContext !== "undefined"
  );
}

function spokenLanguage(): string {
  return (globalThis.navigator?.language || "en-US").trim() || "en-US";
}

/**
 * Downsamples Float32 PCM samples to 16 kHz mono and encodes a standard 16-bit PCM RIFF/WAVE file.
 * Runs 100% locally in memory with zero external dependencies.
 */
export function encodeWav16kMono(samples: Float32Array, sourceSampleRate: number): Uint8Array {
  const rate = Number.isFinite(sourceSampleRate) && sourceSampleRate > 0 ? sourceSampleRate : TARGET_SAMPLE_RATE;
  let mono: Float32Array;
  if (Math.abs(rate - TARGET_SAMPLE_RATE) < 1) {
    mono = samples;
  } else {
    const ratio = rate / TARGET_SAMPLE_RATE;
    const outLength = Math.max(1, Math.floor(samples.length / ratio));
    mono = new Float32Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j += 1) sum += samples[j] ?? 0;
      mono[i] = sum / (end - start);
    }
  }

  const dataBytes = mono.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < mono.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, mono[i] ?? 0));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * Finds out what dictation can be offered.
 * When Cloudless's on-device speech engine is ready (or installable) and microphone capture exists,
 * dictation stays 100% local in both desktop and browser builds. Otherwise, outside the desktop
 * app, falls back to the browser's speech recogniser.
 */
export async function dictationSupport(
  insideDesktopApp: boolean,
  options?: { serverSpeechAvailable?: boolean; hasMicrophone?: boolean },
): Promise<DictationSupport> {
  const canRecord = options?.hasMicrophone ?? hasMicrophoneCapture();
  if (options?.serverSpeechAvailable && canRecord) return "local";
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
  if (code === "not-allowed" || code === "service-not-allowed" || code === "NotAllowedError") {
    return "Cloudless isn't allowed to use the microphone. You can allow it in your system or browser settings.";
  }
  if (code === "audio-capture" || code === "NotFoundError") return "No microphone was found.";
  if (code === "language-not-supported") return "Dictation isn't available in your language here.";
  if (code === "network") return "Dictation couldn't reach a speech service. Typing still works.";
  return "Dictation stopped unexpectedly. Try again.";
}

export interface Dictation {
  support: DictationSupport;
  /** The engine reports the first-use download size before audio capture starts. */
  setupDetail: string | null;
  /** Waiting for the microphone (a permission prompt, say). Typing or a second click cancels it. */
  starting: boolean;
  listening: boolean;
  transcribing: boolean;
  start: () => void;
  /** Stops listening and keeps the words still on their way. */
  stop: () => void;
  /** Stops listening and drops anything not yet delivered, for when the person takes over by typing. */
  cancel: () => void;
}

/** The audio graph that captures microphone samples for local transcription. */
export interface RecorderGraph {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  sink: GainNode;
}

/**
 * Wires the microphone into a silent capture graph. If any step fails, the microphone and the
 * partly built audio context are released before the error reaches the caller, so a failed start
 * never leaves the mic light on.
 */
export function openRecorderGraph(
  stream: MediaStream,
  createContext: () => AudioContext,
  onSamples: (samples: Float32Array) => void,
): RecorderGraph {
  let context: AudioContext | null = null;
  try {
    context = createContext();
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, 1, 1);
    const sink = context.createGain();
    sink.gain.value = 0;
    processor.onaudioprocess = (event) => onSamples(new Float32Array(event.inputBuffer.getChannelData(0)));
    source.connect(processor);
    processor.connect(sink);
    sink.connect(context.destination);
    return { context, source, processor, sink };
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    if (context) void context.close().catch(() => undefined);
    throw error;
  }
}

interface LocalRecorderSession {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  sink: GainNode;
  chunks: Float32Array[];
  sampleRate: number;
  limitTimer: number;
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
  const [setupDetail, setSetupDetail] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const startingRef = useRef(false);
  const backendRef = useRef<DictationBackend>("none");
  const activeRecognizer = useRef<Recognizer | null>(null);
  const activeRecorder = useRef<LocalRecorderSession | null>(null);
  const transcribeAbort = useRef<AbortController | null>(null);
  const startRequestId = useRef(0);
  const handlers = useRef({ onText, onProblem });
  handlers.current = { onText, onProblem };

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    void (async () => {
      let serverSpeechAvailable = false;
      if (hasMicrophoneCapture()) {
        try {
          const status = await api.getSpeechStatus(controller.signal);
          serverSpeechAvailable = Boolean(status.available || status.canInstall);
          if (current) setSetupDetail(serverSpeechAvailable && !status.modelReady ? status.detail : null);
        } catch {
          serverSpeechAvailable = false;
        }
      }
      if (!current) return;
      if (serverSpeechAvailable && hasMicrophoneCapture()) {
        backendRef.current = "server";
        setSupport("local");
        return;
      }
      const found = await dictationSupport(insideDesktopApp, { serverSpeechAvailable: false });
      if (!current) return;
      backendRef.current =
        found === "local" ? "speech-api-local" : found === "browser" ? "speech-api-browser" : "none";
      setSupport(found);
    })();
    return () => {
      current = false;
      controller.abort();
    };
  }, [insideDesktopApp]);

  const teardownRecorder = useCallback((recorder: LocalRecorderSession) => {
    window.clearTimeout(recorder.limitTimer);
    recorder.processor.onaudioprocess = null;
    try {
      recorder.source.disconnect();
      recorder.processor.disconnect();
      recorder.sink.disconnect();
    } catch {
      // Already disconnected.
    }
    for (const track of recorder.stream.getTracks()) track.stop();
    void recorder.context.close().catch(() => undefined);
    if (activeRecorder.current === recorder) activeRecorder.current = null;
  }, []);

  const releaseRecognizer = useCallback((recognizer: Recognizer) => {
    recognizer.onresult = null;
    recognizer.onerror = null;
    recognizer.onend = null;
    if (activeRecognizer.current === recognizer) {
      activeRecognizer.current = null;
      setListening(false);
    }
  }, []);

  const markStarting = useCallback((value: boolean) => {
    startingRef.current = value;
    setStarting(value);
  }, []);

  const cancel = useCallback(() => {
    startRequestId.current += 1;
    if (startingRef.current) markStarting(false);
    if (transcribeAbort.current) {
      transcribeAbort.current.abort();
      transcribeAbort.current = null;
      setTranscribing(false);
    }
    if (activeRecorder.current) {
      teardownRecorder(activeRecorder.current);
      setListening(false);
    }
    const recognizer = activeRecognizer.current;
    if (recognizer) {
      releaseRecognizer(recognizer);
      try {
        recognizer.abort();
      } catch {
        // Already stopped.
      }
    }
  }, [markStarting, releaseRecognizer, teardownRecorder]);

  const finishLocalRecording = useCallback(
    (recorder: LocalRecorderSession) => {
      teardownRecorder(recorder);
      setListening(false);
      const merged = mergeFloat32Chunks(recorder.chunks);
      if (merged.length < Math.floor(recorder.sampleRate * 0.15)) return;
      const wav = encodeWav16kMono(merged, recorder.sampleRate);
      const controller = new AbortController();
      transcribeAbort.current = controller;
      setTranscribing(true);
      void api
        .transcribeAudio(wav, spokenLanguage(), controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setSetupDetail(null);
          const spoken = result.text.trim();
          if (spoken) handlers.current.onText(spoken);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          const msg = error instanceof Error && error.message.trim()
            ? error.message
            : "Local voice transcription failed. Try again.";
          handlers.current.onProblem(msg);
        })
        .finally(() => {
          if (transcribeAbort.current === controller) {
            transcribeAbort.current = null;
            setTranscribing(false);
          }
        });
    },
    [teardownRecorder],
  );

  const stop = useCallback(() => {
    if (activeRecorder.current) {
      finishLocalRecording(activeRecorder.current);
      return;
    }
    try {
      activeRecognizer.current?.stop();
    } catch {
      cancel();
    }
  }, [cancel, finishLocalRecording]);

  const start = useCallback(() => {
    if (support === "none" || activeRecognizer.current || activeRecorder.current || transcribing) return;
    // A second click while the microphone prompt is still open cancels the pending start.
    if (startingRef.current) {
      cancel();
      return;
    }

    if (backendRef.current === "server") {
      const requestId = ++startRequestId.current;
      markStarting(true);
      void navigator.mediaDevices
        .getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
        .then((stream) => {
          if (startRequestId.current !== requestId) {
            // Cancelled (typing, a second click, leaving the screen) while the prompt was open.
            for (const track of stream.getTracks()) track.stop();
            return;
          }
          markStarting(false);
          const chunks: Float32Array[] = [];
          let graph: RecorderGraph;
          try {
            graph = openRecorderGraph(stream, () => new window.AudioContext(), (samples) => chunks.push(samples));
          } catch {
            handlers.current.onProblem("Dictation couldn't start. Try again.");
            return;
          }
          const recorder: LocalRecorderSession = {
            stream,
            ...graph,
            chunks,
            sampleRate: graph.context.sampleRate || 48_000,
            limitTimer: window.setTimeout(() => {
              if (activeRecorder.current === recorder) finishLocalRecording(recorder);
            }, MAX_RECORDING_SECONDS * 1000),
          };
          activeRecorder.current = recorder;
          setListening(true);
        })
        .catch((error: unknown) => {
          if (startRequestId.current !== requestId) return;
          markStarting(false);
          const name = error instanceof Error ? error.name : "";
          const problem = dictationProblem(name || "audio-capture");
          if (problem) handlers.current.onProblem(problem);
        });
      return;
    }

    const Recognition = recognizerClass();
    if (!Recognition) return;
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
    recognizer.onend = () => releaseRecognizer(recognizer);
    try {
      recognizer.start();
    } catch {
      handlers.current.onProblem("Dictation couldn't start. Try again.");
      return;
    }
    activeRecognizer.current = recognizer;
    setListening(true);
  }, [cancel, finishLocalRecording, markStarting, releaseRecognizer, support, transcribing]);

  // Leaving the screen ends the session, so the microphone is never left on.
  useEffect(() => cancel, [cancel]);

  return { support, setupDetail, starting, listening, transcribing, start, stop, cancel };
}
