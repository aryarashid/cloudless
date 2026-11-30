import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const resources = join(root, "apps/desktop/resources");
const publicDir = join(root, "apps/web/public");
const siteDir = join(root, "apps/site");

// Full-bleed 1024x1024 anodized obsidian aluminum plate (macOS applies its own Dock squircle mask;
// the inner optical aperture, open sky arc, unbroken horizon plane, and machined brass zenith point
// sit cleanly inside the centered 824x824 safe area).
const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <title>Cloudless</title>
  <defs>
    <clipPath id="apertureClip"><rect x="212" y="212" width="600" height="600" rx="148"/></clipPath>
    <linearGradient id="metal" x1="512" y1="0" x2="512" y2="1024" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#22252A"/>
      <stop offset="0.52" stop-color="#15171A"/>
      <stop offset="1" stop-color="#0D0F12"/>
    </linearGradient>
    <radialGradient id="skyTint" cx="512" cy="400" r="320" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#D9A154" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#D9A154" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="brass" x1="512" y1="308" x2="512" y2="416" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#F0C882"/>
      <stop offset="0.55" stop-color="#D9A154"/>
      <stop offset="1" stop-color="#AD6F21"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#metal)"/>
  <rect width="1024" height="1024" fill="url(#skyTint)"/>
  <g clip-path="url(#apertureClip)">
    <rect x="212" y="212" width="600" height="444" fill="#1C2025" fill-opacity="0.52"/>
    <rect x="212" y="656" width="600" height="156" fill="#08090B" fill-opacity="0.68"/>
    <path d="M342 656a170 170 0 0 1 340 0" stroke="#F5F6F4" stroke-width="32" stroke-linecap="round"/>
    <path d="M212 656h600" stroke="#F5F6F4" stroke-width="32"/>
    <circle cx="512" cy="362" r="50" fill="url(#brass)"/>
  </g>
  <rect x="212" y="212" width="600" height="600" rx="148" stroke="#F5F6F4" stroke-width="32"/>
</svg>
`;

const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <rect width="32" height="32" rx="8" fill="#141618"/>
  <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" stroke="#ffffff" stroke-opacity="0.14"/>
  <rect x="4.5" y="4.5" width="23" height="23" rx="6" stroke="#F5F6F4" stroke-width="2"/>
  <path d="M9.5 21.5a6.5 6.5 0 0 1 13 0" stroke="#F5F6F4" stroke-width="2" stroke-linecap="round"/>
  <path d="M4.5 21.5h23" stroke="#F5F6F4" stroke-width="2"/>
  <circle cx="16" cy="10.25" r="2" fill="#D9A154"/>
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
