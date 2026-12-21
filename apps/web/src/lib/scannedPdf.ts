import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import jbig2 from "pdfjs-dist/wasm/jbig2.wasm?url";
import openjpeg from "pdfjs-dist/wasm/openjpeg.wasm?url";
import qcms from "pdfjs-dist/wasm/qcms_bg.wasm?url";
import { createWorker, OEM } from "tesseract.js";
import ocrWorker from "tesseract.js/dist/worker.min.js?url";
import ocrCore from "tesseract.js-core/tesseract-core-lstm.wasm.js?url";
import english from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url";

const MAX_PAGES = 25;
const IMAGE_OCR_TARGET_EDGE = 1200;
const IMAGE_OCR_MAX_EDGE = 2600;
const IMAGE_OCR_MAX_SCALE = 3;
const IMAGE_OCR_PADDING = 24;
const assets: Record<string, string> = { "jbig2.wasm": jbig2, "openjpeg.wasm": openjpeg, "qcms_bg.wasm": qcms };

async function packagedBytes(url: string) {
  const response = await fetch(url, { mode: "same-origin" });
  if (!response.ok) throw new Error("The local scan reader could not load. Reopen Cloudless and try again.");
  return new Uint8Array(await response.arrayBuffer());
}

// PDF.js requests its optional scan decoders by filename. Resolve only shipped assets.
class PdfScanDecoders {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const url = kind === "wasmUrl" && Object.hasOwn(assets, filename) ? assets[filename] : undefined;
    if (!url) throw new Error("This PDF requires an unsupported local font or decoder.");
    return packagedBytes(url);
  }
}

function createOfflineOcrWorker(isClosed: () => boolean) {
  // Pin both the language directory and engine to this installation. The defaults point to CDNs.
  return new Promise<Awaited<ReturnType<typeof createWorker>>>((resolve, reject) => {
    const startup = createWorker("eng", OEM.LSTM_ONLY, {
      langPath: new URL(".", new URL(english, location.href)).href,
      workerPath: new URL(ocrWorker, location.href).href,
      corePath: new URL(ocrCore, location.href).href,
      workerBlobURL: false, cacheMethod: "none",
      errorHandler: (error: unknown) => reject(new Error(`The offline English scan reader could not start. ${String(error)}`)),
    });
    void startup.then((ready) => {
      if (isClosed()) void ready.terminate();
      else resolve(ready);
    }, reject);
  });
}

function makeInterruptController(timeoutMs: number, timeoutMessage: string, signal?: AbortSignal) {
  const cancel = new AbortController();
  const abort = () => cancel.abort(new Error("Scan reading stopped."));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = window.setTimeout(() => cancel.abort(new Error(timeoutMessage)), timeoutMs);
  const interrupted = new Promise<never>((_, reject) => {
    if (cancel.signal.aborted) reject(cancel.signal.reason);
    else cancel.signal.addEventListener("abort", () => reject(cancel.signal.reason), { once: true });
  });
  return {
    interrupted,
    cleanup: () => {
      window.clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    },
  };
}

async function recognizePage(
  page: import("pdfjs-dist").PDFPageProxy,
  worker: Awaited<ReturnType<typeof createWorker>>,
  interrupted: Promise<never>,
) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(2.5, 2600 / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  try {
    await Promise.race([page.render({ canvas, viewport, background: "white" }).promise, interrupted]);
    const result = await Promise.race([worker.recognize(canvas), interrupted]);
    return result.data.text.trim();
  } finally {
    canvas.width = canvas.height = 0;
    page.cleanup();
  }
}

/** Bounded, serial OCR. Original pixels and the recognition model stay in the renderer. */
export async function readScannedPdf(file: File, onPage: (page: number, total: number) => void, signal?: AbortSignal) {
  if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
    throw new Error("Offline scan reading requires Web Workers and WebAssembly. Open this PDF in the desktop app.");
  }
  signal?.throwIfAborted();
  GlobalWorkerOptions.workerSrc = new URL(pdfWorker, location.href).href;
  const loading = getDocument({ data: new Uint8Array(await file.arrayBuffer()), BinaryDataFactory: PdfScanDecoders,
    useWorkerFetch: false, maxImageSize: 48_000_000, canvasMaxAreaInBytes: 32_000_000, enableXfa: false });
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  // Terminating a Tesseract worker during recognition leaves its promise pending. Race the
  // current step with cancellation and release both workers before the draft becomes writable.
  const { interrupted, cleanup } = makeInterruptController(10 * 60_000, "Scan reading took too long. Try fewer pages.", signal);
  let closed = false;
  try {
    const pdf = await Promise.race([loading.promise, interrupted]);
    if (pdf.numPages > MAX_PAGES) throw new Error(`Choose up to ${MAX_PAGES} pages at a time. This PDF has ${pdf.numPages} pages.`);
    onPage(1, pdf.numPages);
    worker = await Promise.race([createOfflineOcrWorker(() => closed), interrupted]);
    const pages: string[] = [];
    let hasWords = false;
    for (let n = 1; n <= pdf.numPages; n++) {
      onPage(n, pdf.numPages);
      const page = await Promise.race([pdf.getPage(n), interrupted]);
      const words = await recognizePage(page, worker, interrupted);
      hasWords ||= words.length > 0;
      pages.push(`[Page ${n}]\n${words || "(No English text recognized on this page.)"}`);
    }
    if (!hasWords) throw new Error("No English text was recognized. Try a sharper scan.");
    return pages.join("\n\n");
  } finally {
    closed = true;
    cleanup();
    await Promise.allSettled([worker?.terminate(), loading.destroy()]);
  }
}

