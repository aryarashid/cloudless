import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const resources = join(root, "apps/desktop/resources");
const publicDir = join(root, "apps/web/public");
const siteDir = join(root, "apps/site");

// Apple HIG 824x824 safe-area macOS squircle (100px inset on 1024x1024 canvas):
// anodized obsidian aluminum housing with a precision optical aperture frame,
// unbroken lower-third horizon plane, and machined brass zenith point.
const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <title>Cloudless</title>
  <defs>
    <path id="squircle" d="M512 100C704 100 794 100 859 165S924 320 924 512s0 282-65 347-155 65-347 65-282 0-347-65S100 704 100 512s0-282 65-347S320 100 512 100Z"/>
    <clipPath id="tile"><use href="#squircle"/></clipPath>
    <clipPath id="apertureClip"><rect x="272" y="272" width="480" height="480" rx="108"/></clipPath>
    <filter id="drop" x="40" y="56" width="944" height="944" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="20" stdDeviation="22" flood-color="#000000" flood-opacity="0.30"/>
    </filter>
    <linearGradient id="metal" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#22252A"/>
      <stop offset="0.52" stop-color="#15171A"/>
      <stop offset="1" stop-color="#0D0F12"/>
    </linearGradient>
    <radialGradient id="skyTint" cx="512" cy="442" r="220" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#D9A154" stop-opacity="0.14"/>
      <stop offset="1" stop-color="#D9A154" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="brass" x1="512" y1="392" x2="512" y2="488" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#EBC07A"/>
      <stop offset="0.55" stop-color="#D9A154"/>
      <stop offset="1" stop-color="#AD6F21"/>
    </linearGradient>
  </defs>
  <use href="#squircle" fill="#0E1012" filter="url(#drop)"/>
  <g clip-path="url(#tile)">
    <rect width="1024" height="1024" fill="url(#metal)"/>
    <rect width="1024" height="1024" fill="url(#skyTint)"/>
    <g clip-path="url(#apertureClip)">
      <rect x="272" y="272" width="480" height="338" fill="#1C2025" fill-opacity="0.55"/>
      <rect x="272" y="610" width="480" height="142" fill="#08090B" fill-opacity="0.65"/>
      <path d="M272 610h480" stroke="#F5F6F4" stroke-width="28"/>
      <circle cx="512" cy="440" r="46" fill="url(#brass)"/>
    </g>
    <rect x="272" y="272" width="480" height="480" rx="108" stroke="#F5F6F4" stroke-width="28"/>
    <use href="#squircle" stroke="#FFFFFF" stroke-opacity="0.15" stroke-width="8"/>
  </g>
</svg>
`;

const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" rx="8" fill="#141618"/>
  <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" stroke="#ffffff" stroke-opacity="0.14"/>
  <rect x="6" y="6" width="20" height="20" rx="4.75" stroke="#F5F6F4" stroke-width="2"/>
  <path d="M6 20.25h20" stroke="#F5F6F4" stroke-width="2"/>
  <circle cx="16" cy="13.25" r="2.25" fill="#D9A154"/>
</svg>
`;

if (process.platform !== "darwin") throw new Error("Icon generation needs macOS sips and iconutil.");
mkdirSync(resources, { recursive: true });
mkdirSync(publicDir, { recursive: true });
mkdirSync(siteDir, { recursive: true });
writeFileSync(join(publicDir, "favicon.svg"), faviconSvg);
writeFileSync(join(siteDir, "favicon.svg"), faviconSvg);

const pngPath = join(resources, "icon.png");
const temp = mkdtempSync(join(tmpdir(), "cloudless-icons-"));
try {
  const srcSvg = join(temp, "icon.svg");
  writeFileSync(srcSvg, iconSvg);
  const iconset = join(temp, "Cloudless.iconset");
  mkdirSync(iconset);
  execFileSync("sips", ["-s", "format", "png", srcSvg, "--out", pngPath]);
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
