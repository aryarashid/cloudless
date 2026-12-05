import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { toolNamesForSurface } from "../runtime/surfaces.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const siteDir = path.join(repoRoot, "apps/site");
const readSite = (file: string) => readFileSync(path.join(siteDir, file), "utf8");

/** The public URL GitHub Pages serves apps/site from. */
const SITE_URL = "https://aryarashid.github.io/cloudless/";
const SITE_PATH = new URL(SITE_URL).pathname;

/** Reads the content of a <meta> tag by its name or property, and fails when it is missing or repeated. */
function meta(html: string, key: string): string {
  const pattern = new RegExp(`<meta\\s+(?:name|property)="${key.replace(/[.:]/g, "\\$&")}"\\s+content="([^"]*)"`, "g");
  const found = [...html.matchAll(pattern)].map((match) => match[1]!);
  expect(found, `<meta ${key}>`).toHaveLength(1);
  return found[0]!;
}

function linkHref(html: string, rel: string): string | undefined {
  return html.match(new RegExp(`<link\\s+rel="${rel}"\\s+href="([^"]*)"`))?.[1];
}

function title(html: string): string {
  return html.match(/<title>([^<]*)<\/title>/)![1]!;
}

/** Every href, src and srcset URL in the page, minus in-page anchors and data URIs. */
function referencedUrls(html: string): string[] {
  const urls: string[] = [];
  for (const match of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) urls.push(match[1]!);
  for (const match of html.matchAll(/\ssrcset="([^"]+)"/g)) {
    // Candidates are separated by a comma and whitespace; a data: URI has a bare comma inside it.
    for (const candidate of match[1]!.split(/,\s+/)) urls.push(candidate.trim().split(/\s+/)[0]!);
  }
  return urls.filter((url) => !url.startsWith("#") && !url.startsWith("data:"));
}

