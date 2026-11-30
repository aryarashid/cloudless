import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const resources = join(root, "apps/desktop/resources");
const publicDir = join(root, "apps/web/public");

// The square is inset so the silhouette has breathing room in an OS dock.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <title>Cloudless</title>
  <defs>
    <clipPath id="tile"><rect x="36" y="36" width="952" height="952" rx="216"/></clipPath>
    <linearGradient id="sky" x2="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#1d244e"/>
      <stop offset="1" stop-color="#5366a8"/>
    </linearGradient>
    <radialGradient id="air" cx=".5" cy=".61" r=".55">
      <stop stop-color="#a6b2e3" stop-opacity=".6"/>
      <stop offset="1" stop-color="#a6b2e3" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="sun" x2="0" y2="1">
      <stop stop-color="#fff9e9"/>
      <stop offset="1" stop-color="#f2d6ac"/>
    </linearGradient>
    <linearGradient id="land" x2="0" y2="1">
      <stop stop-color="#343b70"/>
      <stop offset="1" stop-color="#20264f"/>
    </linearGradient>
  </defs>
  <g clip-path="url(#tile)">
    <rect width="1024" height="1024" fill="url(#sky)"/>
    <rect width="1024" height="1024" fill="url(#air)"/>
    <circle cx="512" cy="490" r="174" fill="url(#sun)"/>
    <path fill="#7d8abd" d="M0 640C200 591 352 570 512 572c174 2 351 27 512 72v380H0Z"/>
    <path fill="url(#land)" d="M0 640c187-29 361-32 538-13 203 22 353 64 486 100v297H0Z"/>
    <path fill="#1e254c" d="M0 849c221-87 403-116 586-105 174 11 317 39 438 79v201H0Z"/>
  </g>
  <rect x="38" y="38" width="948" height="948" rx="214" fill="none" stroke="#efebff" stroke-opacity=".17" stroke-width="4"/>
</svg>
`;

if (process.platform !== "darwin") throw new Error("Icon generation needs macOS sips and iconutil.");
mkdirSync(resources, { recursive: true });
mkdirSync(publicDir, { recursive: true });
const svgPath = join(publicDir, "favicon.svg");
const pngPath = join(resources, "icon.png");
writeFileSync(svgPath, svg);

const temp = mkdtempSync(join(tmpdir(), "cloudless-icons-"));
try {
  const iconset = join(temp, "Cloudless.iconset");
  mkdirSync(iconset);
  execFileSync("sips", ["-s", "format", "png", svgPath, "--out", pngPath]);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const resolved = String(size * scale);
      const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
      execFileSync("sips", ["-z", resolved, resolved, pngPath, "--out", join(iconset, name)]);
    }
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", join(resources, "icon.icns")]);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log("Generated Cloudless PNG, ICNS, and SVG icons.");