/**
 * Reads English text from a PNG, JPEG, or WebP picture privately in the renderer.
 * Small screenshots and tightly cropped receipts are upscaled with a quiet white margin
 * so fine digits and edge words stay legible to the offline LSTM recognizer.
 */
export async function readImageText(file: Blob, signal?: AbortSignal): Promise<string> {
  if (typeof Worker === "undefined" || typeof WebAssembly === "undefined" || typeof createImageBitmap !== "function") {
    throw new Error("Offline text reading requires Web Workers and WebAssembly. Open this picture in the desktop app.");
  }
  signal?.throwIfAborted();
  const { interrupted, cleanup } = makeInterruptController(2 * 60_000, "Reading text from this picture took too long.", signal);
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  let bitmap: ImageBitmap | undefined;
  let closed = false;
  const canvas = document.createElement("canvas");
  try {
    bitmap = await Promise.race([createImageBitmap(file), interrupted]);
    const longest = Math.max(bitmap.width, bitmap.height, 1);
    const scale = longest < IMAGE_OCR_TARGET_EDGE
      ? Math.min(IMAGE_OCR_MAX_SCALE, IMAGE_OCR_TARGET_EDGE / longest)
      : longest > IMAGE_OCR_MAX_EDGE
        ? IMAGE_OCR_MAX_EDGE / longest
        : 1;
    const drawW = Math.max(1, Math.round(bitmap.width * scale));
    const drawH = Math.max(1, Math.round(bitmap.height * scale));
    canvas.width = drawW + IMAGE_OCR_PADDING * 2;
    canvas.height = drawH + IMAGE_OCR_PADDING * 2;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not prepare this picture for offline text reading.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, IMAGE_OCR_PADDING, IMAGE_OCR_PADDING, drawW, drawH);
    worker = await Promise.race([createOfflineOcrWorker(() => closed), interrupted]);
    const result = await Promise.race([worker.recognize(canvas), interrupted]);
    const text = result.data.text.trim();
    if (!text) throw new Error("No English text was recognized in this picture. Try a sharper image.");
    return text;
  } finally {
    closed = true;
    cleanup();
    canvas.width = canvas.height = 0;
    bitmap?.close();
    await Promise.allSettled([worker?.terminate()]);
  }
}

/** Preserve selectable text verbatim. Only pages without text go through the local English reader. */
export async function readLibraryPdf(file: File, onScan: (page: number, total: number) => void) {
  GlobalWorkerOptions.workerSrc = new URL(pdfWorker, location.href).href;
  const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()), BinaryDataFactory: PdfScanDecoders,
    useWorkerFetch: false, maxImageSize: 48_000_000, canvasMaxAreaInBytes: 32_000_000, enableXfa: false });
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  let closed = false;
  const { interrupted, cleanup } = makeInterruptController(10 * 60_000, "Indexing took too long. Split the PDF into smaller files.");
  try {
    const pdf = await Promise.race([task.promise, interrupted]);
    if (pdf.numPages > 250) throw new Error("Split PDFs over 250 pages into smaller files.");
    const pages: string[] = [];
    let size = 0;
    let unreadable = 0;
    let scans = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await Promise.race([pdf.getPage(n), interrupted]);
      let text = (await Promise.race([page.getTextContent(), interrupted])).items.map(item =>
        "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
      if (!text) {
        if (++scans > MAX_PAGES) throw new Error(`Split PDFs with more than ${MAX_PAGES} scanned pages into smaller files.`);
        onScan(n, pdf.numPages);
        worker ??= await Promise.race([createOfflineOcrWorker(() => closed), interrupted]);
        text = await recognizePage(page, worker, interrupted);
      } else page.cleanup();
      if (!text) { unreadable++; continue; }
      size += text.length;
      if (size > 250000) throw new Error("Split PDFs with more than 250,000 characters into smaller files.");
      pages.push(`[Page ${n}]\n${text}`);
    }
    if (!pages.length) throw new Error("No readable text. Try a clearer English scan.");
    return { content: pages.join("\n\n"), unreadable };
  } finally {
    closed = true;
    cleanup();
    await Promise.allSettled([worker?.terminate(), task.destroy()]);
  }
}
