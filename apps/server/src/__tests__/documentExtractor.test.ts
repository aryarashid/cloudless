import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  DocumentExtractionError,
  MAX_DOCUMENT_BYTES,
  MAX_EXTRACTED_CHARS,
  detectDocumentKind,
  extractDocumentText,
  extractDocxText,
  extractPdfText,
  extractXlsxText,
  inflatePdfStream,
  parsePdfNumber,
  PDF_INFLATE_BUDGET,
  readZipEntries,
  MAX_SHARED_STRINGS,
  MAX_WORKBOOK_RELATIONSHIPS,
  scanXmlAttributes,
} from "../runtime/documentExtractor.js";

// ---------------------------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(data: Buffer): number {
  const native = (zlib as { crc32?: (data: Buffer) => number }).crc32;
  if (typeof native === "function") return native(data) >>> 0;
  let crc = 0xffffffff;
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFile {
  name: string;
  data: string | Buffer;
  store?: boolean;
  /** Overrides the uncompressed size written to the headers. */
  declaredSize?: number;
}

function buildZip(files: ZipFile[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf8");
    const body = file.store ? data : zlib.deflateRawSync(data);
    const name = Buffer.from(file.name, "utf8");
    const size = file.declaredSize ?? data.length;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(file.store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(file.store ? 0 : 8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function buildDocx(body: string): Buffer {
  return buildZip([
    { name: "[Content_Types].xml", data: '<?xml version="1.0"?><Types/>' },
    { name: "word/document.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}</w:body></w:document>` },
  ]);
}

const para = (text: string, style?: string) =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const cell = (text: string) => `<w:tc><w:tcPr><w:tcW w:w="2000"/></w:tcPr>${para(text)}</w:tc>`;

const sampleDocx = () =>
  buildDocx(
    [
      para("Quarterly report", "Title"),
      para("Overview", "Heading2"),
      para("Profit &amp; loss &lt;draft&gt; &#169; &#x263A;"),
      // A tab stop definition in paragraph properties must not become a tab.
      '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Name</w:t><w:tab/><w:t>Value</w:t><w:br/><w:t>Next line</w:t></w:r></w:p>',
      "<w:p/>",
      `<w:tbl><w:tblPr/><w:tr>${cell("Region")}${cell("Sales")}</w:tr><w:tr>${cell("North")}${cell("1 | 2")}</w:tr></w:tbl>`,
      para("After the table"),
    ].join(""),
  );

const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function buildXlsx(sheets: { name: string; xml: string }[], sharedStrings: string[]): Buffer {
  const files: ZipFile[] = [
    {
      name: "xl/workbook.xml",
      data: `<workbook ${S} ${R}><sheets>${sheets
        .map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
        .join("")}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map(
          (_, index) =>
            `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${index === 0 ? "worksheets" : "/xl/worksheets"}/sheet${index + 1}.xml"/>`,
        )
        .join("")}</Relationships>`,
    },
    { name: "xl/sharedStrings.xml", data: `<sst ${S}>${sharedStrings.join("")}</sst>` },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      data: `<worksheet ${S}><sheetData>${sheet.xml}</sheetData></worksheet>`,
    })),
  ];
  return buildZip(files);
}

const sampleXlsx = () =>
  buildXlsx(
    [
      {
        name: "Sales &amp; Costs",
        xml: [
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Note</t></is></c></row>',
          '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42.5</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" t="str"><f>A2</f><v>a|b</v></c></row>',
          '<row r="3"><c r="A3" s="1"/></row>',
          '<row r="4"><c r="B4"><v>7</v></c></row>',
        ].join(""),
      },
      { name: "Empty", xml: "" },
    ],
    ["<si><t>Region</t></si>", '<si><r><t>Tot</t></r><r><rPr><b/></rPr><t xml:space="preserve">al</t></r></si>', "<si><t>North</t><rPh><t>NOPE</t></rPh></si>"],
  );

function buildPdf(streams: { dictionary: string; body: Buffer }[]): Buffer {
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  streams.forEach((stream, index) => {
    chunks.push(
      Buffer.from(`${index + 4} 0 obj\n<< /Length ${stream.body.length} ${stream.dictionary} >>\nstream\n`, "latin1"),
      stream.body,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    );
  });
  chunks.push(Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1"));
  return Buffer.concat(chunks);
}

const firstContent = "BT /F1 12 Tf 72 700 Td (Hello \\(PDF\\) world) Tj 0 -14 Td [(Sec) -300 (ond)] TJ ET";
const samplePdf = () =>
  buildPdf([
    { dictionary: "/Filter /FlateDecode", body: zlib.deflateSync(Buffer.from(firstContent, "latin1")) },
    {
      dictionary: "",
      body: Buffer.from(
        "BT /F1 12 Tf 1 0 0 1 72 400 Tm (Caf\\351 \\223quoted\\224 line\\\ncontinued) Tj T* <FEFF004800690020263A> Tj ET",
        "latin1",
      ),
    },
    // An image stream that happens to contain operator-like bytes must be skipped.
    { dictionary: "/Type /XObject /Subtype /Image /Width 1 /Height 1", body: Buffer.from("BT (IMAGE BYTES) Tj ET") },
  ]);

function expectExtractionError(run: () => unknown, message?: string | RegExp): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DocumentExtractionError);
  if (message !== undefined) expect((caught as Error).message).toMatch(message);
}

/** Small deterministic PRNG so fuzz cases are reproducible. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("readZipEntries", () => {
  it("reads stored and deflated entries lazily", () => {
    const zip = buildZip([
      { name: "a.txt", data: "stored text", store: true },
      { name: "dir/b.txt", data: "deflated ".repeat(100) },
    ]);
    const entries = readZipEntries(zip);
    expect([...entries.keys()]).toEqual(["a.txt", "dir/b.txt"]);
    expect(entries.get("a.txt")?.().toString()).toBe("stored text");
    expect(entries.get("dir/b.txt")?.().toString()).toBe("deflated ".repeat(100));
  });

  it("rejects truncated archives, bogus offsets, ZIP64 markers and oversized entries", () => {
    const zip = buildZip([{ name: "a.txt", data: "hello" }]);
    expectExtractionError(() => readZipEntries(zip.subarray(0, zip.length - 10)));
    expectExtractionError(() => readZipEntries(Buffer.from("PK\x03\x04 not really a zip")));

    const bogus = Buffer.from(zip);
    bogus.writeUInt32LE(0x7ffffff0, bogus.length - 6);
    expectExtractionError(() => readZipEntries(bogus));

    const zip64 = Buffer.from(zip);
    zip64.writeUInt32LE(0xffffffff, zip64.length - 6);
    expectExtractionError(() => readZipEntries(zip64), /ZIP64/);

    const badLocal = Buffer.from(zip);
    const directoryOffset = badLocal.readUInt32LE(badLocal.length - 6);
    badLocal.writeUInt32LE(999_999, directoryOffset + 42);
    const entry = readZipEntries(badLocal).get("a.txt");
    expectExtractionError(() => entry?.());

    const huge = readZipEntries(buildZip([{ name: "big", data: "x", declaredSize: 60 * 1024 * 1024 }])).get("big");
    expectExtractionError(() => huge?.(), /too large/);
  });

  it("stops a deflate bomb that lies about its size", () => {
    const bomb = buildZip([{ name: "word/document.xml", data: Buffer.alloc(20 * 1024 * 1024, 0x41), declaredSize: 100 }]);
    expect(bomb.length).toBeLessThan(100_000);
    expectExtractionError(() => readZipEntries(bomb).get("word/document.xml")?.());
    expectExtractionError(() => extractDocumentText({ name: "bomb.docx", data: bomb }));
  });
});

describe("detectDocumentKind", () => {
  it("prefers magic bytes over names", () => {
    expect(detectDocumentKind("notes.txt", "text/plain", samplePdf())).toBe("pdf");
    expect(detectDocumentKind("upload.bin", undefined, sampleDocx())).toBe("docx");
    expect(detectDocumentKind("upload", "application/octet-stream", sampleXlsx())).toBe("xlsx");
    expect(detectDocumentKind("archive.zip", "application/zip", buildZip([{ name: "a.txt", data: "a" }]))).toBeNull();
  });

  it("recognises text by extension, mime type or content", () => {
    expect(detectDocumentKind("README.md", undefined, Buffer.from("# Hi"))).toBe("text");
    expect(detectDocumentKind("data.csv", "text/csv", Buffer.from("a,b\n1,2"))).toBe("text");
    expect(detectDocumentKind("payload", "application/json", Buffer.from('{"a":1}'))).toBe("text");
    expect(detectDocumentKind("LICENSE", undefined, Buffer.from("MIT License"))).toBe("text");
    expect(detectDocumentKind("about-pdfs.md", undefined, Buffer.from("Some text, then %PDF-1.7 mentioned"))).toBe("text");
  });

  it("returns null for binary files it cannot read", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    expect(detectDocumentKind("photo.png", "image/png", png)).toBeNull();
    expect(detectDocumentKind("blob", undefined, png)).toBeNull();
    expect(detectDocumentKind("data.json", "application/json", Buffer.from([0x7b, 0, 0, 0, 0x7d]))).toBeNull();
  });
});

describe("extractDocxText", () => {
  it("reads headings, paragraphs, entities, tabs, breaks and tables", () => {
    const text = extractDocxText(sampleDocx());
    expect(text).toBe(
      [
        "# Quarterly report",
        "",
        "## Overview",
        "",
        "Profit & loss <draft> © ☺",
        "Name\tValue",
        "Next line",
        "",
        "| Region | Sales |",
        "| --- | --- |",
        "| North | 1 \\| 2 |",
        "",
        "After the table",
      ].join("\n"),
    );
  });

  it("does not double-decode entities and skips mc:Fallback copies", () => {
    const docx = buildDocx(
      `${para("&amp;lt;tag&amp;gt;")}<w:p><w:r><mc:AlternateContent><mc:Choice>${"<w:txbxContent>"}${para("Box text")}</w:txbxContent></mc:Choice><mc:Fallback>${para("Box text")}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
    );
    const text = extractDocxText(docx);
    expect(text).toContain("&lt;tag&gt;");
    expect(text.match(/Box text/g)).toHaveLength(1);
  });
});

describe("extractXlsxText", () => {
  it("renders non-empty sheets as Markdown tables", () => {
    expect(extractXlsxText(sampleXlsx())).toBe(
      [
        "## Sales & Costs",
        "",
        "| Region | Total |  | Note |",
        "| --- | --- | --- | --- |",
        "| North | 42.5 | TRUE | a\\|b |",
        "|  | 7 |  |  |",
      ].join("\n"),
    );
  });

  it("caps rows and columns and survives huge cell references", () => {
    const rows = Array.from({ length: 620 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><v>${index}</v></c></row>`);
    rows.push('<row r="1048576"><c r="XFD1048576"><v>far away</v></c><c r="BZ1048576"><v>1</v></c></row>');
    const text = extractXlsxText(buildXlsx([{ name: "Big", xml: rows.join("") }], []));
    const lines = text.split("\n");
    expect(lines.filter((line) => line.startsWith("| ") && !line.startsWith("| ---"))).toHaveLength(500);
    expect(text).toContain("[… 120 more rows]");
    expect(text).toContain("columns after 50 left out");
    expect(text).not.toContain("far away");
  });

  it("falls back to numbered worksheets without a workbook", () => {
    const zip = buildZip([
      { name: "xl/worksheets/sheet10.xml", data: `<worksheet ${S}><sheetData><row><c t="inlineStr"><is><t>ten</t></is></c></row></sheetData></worksheet>` },
      { name: "xl/worksheets/sheet2.xml", data: `<worksheet ${S}><sheetData><row><c t="inlineStr"><is><t>two</t></is></c></row></sheetData></worksheet>` },
    ]);
    const text = extractXlsxText(zip);
    expect(text.indexOf("## Sheet 2")).toBeLessThan(text.indexOf("## Sheet 10"));
  });

  it("throws when every sheet is empty", () => {
    expectExtractionError(() => extractXlsxText(buildXlsx([{ name: "Empty", xml: "" }], [])), /no cells/);
  });
});

describe("extractPdfText", () => {
  it("reads Flate and uncompressed content streams and skips images", () => {
    const text = extractPdfText(samplePdf());
    expect(text).toBe("Hello (PDF) world\nSec ond\n\nCafé “quoted” linecontinued\nHi ☺");
    expect(text).not.toContain("IMAGE");
  });

  it("throws a clear error for image-only PDFs", () => {
    const pdf = buildPdf([
      { dictionary: "/Filter /DCTDecode /Subtype /Image /Width 10 /Height 10", body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) },
      { dictionary: "/Filter /FlateDecode", body: zlib.deflateSync(Buffer.from("q 100 0 0 100 0 0 cm /Im0 Do Q")) },
    ]);
    expectExtractionError(() => extractPdfText(pdf), "This PDF has no extractable text (it may be a scanned image).");
  });

  it("survives unterminated strings, arrays and broken streams", () => {
    const pdf = buildPdf([
      // A stray ")" and "}" once made the tokenizer stop advancing.
      { dictionary: "", body: Buffer.from("BT ) } (Good text) Tj [(open array (unterminated") },
      { dictionary: "/Filter /FlateDecode", body: Buffer.from("not zlib at all") },
    ]);
    expect(extractPdfText(pdf)).toContain("Good text");
    const truncatedStream = Buffer.from("%PDF-1.4\n1 0 obj << /Length 9999 >>\nstream\nBT (cut off) Tj ET", "latin1");
    expectExtractionError(() => extractPdfText(truncatedStream));
  });

  it("rejects text from custom-encoded subset fonts instead of returning symbol soup", () => {
    // Subset fonts number glyphs from 0x21, so one-byte decoding gives sequences like !"#$%.
    const soup = Array.from({ length: 60 }, (_, index) => `(!"#$%&'\\(\\)*+,-./ ${index % 2 ? "#&$%" : "'()&!"}) Tj T*`).join(" ");
    const pdf = buildPdf([{ dictionary: "", body: Buffer.from(`BT /TT1 10 Tf 12 TL ${soup} ET`, "latin1") }]);
    expectExtractionError(() => extractPdfText(pdf), /font encodings/);
  });

  it("keeps UTF-16 text such as CJK even with few spaces", () => {
    const hex = Buffer.from("日本語のテキスト。これは文です。".repeat(20), "utf16le").swap16().toString("hex");
    const pdf = buildPdf([{ dictionary: "", body: Buffer.from(`BT /F1 12 Tf <FEFF${hex}> Tj ET`, "latin1") }]);
    expect(extractPdfText(pdf)).toContain("日本語のテキスト");
  });
});

describe("hostile input stays fast and bounded", () => {
  const timed = (run: () => unknown) => {
    const started = Date.now();
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(DocumentExtractionError);
    }
    return Date.now() - started;
  };

  it("handles long runs that would make whitespace regexes quadratic", () => {
    const tabs = buildDocx(`<w:p><w:r>${"<w:tab/>".repeat(400_000)}<w:t>x</w:t></w:r></w:p>`);
    expect(timed(() => extractDocumentText({ name: "tabs.docx", data: tabs }))).toBeLessThan(3_000);
    const pdfTabs = buildPdf([{ dictionary: "", body: Buffer.from(`BT <FEFF${"0009".repeat(300_000)}0041> Tj ET`) }]);
    expect(timed(() => extractDocumentText({ name: "tabs.pdf", data: pdfTabs }))).toBeLessThan(3_000);
  });

  it("handles huge attribute lists, strings and tables", () => {
    const attrs = buildXlsx([{ name: "A", xml: `<row><c ${"r".repeat(400_000)}><v>1</v></c></row>` }], []);
    expect(timed(() => extractDocumentText({ name: "attrs.xlsx", data: attrs }))).toBeLessThan(3_000);

    const literal = Buffer.concat([Buffer.from("BT ("), Buffer.alloc(20_000_000, 0x61), Buffer.from(") Tj ET")]);
    const bigString = buildPdf([{ dictionary: "/Filter /FlateDecode", body: zlib.deflateSync(literal) }]);
    let length = 0;
    expect(
      timed(() => {
        length = extractDocumentText({ name: "string.pdf", data: bigString }).content.length;
      }),
    ).toBeLessThan(3_000);
    expect(length).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS);

    const rows = "<w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc></w:tr>".repeat(150_000);
    let table = "";
    expect(
      timed(() => {
        table = extractDocumentText({ name: "table.docx", data: buildDocx(`<w:tbl>${rows}</w:tbl>`) }).content;
      }),
    ).toBeLessThan(3_000);
    expect(table).toContain("[… 149500 more rows]");
  });
});

describe("extractDocumentText", () => {
  it("routes each kind", () => {
    expect(extractDocumentText({ name: "a.pdf", data: samplePdf() })).toMatchObject({ kind: "pdf", truncated: false });
    expect(extractDocumentText({ name: "a.docx", data: sampleDocx() }).content).toContain("# Quarterly report");
    expect(extractDocumentText({ name: "a.xlsx", data: sampleXlsx() }).content).toContain("## Sales & Costs");
  });

  it("decodes text, strips the BOM and normalises line endings", () => {
    const result = extractDocumentText({ name: "notes.txt", mimeType: "text/plain", data: Buffer.from("\uFEFFone\r\ntwo\rthree") });
    expect(result).toEqual({ kind: "text", content: "one\ntwo\nthree", truncated: false });
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("wide text", "utf16le")]);
    expect(extractDocumentText({ name: "wide.txt", data: utf16 }).content).toBe("wide text");
  });

  it("truncates long output under the character and byte limits", () => {
    const ascii = extractDocumentText({ name: "long.md", data: Buffer.from("word ".repeat(100_000)) });
    expect(ascii.truncated).toBe(true);
    expect(ascii.content.length).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS);
    expect(ascii.content).toMatch(/\n\n\[Truncated: document was longer than .*\]$/);

    const wide = extractDocumentText({ name: "long.txt", data: Buffer.from("日本語のテキスト。".repeat(20_000)) });
    expect(wide.truncated).toBe(true);
    expect(Buffer.byteLength(wide.content)).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS);
    expect(wide.content).not.toContain("\uFFFD");
  });

  it("rejects files over the size limit", () => {
    expectExtractionError(
      () => extractDocumentText({ name: "big.txt", data: Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 0x61) }),
      /up to 10 MB/,
    );
  });

  it("rejects unsupported and binary files with a friendly message", () => {
    const unsupported = "Cloudless can read PDF, Word (.docx), Excel (.xlsx), and text files.";
    expectExtractionError(() => extractDocumentText({ name: "photo.png", mimeType: "image/png", data: Buffer.from([0x89, 0x50, 0, 0, 1, 2]) }), unsupported);
    expectExtractionError(() => extractDocumentText({ name: "a.zip", data: buildZip([{ name: "x", data: "y" }]) }), unsupported);
    expectExtractionError(() => extractDocumentText({ name: "empty.txt", data: Buffer.alloc(0) }), /empty/);
  });

  it("turns garbage into DocumentExtractionError rather than a crash", () => {
    const next = random(1234);
    const bytes = (length: number) => Buffer.from(Array.from({ length }, () => Math.floor(next() * 256)));
    const docx = sampleDocx();
    const xlsx = sampleXlsx();
    const pdf = samplePdf();
    for (let round = 0; round < 150; round += 1) {
      const candidates: { name: string; data: Buffer }[] = [
        { name: "x.pdf", data: Buffer.concat([Buffer.from("%PDF-1.7\n"), bytes(400)]) },
        { name: "x.docx", data: Buffer.concat([Buffer.from("PK\x03\x04"), bytes(300)]) },
        { name: "x.xlsx", data: bytes(200) },
      ];
      for (const source of [docx, xlsx, pdf]) {
        const mutated = Buffer.from(source);
        for (let flips = 0; flips < 6; flips += 1) mutated[Math.floor(next() * mutated.length)] = Math.floor(next() * 256);
        candidates.push({ name: source === pdf ? "m.pdf" : source === docx ? "m.docx" : "m.xlsx", data: mutated });
        candidates.push({ name: "cut.bin", data: source.subarray(0, Math.floor(next() * source.length)) });
      }
      for (const candidate of candidates) {
        try {
          const result = extractDocumentText(candidate);
          expect(typeof result.content).toBe("string");
        } catch (error) {
          expect(error).toBeInstanceOf(DocumentExtractionError);
        }
      }
    }
  });
});

