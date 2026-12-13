import type { ChatAttachment } from "@cloudless/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ATTACHMENT_ACCEPT,
  attachmentAccept,
  attachmentPictureSrc,
  bytesToBase64,
  isImageAttachment,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  mergeAttachments,
  mergeProblems,
  readAttachments,
  readImageDimensions,
  sniffImageType,
  VISION_UNAVAILABLE_NOTICE,
  type DocumentExtractor,
} from "../attachments";
import {
  addDraftAttachments,
  beginDraftRead,
  draftReadsInFlight,
  loadDraftAttachments,
  resetDraftStoreForTests,
} from "../draftStore";

const ascii = (text: string) => [...text].map((character) => character.charCodeAt(0));
const be16 = (value: number) => [(value >> 8) & 0xff, value & 0xff];
const be32 = (value: number) => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
const le16 = (value: number) => [value & 0xff, (value >> 8) & 0xff];
const le24 = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
const le32 = (value: number) => [...le16(value & 0xffff), ...le16((value >>> 16) & 0xffff)];

/** The start of a PNG: its signature and the IHDR chunk that says how large the picture is. */
const png = (width: number, height: number) => [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...be32(13), ...ascii("IHDR"), ...be32(width), ...be32(height), 8, 6, 0, 0, 0,
];

/** The start of a JPEG. `before` stands in for the notes a camera writes ahead of the frame header. */
const jpeg = (width: number, height: number, { marker = 0xc0, before = [] as number[] } = {}) => [
  0xff, 0xd8,
  0xff, 0xe0, ...be16(16), ...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
  ...before,
  0xff, marker, ...be16(17), 8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
];

const riff = (chunk: string, data: number[]) => [
  ...ascii("RIFF"), ...le32(4 + 8 + data.length), ...ascii("WEBP"), ...ascii(chunk), ...le32(data.length), ...data,
];
/** The three ways a WebP states its size: lossy, lossless and extended. */
const webp = (width: number, height: number) =>
  riff("VP8 ", [0x10, 0, 0, 0x9d, 0x01, 0x2a, ...le16(width), ...le16(height)]);
const webpLossless = (width: number, height: number) => {
  const packed = (width - 1) | ((height - 1) << 14);
  return riff("VP8L", [0x2f, ...le32(packed)]);
};
const webpExtended = (width: number, height: number) =>
  riff("VP8X", [0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]);

const PNG = png(640, 480);
const JPEG = jpeg(640, 480);
const WEBP = webp(640, 480);

/** A file of `size` bytes that starts with the given signature. */
function file(name: string, type: string, signature: readonly number[], size = signature.length): File {
  const bytes = new Uint8Array(size);
  bytes.set(signature);
  return new File([bytes], name, { type });
}

const never: DocumentExtractor = () => Promise.reject(new Error("no document expected"));

describe("code files with generic or misleading MIME types", () => {
  it.each([
    ["index.ts", "video/mp2t", "export const answer = 42;"],
    ["script.py", "application/octet-stream", "print('hello')"],
    ["config.yaml", "application/x-yaml", "enabled: true"],
  ])("reads %s as text even when its MIME type is %s", async (name, type, content) => {
    const result = await readAttachments([new File([content], name, { type })], [], { extract: never });
    expect(result.problems).toEqual([]);
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]?.content).toBe(content);
  });

  it("offers OCR for textless PDFs and attaches recognized page references only after the user chooses it", async () => {
    const file = new File(["scan"], "notes.pdf", { type: "application/pdf" });
    const extract = vi.fn(async () => { throw new Error("This PDF has no extractable text (it may be a scanned image)."); });
    const offerScan = vi.fn();
    const scanPdf = vi.fn(async () => "[Page 1]\nFirst.\n\n[Page 2]\nSecond.");
    const first = await readAttachments([file], [], { extract, offerScan });
    expect(first.attachments).toEqual([]);
    expect(offerScan).toHaveBeenCalledWith(file);
    expect(scanPdf).not.toHaveBeenCalled();
    const second = await readAttachments([file], [], { extract, scanPdf });
    expect(second.attachments[0]).toMatchObject({ name: file.name, kind: "document", content: "[Page 1]\nFirst.\n\n[Page 2]\nSecond." });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("still rejects actual binary data renamed as a supported code file", async () => {
    const result = await readAttachments([
      new File([new Uint8Array([0, 1, 2, 3])], "index.ts", { type: "video/mp2t" }),
      new File(["binary archive"], "archive.zip", { type: "application/zip" }),
    ], [], { extract: never });
    expect(result.attachments).toEqual([]);
    expect(result.problems).toHaveLength(2);
  });
});

