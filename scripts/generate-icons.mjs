import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "apps/desktop/resources");
const iconPng = path.join(outDir, "icon.png");
const iconIcns = path.join(outDir, "icon.icns");

/**
 * Full-bleed 1024x1024 master for Windows & Linux (icon.png).
 * Deep anodized obsidian plate with a warm machined brass sun disc floating above one crisp chalk horizon rule.
 */
const fullBleedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    <linearGradient id="plate" x1="512" y1="0" x2="512" y2="1024" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1E2128"/>
      <stop offset="55%" stop-color="#15171C"/>
      <stop offset="100%" stop-color="#0E1014"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.38" cy="0.32" r="0.72">
      <stop offset="0%" stop-color="#F2CA7A"/>
      <stop offset="55%" stop-color="#DF9E3C"/>
      <stop offset="100%" stop-color="#B9781D"/>
    </radialGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#plate)"/>
  <circle cx="512" cy="378" r="148" fill="url(#sun)"/>
  <line x1="212" y1="696" x2="812" y2="696" stroke="#F4F6F8" stroke-width="64" stroke-linecap="round"/>
</svg>
`;

/**
 * Apple HIG macOS padded squircle master (824x824 tile centered on 1024x1024
 * transparent RGBA canvas with soft Dock shadow) for 128px through 1024px .icns reps.
 */
const macLargeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    <linearGradient id="tile" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#22252D"/>
      <stop offset="52%" stop-color="#16181D"/>
      <stop offset="100%" stop-color="#0F1115"/>
    </linearGradient>
    <linearGradient id="rim" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22"/>
      <stop offset="35%" stop-color="#FFFFFF" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.35"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.38" cy="0.32" r="0.72">
      <stop offset="0%" stop-color="#F2CA7A"/>
      <stop offset="55%" stop-color="#DF9E3C"/>
      <stop offset="100%" stop-color="#B9781D"/>
    </radialGradient>
    <filter id="dockShadow" x="50" y="65" width="924" height="924" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="18" stdDeviation="18" flood-color="#000000" flood-opacity="0.36"/>
    </filter>
  </defs>
  <g filter="url(#dockShadow)">
    <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#tile)"/>
  </g>
  <rect x="102" y="102" width="820" height="820" rx="183" stroke="url(#rim)" stroke-width="4"/>
  <circle cx="512" cy="404" r="122" fill="url(#sun)"/>
  <line x1="274" y1="670" x2="750" y2="670" stroke="#F4F6F8" stroke-width="56" stroke-linecap="round"/>
</svg>
`;

/** Dedicated pixel-snapped 64x64 mid-size master rendered natively at 64x64. */
const mac64Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" fill="none">
  <rect x="6" y="6" width="52" height="52" rx="12" fill="#17191F"/>
  <rect x="6.5" y="6.5" width="51" height="51" rx="11.5" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="1"/>
  <circle cx="32" cy="25" r="8" fill="#E1A23F"/>
  <line x1="17" y1="42" x2="47" y2="42" stroke="#F4F6F8" stroke-width="4" stroke-linecap="round"/>
</svg>
`;

/** Dedicated hand-tuned pixel-snapped 32x32 master rendered natively at 32x32. */
const mac32Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none">
  <rect x="2" y="2" width="28" height="28" rx="6.5" fill="#17191F"/>
  <rect x="2.5" y="2.5" width="27" height="27" rx="6" stroke="#FFFFFF" stroke-opacity="0.18" stroke-width="1"/>
  <circle cx="16" cy="12" r="4.5" fill="#E3A541"/>
  <line x1="8" y1="22" x2="24" y2="22" stroke="#F5F6F8" stroke-width="2.5" stroke-linecap="round"/>
</svg>
`;

/** Dedicated hand-tuned pixel-snapped 16x16 master rendered natively at 16x16. */
const mac16Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none">
  <rect x="1" y="1" width="14" height="14" rx="3.25" fill="#17191F"/>
  <circle cx="8" cy="6" r="2.4" fill="#E5A844"/>
  <line x1="4" y1="11.2" x2="12" y2="11.2" stroke="#F5F6F8" stroke-width="1.8" stroke-linecap="round"/>
