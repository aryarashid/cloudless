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

// One palette feeds the SVG masters and Android vector drawables.
// Night, then violet and rose before the orange: without the rose stop the middle of the sky goes grey.
const skyStops = [[0, "#0E1533"], [0.36, "#213A7C"], [0.62, "#5A4F97"], [0.8, "#B4627F"], [0.93, "#EE9150"], [1, "#F3B066"]];
// Small sizes end on a deeper orange, so the chalk rule keeps its edge against the sky.
const smallSkyStops = [[0.4, "#101736"], [0.8, "#7C5290"], [1, "#E5843F"]];
// Nearly flat, like the sun of the mark and the word-mark.
const sunStops = [[0, "#F2CA7A"], [1, "#EEC06A"]];
// Twilight slate, a little lit at the horizon, in place of a black cliff under the orange.
const groundStops = [[0, "#1D1A28"], [1, "#101116"]];
const svgStops = (stops) => stops.map(([offset, color]) => `<stop offset="${offset}" stop-color="${color}"/>`).join("");

function skyDefs(top, horizon, bottom, compact = false) {
  return `<linearGradient id="sky" x1="0" y1="${top}" x2="0" y2="${horizon}" gradientUnits="userSpaceOnUse">${svgStops(compact ? smallSkyStops : skyStops)}</linearGradient>
    <linearGradient id="ground" x1="0" y1="${horizon}" x2="0" y2="${bottom}" gradientUnits="userSpaceOnUse">${svgStops(groundStops)}</linearGradient>
    <radialGradient id="sun" cx="0.42" cy="0.38" r="0.65">${svgStops(sunStops)}</radialGradient>
    <radialGradient id="halo"><stop offset="0.4" stop-color="#F2CA7A" stop-opacity="0.22"/><stop offset="1" stop-color="#F2CA7A" stop-opacity="0"/></radialGradient>`;
}

/** Full-bleed, opaque master for Windows, Linux and iOS. */
const fullBleedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>${skyDefs(0, 696, 1024)}</defs>
  <rect width="1024" height="696" fill="url(#sky)"/>
  <rect y="696" width="1024" height="328" fill="url(#ground)"/>
  <circle cx="512" cy="378" r="230" fill="url(#halo)"/>
  <circle cx="512" cy="378" r="148" fill="url(#sun)"/>
  <line x1="212" y1="696" x2="812" y2="696" stroke="#F4F6F8" stroke-width="64" stroke-linecap="round"/>
</svg>
`;

/** Padded 824px macOS squircle with the existing Dock shadow. */
const macLargeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    ${skyDefs(100, 670, 924)}
    <clipPath id="tile"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath>
    <linearGradient id="rim" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22"/>
      <stop offset="35%" stop-color="#FFFFFF" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.35"/>
    </linearGradient>
    <filter id="dockShadow" x="50" y="65" width="924" height="924" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="18" stdDeviation="18" flood-color="#000000" flood-opacity="0.36"/>
    </filter>
  </defs>
  <g filter="url(#dockShadow)">
    <g clip-path="url(#tile)">
      <rect x="100" y="100" width="824" height="570" fill="url(#sky)"/>
      <rect x="100" y="670" width="824" height="254" fill="url(#ground)"/>
    </g>
  </g>
  <rect x="102" y="102" width="820" height="820" rx="183" stroke="url(#rim)" stroke-width="4"/>
  <circle cx="512" cy="404" r="190" fill="url(#halo)"/>
  <circle cx="512" cy="404" r="122" fill="url(#sun)"/>
  <line x1="274" y1="670" x2="750" y2="670" stroke="#F4F6F8" stroke-width="56" stroke-linecap="round"/>
</svg>
`;

