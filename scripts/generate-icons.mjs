import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const resources = join(root, "apps/desktop/resources");
const publicDir = join(root, "apps/web/public");
const siteDir = join(root, "apps/site");

// Shared aperture artwork centered cleanly inside the 824x824 safe area:
// precision optical aperture frame, wide edge-to-edge open sky vault arc,
// unbroken lower-third horizon plane, and off-center machined brass sun point.
const apertureArtwork = `
    <g clip-path="url(#apertureClip)">
      <rect x="212" y="212" width="600" height="456" fill="#1C2025" fill-opacity="0.52"/>
      <rect x="212" y="668" width="600" height="144" fill="#08090B" fill-opacity="0.68"/>
      <path d="M212 586Q512 406 812 586" stroke="#F5F6F4" stroke-width="32" fill="none"/>
      <path d="M212 668h600" stroke="#F5F6F4" stroke-width="32"/>
      <circle cx="644" cy="364" r="52" fill="url(#brass)"/>
    </g>
    <rect x="212" y="212" width="600" height="600" rx="148" stroke="#F5F6F4" stroke-width="32"/>`;

// Full-bleed 1024x1024 PNG for Windows & Linux installers.
const fullBleedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <title>Cloudless</title>
  <defs>
    <clipPath id="apertureClip"><rect x="212" y="212" width="600" height="600" rx="148"/></clipPath>
    <linearGradient id="metal" x1="512" y1="0" x2="512" y2="1024" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#22252A"/>
      <stop offset="0.52" stop-color="#15171A"/>
      <stop offset="1" stop-color="#0D0F12"/>
    </linearGradient>
    <radialGradient id="skyTint" cx="644" cy="364" r="340" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#D9A154" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#D9A154" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="brass" x1="644" y1="310" x2="644" y2="418" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#F0C882"/>
      <stop offset="0.55" stop-color="#D9A154"/>
      <stop offset="1" stop-color="#AD6F21"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#metal)"/>
  <rect width="1024" height="1024" fill="url(#skyTint)"/>${apertureArtwork}
</svg>
`;

// Apple HIG 824x824 padded squircle with transparent margins for macOS 13-15+ icon.icns.
const macIcnsSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <title>Cloudless</title>
  <defs>
    <path id="squircle" d="M512 100C704 100 794 100 859 165S924 320 924 512s0 282-65 347-155 65-347 65-282 0-347-65S100 704 100 512s0-282 65-347S320 100 512 100Z"/>
    <clipPath id="tile"><use href="#squircle"/></clipPath>
    <clipPath id="apertureClip"><rect x="248" y="248" width="528" height="528" rx="126"/></clipPath>
    <filter id="drop" x="40" y="56" width="944" height="944" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="20" stdDeviation="22" flood-color="#000000" flood-opacity="0.30"/>
    </filter>
    <linearGradient id="metal" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#22252A"/>
      <stop offset="0.52" stop-color="#15171A"/>
      <stop offset="1" stop-color="#0D0F12"/>
    </linearGradient>
    <radialGradient id="skyTint" cx="628" cy="382" r="290" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#D9A154" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#D9A154" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="brass" x1="628" y1="336" x2="628" y2="430" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#F0C882"/>
      <stop offset="0.55" stop-color="#D9A154"/>
      <stop offset="1" stop-color="#AD6F21"/>
    </linearGradient>
  </defs>
  <use href="#squircle" fill="#0E1012" filter="url(#drop)"/>
  <g clip-path="url(#tile)">
    <rect width="1024" height="1024" fill="url(#metal)"/>
    <rect width="1024" height="1024" fill="url(#skyTint)"/>
    <g clip-path="url(#apertureClip)">
      <rect x="248" y="248" width="528" height="402" fill="#1C2025" fill-opacity="0.52"/>
      <rect x="248" y="650" width="528" height="126" fill="#08090B" fill-opacity="0.68"/>
      <path d="M248 578Q512 418 776 578" stroke="#F5F6F4" stroke-width="28" fill="none"/>
      <path d="M248 650h528" stroke="#F5F6F4" stroke-width="28"/>
      <circle cx="628" cy="382" r="46" fill="url(#brass)"/>
    </g>
    <rect x="248" y="248" width="528" height="528" rx="126" stroke="#F5F6F4" stroke-width="28"/>
    <use href="#squircle" stroke="#FFFFFF" stroke-opacity="0.15" stroke-width="8"/>
  </g>
</svg>
`;

const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" rx="8" fill="#141618"/>
  <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" stroke="#ffffff" stroke-opacity="0.14"/>
  <rect x="4.5" y="4.5" width="23" height="23" rx="6" stroke="#F5F6F4" stroke-width="2"/>
  <path d="M4.5 18.75Q16 12.25 27.5 18.75" stroke="#F5F6F4" stroke-width="2"/>
  <path d="M4.5 21.75h23" stroke="#F5F6F4" stroke-width="2"/>
  <circle cx="20.25" cy="10.25" r="2" fill="#D9A154"/>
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
  const fullSvgPath = join(temp, "icon-full.svg");
  const macSvgPath = join(temp, "icon-mac.svg");
  const macPngPath = join(temp, "icon-mac.png");
  writeFileSync(fullSvgPath, fullBleedSvg);
  writeFileSync(macSvgPath, macIcnsSvg);
  const iconset = join(temp, "Cloudless.iconset");
  mkdirSync(iconset);
  execFileSync("sips", ["-s", "format", "png", fullSvgPath, "--out", pngPath]);
  execFileSync("sips", ["-s", "format", "png", macSvgPath, "--out", macPngPath]);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const resolved = String(size * scale);
      const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
      execFileSync("sips", ["-z", resolved, resolved, macPngPath, "--out", join(iconset, name)]);
    }
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", join(resources, "icon.icns")]);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log("Generated Cloudless PNG, ICNS, and SVG icons.");