describe("image attachments", () => {
  it("reads PNG, JPEG and WebP pictures as data URLs for the model to look at", async () => {
    const { attachments, problems } = await readAttachments(
      [file("shot.png", "image/png", PNG), file("photo.jpg", "image/jpeg", JPEG), file("art.webp", "image/webp", WEBP)],
      [],
      { extract: never },
    );
    expect(problems).toEqual([]);
    expect(attachments.map((entry) => [entry.name, entry.kind, entry.mimeType, entry.content, entry.size])).toEqual([
      ["shot.png", "image", "image/png", "", PNG.length],
      ["photo.jpg", "image", "image/jpeg", "", JPEG.length],
      ["art.webp", "image", "image/webp", "", WEBP.length],
    ]);
    expect(attachments[0]?.dataUrl).toBe(`data:image/png;base64,${bytesToBase64(new Uint8Array(PNG))}`);
    expect(attachments.every(isImageAttachment)).toBe(true);
  });

  it("trusts the picture's first bytes over its name and type", async () => {
    // A JPEG saved with a .png name is sent as what it really is.
    const renamed = await readAttachments([file("really-a-jpeg.png", "image/png", JPEG)], [], { extract: never });
    expect(renamed.attachments[0]).toMatchObject({ kind: "image", mimeType: "image/jpeg" });
    expect(renamed.attachments[0]?.dataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);

    // A picture dragged from somewhere that gives no type is recognised by its name.
    const untyped = await readAttachments([file("untyped.webp", "", WEBP)], [], { extract: never });
    expect(untyped.attachments[0]).toMatchObject({ kind: "image", mimeType: "image/webp" });

    // Text with a picture's name, and formats the model cannot see, are turned away with a reason.
    const refused = await readAttachments(
      [new File(["not a picture"], "fake.png", { type: "image/png" }), file("clip.gif", "image/gif", [0x47, 0x49, 0x46])],
      [],
      { extract: never },
    );
    expect(refused.attachments).toEqual([]);
    expect(refused.problems).toEqual([
      "“fake.png” isn't a picture Cloudless can look at. It reads PNG, JPEG and WebP images.",
      "“clip.gif” isn't a picture Cloudless can look at. It reads PNG, JPEG and WebP images.",
    ]);
    expect(sniffImageType(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
  });

  it("allows pictures up to 2 MB, well past the limit for text files", async () => {
    const large = file("large.png", "image/png", PNG, MAX_IMAGE_BYTES);
    const tooLarge = file("huge.png", "image/png", PNG, MAX_IMAGE_BYTES + 1);
    expect(large.size).toBeGreaterThan(MAX_ATTACHMENT_BYTES);

    const { attachments, problems } = await readAttachments([large, tooLarge], [], { extract: never });
    expect(attachments.map((entry) => entry.name)).toEqual(["large.png"]);
    expect(attachments[0]?.size).toBe(MAX_IMAGE_BYTES);
    expect(problems).toEqual(["“huge.png” is over 2 MB. Try a smaller picture."]);
  });

  it("keeps the pictures on one message small enough to send together", async () => {
    // Four full-size pictures fill the budget, so a fifth has to wait for the next message.
    const count = Math.floor(MAX_IMAGE_TOTAL_BYTES / MAX_IMAGE_BYTES);
    const full = Array.from({ length: count }, (_, index) => file(`full-${index}.png`, "image/png", PNG, MAX_IMAGE_BYTES));
    const extra = file("extra.png", "image/png", PNG, 1024);
    expect(count).toBeLessThan(MAX_ATTACHMENTS);

    const { attachments, problems } = await readAttachments([...full, extra], [], { extract: never });
    expect(attachments.map((entry) => entry.name)).toEqual(full.map((entry) => entry.name));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("“extra.png”");

    // Pictures already on the message count towards the same total.
    const later = await readAttachments([extra], attachments, { extract: never });
    expect(later.attachments).toEqual([]);
    expect(later.problems[0]).toContain("“extra.png”");
  });

  it("skips a picture that is already attached and stops at five files", async () => {
    const shot = file("shot.png", "image/png", PNG);
    const first = await readAttachments([shot], [], { extract: never });
    const again = await readAttachments([shot], first.attachments, { extract: never });
    expect(again).toEqual({ attachments: [], problems: [] });

    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) =>
      file(`p${index}.png`, "image/png", PNG, PNG.length + index),
    );
    const result = await readAttachments(many, [], { extract: never });
    expect(result.attachments).toHaveLength(MAX_ATTACHMENTS);
    expect(result.problems).toEqual([`You can attach up to ${MAX_ATTACHMENTS} files to a message.`]);
  });

  it("still reads text and SVG source as text", async () => {
    const { attachments, problems } = await readAttachments(
      [new File(["hello"], "notes.txt", { type: "text/plain" }), new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" })],
      [],
      { extract: never },
    );
    expect(problems).toEqual([]);
    expect(attachments).toEqual([
      { name: "notes.txt", size: 5, content: "hello", mimeType: "text/plain" },
      { name: "icon.svg", size: 6, content: "<svg/>", mimeType: "image/svg+xml" },
    ]);
    expect(attachments.some(isImageAttachment)).toBe(false);
  });
});

describe("text that was not saved as UTF-8", () => {
  /** One byte per character, as Windows-1252 and Latin-1 save Western text. */
  const singleByte = (text: string) => Uint8Array.from([...text].map((character) => character.charCodeAt(0)));
  const utf8 = (text: string) => new TextEncoder().encode(text);
  const read = (bytes: Uint8Array, name: string, type = "text/plain") =>
    readAttachments([new File([bytes as BlobPart], name, { type })], [], { extract: never });

  it("reads a Windows-1252 file, such as a CSV from Excel, with its accented letters", async () => {
    const bytes = singleByte("Name;Stadt\nMüller;Köln\n");
    const { attachments, problems } = await read(bytes, "kunden.csv", "text/csv");
    expect(problems).toEqual([]);
    expect(attachments).toEqual([
      { name: "kunden.csv", size: bytes.length, content: "Name;Stadt\nMüller;Köln\n", mimeType: "text/csv" },
    ]);

    // The euro sign and curly quotes sit where Latin-1 has none: 0x80, 0x93 and 0x94.
    const priced = Uint8Array.from([0x93, ...ascii("Caf"), 0xe9, 0x94, ...ascii(" costs "), 0x80, ...ascii("3,50\r\n")]);
    const second = await read(priced, "menu.txt");
    expect(second.problems).toEqual([]);
    expect(second.attachments[0]?.content).toBe("“Café” costs €3,50\r\n");
  });

  it("reads UTF-8 exactly as before, with or without a byte order mark", async () => {
    const words = "Füße über Größe\n日本語 — “quoted” ✓ 🙂\n";
    for (const bytes of [utf8(words), Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8(words)])]) {
      const { attachments, problems } = await read(bytes, "notes.txt");
      expect(problems).toEqual([]);
      expect(attachments[0]?.content).toBe(words);
      expect(attachments[0]?.content).toBe(await new File([bytes], "notes.txt").text());
    }
  });

  it("leaves UTF-8 with a damaged character as it was, without scrambling the rest", async () => {
    const bytes = Uint8Array.from([...utf8("Füße über Größe, café"), 0xe9, ...utf8(" und Öl\n")]);
    const { attachments, problems } = await read(bytes, "damaged.txt");
    expect(problems).toEqual([]);
    expect(attachments[0]?.content).toBe("Füße über Größe, café� und Öl\n");
    expect(attachments[0]?.content).toBe(await new File([bytes], "damaged.txt").text());
  });

  it("still turns away binary data that has no empty bytes in it", async () => {
    const unsupported = (name: string) =>
      `“${name}” isn't a file Cloudless can read. It reads text, code, pictures, PDF, Word and Excel files.`;
    // Nothing but high bytes, as in the middle of a compressed file.
    const packed = Uint8Array.from({ length: 96 }, (_, index) => 0xa0 + ((index * 37) % 0x5f));
    // Control bytes with single high bytes between plain letters.
    const mixed = Uint8Array.from({ length: 96 }, (_, index) => [0x01, 0xff, 0x41, 0x1b, 0xe9, 0x42][index % 6] ?? 0);
    // A byte Windows-1252 has no character for, among single high bytes.
    const undefinedByte = Uint8Array.from({ length: 96 }, (_, index) => [0x41, 0x81, 0x42, 0xe9, 0x43, 0xfc][index % 6] ?? 0);
    for (const [name, bytes] of [["packed.txt", packed], ["mixed.log", mixed], ["odd.csv", undefinedByte]] as const) {
      const { attachments, problems } = await read(bytes, name);
      expect(attachments).toEqual([]);
      expect(problems).toEqual([unsupported(name)]);
    }
  });

  it("does not pass off text in another old encoding as Western text", async () => {
    // "Привет, мир" saved as Windows-1251, where every letter is a high byte.
    const russian = Uint8Array.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x2c, 0x20, 0xec, 0xe8, 0xf0, 0x0a]);
    // "中文文本" saved as GB2312, two high bytes to a character.
    const chinese = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xce, 0xc4, 0xb1, 0xbe, 0x0a]);
    // "好，去，步，吧。" saved as Big5, where the second byte of each character is a plain letter.
    const taiwanese = Uint8Array.from([
      0xa6, 0x6e, 0xa1, 0x41, 0xa5, 0x68, 0xa1, 0x41, 0xa8, 0x42, 0xa1, 0x41, 0xa7, 0x61, 0xa1, 0x43, 0x0a,
    ]);
    const repeat = (bytes: Uint8Array, times: number) => Uint8Array.from({ length: bytes.length * times }, (_, index) => bytes[index % bytes.length] ?? 0);
    for (const [name, bytes] of [
      ["privet.txt", repeat(russian, 4)],
      ["zhongwen.txt", repeat(chinese, 4)],
      ["big5.txt", repeat(taiwanese, 4)],
    ] as const) {
      const { attachments, problems } = await read(bytes, name);
      expect(attachments).toEqual([]);
      expect(problems).toHaveLength(1);
    }
  });

  it("keeps an old-style Western file under the send limit once its accented letters take two bytes each", async () => {
    // 240 KB on disk, so it passes the size check, but 288 KB once read: every "é" grows to two bytes.
    const bytes = singleByte("café ".repeat(48_000));
    expect(bytes.length).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
    const { attachments, problems } = await read(bytes, "menu.csv", "text/csv");
    expect(attachments).toHaveLength(1);
    const [file] = attachments;
    // The server turns the whole message away when one file's text is over the limit.
    expect(new TextEncoder().encode(file!.content).byteLength).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
    expect(file!.size).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
    expect(file!.content.startsWith("café café ")).toBe(true);
    expect(file!.content.endsWith("�")).toBe(false);
    expect(problems).toEqual(["“menu.csv” is long, so only the first part was attached."]);
  });

  it("reads text saved as UTF-16, as Windows Notepad and PowerShell save it", async () => {
    const words = "Name,Stadt\r\nMüller,Köln\r\n日本語 ✓\r\n";
    const utf16 = (littleEndian: boolean) => {
      const out = [littleEndian ? 0xff : 0xfe, littleEndian ? 0xfe : 0xff];
      for (let index = 0; index < words.length; index += 1) {
        const unit = words.charCodeAt(index);
        out.push(...(littleEndian ? [unit & 0xff, unit >> 8] : [unit >> 8, unit & 0xff]));
      }
      return Uint8Array.from(out);
    };
    for (const littleEndian of [true, false]) {
      const bytes = utf16(littleEndian);
      const { attachments, problems } = await read(bytes, "kunden.csv", "text/csv");
      expect(problems).toEqual([]);
      expect(attachments).toEqual([{ name: "kunden.csv", size: bytes.length, content: words, mimeType: "text/csv" }]);
    }
  });
});

