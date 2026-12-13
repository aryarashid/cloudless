// Run after building @cloudless/web. Set CHROME_PATH when Playwright's Chromium isn't installed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { extname } from "node:path";
import { chromium } from "playwright-core";

const dist = new URL("../dist/", import.meta.url);
const chunk = (await readdir(new URL("assets/", dist))).find((name) => /^scannedPdf-[\w-]+\.js$/.test(name));
assert.ok(chunk, "Build the web renderer first.");
const server = createServer(async (request, response) => {
  if (request.url === "/") {
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'");
    response.end("<!doctype html><html lang=en><title>Offline scan check</title></html>");
    return;
  }
  if (!/^\/assets\/(?:ocr-eng-1\.0\.0\/)?[\w.-]+$/.test(request.url)) { response.writeHead(404).end(); return; }
  try {
    const mime = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".gz": "application/gzip" };
    response.writeHead(200, { "Content-Type": mime[extname(request.url)] ?? "application/octet-stream" });
    response.end(await readFile(new URL(request.url.slice(1), dist)));
  } catch { response.destroy(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const context = await browser.newContext();
  const outside = [];
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    outside.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(origin);
  const result = await page.evaluate(async (url) => {
    // Each PDF page contains only a JPEG. It has no embedded character data.
    const objects = [];
    const add = (body) => objects.push(body);
    add("<< /Type /Catalog /Pages 2 0 R >>");
    add("<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>");
    for (const [index, line] of ["Invoice 471", "Balance 829"].entries()) {
      const canvas = document.createElement("canvas");
      canvas.width = 900; canvas.height = 450;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white"; ctx.fillRect(0, 0, 900, 450); ctx.fillStyle = "black";
      ctx.font = "70px Arial"; ctx.fillText(line, 80, 210);
      const jpeg = atob(canvas.toDataURL("image/jpeg").split(",")[1]);
      const imageId = 4 + 3 * index;
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 450 225] /Resources << /XObject << /Image ${imageId} 0 R >> >> /Contents ${imageId + 1} 0 R >>`);
      add(`<< /Type /XObject /Subtype /Image /Width 900 /Height 450 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n${jpeg}\nendstream`);
      const drawing = "q 450 0 0 225 0 0 cm /Image Do Q";
      add(`<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`);
    }
    let pdf = "%PDF-1.4\n";
    const offsets = ["0000000000 65535 f "];
    for (const [index, object] of objects.entries()) {
      offsets.push(pdf.length.toString().padStart(10, "0") + " 00000 n ");
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    }
    const xref = pdf.length;
    pdf += `xref\n0 ${offsets.length}\n${offsets.join("\n")}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const file = new File([Uint8Array.from(pdf, (c) => c.charCodeAt(0))], "invoice.pdf", { type: "application/pdf" });
    const progress = [];
    const { readScannedPdf, readImageText } = await import(url);
    const pdfText = await readScannedPdf(file, (n, total) => progress.push([n, total]));

    async function pngFile(name, width, height, draw) {
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white"; ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "black";
      draw(ctx);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      return new File([blob], name, { type: "image/png" });
    }

    // Small-text regression fixture (400 x 160) matching the product audit case.
    const small = await pngFile("small-number.png", 400, 160, (ctx) => {
      ctx.font = "28px Arial";
      ctx.fillText("Order 42", 40, 92);
    });
    const smallText = await readImageText(small);

    // Common multi-line receipt fixture.
    const receipt = await pngFile("receipt.png", 440, 320, (ctx) => {
      ctx.font = "bold 24px Arial";
      ctx.fillText("CEDAR CAFE", 32, 52);
      ctx.font = "20px monospace";
      ctx.fillText("Latte          5.50", 32, 110);
      ctx.fillText("Sandwich      11.25", 32, 150);
      ctx.fillText("Tax            1.70", 32, 190);
      ctx.fillText("TOTAL         18.45", 32, 248);
    });
    const receiptText = await readImageText(receipt);

    return { text: pdfText, progress, smallText, receiptText };
  }, `${origin}/assets/${chunk}`);
  assert.match(result.text, /\[Page 1\]\s+Invoice 471\s+\[Page 2\]\s+Balance 829/);
  assert.deepEqual(result.progress.at(-1), [2, 2]);
  assert.match(result.smallText, /Order\s+42/);
  assert.match(result.receiptText, /CEDAR\s+CAFE/i);
  assert.match(result.receiptText, /18\.45/);
  assert.deepEqual(outside, []);
  console.log(result.text);
  console.log("Small image OCR:", result.smallText);
  console.log("Receipt OCR:", result.receiptText.replace(/\s+/g, " "));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
