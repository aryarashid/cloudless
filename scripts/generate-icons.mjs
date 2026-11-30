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
    <path id="shape" d="M512 40C731 40 835 40 909 114S984 293 984 512s-1 324-75 398-178 74-397 74-323 0-397-74S40 731 40 512s1-324 75-398S293 40 512 40Z"/>
    <clipPath id="tile"><use href="#shape"/></clipPath>
    <linearGradient id="sky" x2="0%" y2="100%">
      <stop stop-color="#092f5b"/>
      <stop offset=".36" stop-color="#12629a"/>
      <stop offset=".64" stop-color="#57a7d3"/>
      <stop offset="1" stop-color="#add9e4"/>
    </linearGradient>
    <radialGradient id="air" cx="50%" cy="61%" r="47%">
      <stop stop-color="#fff0c9" stop-opacity=".84"/>
      <stop offset=".48" stop-color="#bde3ea" stop-opacity=".30"/>
      <stop offset="1" stop-color="#bde3ea" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="sun" x2="0%" y2="100%">
      <stop stop-color="#fffdf4"/>
      <stop offset=".59" stop-color="#fff1d5"/>
      <stop offset="1" stop-color="#ffc184"/>
    </linearGradient>
    <linearGradient id="water" x2="0%" y2="100%">
      <stop stop-color="#2c779f"/>
      <stop offset=".43" stop-color="#164f7e"/>
      <stop offset="1" stop-color="#082c54"/>
    </linearGradient>
    <linearGradient id="horizon">
      <stop stop-color="#b7e4e9" stop-opacity=".1"/>
      <stop offset=".43" stop-color="#fff3d9"/>
      <stop offset=".57" stop-color="#fff3d9"/>
      <stop offset="1" stop-color="#b7e4e9" stop-opacity=".1"/>
    </linearGradient>
    <linearGradient id="reflection">
      <stop stop-color="#80c0dc" stop-opacity=".1"/>
      <stop offset=".5" stop-color="#c2e8e9" stop-opacity=".92"/>
      <stop offset="1" stop-color="#80c0dc" stop-opacity=".1"/>
    </linearGradient>
  </defs>
  <g clip-path="url(#tile)">
    <rect width="1024" height="1024" fill="url(#sky)"/>
    <rect width="1024" height="1024" fill="url(#air)"/>
    <circle cx="512" cy="493" r="181" fill="url(#sun)"/>
    <path fill="url(#water)" d="M0 624h1024v400H0z"/>
    <path fill="url(#horizon)" d="M0 621h1024v22H0z"/>
    <path fill="url(#reflection)" d="M104 699h816v18H104z"/>
  </g>
  <g clip-path="url(#tile)">
    <use href="#shape" fill="none" stroke="#eaf6ff" stroke-opacity=".22" stroke-width="7"/>
  </g>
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