describe("Round 1 extraction bounds", () => {
  it("S10: keeps XLSX output inside one budget across cells and sheets", () => {
    const big = `<si><t>${"w".repeat(10_000)}</t></si>`;
    const row = (r: number) => `<row r="${r}">${Array.from({ length: 50 }, (_, c) =>
      `<c r="${String.fromCharCode(65 + (c % 26))}${r}" t="s"><v>0</v></c>`).join("")}</row>`;
    const xml = Array.from({ length: 500 }, (_, index) => row(index + 1)).join("");
    const sheets = Array.from({ length: 5 }, (_, index) => ({ name: `S${index}`, xml }));
    const started = performance.now();
    const text = extractXlsxText(buildXlsx(sheets, [big]));
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(text.length).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS + 8_192);
    expect(text).toContain("the rest of the workbook was left out");
    expect(text).not.toContain("## S1");
  });

  it("S10: charges every inflated ZIP entry to a cumulative budget", () => {
    const zip = buildZip([
      { name: "a.txt", data: "a".repeat(1_000) },
      { name: "b.txt", data: "b".repeat(1_000) },
      { name: "c.txt", data: "c".repeat(1_000) },
    ]);
    const entries = readZipEntries(zip, 2_500);
    expect(entries.get("a.txt")!().length).toBe(1_000);
    expect(entries.get("b.txt")!().length).toBe(1_000);
    expectExtractionError(() => entries.get("c.txt")!(), /too large to read once uncompressed/);
  });

  it("S11: charges failed inflates to the PDF budget and stops once it is spent", () => {
    const broken = Buffer.alloc(40_000, 0xff);
    const budget = { remaining: PDF_INFLATE_BUDGET };
    expect(inflatePdfStream(broken, budget)).toBeNull();
    expect(PDF_INFLATE_BUDGET - budget.remaining).toBe(40_000 * 1_032 + 1_024);
    const good = zlib.deflateSync(Buffer.from("BT (ok) Tj ET", "latin1"));
    expect(inflatePdfStream(good, { remaining: 10 })?.length ?? 0).toBeLessThanOrEqual(10);
    expect(inflatePdfStream(good, { remaining: 0 })).toBeNull();

    const text = { dictionary: "/Filter /FlateDecode", body: zlib.deflateSync(Buffer.from("BT (VisibleAfterBombs) Tj ET", "latin1")) };
    // Control: one corrupt stream leaves budget for the real text.
    expect(extractPdfText(buildPdf([{ dictionary: "/Filter /FlateDecode", body: broken }, text]))).toContain("VisibleAfterBombs");
    // Several large corrupt streams use up the whole budget, so later streams are never inflated.
    const bombs = Array.from({ length: 3 }, () => ({ dictionary: "/Filter /FlateDecode", body: broken }));
    let output = "";
    try { output = extractPdfText(buildPdf([...bombs, text])); } catch (error) { expect(error).toBeInstanceOf(DocumentExtractionError); }
    expect(output).not.toContain("VisibleAfterBombs");
  });

  it("S11: parses PDF numbers linearly and skips absurdly long tokens", () => {
    const parse = (text: string) => parsePdfNumber(Buffer.from(text, "latin1"), 0, text.length);
    expect(parse("12")).toBe(12);
    expect(parse("-3.5")).toBe(-3.5);
    expect(parse("+.5")).toBe(0.5);
    expect(parse("4.")).toBe(4);
    for (const bad of ["", "-", ".", "1.2.3", "1e5", "abc", "--1"]) expect(parse(bad), bad).toBeNull();

    const started = performance.now();
    expect(parse("1".repeat(5_000_000) + "x")).toBeNull();
    const content = `BT /F1 12 Tf ${"9".repeat(500_000)} ${"-".repeat(500_000)} 72 700 Td (Readable words here) Tj ET`;
    expect(extractPdfText(buildPdf([{ dictionary: "", body: Buffer.from(content, "latin1") }]))).toContain("Readable words here");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("S10: scans XML attributes in one linear pass", () => {
    const seen: Array<[string, string]> = [];
    scanXmlAttributes(` name="Sales &amp; Costs"  sheetId = '2' r:id="rId3" junk = x bare`, (name, value) => { seen.push([name, value]); });
    expect(seen).toEqual([["name", "Sales &amp; Costs"], ["sheetId", "2"], ["r:id", "rId3"]]);
    const stop: string[] = [];
    scanXmlAttributes(`a="1" b="2"`, (name) => { stop.push(name); return true; });
    expect(stop).toEqual(["a"]);

    const started = performance.now();
    for (const adversarial of ["a".repeat(2_000_000), "a=".repeat(1_000_000), 'a="'.repeat(700_000), " =".repeat(1_000_000), "= ".repeat(1_000_000)]) {
      let count = 0;
      scanXmlAttributes(adversarial, () => { count += 1; });
      expect(count).toBeLessThan(5_000);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("S10: caps workbook sheets, relationships and shared strings while parsing", () => {
    const strings = Array.from({ length: MAX_SHARED_STRINGS + 5 }, (_, index) => index === MAX_SHARED_STRINGS ? "<si><t>BEYOND</t></si>" : "<si><t>s</t></si>");
    const xml = `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>${MAX_SHARED_STRINGS}</v></c></row>`;
    const base = buildXlsx([{ name: "Main", xml }], strings);
    const started = performance.now();
    const text = extractXlsxText(base);
    expect(text).toContain("Main");
    expect(text).not.toContain("BEYOND");

    // Thousands of sheets and relationships: parsing stops at the caps instead of growing.
    const many = 20_000;
    const workbook = `<workbook ${S} ${R}><sheets>${Array.from({ length: many }, (_, index) =>
      `<sheet name="N${index}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`;
    const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Array.from({ length: many }, (_, index) =>
      `<Relationship Id="rId${index + 1}" Type="worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`;
    const sheetXml = `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>cell</t></is></c></row></sheetData></worksheet>`;
    const wide = buildZip([
      { name: "xl/workbook.xml", data: workbook },
      { name: "xl/_rels/workbook.xml.rels", data: rels },
      ...Array.from({ length: 3 }, (_, index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml })),
    ]);
    const wideText = extractXlsxText(wide);
    expect(wideText).toContain("## N0");
    expect(wideText).not.toContain(`## N${MAX_WORKBOOK_RELATIONSHIPS + 1}`);
    expect(performance.now() - started).toBeLessThan(5_000);

    // An absurdly large sheet list is refused outright.
    const huge = buildZip([
      { name: "xl/workbook.xml", data: `<workbook ${S} ${R}><sheets>${"<x/>".repeat(1_100_000)}</sheets></workbook>` },
      { name: "xl/worksheets/sheet1.xml", data: sheetXml },
    ]);
    expectExtractionError(() => extractXlsxText(huge), /sheet list is too large/);
  });

  it("S11: stops a huge TJ array as soon as the text budget is full", () => {
    // Fewer items than the operand cap, each long, so the array alone is far over the text budget.
    const items = Array.from({ length: 1_000 }, (_, index) => `(${index % 2 ? "word" : "more"}${"x".repeat(1_000)}) -250`).join(" ");
    const content = `BT /F1 12 Tf 72 700 Td [${items}] TJ (AfterTheArray) Tj ET`;
    const started = performance.now();
    const text = extractPdfText(buildPdf([{ dictionary: "", body: Buffer.from(content, "latin1") }]));
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(text.length).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS + 8_192);
    expect(text).toContain("word");
    expect(text).not.toContain("AfterTheArray");
  });
});