/** Small masters retain their individually tuned geometry, with only two sky stops. */
function smallMaster({ size, inset, radius, sunY, sunRadius, ruleX, ruleY, ruleWidth, rim = 0 }) {
  const side = size - 2 * inset;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">
  <defs>${skyDefs(inset, ruleY, size - inset, true)}
    <clipPath id="tile"><rect x="${inset}" y="${inset}" width="${side}" height="${side}" rx="${radius}"/></clipPath>
  </defs>
  <g clip-path="url(#tile)">
    <rect x="${inset}" y="${inset}" width="${side}" height="${side}" fill="url(#ground)"/>
    <rect x="${inset}" y="${inset}" width="${side}" height="${ruleY - inset}" fill="url(#sky)"/>
  </g>
  ${rim ? `<rect x="${inset + 0.5}" y="${inset + 0.5}" width="${side - 1}" height="${side - 1}" rx="${radius - 0.5}" stroke="#FFFFFF" stroke-opacity="${rim}"/>` : ""}
  <circle cx="${size / 2}" cy="${sunY}" r="${sunRadius}" fill="#F2CA7A"/>
  <line x1="${ruleX}" y1="${ruleY}" x2="${size - ruleX}" y2="${ruleY}" stroke="#F4F6F8" stroke-width="${ruleWidth}" stroke-linecap="round"/>
</svg>
`;
}
const mac64Svg = smallMaster({ size: 64, inset: 6, radius: 12, sunY: 25, sunRadius: 8, ruleX: 17, ruleY: 42, ruleWidth: 4, rim: 0.16 });
const mac32Svg = smallMaster({ size: 32, inset: 2, radius: 6.5, sunY: 12, sunRadius: 4.5, ruleX: 8, ruleY: 22, ruleWidth: 2.5, rim: 0.18 });
const mac16Svg = smallMaster({ size: 16, inset: 1, radius: 3.25, sunY: 6, sunRadius: 2.4, ruleX: 4, ruleY: 11.2, ruleWidth: 1.8 });
const faviconSvg = smallMaster({ size: 32, inset: 1, radius: 7, sunY: 12, sunRadius: 4.6, ruleX: 7, ruleY: 22.5, ruleWidth: 2.6, rim: 0.14 });

const androidStops = (stops) => stops.map(([offset, color]) => `<item android:offset="${offset}" android:color="${color}"/>`).join("");
const androidVector = (paths) => `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp" android:height="108dp"
    android:viewportWidth="108" android:viewportHeight="108">
${paths}
</vector>
`;
const androidBackground = androidVector(`    <path android:pathData="M0,0h108v68H0z">
        <aapt:attr name="android:fillColor"><gradient android:type="linear" android:startX="0" android:startY="0" android:endX="0" android:endY="68">${androidStops(skyStops)}</gradient></aapt:attr>
    </path>
    <path android:pathData="M0,68h108v40H0z">
        <aapt:attr name="android:fillColor"><gradient android:type="linear" android:startX="0" android:startY="68" android:endX="0" android:endY="108">${androidStops(groundStops)}</gradient></aapt:attr>
    </path>`);
// The halo, disc and round-capped rule all fit within the 66dp safe circle.
const androidForeground = androidVector(`    <path android:pathData="M54,27a16,16 0 1,0 0,32a16,16 0 1,0 0,-32z">
        <aapt:attr name="android:fillColor"><gradient android:type="radial" android:centerX="54" android:centerY="43" android:gradientRadius="16"><item android:offset="0.4" android:color="#38F2CA7A"/><item android:offset="1" android:color="#00F2CA7A"/></gradient></aapt:attr>
    </path>
    <path android:pathData="M54,32a11,11 0 1,0 0,22a11,11 0 1,0 0,-22z">
        <aapt:attr name="android:fillColor"><gradient android:type="radial" android:centerX="52.24" android:centerY="40.36" android:gradientRadius="14.3">${androidStops(sunStops)}</gradient></aapt:attr>
    </path>
    <path android:strokeColor="#F4F6F8" android:strokeWidth="5.2"
        android:strokeLineCap="round" android:pathData="M30,68 L78,68"/>`);

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    path.join(root, "node_modules/playwright/index.mjs"),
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

  const fullBleed = decodePngRgba(iconPng);
  if (fullBleed.width !== 1024 || fullBleed.height !== 1024 || fullBleed.colorType !== 2) {
    throw new Error("The full-bleed master must be a 1024px RGB PNG with no alpha channel");
  }
  const iosIcon = path.join(root, "apps/ios/Cloudless/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png");
  copyFileSync(iconPng, iosIcon);
  for (const target of ["apps/web/public/favicon.svg", "apps/site/favicon.svg"]) {
    writeFileSync(path.join(root, target), faviconSvg);
  }
  const androidDrawables = path.join(root, "apps/android/app/src/main/res/drawable");
  writeFileSync(path.join(androidDrawables, "ic_launcher_background.xml"), androidBackground);
  writeFileSync(path.join(androidDrawables, "ic_launcher_foreground.xml"), androidForeground);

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
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ]) {
    verifyMacIconPng(path.join(checkSet, name), size);
  }
  console.log(
    `Generated desktop and iOS icons, Android vectors and both favicons. Verified opaque 1024px RGB and all ten macOS representations.`,
  );
} finally {
  if (browser) await browser.close();
  rmSync(work, { recursive: true, force: true });
}
