import type { ChatAttachment } from "@cloudless/shared";
import { describe, expect, it, vi } from "vitest";

import {
  bytesToBase64,
  isImageAttachment,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  readAttachments,
  sniffImageType,
  type DocumentExtractor,
} from "../attachments";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];

/** A file of `size` bytes that starts with the given signature. */
function file(name: string, type: string, signature: readonly number[], size = signature.length): File {
  const bytes = new Uint8Array(size);
  bytes.set(signature);
  return new File([bytes], name, { type });
}

const never: DocumentExtractor = () => Promise.reject(new Error("no document expected"));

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

    const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => file(`p${index}.png`, "image/png", PNG, 16 + index));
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

    // The same document is not read a second time.
    const again = await readAttachments([pdf], attachments, { extract });
    expect(again).toEqual({ attachments: [], problems: [] });
    expect(extract).toHaveBeenCalledTimes(3);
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
