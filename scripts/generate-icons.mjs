import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "apps/desktop/resources");
const iconPng = path.join(outDir, "icon.png");
const iconIcns = path.join(outDir, "icon.icns");

/**
 * Full-bleed 1024x1024 master for Windows & Linux (icon.png).
 * Luminous porcelain-white plate, deep ultramarine open C aperture ring,
 * and a warm machined brass sun orb nestled in the upper-right opening.
 */
const fullBleedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    <linearGradient id="plate" x1="512" y1="0" x2="512" y2="1024" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FCFDFF"/>
      <stop offset="55%" stop-color="#F3F5F8"/>
      <stop offset="100%" stop-color="#E6EAF0"/>
    </linearGradient>
    <linearGradient id="ring" x1="250" y1="220" x2="760" y2="820" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1E529B"/>
      <stop offset="100%" stop-color="#12366B"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.36" cy="0.32" r="0.72">
      <stop offset="0%" stop-color="#ECC06E"/>
      <stop offset="58%" stop-color="#CE8929"/>
      <stop offset="100%" stop-color="#A86814"/>
    </radialGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#plate)"/>
  <!-- Open architectural C-ring: 270° sweep centered at (504, 520), radius 258, gap facing upper-right -->
  <path d="M 552 266 A 258 258 0 1 0 758 472" stroke="url(#ring)" stroke-width="104" stroke-linecap="butt"/>
  <!-- Warm machined brass sun orb floating in the open upper-right aperture -->
  <circle cx="716" cy="308" r="88" fill="url(#sun)"/>
</svg>
`;

/**
 * Apple HIG macOS 13-15+ padded squircle master (824x824 tile centered on 1024x1024
 * transparent canvas with soft Dock shadow) for 128px through 1024px .icns reps.
 */
const macLargeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>
    <linearGradient id="tile" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FCFDFF"/>
      <stop offset="55%" stop-color="#F3F5F8"/>
      <stop offset="100%" stop-color="#E5E9F0"/>
    </linearGradient>
    <linearGradient id="ring" x1="300" y1="260" x2="720" y2="760" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1E529B"/>
      <stop offset="100%" stop-color="#12366B"/>
    </linearGradient>
    <radialGradient id="sun" cx="0.36" cy="0.32" r="0.72">
      <stop offset="0%" stop-color="#ECC06E"/>
      <stop offset="58%" stop-color="#CE8929"/>
      <stop offset="100%" stop-color="#A86814"/>
    </radialGradient>
    <filter id="dockShadow" x="50" y="65" width="924" height="924" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="18" stdDeviation="20" flood-color="#0D1726" flood-opacity="0.22"/>
    </filter>
  </defs>
  <g filter="url(#dockShadow)">
    <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#tile)"/>
  </g>
  <rect x="102" y="102" width="820" height="820" rx="183" stroke="#0F1C2E" stroke-opacity="0.08" stroke-width="4"/>
  <rect x="104" y="104" width="816" height="816" rx="181" stroke="#FFFFFF" stroke-opacity="0.85" stroke-width="3"/>
  <!-- Open architectural C-ring centered optically inside the 824px squircle -->
  <path d="M 544 306 A 210 210 0 1 0 718 480" stroke="url(#ring)" stroke-width="86" stroke-linecap="butt"/>
  <circle cx="684" cy="340" r="72" fill="url(#sun)"/>
</svg>
`;

/**
 * Dedicated pixel-snapped 64x64 mid-size master (rendered at 1024px from 64-unit grid then integer-downscaled).
 */
const mac64Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 64 64" fill="none">
  <rect x="6" y="6" width="52" height="52" rx="12" fill="#F6F8FB"/>
  <rect x="6.5" y="6.5" width="51" height="51" rx="11.5" stroke="#0F1C2E" stroke-opacity="0.16" stroke-width="1"/>
  <path d="M 34.5 18.5 A 13.5 13.5 0 1 0 45.5 29.5" stroke="#184687" stroke-width="6" stroke-linecap="butt"/>
  <circle cx="43.5" cy="20.5" r="5" fill="#C98324"/>