/** Maps a site URL (relative, root-absolute, or absolute on the Pages host) to a file under apps/site, or null when external. */
function siteFile(url: string, base = SITE_URL): string | null {
  const resolved = new URL(url, base);
  if (resolved.origin !== new URL(SITE_URL).origin) return null;
  expect(resolved.pathname.startsWith(SITE_PATH), `${url} is outside ${SITE_PATH}`).toBe(true);
  let relative = decodeURIComponent(resolved.pathname.slice(SITE_PATH.length));
  if (relative === "" || relative.endsWith("/")) relative += "index.html";
  return relative;
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(file: string): { width: number; height: number } {
  const bytes = readFileSync(path.join(siteDir, file));
  expect(bytes.subarray(1, 4).toString("latin1"), `${file} is a PNG`).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("public site metadata", () => {
  const html = readSite("index.html");
  const jsonLd = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!) as Record<string, unknown>;

  it("points the canonical link, og:url, JSON-LD url and sitemap at the same public URL", () => {
    expect(linkHref(html, "canonical")).toBe(SITE_URL);
    expect(meta(html, "og:url")).toBe(SITE_URL);
    expect(jsonLd.url).toBe(SITE_URL);

    const sitemapLocs = [...readSite("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
    expect(sitemapLocs).toEqual([SITE_URL]);
  });

  it("uses one title and one description for search results and every share preview", () => {
    const pageTitle = title(html);
    expect(pageTitle).toMatch(/^Cloudless\b/);
    expect(meta(html, "og:title")).toBe(pageTitle);
    expect(meta(html, "twitter:title")).toBe(pageTitle);

    const description = meta(html, "description");
    // Search engines cut descriptions at roughly 160 characters.
    expect(description.length).toBeGreaterThan(50);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(meta(html, "og:description")).toBe(description);
    expect(meta(html, "twitter:description")).toBe(description);
    expect(jsonLd.description).toBe(description);
  });

  it("shares one large preview image that is published with the site and matches its stated size", () => {
    const image = meta(html, "og:image");
    expect(image.startsWith(SITE_URL), "share crawlers need an absolute https URL").toBe(true);
    expect(meta(html, "twitter:image")).toBe(image);
    expect(jsonLd.image).toBe(image);
    expect(meta(html, "twitter:card")).toBe("summary_large_image");

    const file = siteFile(image)!;
    expect(existsSync(path.join(siteDir, file)), `${file} exists`).toBe(true);
    expect(meta(html, "og:image:type")).toBe("image/png");
    const { width, height } = pngSize(file);
    expect(meta(html, "og:image:width")).toBe(String(width));
    expect(meta(html, "og:image:height")).toBe(String(height));

    const alt = meta(html, "og:image:alt");
    expect(alt).toMatch(/\S/);
    expect(meta(html, "twitter:image:alt")).toBe(alt);
  });

  it("describes the app in valid SoftwareApplication structured data", () => {
    expect(jsonLd["@context"]).toBe("https://schema.org");
    expect(jsonLd["@type"]).toBe("SoftwareApplication");
    expect(jsonLd.name).toBe(meta(html, "og:site_name"));
    expect(jsonLd.operatingSystem).toEqual(expect.arrayContaining(["macOS", "Windows", "Linux", "Android"]));
    expect(jsonLd.downloadUrl).toMatch(/^https:\/\/github\.com\/aryarashid\/cloudless\/releases\b/);
    expect(jsonLd.screenshot).toBe(meta(html, "og:image"));
    expect(jsonLd.releaseNotes).toBe("https://github.com/aryarashid/cloudless/releases/latest");
    expect(jsonLd.sameAs).toBe("https://github.com/aryarashid/cloudless");
    expect(typeof jsonLd.softwareRequirements).toBe("string");
    expect(jsonLd.softwareRequirements).toContain("macOS 13.3");
    expect(jsonLd.softwareRequirements).toContain("Android 10");

    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const releaseVersion = readme.match(/releases\/download\/v([\d.]+)\/Cloudless-/)?.[1];
    expect(releaseVersion).toBeTruthy();
    expect(jsonLd.softwareVersion).toBe(releaseVersion);
  });

  it("matches the plain chat tool count to surfaces.ts", () => {
    const plainChatTools = toolNamesForSurface(
      {
        imageAvailable: true,
        webAccessEnabled: true,
        workspacePath: null,
        memoryAvailable: true,
        pastChatsAvailable: true,
        clarifyAvailable: true,
        workflowsAvailable: true,
        connectionNames: ["demo"],
        planAvailable: true,
        subagentsAvailable: true,
      },
      { surface: "chat", groups: [] },
    );
    const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
    expect(html).toContain(`Up to ${words[plainChatTools.size]} tools,`);
  });

  it("only links to site files that exist", () => {
    for (const url of referencedUrls(html)) {
      const file = siteFile(url);
      if (file) expect(existsSync(path.join(siteDir, file)), `${url} -> apps/site/${file}`).toBe(true);
    }
  });
});

describe("public site 404 page", () => {
  const html = readSite("404.html");

  it("is kept out of search results and the sitemap", () => {
    expect(meta(html, "robots")).toBe("noindex");
    expect(linkHref(html, "canonical")).toBeUndefined();
    expect(readSite("sitemap.xml")).not.toContain("404");
    expect(title(html)).toContain("Cloudless");
  });

  it("uses root-absolute links, because GitHub Pages serves it at any path depth", () => {
    const local = referencedUrls(html).filter((url) => !/^https?:/.test(url));
    expect(local.length).toBeGreaterThan(0);
    for (const url of local) {
      expect(url.startsWith(SITE_PATH), `${url} must start with ${SITE_PATH}`).toBe(true);
      // Resolve from a deep missing path to prove the link still lands on a real file.
      const file = siteFile(url.split("#")[0]!, `${SITE_URL}some/deep/missing/page`)!;
      expect(existsSync(path.join(siteDir, file)), `${url} -> apps/site/${file}`).toBe(true);
    }
  });

  it("links home and to the downloads section", () => {
    expect(html).toContain(`href="${SITE_PATH}"`);
    expect(html).toContain(`href="${SITE_PATH}#releases"`);
    expect(readSite("index.html")).toMatch(/id="releases"/);
  });
});