describe("document attachments", () => {
  const extracted = (content: string): ChatAttachment => ({
    name: "ignored", size: 0, content, kind: "document", mimeType: "text/plain",
  });

  it("sends PDF, Word and Excel files to be read and attaches the text that comes back", async () => {
    const extract = vi.fn<DocumentExtractor>(async ({ name }) => extracted(`Text of ${name}`));
    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "report.pdf", { type: "application/pdf" });
    // Word and Excel files often arrive with no type at all, so the name decides.
    const docx = new File([new Uint8Array([0x50, 0x4b, 3, 4])], "letter.docx");
    const xlsx = new File([new Uint8Array([0x50, 0x4b, 3, 4])], "budget.xlsx");

    const { attachments, problems } = await readAttachments([pdf, docx, xlsx], [], { extract });
    expect(problems).toEqual([]);
    expect(extract.mock.calls.map(([sent]) => [sent.name, sent.mimeType, sent.base64])).toEqual([
      ["report.pdf", "application/pdf", "JVBERg=="],
      ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "UEsDBA=="],
      ["budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "UEsDBA=="],
    ]);
    expect(attachments).toEqual([
      { name: "report.pdf", size: 18, content: "Text of report.pdf", mimeType: "text/plain", kind: "document" },
      { name: "letter.docx", size: 19, content: "Text of letter.docx", mimeType: "text/plain", kind: "document" },
      { name: "budget.xlsx", size: 19, content: "Text of budget.xlsx", mimeType: "text/plain", kind: "document" },
    ]);

    // The same document is read again, found to say the same thing, and not attached twice.
    const again = await readAttachments([pdf], attachments, { extract });
    expect(again).toEqual({ attachments: [], problems: [] });
    expect(extract).toHaveBeenCalledTimes(4);
  });

  it("attaches two different documents that share a name, and skips only a true repeat", async () => {
    const pdf = (...body: number[]) =>
      new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, ...body])], "report.pdf", { type: "application/pdf", lastModified: 1 });
    // The text that comes back depends on what is inside the file, as it does for real.
    const extract = vi.fn<DocumentExtractor>(async ({ base64 }) => extracted(`Report ${base64}`));
    const spring = pdf(1);
    const autumn = pdf(2, 2);

    // Chosen together.
    const together = await readAttachments([spring, autumn], [], { extract });
    expect(together.problems).toEqual([]);
    expect(together.attachments.map((entry) => entry.name)).toEqual(["report.pdf", "report.pdf"]);
    expect(new Set(together.attachments.map((entry) => entry.content)).size).toBe(2);

    // Chosen one after the other.
    const first = await readAttachments([spring], [], { extract });
    const second = await readAttachments([autumn], first.attachments, { extract });
    expect(second.problems).toEqual([]);
    expect(second.attachments).toHaveLength(1);
    expect(second.attachments[0]).toMatchObject({ name: "report.pdf", kind: "document" });
    expect(second.attachments[0]?.content).not.toBe(first.attachments[0]?.content);

    // The same name, size and date is still not the same file. It is kept when the words differ.
    const sameSize = await readAttachments([pdf(9)], first.attachments, { extract });
    expect(sameSize.attachments).toHaveLength(1);
    expect(sameSize.attachments[0]?.content).not.toBe(first.attachments[0]?.content);

    // The same file again, or a copy of it, says the same thing and is left out without a fuss.
    expect(await readAttachments([spring], first.attachments, { extract })).toEqual({ attachments: [], problems: [] });
    expect(await readAttachments([pdf(1)], first.attachments, { extract })).toEqual({ attachments: [], problems: [] });
    // Twice in one go counts once.
    expect((await readAttachments([spring, pdf(1)], [], { extract })).attachments).toHaveLength(1);
  });

  it("does not mention the length of a long document that turns out to be a repeat", async () => {
    const long = "word ".repeat(200_000);
    const extract = vi.fn<DocumentExtractor>(async () => extracted(long));
    const pdf = (stamp: number) =>
      new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "long.pdf", { type: "application/pdf", lastModified: stamp });
    const first = await readAttachments([pdf(1)], [], { extract });
    expect(first.attachments).toHaveLength(1);
    expect(first.problems).toEqual(["“long.pdf” is long, so only the first part was attached."]);
    expect(await readAttachments([pdf(2)], first.attachments, { extract })).toEqual({ attachments: [], problems: [] });
  });

  it("explains a document that is too large, unreadable or empty, and trims one that is too long", async () => {
    const tooLarge = new File([new Uint8Array(MAX_DOCUMENT_BYTES + 1)], "archive.pdf", { type: "application/pdf" });
    const broken = new File(["x"], "broken.pdf", { type: "application/pdf" });
    const scanned = new File(["x"], "scanned.pdf", { type: "application/pdf" });
    const long = new File(["x"], "long.docx");
    const extract = vi.fn<DocumentExtractor>(async ({ name }) => {
      if (name === "broken.pdf") throw new Error("This PDF is password protected.");
      if (name === "scanned.pdf") return extracted("  \n");
      // Two-byte characters, so a cut in the wrong place would split one.
      return extracted("é".repeat(MAX_ATTACHMENT_BYTES));
    });

    const { attachments, problems } = await readAttachments([tooLarge, broken, scanned, long], [], { extract });
    expect(problems).toEqual([
      "“archive.pdf” is over 10 MB. Try a smaller file, or paste the part you need.",
      "“broken.pdf” couldn't be read. This PDF is password protected.",
      "“scanned.pdf” has no text to read. A scanned page works better as a picture.",
      "“long.docx” is long, so only the first part was attached.",
    ]);
    // The oversized file is turned away before it is read.
    expect(extract.mock.calls.map(([sent]) => sent.name)).toEqual(["broken.pdf", "scanned.pdf", "long.docx"]);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.size).toBe(MAX_ATTACHMENT_BYTES);
    expect(attachments[0]?.content).toBe("é".repeat(MAX_ATTACHMENT_BYTES / 2));
  });
});