</svg>
`;

/**
 * Dedicated hand-tuned pixel-snapped 32x32 master (flat crisp colors, bold optical stroke).
 */
const mac32Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 32 32" fill="none">
  <rect x="2" y="2" width="28" height="28" rx="7" fill="#F6F8FB"/>
  <rect x="2.5" y="2.5" width="27" height="27" rx="6.5" stroke="#0F1C2E" stroke-opacity="0.2" stroke-width="1"/>
  <path d="M 17.5 8.5 A 7.5 7.5 0 1 0 23.5 14.5" stroke="#184687" stroke-width="3.8" stroke-linecap="butt"/>
  <circle cx="22.5" cy="9.5" r="3.1" fill="#C98324"/>
</svg>
`;

/**
 * Dedicated hand-tuned pixel-snapped 16x16 master (zero muddiness, bold high-contrast geometry).
 */
const mac16Svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 16 16" fill="none">
  <rect x="1" y="1" width="14" height="14" rx="3.5" fill="#F6F8FB"/>
  <rect x="1.5" y="1.5" width="13" height="13" rx="3" stroke="#0F1C2E" stroke-opacity="0.22" stroke-width="1"/>
  <path d="M 8.8 4.2 A 4 4 0 1 0 11.8 7.2" stroke="#184687" stroke-width="2.4" stroke-linecap="butt"/>
  <circle cx="11.4" cy="4.6" r="1.9" fill="#C98324"/>
</svg>
`;

function renderSvg(svgPath, targetSize, outPath, scratchDir) {
  execFileSync("qlmanage", ["-t", "-s", "1024", "-o", scratchDir, svgPath], { stdio: "ignore" });
  const produced = path.join(scratchDir, `${path.basename(svgPath)}.png`);
  if (targetSize === 1024) {
    copyFileSync(produced, outPath);
  } else {
    execFileSync("sips", ["-z", String(targetSize), String(targetSize), produced, "--out", outPath], { stdio: "ignore" });
  }
}

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), "cloudless-icons-"));
try {
  const fullSvgPath = path.join(work, "full.svg");
  const largeSvgPath = path.join(work, "mac-large.svg");
  const s64Path = path.join(work, "mac-64.svg");
  const s32Path = path.join(work, "mac-32.svg");
  const s16Path = path.join(work, "mac-16.svg");
  writeFileSync(fullSvgPath, fullBleedSvg, "utf8");
  writeFileSync(largeSvgPath, macLargeSvg, "utf8");
  writeFileSync(s64Path, mac64Svg, "utf8");
  writeFileSync(s32Path, mac32Svg, "utf8");
  writeFileSync(s16Path, mac16Svg, "utf8");

  // Full-bleed 1024x1024 PNG for Windows & Linux
  renderSvg(fullSvgPath, 1024, iconPng, work);

  // Build macOS .iconset with dedicated hand-tuned small masters (16, 32, 64) + HIG 824px large master
  const iconset = path.join(work, "Cloudless.iconset");
  mkdirSync(iconset, { recursive: true });

  const render16 = path.join(work, "r16.png");
  const render32 = path.join(work, "r32.png");
  const render64 = path.join(work, "r64.png");
  const render1024 = path.join(work, "r1024.png");
  renderSvg(s16Path, 16, render16, work);
  renderSvg(s32Path, 32, render32, work);
  renderSvg(s64Path, 64, render64, work);
  renderSvg(largeSvgPath, 1024, render1024, work);

  copyFileSync(render16, path.join(iconset, "icon_16x16.png"));
  copyFileSync(render32, path.join(iconset, "icon_16x16@2x.png"));
  copyFileSync(render32, path.join(iconset, "icon_32x32.png"));
  copyFileSync(render64, path.join(iconset, "icon_32x32@2x.png"));
  for (const [name, size] of [
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ]) {
    const target = path.join(iconset, name);
    if (size === 1024) copyFileSync(render1024, target);
    else execFileSync("sips", ["-z", String(size), String(size), render1024, "--out", target], { stdio: "ignore" });
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", iconIcns], { stdio: "inherit" });
  console.log(`Generated ${iconPng} (full-bleed 1024px) and ${iconIcns} (HIG squircle + hand-tuned 16/32/64px masters).`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