</svg>
`;

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    path.join(root, "node_modules/playwright/index.mjs"),
    "/Users/ari/Builds/stratus/node_modules/playwright/index.mjs",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      if (mod.chromium) return mod.chromium;
    }
  }
  const mod = await import("playwright");
  return mod.chromium;
}

/** Minimal pure-Node RGBA PNG decoder to verify corner alpha and zero yellow-row artifacts. */
function decodePngRgba(filePath) {
  const buf = readFileSync(filePath);
  const sig = "89504e470d0a1a0a";
  if (buf.subarray(0, 8).toString("hex") !== sig) throw new Error(`Not a PNG: ${filePath}`);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  let offset = 8;
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unexpected PNG format (${bitDepth}-bit, colorType=${colorType}) in ${filePath}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + x];
      const left = x >= bpp ? pixels[outStart + x - bpp] : 0;
      const up = y > 0 ? pixels[outStart - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[outStart - stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paeth(left, up, upLeft)) & 0xff;
      pixels[outStart + x] = recon;
    }
  }
  return { width, height, colorType, bpp, pixels };
}

function verifyMacIconPng(filePath, expectedSize) {
  const { width, height, colorType, bpp, pixels } = decodePngRgba(filePath);
  if (width !== expectedSize || height !== expectedSize) {
    throw new Error(`${path.basename(filePath)} expected ${expectedSize}x${expectedSize}, got ${width}x${height}`);
  }
  if (colorType !== 6) {
    throw new Error(`${path.basename(filePath)} lost alpha channel (colorType=${colorType})`);
  }
  // Check all 4 corners are fully transparent (alpha === 0).
  const corners = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ];
  for (const [cx, cy] of corners) {
    const alpha = pixels[(cy * width + cx) * bpp + 3];
    if (alpha !== 0) {
      throw new Error(`${path.basename(filePath)} corner (${cx},${cy}) is not transparent (alpha=${alpha})`);
    }
  }
  // Center must be opaque.
  const midIdx = (Math.floor(height / 2) * width + Math.floor(width / 2)) * bpp;
  if (pixels[midIdx + 3] < 250) {
    throw new Error(`${path.basename(filePath)} center pixel is not opaque (alpha=${pixels[midIdx + 3]})`);
  }
  // Guard against the macOS qlmanage pure-yellow (255, 255, 0) garbage-row artifact.
  for (let i = 0; i < pixels.length; i += bpp) {
    if (pixels[i] === 255 && pixels[i + 1] === 255 && pixels[i + 2] === 0 && pixels[i + 3] > 0) {
      throw new Error(`${path.basename(filePath)} contains pure yellow (255,255,0) artifact pixel`);
    }
  }
}

async function renderSvgToPng(page, svgMarkup, size, outPath, omitBackground) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<!doctype html><html><head><style>
      html,body{margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent}
      svg{display:block;width:${size}px;height:${size}px}
    </style></head><body>${svgMarkup}</body></html>`,
    { waitUntil: "load" },
  );
  await page.screenshot({ path: outPath, omitBackground, animations: "disabled" });
}

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), "cloudless-icons-"));
let browser;
try {
  const chromium = await loadPlaywright();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ deviceScaleFactor: 1, viewport: { width: 1024, height: 1024 } });
  const page = await context.newPage();

  // 1. Full-bleed 1024x1024 PNG for Windows & Linux
  await renderSvgToPng(page, fullBleedSvg, 1024, iconPng, false);

  // 2. macOS .iconset rendered natively via Chromium with true RGBA transparency
  const iconset = path.join(work, "Cloudless.iconset");
  mkdirSync(iconset, { recursive: true });

  const render16 = path.join(work, "r16.png");
  const render32 = path.join(work, "r32.png");
  const render64 = path.join(work, "r64.png");
  const render128 = path.join(work, "r128.png");
  const render256 = path.join(work, "r256.png");
  const render512 = path.join(work, "r512.png");
  const render1024 = path.join(work, "r1024.png");

  await renderSvgToPng(page, mac16Svg, 16, render16, true);
  await renderSvgToPng(page, mac32Svg, 32, render32, true);
  await renderSvgToPng(page, mac64Svg, 64, render64, true);
  await renderSvgToPng(page, macLargeSvg, 128, render128, true);
  await renderSvgToPng(page, macLargeSvg, 256, render256, true);
  await renderSvgToPng(page, macLargeSvg, 512, render512, true);
  await renderSvgToPng(page, macLargeSvg, 1024, render1024, true);

  copyFileSync(render16, path.join(iconset, "icon_16x16.png"));
  copyFileSync(render32, path.join(iconset, "icon_16x16@2x.png"));
  copyFileSync(render32, path.join(iconset, "icon_32x32.png"));
  copyFileSync(render64, path.join(iconset, "icon_32x32@2x.png"));
  copyFileSync(render128, path.join(iconset, "icon_128x128.png"));
  copyFileSync(render256, path.join(iconset, "icon_128x128@2x.png"));
  copyFileSync(render256, path.join(iconset, "icon_256x256.png"));
  copyFileSync(render512, path.join(iconset, "icon_256x256@2x.png"));
  copyFileSync(render512, path.join(iconset, "icon_512x512.png"));
  copyFileSync(render1024, path.join(iconset, "icon_512x512@2x.png"));

  execFileSync("iconutil", ["-c", "icns", iconset, "-o", iconIcns], { stdio: "inherit" });

  // 3. Round-trip unpack icon.icns and verify every representation has true corner alpha=0 and zero yellow artifacts
  const checkSet = path.join(work, "Verify.iconset");
  execFileSync("iconutil", ["-c", "iconset", iconIcns, "-o", checkSet], { stdio: "inherit" });
  for (const [name, size] of [
    ["icon_16x16.png", 16],
    ["icon_32x32.png", 32],
    ["icon_128x128.png", 128],
    ["icon_256x256.png", 256],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ]) {
    verifyMacIconPng(path.join(checkSet, name), size);
  }
  console.log(
    `Generated and verified ${iconPng} (full-bleed 1024px) and ${iconIcns} (true-alpha HIG squircle + native 16/32/64px masters).`,
  );
} finally {
  if (browser) await browser.close();
  rmSync(work, { recursive: true, force: true });
}