describe("a picture's size, read before it is opened", () => {
  const dimensions = (bytes: number[]) => readImageDimensions(new Uint8Array(bytes));

  it("reads the width and height from PNG, JPEG and WebP headers", () => {
    expect(dimensions(png(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(dimensions(jpeg(4032, 3024))).toEqual({ width: 4032, height: 3024 });
    // A progressive JPEG keeps its size in a different kind of frame header.
    expect(dimensions(jpeg(800, 600, { marker: 0xc2 }))).toEqual({ width: 800, height: 600 });
    expect(dimensions(webp(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(dimensions(webpLossless(4000, 3000))).toEqual({ width: 4000, height: 3000 });
    expect(dimensions(webpExtended(16000, 9000))).toEqual({ width: 16000, height: 9000 });
  });

  it("finds a JPEG's frame header behind long notes, fill bytes and markers that stand alone", () => {
    const exif = [0xff, 0xe1, ...be16(65535), ...new Array<number>(65533).fill(0x41)];
    const profile = [0xff, 0xe2, ...be16(4002), ...new Array<number>(4000).fill(0xff)];
    const restart = [0xff, 0xff, 0xff, 0xd0];
    expect(dimensions(jpeg(3000, 2000, { before: [...exif, ...profile, ...restart] }))).toEqual({
      width: 3000,
      height: 2000,
    });
  });

  it("gives no size for a header that is cut short, damaged or of a kind a browser cannot show", () => {
    expect(dimensions(png(640, 480).slice(0, 20))).toBeNull();
    // The first chunk must be IHDR, thirteen bytes long.
    expect(dimensions([...png(640, 480).slice(0, 12), ...ascii("tEXt"), ...be32(640), ...be32(480)])).toBeNull();
    expect(dimensions(png(0, 480))).toBeNull();
    // The picture data begins before any frame header.
    expect(dimensions([0xff, 0xd8, 0xff, 0xda, ...be16(8), 0, 0, 0, 0, 0, 0])).toBeNull();
    expect(dimensions(jpeg(640, 480).slice(0, 24))).toBeNull();
    // A segment that claims to be shorter than its own length field.
    expect(dimensions([0xff, 0xd8, 0xff, 0xe0, 0, 1, 0xff, 0xc0, ...be16(17), 8, 0, 9, 0, 9])).toBeNull();
    // Lossless JPEG, which no browser decodes.
    expect(dimensions(jpeg(640, 480, { marker: 0xc3 }))).toBeNull();
    expect(dimensions(jpeg(640, 0))).toBeNull();
    // A lossy WebP without its start code, and chunks that end too soon.
    expect(dimensions(riff("VP8 ", [0x10, 0, 0, 0, 0, 0, ...le16(640), ...le16(480)]))).toBeNull();
    expect(dimensions(webpLossless(640, 480).slice(0, 23))).toBeNull();
    expect(dimensions(riff("ALPH", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))).toBeNull();
    expect(dimensions([1, 2, 3])).toBeNull();
  });
});

describe("pictures that would be unsafe to open", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Stands in for the browser's decoder and canvas, and counts what is handed to them. */
  function stubDecoder(painted: string[] = []) {
    const decode = vi.fn(async () => ({ width: 3000, height: 2000, close: () => undefined }));
    const shrunk = new Blob([new Uint8Array(jpeg(1600, 1067))], { type: "image/jpeg" });
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal("document", {
      createElement: () => {
        // A new canvas is see-through and fills in black, as in a browser.
        const context = {
          fillStyle: "#000000",
          fillRect(x: number, y: number, width: number, height: number) {
            painted.push(`fill ${this.fillStyle} ${x},${y} ${width}x${height}`);
          },
          drawImage: () => void painted.push("draw"),
        };
        return {
          width: 0,
          height: 0,
          getContext: () => context,
          toBlob: (done: (blob: Blob) => void) => done(shrunk),
        };
      },
    });
    return decode;
  }

  it("turns away a small file that claims an enormous picture, without ever decoding it", async () => {
    const decode = stubDecoder();
    const bombs = [
      file("bomb.png", "image/png", png(20000, 20000)),
      file("wide.png", "image/png", png(8193, 10)),
      // Each side is allowed, but together they are more pixels than is safe.
      file("dense.jpg", "image/jpeg", jpeg(8000, 6000)),
      // Over 2 MB, so it would have gone straight to the decoder to be shrunk.
      file("heavy.webp", "image/webp", webpExtended(16000, 16000), MAX_IMAGE_BYTES + 1),
    ];
    const { attachments, problems } = await readAttachments(bombs, [], { extract: never });
    expect(attachments).toEqual([]);
    expect(problems).toEqual([
      "“bomb.png” is 20,000 × 20,000 pixels, which is too large to open safely. Try a smaller picture.",
      "“wide.png” is 8,193 × 10 pixels, which is too large to open safely. Try a smaller picture.",
      "“dense.jpg” is 8,000 × 6,000 pixels, which is too large to open safely. Try a smaller picture.",
      "“heavy.webp” is 16,000 × 16,000 pixels, which is too large to open safely. Try a smaller picture.",
    ]);
    expect(decode).not.toHaveBeenCalled();
  });

  it("turns away a picture whose header cannot be read, however small the file", async () => {
    const decode = stubDecoder();
    const damaged = [
      file("cut.png", "image/png", png(640, 480).slice(0, 16)),
      file("empty.jpg", "image/jpeg", [0xff, 0xd8, 0xff, 0xd9]),
      file("heavy.jpg", "image/jpeg", [0xff, 0xd8, 0xff, 0xd9], MAX_IMAGE_BYTES + 1),
    ];
    const { attachments, problems } = await readAttachments(damaged, [], { extract: never });
    expect(attachments).toEqual([]);
    expect(problems).toEqual([
      "“cut.png” looks damaged, so its size couldn't be read. Try saving it again as a PNG or JPEG.",
      "“empty.jpg” looks damaged, so its size couldn't be read. Try saving it again as a PNG or JPEG.",
      "“heavy.jpg” looks damaged, so its size couldn't be read. Try saving it again as a PNG or JPEG.",
    ]);
    expect(decode).not.toHaveBeenCalled();
  });

  it("keeps a picture as it is only up to 4096 pixels a side and 16 million in all", async () => {
    // No decoder here, as in the tests above, so a picture that needs shrinking is turned away.
    const { attachments, problems } = await readAttachments(
      [
        file("fits.png", "image/png", png(4096, 3906)),
        file("tall.png", "image/png", png(100, 4097)),
        file("square.png", "image/png", png(4096, 4096)),
      ],
      [],
      { extract: never },
    );
    expect(attachments.map((entry) => entry.name)).toEqual(["fits.png"]);
    expect(problems).toEqual([
      "“tall.png” is 100 × 4,097 pixels, which is too large to send. Try a picture under 4,096 pixels on its longest side.",
      "“square.png” is 4,096 × 4,096 pixels, which is too large to send. Try a picture under 4,096 pixels on its longest side.",
    ]);
  });

  it("shrinks a picture that is safe to open but too large to send, by bytes or by pixels", async () => {
    const decode = stubDecoder();
    const { attachments, problems } = await readAttachments(
      [
        file("retina.png", "image/png", png(3000, 2000), MAX_IMAGE_BYTES + 1),
        file("panorama.jpg", "image/jpeg", jpeg(6000, 2000)),
      ],
      [],
      { extract: never },
    );
    expect(problems).toEqual([]);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(attachments.map((entry) => [entry.name, entry.mimeType, entry.size])).toEqual([
      ["retina.png", "image/jpeg", jpeg(1600, 1067).length],
      ["panorama.jpg", "image/jpeg", jpeg(1600, 1067).length],
    ]);
  });

  it("paints white behind a see-through picture before shrinking it to a JPEG", async () => {
    // A JPEG cannot be see-through, and a canvas left unpainted turns those areas black.
    const painted: string[] = [];
    stubDecoder(painted);
    const { attachments, problems } = await readAttachments(
      [file("diagram.png", "image/png", png(3000, 2000), MAX_IMAGE_BYTES + 1)],
      [],
      { extract: never },
    );
    expect(problems).toEqual([]);
    expect(attachments[0]).toMatchObject({ name: "diagram.png", mimeType: "image/jpeg" });
    expect(painted).toEqual(["fill #fff 0,0 1600x1067", "draw"]);
  });
});

describe("a model that cannot look at pictures", () => {
  it("says so plainly and attaches nothing it could not see, while files it reads still attach", async () => {
    const extract = vi.fn<DocumentExtractor>(async ({ name }) => ({
      name, size: 0, content: `Text of ${name}`, kind: "document", mimeType: "text/plain",
    }));
    const opened = vi.fn();
    const shot = file("shot.png", "image/png", PNG);
    shot.arrayBuffer = () => {
      opened();
      return Promise.resolve(new ArrayBuffer(0));
    };
    const { attachments, problems } = await readAttachments(
      [
        shot,
        new File(["# Notes"], "notes.md", { type: "text/markdown" }),
        file("photo.jpg", "", JPEG),
        new File(["const a = 1;"], "main.ts"),
        new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "report.pdf", { type: "application/pdf" }),
        new File([new Uint8Array([0x50, 0x4b, 3, 4])], "letter.docx"),
        new File([new Uint8Array([0x50, 0x4b, 3, 4])], "budget.xlsx"),
      ],
      [],
      { extract, visionAvailable: false },
    );
    expect(attachments.map((entry) => entry.name)).toEqual(["notes.md", "main.ts", "report.pdf", "letter.docx", "budget.xlsx"]);
    expect(attachments.some(isImageAttachment)).toBe(false);
    // Said once, however many pictures were dropped, and without opening any of them.
    expect(problems).toEqual([VISION_UNAVAILABLE_NOTICE]);
    expect(opened).not.toHaveBeenCalled();
    expect(VISION_UNAVAILABLE_NOTICE).toBe(
      "Local models here read text, code, PDF, Word, and Excel files. Image vision isn't supported by the active model yet.",
    );
  });

  it("does not let pictures use up the room that readable files need", async () => {
    const pictures = Array.from({ length: MAX_ATTACHMENTS }, (_, index) => file(`p${index}.png`, "image/png", PNG));
    const { attachments, problems } = await readAttachments(
      [...pictures, new File(["hello"], "notes.txt", { type: "text/plain" })],
      [],
      { extract: never, visionAvailable: false },
    );
    expect(attachments.map((entry) => entry.name)).toEqual(["notes.txt"]);
    expect(problems).toEqual([VISION_UNAVAILABLE_NOTICE]);
  });

  it("attaches pictures when the model can see them, which is what a caller gets by default", async () => {
    const seen = await readAttachments([file("shot.png", "image/png", PNG)], [], { extract: never, visionAvailable: true });
    expect(seen.attachments.map((entry) => entry.kind)).toEqual(["image"]);
    expect(seen.problems).toEqual([]);
  });

  it("offers text, code and documents in the file picker, and pictures only when they can be seen", () => {
    const readable = attachmentAccept(false).split(",");
    for (const kind of ["text/*", ".pdf", ".docx", ".xlsx", ".txt", ".md", ".ts", ".py"]) expect(readable).toContain(kind);
    for (const kind of ["image/png", "image/jpeg", "image/webp", ".png", ".jpg", ".jpeg", ".webp"]) {
      expect(readable).not.toContain(kind);
    }
    expect(attachmentAccept(true)).toBe(ATTACHMENT_ACCEPT);
    for (const kind of [...readable, "image/png", ".webp"]) expect(ATTACHMENT_ACCEPT.split(",")).toContain(kind);
  });
  it("offers offline English text reading for pictures when the active model has no vision", async () => {
    const offered: File[] = [];
    const shot = file("receipt.png", "image/png", PNG);
    const { attachments, problems } = await readAttachments([shot], [], {
      extract: never,
      visionAvailable: false,
      offerImageOcr: (entry) => offered.push(entry),
    });
    expect(attachments).toEqual([]);
    expect(problems).toEqual([]);
    expect(offered).toEqual([shot]);
  });

  it("extracts readable document text from a validated picture when scanImage is supplied", async () => {
    const scanImage = vi.fn(async () => "CEDAR CAFE\nTOTAL 18.45");
    const shot = file("receipt.png", "image/png", PNG);
    const bomb = file("bomb.png", "image/png", png(20_000, 20_000));
    const { attachments, problems } = await readAttachments([shot, bomb], [], {
      extract: never,
      visionAvailable: false,
      scanImage,
    });
    expect(scanImage).toHaveBeenCalledTimes(1);
    expect(attachments).toEqual([
      {
        name: "receipt.png",
        size: new TextEncoder().encode("CEDAR CAFE\nTOTAL 18.45").byteLength,
        content: "CEDAR CAFE\nTOTAL 18.45",
        mimeType: "text/plain",
        kind: "document",
      },
    ]);
    expect(problems).toEqual([
      "“bomb.png” is 20,000 × 20,000 pixels, which is too large to open safely. Try a smaller picture.",
    ]);
  });
});

describe("showing a sent picture", () => {
  const picture: ChatAttachment = { name: "shot.png", size: 4, content: "", kind: "image", mimeType: "image/png" };

  it("uses its own pixels when it has them, and the copy this app kept when it does not", () => {
    expect(attachmentPictureSrc({ ...picture, dataUrl: "data:image/png;base64,AAAA" })).toBe("data:image/png;base64,AAAA");
    expect(attachmentPictureSrc({ ...picture, imageUrl: "/api/images/att_1" })).toBe("/api/images/att_1");
    expect(
      attachmentPictureSrc({ ...picture, dataUrl: "data:image/png;base64,AAAA", imageUrl: "/api/images/att_1" }),
    ).toBe("data:image/png;base64,AAAA");
    // A saved picture is shown, but it is not one the model is being sent again.
    expect(isImageAttachment({ ...picture, imageUrl: "/api/images/att_1" })).toBe(false);
  });

  it("shows nothing from an address that is not this app's picture store", () => {
    expect(attachmentPictureSrc(picture)).toBeNull();
    expect(attachmentPictureSrc({ ...picture, imageUrl: "https://example.com/api/images/a.png" })).toBeNull();
    expect(attachmentPictureSrc({ ...picture, imageUrl: "/api/images/../settings" })).toBeNull();
    expect(attachmentPictureSrc({ ...picture, imageUrl: "/api/files/att_1" })).toBeNull();
    expect(attachmentPictureSrc({ ...picture, dataUrl: "data:text/html;base64,AAAA" })).toBeNull();
    expect(attachmentPictureSrc({ name: "a.txt", size: 1, content: "a", imageUrl: "/api/images/att_1" })).toBeNull();
  });
});

describe("joining files onto a message", () => {
  const text = (name: string, content: string): ChatAttachment => ({ name, size: content.length, content });
  const picture = (name: string, size: number, pixels = "AAAA"): ChatAttachment => ({
    name, size, content: "", kind: "image", mimeType: "image/png", dataUrl: `data:image/png;base64,${pixels}`,
  });

  it("keeps two different files that share a name and a size, and skips a true repeat", () => {
    const first = text("notes.txt", "abc");
    const other = text("notes.txt", "xyz");
    expect(mergeAttachments([first], [other, { ...first }]).attachments).toEqual([first, other]);

    const shot = picture("shot.png", 4, "AAAA");
    const retake = picture("shot.png", 4, "BBBB");
    expect(mergeAttachments([shot], [retake, { ...shot }]).attachments).toEqual([shot, retake]);
    // The same name, size and text, but one is a document and one a plain file.
    expect(mergeAttachments([first], [{ ...first, kind: "document", mimeType: "text/plain" }]).attachments).toHaveLength(2);
  });

  it("stops at five files and at the total the pictures on one message may add up to", () => {
    const five = ["a", "b", "c", "d", "e"].map((name) => text(`${name}.txt`, name));
    const sixth = text("f.txt", "f");
    const full = mergeAttachments(five.slice(0, 3), [...five.slice(3), sixth]);
    expect(full.attachments).toEqual(five);
    expect(full.overCount).toEqual([sixth]);
    expect(mergeProblems(full)).toEqual([`A message carries up to ${MAX_ATTACHMENTS} files, so “f.txt” was left off.`]);

    const heavy = [1, 2, 3].map((index) => picture(`p${index}.png`, MAX_IMAGE_BYTES, `P${index}`));
    const more = [4, 5].map((index) => picture(`p${index}.png`, MAX_IMAGE_BYTES, `P${index}`));
    const small = text("notes.txt", "still fits");
    const merged = mergeAttachments(heavy, [...more, small]);
    // The fourth picture fills the budget, the fifth is over it, and a text file is not counted in it.
    expect(merged.attachments.map((entry) => entry.name)).toEqual(["p1.png", "p2.png", "p3.png", "p4.png", "notes.txt"]);
    expect(merged.overBytes.map((entry) => entry.name)).toEqual(["p5.png"]);
    expect(mergeProblems(merged)).toEqual([
      "The pictures on one message can add up to about 8 MB, so “p5.png” was left off.",
    ]);
    const total = merged.attachments.reduce((sum, entry) => sum + (isImageAttachment(entry) ? entry.size : 0), 0);
    expect(total).toBeLessThanOrEqual(MAX_IMAGE_TOTAL_BYTES);
    expect(mergeProblems(mergeAttachments([], [small]))).toEqual([]);
  });
});

describe("files read at the same time", () => {
  afterEach(() => resetDraftStoreForTests());
  const key = "draft-race";
  /** What the message box does when a read finishes: add to whatever is attached at that moment. */
  const commit = (added: ChatAttachment[]) => addDraftAttachments(key, added).problems;

  it("keeps both batches when two reads that began together finish in either order", async () => {
    const empty = loadDraftAttachments(key);
    // Both reads start from the same, empty list, as two quick drops do.
    const slow = readAttachments([new File(["one"], "one.txt"), new File(["two"], "two.txt")], empty, { extract: never });
    const fast = readAttachments([new File(["three"], "three.txt")], empty, { extract: never });
    expect(commit((await fast).attachments)).toEqual([]);
    expect(commit((await slow).attachments)).toEqual([]);
    expect(loadDraftAttachments(key).map((entry) => entry.name)).toEqual(["three.txt", "one.txt", "two.txt"]);
  });

  it("checks the file count and the picture total again when each read lands", async () => {
    const empty = loadDraftAttachments(key);
    const batch = (prefix: string) =>
      [1, 2, 3].map((index) => file(`${prefix}${index}.png`, "image/png", png(100 + index, prefix.length), MAX_IMAGE_BYTES));
    // Each batch fits on its own: three pictures, 6 MB. Together they are six files and 12 MB.
    const first = await readAttachments(batch("a"), empty, { extract: never });
    const second = await readAttachments(batch("bb"), empty, { extract: never });
    expect(first.problems).toEqual([]);
    expect(second.problems).toEqual([]);

    expect(commit(first.attachments)).toEqual([]);
    expect(commit(second.attachments)).toEqual([
      "The pictures on one message can add up to about 8 MB, so 2 files were left off.",
    ]);
    const attached = loadDraftAttachments(key);
    expect(attached.map((entry) => entry.name)).toEqual(["a1.png", "a2.png", "a3.png", "bb1.png"]);
    expect(attached.length).toBeLessThanOrEqual(MAX_ATTACHMENTS);
    expect(attached.reduce((sum, entry) => sum + entry.size, 0)).toBeLessThanOrEqual(MAX_IMAGE_TOTAL_BYTES);

    // Text files are held to the count alone.
    const notes = ["x", "y"].map((name) => ({ name: `${name}.txt`, size: 1, content: name }));
    expect(commit(notes)).toEqual([`A message carries up to ${MAX_ATTACHMENTS} files, so “y.txt” was left off.`]);
    expect(loadDraftAttachments(key)).toHaveLength(MAX_ATTACHMENTS);
  });

  it("puts a message brought back for editing ahead of what was typed since", () => {
    const typed = { name: "new.txt", size: 3, content: "new" };
    const waiting = ["a", "b", "c", "d", "e"].map((name) => ({ name: `${name}.txt`, size: 1, content: name }));
    commit([typed]);
    const { attachments, problems } = addDraftAttachments(key, waiting, { first: true });
    // The waiting message is kept whole. It is the newer file that finds no room.
    expect(attachments).toEqual(waiting);
    expect(problems).toEqual([`A message carries up to ${MAX_ATTACHMENTS} files, so “new.txt” was left off.`]);
    expect(loadDraftAttachments(key)).toEqual(waiting);
  });

  it("holds a draft back while any of its files is still being read", () => {
    expect(draftReadsInFlight(key)).toBe(0);
    const pictures = beginDraftRead(key, 2);
    const document = beginDraftRead(key, 1);
    const elsewhere = beginDraftRead("another-chat", 1);
    expect(draftReadsInFlight(key)).toBe(3);

    // They finish out of order, and a read that reports twice is counted once.
    document();
    document();
    expect(draftReadsInFlight(key)).toBe(2);
    pictures();
    expect(draftReadsInFlight(key)).toBe(0);
    expect(draftReadsInFlight("another-chat")).toBe(1);
    elsewhere();
    expect(draftReadsInFlight("another-chat")).toBe(0);
  });
});
