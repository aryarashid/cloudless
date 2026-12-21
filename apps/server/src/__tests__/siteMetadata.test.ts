import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

import { describe, expect, it } from "vitest";

import { toolNamesForSurface } from "../runtime/surfaces.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const siteDir = path.join(repoRoot, "apps/site");
const readSite = (file: string) => readFileSync(path.join(siteDir, file), "utf8");

/** The public URL Vercel serves apps/site from. */
const SITE_URL = "https://becloudless.app/";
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

/** Maps a site URL (relative, root-absolute, or absolute on the site host) to a file under apps/site, or null when external. */
function siteFile(url: string, base = SITE_URL): string | null {
  const resolved = new URL(url, base);
  if (resolved.origin !== new URL(SITE_URL).origin) return null;
  expect(resolved.pathname.startsWith(SITE_PATH), `${url} is outside ${SITE_PATH}`).toBe(true);
  let relative = decodeURIComponent(resolved.pathname.slice(SITE_PATH.length));
  if (relative === "" || relative.endsWith("/")) relative += "index.html";
  return relative;
}

/** Type, width and height of a PNG (IHDR chunk) or JPEG (first SOF marker). */
function imageSize(file: string): { type: string; width: number; height: number } {
  const bytes = readFileSync(path.join(siteDir, file));
  if (bytes.subarray(1, 4).toString("latin1") === "PNG") {
    return { type: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  expect(bytes[0] === 0xff && bytes[1] === 0xd8, `${file} is a PNG or JPEG`).toBe(true);
  for (let at = 2; at + 9 < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
    const marker = bytes[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { type: "image/jpeg", width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    }
  }
  throw new Error(`${file}: no JPEG size marker`);
}

describe("public site metadata", () => {
  const html = readSite("index.html");
  const jsonLd = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]!) as Record<string, unknown>;

  it("points the canonical link, og:url, JSON-LD url and sitemap at the same public URL", () => {
    expect(linkHref(html, "canonical")).toBe(SITE_URL);
    expect(meta(html, "og:url")).toBe(SITE_URL);
    expect(jsonLd.url).toBe(SITE_URL);

    const sitemap = readSite("sitemap.xml");
    const sitemapLocs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
    const guideUrls = readdirSync(path.join(siteDir, "guides"))
      .filter((file) => file.endsWith(".html"))
      .map((file) => `${SITE_URL}guides/${file}`);
    const expectedUrls = [SITE_URL, `${SITE_URL}privacy.html`, `${SITE_URL}terms.html`, ...guideUrls];
    expect(sitemapLocs.sort()).toEqual(expectedUrls.sort());
    expect(sitemap).toMatch(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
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
    const { type, width, height } = imageSize(file);
    expect(meta(html, "og:image:type")).toBe(type);
    expect(meta(html, "og:image:width")).toBe(String(width));
    expect(meta(html, "og:image:height")).toBe(String(height));
    expect([width, height]).toEqual([1200, 630]);

    const alt = meta(html, "og:image:alt");
    expect(alt).toMatch(/\S/);
    expect(meta(html, "twitter:image:alt")).toBe(alt);
    for (const legal of ["privacy.html", "terms.html"]) {
      const legalHtml = readSite(legal);
      expect(meta(legalHtml, "og:image:alt"), `${legal} og:image:alt`).toBe(alt);
      expect(meta(legalHtml, "twitter:image:alt"), `${legal} twitter:image:alt`).toBe(alt);
    }
  });

  it("describes the iPhone and iPad app in its own structured data, linked to the App Store", () => {
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
      (match) => JSON.parse(match[1]!) as Record<string, unknown>,
    );
    const ios = blocks.find((entry) => entry["@type"] === "MobileApplication");
    expect(ios).toBeTruthy();
    expect(ios!["@id"]).toBe(`${SITE_URL}#ios-app`);
    expect(ios!.name).toBe("Cloudless Local AI");
    expect(ios!.downloadUrl).toBe("https://apps.apple.com/app/id6840865350?pt=127784283&ct=site-home-schema&mt=8");
    expect(ios!.sameAs).toBe(ios!.downloadUrl);
    expect(ios!.installUrl).toBe(ios!.downloadUrl);
    expect((ios!.offers as Record<string, unknown>).url).toBe(ios!.downloadUrl);
    expect((ios!.offers as Record<string, unknown>).price).toBe(0);
    expect(ios!.isRelatedTo).toEqual({ "@id": `${SITE_URL}#software` });
    expect(meta(html, "apple-itunes-app")).toBe("app-id=6840865350");
    // The desktop/Android entry keeps its own platforms and version; the iOS app is a separate product.
    expect(jsonLd.operatingSystem).not.toContain("iOS");
  });

  it("tags every public App Store URL with its Cloudless campaign", () => {
    const slots: string[] = [];
    for (const file of readdirSync(siteDir, { recursive: true, encoding: "utf8" })) {
      if (!/\.(?:html|js|json|txt|xml)$/.test(file)) continue;
      const urls = readSite(file).matchAll(/https?:\/\/apps\.apple\.com\/[^\s"'<>)]*/gi);
      for (const [raw] of urls) {
        const url = new URL(raw.replaceAll("&amp;", "&"));
        expect(url.origin + url.pathname, file).toBe("https://apps.apple.com/app/id6840865350");
        expect(url.searchParams.get("pt"), file).toBe("127784283");
        expect(url.searchParams.get("mt"), file).toBe("8");
        const slot = url.searchParams.get("ct");
        expect(slot, file).toMatch(/^site-[a-z0-9-]{1,25}$/);
        slots.push(slot!);
      }
    }
    expect([...new Set(slots)].sort()).toEqual([
      "site-guide-phone", "site-home-closing", "site-home-floating", "site-home-hero", "site-home-platforms",
      "site-home-releases", "site-home-releases-ios", "site-home-schema",
      "site-llms-downloads", "site-llms-requirements",
    ]);
  });

  it("documents on-device mobile image generation accurately across index.html, llms.txt, and README.md", () => {
    const llms = readSite("llms.txt");
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    for (const [name, content] of [["index.html", html], ["llms.txt", llms], ["README.md", readme]] as const) {
      expect(content, name).toContain("Image Playground");
      expect(content, name).toContain("Pocket Studio");
      expect(content, name).toContain("SDXS-512");
      expect(content, name).toContain("v1.0.3");
      expect(content, name).not.toContain("TestFlight");
      expect(content, name).not.toContain("in review;");
      expect(content, name).not.toContain("v1.0.1");
      expect(content, name).toContain("signed APK");
      expect(content, name).not.toMatch(/Google Play Internal|in (?:Google )?Play review/i);
      expect(content, name).not.toContain("v2.7.8");
      expect(content, name).not.toContain("live on Google Play");
      expect(content, name).not.toContain("—");
    }
  });

  it("distinguishes the desktop catalog from phone models in the hero", () => {
    const hero = html.match(/<p class="hero-lead[^>]*>([\s\S]*?)<\/p>/)![1]!;
    expect(hero).toContain("on your computer");
    expect(hero).toMatch(/Qwen 3\.5 and Gemma 4 on your phone/);
    expect(hero).not.toContain("on your own computer and phone");
  });

  it("describes the app in valid SoftwareApplication structured data", () => {
    expect(jsonLd["@context"]).toBe("https://schema.org");
    expect(jsonLd["@type"]).toBe("SoftwareApplication");
    expect(jsonLd.name).toBe(meta(html, "og:site_name"));
    expect(jsonLd.operatingSystem).toEqual(expect.arrayContaining(["macOS", "Windows", "Linux", "Android"]));
    expect(jsonLd.downloadUrl).toMatch(/^https:\/\/github\.com\/aryarashid\/cloudless\/releases\b/);
    expect(jsonLd.screenshot).toBe(meta(html, "og:image"));
    expect(jsonLd.releaseNotes).toBe("https://github.com/aryarashid/cloudless/releases/latest");
    expect(jsonLd.softwareHelp).toEqual({
      "@type": "WebPage",
      url: "https://github.com/aryarashid/cloudless#troubleshooting",
    });
    expect(jsonLd.sameAs).toBe("https://github.com/aryarashid/cloudless");
    expect(typeof jsonLd.softwareRequirements).toBe("string");
    expect(jsonLd.softwareRequirements).toContain("macOS 13.3");
    expect(jsonLd.softwareRequirements).toContain("Android 10");

    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const releaseVersion = readme.match(/releases\/download\/v([\d.]+)\/Cloudless-/)?.[1];
    expect(releaseVersion).toBeTruthy();
    expect(jsonLd.softwareVersion).toBe(releaseVersion);
    expect(jsonLd.isAccessibleForFree).toBe(true);
    expect(jsonLd.inLanguage).toBe("en");
    expect(jsonLd["@id"]).toBe(`${SITE_URL}#software`);
    const sitemapLastmod = readSite("sitemap.xml").match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/)?.[1];
    expect(jsonLd.dateModified).toBe(sitemapLastmod);
    expect(jsonLd.mainEntityOfPage).toEqual({
      "@type": "WebPage",
      "@id": `${SITE_URL}#webpage`,
      url: SITE_URL,
      isPartOf: { "@id": `${SITE_URL}#website` },
      dateModified: sitemapLastmod,
    });
    expect(jsonLd.author).toEqual({
      "@type": "Organization",
      name: "Rubix Labs, Inc.",
      url: "https://rubixlabs.org",
    });
    expect(jsonLd.publisher).toEqual({ ...(jsonLd.author as object), logo: `${SITE_URL}icon-512.png` });
    expect(existsSync(path.join(siteDir, "icon-512.png"))).toBe(true);
    expect(jsonLd.applicationSubCategory).toBe("Local AI Assistant");
    expect(jsonLd.memoryRequirements).toBe("4 GB RAM or more");
    expect(typeof jsonLd.storageRequirements).toBe("string");
    expect(jsonLd.storageRequirements).toContain("GiB");
    expect(jsonLd.installUrl).toBe("https://github.com/aryarashid/cloudless/releases/latest");
    expect(typeof jsonLd.permissions).toBe("string");
    expect(jsonLd.permissions).toContain("No account required");
    expect(Array.isArray(jsonLd.featureList)).toBe(true);
    expect((jsonLd.featureList as string[]).length).toBeGreaterThanOrEqual(4);
    expect((jsonLd.offers as Record<string, unknown> | undefined)?.price).toBe(0);
    expect((jsonLd.offers as Record<string, unknown> | undefined)?.availability).toBe("https://schema.org/InStock");
    expect((jsonLd.offers as Record<string, unknown> | undefined)?.url).toBe("https://github.com/aryarashid/cloudless/releases/latest");
    expect(jsonLd).not.toHaveProperty("aggregateRating");
    expect(jsonLd).not.toHaveProperty("review");
    expect(meta(html, "color-scheme")).toBe("light dark");

    const allJsonLd = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
      (match) => JSON.parse(match[1]!) as Record<string, unknown>,
    );
    const websiteLd = allJsonLd.find((entry) => entry["@type"] === "WebSite");
    expect(websiteLd).toBeDefined();
    expect(websiteLd?.["@id"]).toBe(`${SITE_URL}#website`);
    expect(websiteLd?.url).toBe(SITE_URL);
    expect(websiteLd?.inLanguage).toBe("en");
    expect(websiteLd?.mainEntity).toEqual({ "@id": `${SITE_URL}#software` });

    const faqLd = allJsonLd.find((entry) => entry["@type"] === "FAQPage");
    expect(faqLd).toBeDefined();
    expect(faqLd?.["@id"]).toBe(`${SITE_URL}#faq`);
    expect(faqLd?.isPartOf).toEqual({ "@id": `${SITE_URL}#webpage` });
    expect(faqLd?.inLanguage).toBe("en");
    const faqItems = faqLd?.mainEntity as Array<{ "@type": string; name: string; acceptedAnswer: { "@type": string; text: string } }>;
    expect(Array.isArray(faqItems)).toBe(true);
    expect(faqItems.length).toBeGreaterThanOrEqual(4);
    const visibleBody = html
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ");
    for (const item of faqItems) {
      expect(item["@type"]).toBe("Question");
      expect(item.acceptedAnswer["@type"]).toBe("Answer");
      expect(visibleBody).toContain(item.name);
      expect(item.acceptedAnswer.text.length).toBeGreaterThan(40);
    }
    expect(meta(html, "robots")).toContain("index, follow");
  });

  it("publishes valid robots.txt, site.webmanifest, and syntactically valid public scripts", () => {
    const robots = readSite("robots.txt");
    expect(robots).toContain("User-agent: *");
    expect(robots).toContain(`Sitemap: ${SITE_URL}sitemap.xml`);

    expect(linkHref(html, "manifest")).toBe("./site.webmanifest");
    expect(html).toContain('<link rel="icon" href="./favicon.ico" sizes="16x16 32x32 48x48">');
    expect(html).toContain('<link rel="apple-touch-icon" href="./apple-touch-icon.png" sizes="180x180">');
    const faviconIco = readFileSync(path.join(siteDir, "favicon.ico"));
    expect(faviconIco.readUInt16LE(0), "favicon.ico reserved header").toBe(0);
    expect(faviconIco.readUInt16LE(2), "favicon.ico ICO type").toBe(1);
    expect(faviconIco.readUInt16LE(4), "favicon.ico icon count").toBeGreaterThanOrEqual(3);

    const vercelConfig = JSON.parse(readSite("vercel.json")) as {
      headers?: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const rootRule = vercelConfig.headers?.find((entry) => entry.source === "/(.*)");
    expect(rootRule).toBeDefined();
    const headerMap = new Map(rootRule!.headers.map((entry) => [entry.key.toLowerCase(), entry.value]));
    expect(headerMap.get("x-content-type-options")).toBe("nosniff");
    expect(headerMap.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(headerMap.get("x-frame-options")).toBe("DENY");
    expect(headerMap.get("permissions-policy")).toContain("camera=()");
    const manifest = JSON.parse(readSite("site.webmanifest")) as {
      id?: string;
      name: string;
      short_name: string;
      description?: string;
      lang?: string;
      dir?: string;
      categories?: string[];
      icons: Array<{ src: string; type?: string; sizes?: string; purpose?: string }>;
    };
    expect(manifest.id).toBe(SITE_PATH);
    expect(manifest.name).toBe("Cloudless");
    expect(manifest.short_name).toBe("Cloudless");
    expect(manifest.lang).toBe("en");
    expect(manifest.dir).toBe("ltr");
    expect(manifest.categories).toEqual(expect.arrayContaining(["utilities", "productivity"]));
    expect(manifest.description).toBe(meta(html, "description"));
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    for (const icon of manifest.icons) {
      const file = siteFile(icon.src)!;
      expect(existsSync(path.join(siteDir, file)), `manifest icon ${icon.src}`).toBe(true);
      expect(["any", "maskable"]).toContain(icon.purpose);
      if (icon.type === "image/png") expect(icon.sizes, `manifest icon ${icon.src} size`).toBe(`${imageSize(file).width}x${imageSize(file).height}`);
    }
    // Android and install prompts want 192 and 512 PNG icons, plus a maskable one.
    for (const [sizes, purpose] of [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]) {
      expect(manifest.icons.some((icon) => icon.type === "image/png" && icon.sizes === sizes && icon.purpose === purpose), `${sizes} ${purpose} icon`).toBe(true);
    }

    for (const scriptFile of ["app.js", "sky.js", "motion.js"]) {
      expect(() => new Script(readSite(scriptFile), { filename: scriptFile })).not.toThrow();
    }
  });

  it("uses unique nav landmarks, a focusable main skip target, and clean brand link labels", () => {
    expect(html).toMatch(/<a\s+class="skip"\s+href="#main">/);
    expect(html).toMatch(/<main\s+id="main"\s+tabindex="-1">/);

    const navLabels = [...html.matchAll(/<nav\b[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]!);
    expect(navLabels.length).toBeGreaterThanOrEqual(2);
    expect(new Set(navLabels).size).toBe(navLabels.length);

    const brandLinks = [...html.matchAll(/<a\s+class="(?:nav|foot)-brand"[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);
    expect(brandLinks.length).toBe(2);
    for (const link of brandLinks) {
      expect(link).toMatch(/aria-label="Cloudless/);
      expect(link).toContain('aria-hidden="true"');
      expect(link).not.toContain('role="img"');
    }

    const scrollRegions = [...html.matchAll(/<div\b[^>]*\sclass="(?:[^"]*\s)?table-scroll(?:\s[^"]*)?"[^>]*>/g)].map((m) => m[0]);
    expect(scrollRegions.length).toBeGreaterThanOrEqual(3);
    for (const scrollRegion of scrollRegions) {
      expect(scrollRegion).toMatch(/\s+tabindex="0"(?=[\s>])/);
      expect(scrollRegion).toMatch(/\s+role="region"(?=[\s>])/);
      expect(scrollRegion).toMatch(/\s+aria-(?:label|labelledby)="[^"]+"(?=[\s>])/);
    }
  });
  it("keeps README troubleshooting, internal anchors, and Local API port aligned with the codebase", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const portSource = readFileSync(path.join(repoRoot, "apps/desktop/src/serverPort.ts"), "utf8");
    const preferredPort = portSource.match(/preferredServerPort\s*=\s*(\d+)/)?.[1];
    expect(preferredPort).toBeTruthy();

    const outsideFences: string[] = [];
    let fence: { ch: string; len: number } | null = null;
    for (const line of readme.split(/\r?\n/)) {
      const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (!fence) {
        if (open) {
          fence = { ch: open[1]![0]!, len: open[1]!.length };
          continue;
        }
        outsideFences.push(line);
      } else if (new RegExp(`^\\s{0,3}${fence.ch}{${fence.len},}\\s*$`).test(line)) {
        fence = null;
      }
    }
    const prose = outsideFences.join("\n");

    const headingSlugs = new Set<string>();
    const seen = new Map<string, number>();
    for (const [, heading] of prose.matchAll(/^#{1,6}\s+(.+)$/gm)) {
      const base = heading!
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-");
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      headingSlugs.add(count === 0 ? base : `${base}-${count}`);
    }
    expect(headingSlugs.has("troubleshooting")).toBe(true);
    for (const [, anchor] of prose.matchAll(/\]\(#([^)\s]+)\)/g)) {
      expect(headingSlugs.has(anchor!), `README anchor #${anchor}`).toBe(true);
    }

    const localApiUrl = `http://127.0.0.1:${preferredPort}/v1`;
    expect(readme).toContain(localApiUrl);
    expect(readme).toContain("CLOUDLESS_DATA_DIR");
    expect(readme).toContain("llama-server.log");
    expect(html).toContain(localApiUrl);
  });

  it("gates scroll-held skies and endless loops on prefers-reduced-motion", () => {
    const css = readSite("styles.css");
    const motionJs = readSite("motion.js");

    // The skies hold for a stretch of scrolling only when motion is welcome; otherwise the page scrolls straight on.
    const motionStart = css.indexOf("@media (prefers-reduced-motion: no-preference)");
    expect(motionStart).toBeGreaterThan(-1);
    expect(css.slice(0, motionStart)).not.toMatch(/--scrub:\s*\d/);
    expect(css.slice(motionStart)).toMatch(/\.js:not\(\.no-gl\) \.sky-pin \{ --scrub: 90svh; \}/);
    // Loops stop for reduced motion, and pause while their section is off screen.
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.ticker-track, \.drift-row[^{]*\{\s*animation:\s*none !important;/);
    expect(css).toContain(".is-idle *, .is-idle *::before, .is-idle *::after { animation-play-state: paused !important; }");
    // motion.js follows the setting live, and falls back to a still page if it fails.
    expect(motionJs).toMatch(/prefers-reduced-motion: reduce/);
    expect(motionJs).toMatch(/reduce\.addEventListener\("change"/);
    expect(motionJs).toContain("motion-off");
  });
  it("keeps mobile/touch controls at least 44px and preserves WCAG AA contrast on twilight sky and switch", () => {
    const css = readSite("styles.css");
    const blockFor = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `CSS block for ${selector}`).toBeTruthy();
      return match![1]!;
    };
    const px = (block: string, prop: string) => Number(block.match(new RegExp(`\\b${prop}:\\s*(\\d+)px`))?.[1] ?? 0);

    expect(px(blockFor(".nav-brand"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".nav-links a"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".nav-toggle, .theme"), "height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".nav-toggle, .theme"), "width")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".pill"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".pill--sm"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".quiet"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".copy"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".mem button"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".foot-nav a"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(blockFor(".foot-nav a"), "min-width")).toBeGreaterThanOrEqual(44);

    // 200% text scaling & 320px reflow guardrails: buttons wrap cleanly inside the viewport, picker height scales with rem, and unfocused skip link hides relative to its own height.
    const dlBlock = blockFor(".dl");
    expect(dlBlock).toContain("max-width: 100%");
    expect(dlBlock).toContain("white-space: normal");
    expect(blockFor(".skip")).toContain("translateY(calc(-100%");

    // WCAG contrast helper on hex colors.
    const contrast = (hexA: string, hexB: string) => {
      const lum = (h: string) => {
        const n = Number.parseInt(h.slice(1), 16);
        const chan = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
          const s = v / 255;
          return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * chan[0]! + 0.7152 * chan[1]! + 0.0722 * chan[2]!;
      };
      const [l1, l2] = [lum(hexA), lum(hexB)];
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    // The hero copy and the sky note stand on the ground below the horizon, which fades to the page background.
    const twilightBlock = blockFor(':root[data-theme="twilight"]');
    const twilightInk = twilightBlock.match(/--ink:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const twilightInk2 = twilightBlock.match(/--ink-2:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const twilightGroundBg = twilightBlock.match(/--bg:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    expect(contrast(twilightInk, twilightGroundBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(twilightInk2, twilightGroundBg)).toBeGreaterThanOrEqual(4.5);
    expect(blockFor(".sky-note")).not.toContain("color:");

    // Active and inactive mobile dark-theme switch states must both contrast >= 3:1 (WCAG 1.4.11).
    expect(blockFor(".dome-card.is-off .switch")).toContain("background: var(--switch-off)");
    const daylightBlock = blockFor(":root");
    const daylightBg = daylightBlock.match(/--bg:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const daylightSwitchOff = daylightBlock.match(/--switch-off:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const twilightBg = twilightBlock.match(/--bg:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const twilightSwitchOff = twilightBlock.match(/--switch-off:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const twilightLink = twilightBlock.match(/--link:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    expect(contrast(daylightSwitchOff, daylightBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(twilightSwitchOff, twilightBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(twilightBg, twilightLink)).toBeGreaterThanOrEqual(3);

    // Hero sun switch needs a dual-ring focus indicator so its outline keeps >= 3:1 contrast over the twilight horizon and sun disc.
    const sunFocus = blockFor(".sun:focus-visible::before");
    expect(sunFocus).toContain("outline: 2px solid var(--focus)");
    expect(sunFocus).toContain("outline-offset: 2px");
    expect(sunFocus).toContain("box-shadow: 0 0 0 2px var(--bg)");
    const daylightFocus = daylightBlock.match(/--focus:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    const twilightFocus = twilightBlock.match(/--focus:\s*(#[0-9A-Fa-f]{6})/)![1]!;
    expect(contrast(daylightFocus, daylightBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(twilightFocus, twilightBg)).toBeGreaterThanOrEqual(3);
  });

  it("supports safe-area insets, forced-colors mode, focus-leaving menu close, and live reduced-motion updates", () => {
    const css = readSite("styles.css");
    const appJs = readSite("app.js");
    const skyJs = readSite("sky.js");

    expect(meta(html, "viewport")).toContain("viewport-fit=cover");
    for (const inset of ["safe-area-inset-top", "safe-area-inset-right", "safe-area-inset-bottom", "safe-area-inset-left"]) {
      expect(css).toContain(`env(${inset}, 0px)`);
    }

    const forcedColorsStart = css.indexOf("@media (forced-colors: active)");
    expect(forcedColorsStart).toBeGreaterThan(-1);
    const forcedColorsBlock = css.slice(forcedColorsStart);
    expect(forcedColorsBlock).toContain(".sky-canvas");
    expect(forcedColorsBlock).toContain(".sky-still-sun");
    expect(forcedColorsBlock).toContain(".desk-sky, .night-sky");
    expect(forcedColorsBlock).toContain(".nav, .pill,");
    expect(forcedColorsBlock).toContain(".switch");
    expect(forcedColorsBlock).toContain(".mem button.on, .tiers tbody tr.on, .dl--match");
    expect(forcedColorsBlock).toContain(".bar i, .bar:nth-child(n) i");
    expect(forcedColorsBlock).toContain(":focus-visible,");
    const navCss = css.match(/(?:^|\n)\.nav\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(navCss).toContain("flex-wrap: wrap");
    const hostCss = css.match(/(?:^|\n)\.ledger-host\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(hostCss).toContain("overflow-wrap: anywhere");
    const releasesCss = css.match(/(?:^|\n)\.releases-body\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(releasesCss).toContain("container: band / inline-size");
    expect(css).toContain("@container band (max-width: 46rem)");
    expect(css).toContain("@container ground (max-width: 30rem)");
    const memCss = css.match(/(?:^|\n)\.mem\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(memCss).toContain("flex-wrap: wrap");
    const cmdCss = css.match(/(?:^|\n)\.cmd\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(cmdCss).toContain("flex-wrap: wrap");
    const catalogCss = css.match(/(?:^|\n)\.table--catalog\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(catalogCss).toContain("min-width: 36rem");

    expect(html).toContain('<noscript><p class="noscript-note">');
    expect(html).toContain('All releases<span class="sr-only"> (on GitHub)</span>');
    expect(html).toContain('License<span class="sr-only"> (on GitHub)</span>');
    expect(html).toContain('Model licenses<span class="sr-only"> (on GitHub)</span>');
    expect(html).toContain('for iPhone and iPad on GitHub</span>');

    expect(appJs).toContain("syncControls(value === \"twilight\")");
    expect(skyJs).toMatch(/reduce\.addEventListener\?\.\("change"/);
    expect(skyJs).toContain('const night = (state.heading || root.dataset.theme) === "twilight";');
  });

  it("keeps the README documenting durable runs, queued follow-ups, keyboard focus, and 320px reflow", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const database = readFileSync(path.join(repoRoot, "apps/server/src/storage/database.ts"), "utf8");
    const composer = readFileSync(path.join(repoRoot, "apps/web/src/components/chat/Composer.tsx"), "utf8");

    expect(database).toContain("holdAllQueuedMessages");
    expect(composer).toContain('"Held:"');
    expect(readme).toMatch(/guide the turn in place/i);
    expect(readme).toMatch(/queue a follow-up saved on disk/i);
    expect(readme).toMatch(/Undo snapshots persisted across restarts/i);
    expect(readme).toMatch(/keyboard controls that preserve focus/i);
    expect(readme).toMatch(/reflows cleanly down to 320px width/i);
  });

  it("follows the system theme in app.js; a manual pick lasts for the tab's visit until the system changes", () => {
    const appJs = readSite("app.js");
    const windowListeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
    const mediaListeners = new Map<string, Array<(event: { matches: boolean }) => void>>();
    const mediaState: Record<string, boolean> = {
      "(prefers-color-scheme: dark)": false,
      "(prefers-reduced-motion: reduce)": true,
    };
    const storage = new Map<string, string>();
    const localWrites: string[] = [];
    const classSet = new Set<string>(["js"]);
    const rootEl = {
      dataset: { theme: "daylight" } as Record<string, string>,
      classList: {
        add: (...names: string[]) => names.forEach((n) => classSet.add(n)),
        remove: (...names: string[]) => names.forEach((n) => classSet.delete(n)),
        contains: (name: string) => classSet.has(name),
      },
      scrollHeight: 1000,
    };
    const metaEl = { content: "#FFFFFF" };
    const sourceEl = { dataset: { dark: "all" }, media: "not all" };
    const buttonListeners: Array<() => void> = [];
    const buttonAttrs: Record<string, string> = {};
    const toggleBtn = {
      hidden: true,
      title: "",
      classList: { contains: (name: string) => name === "theme" },
      setAttribute: (k: string, v: string) => {
        buttonAttrs[k] = v;
      },
      addEventListener: (type: string, fn: () => void) => {
        if (type === "click") buttonListeners.push(fn);
      },
    };
    const skyShows: string[] = [];
    const sandboxWindow: Record<string, unknown> = {
      scrollY: 0,
      innerHeight: 800,
      CSS: { supports: () => true },
      cloudlessSky: {
        show: (val: string) => skyShows.push(val),
        go: () => false,
        heading: () => null,
      },
      matchMedia: (query: string) => ({
        get matches() {
          return mediaState[query] ?? false;
        },
        addEventListener: (type: string, fn: (event: { matches: boolean }) => void) => {
          if (type !== "change") return;
          const list = mediaListeners.get(query) ?? [];
          list.push(fn);
          mediaListeners.set(query, list);
        },
      }),
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
    };
    const sandboxDoc = {
      documentElement: rootEl,
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (selector === "[data-theme-toggle]") return [toggleBtn];
        if (selector === 'meta[name="theme-color"]') return [metaEl];
        if (selector === "source[data-dark]") return [sourceEl];
        return [];
      },
      addEventListener: () => {},
    };
    const sandbox = {
      window: sandboxWindow,
      document: sandboxDoc,
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, val: string) => storage.set(key, val),
        removeItem: (key: string) => storage.delete(key),
      },
      localStorage: {
        getItem: () => null,
        setItem: (key: string) => localWrites.push(key),
        removeItem: () => {},
      },
      navigator: {},
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
    };

    new Script(appJs, { filename: "app.js" }).runInNewContext(sandbox);
    expect(rootEl.dataset.theme).toBe("daylight");
    expect(buttonAttrs["aria-pressed"]).toBe("false");

    // Live OS switch to dark updates theme, meta, picture sources, controls, and sky when unpinned.
    mediaState["(prefers-color-scheme: dark)"] = true;
    for (const fn of mediaListeners.get("(prefers-color-scheme: dark)") ?? []) fn({ matches: true });
    expect(rootEl.dataset.theme).toBe("twilight");
    expect(metaEl.content).toBe("#111113");
    expect(buttonAttrs["aria-pressed"]).toBe("true");
    expect(skyShows).toEqual(["twilight"]);

    // A manual toggle holds for this tab's visit (sessionStorage), never in localStorage.
    buttonListeners[0]!();
    expect(rootEl.dataset.theme).toBe("daylight");
    expect(storage.get("cloudless-site-theme")).toBe("daylight");
    expect(localWrites).toEqual([]);

    // The system changing its theme ends the pick and the page follows the system again.
    mediaState["(prefers-color-scheme: dark)"] = false;
    for (const fn of mediaListeners.get("(prefers-color-scheme: dark)") ?? []) fn({ matches: false });
    mediaState["(prefers-color-scheme: dark)"] = true;
    for (const fn of mediaListeners.get("(prefers-color-scheme: dark)") ?? []) fn({ matches: true });
    expect(rootEl.dataset.theme).toBe("twilight");
    expect(storage.has("cloudless-site-theme")).toBe(false);
    expect(skyShows).toEqual(["twilight", "daylight", "twilight"]);
    expect(windowListeners.has("storage")).toBe(false);
  });

  it("clears the old permanent localStorage theme pin before first paint and reads the pick from sessionStorage", () => {
    const firstPaint = html.match(/<script>\s*\/\/ Runs before first paint[\s\S]*?<\/script>/)![0];
    expect(firstPaint).toContain('localStorage.removeItem("cloudless-site-theme")');
    expect(firstPaint).toContain('sessionStorage.getItem("cloudless-site-theme")');
    expect(firstPaint).not.toContain('localStorage.getItem("cloudless-site-theme")');
  });

  it("keeps the README documenting cancel-safe download holds, Workbench keyboard navigation, and forced-colors support", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const modelManager = readFileSync(path.join(repoRoot, "apps/server/src/models/manager.ts"), "utf8");
    const chatStore = readFileSync(path.join(repoRoot, "apps/web/src/lib/chatStore.ts"), "utf8");
    const progress = readFileSync(path.join(repoRoot, "apps/web/src/components/ui/progress.tsx"), "utf8");
    const workbench = readFileSync(path.join(repoRoot, "apps/web/src/components/workbench/WorkbenchDrawer.tsx"), "utf8");
    const chatView = readFileSync(path.join(repoRoot, "apps/web/src/components/chat/ChatView.tsx"), "utf8");

    expect(modelManager).toContain("holdForTurn");
    expect(modelManager).toContain("getTurnHeldModelIds");
    expect(chatStore).toContain("live?.stopping === true");
    expect(progress).toContain('data-slot="progress-bar"');
    expect(workbench).toContain("treeKeyAction");
    expect(chatView).toContain("justify-center-safe");

    expect(readme).toMatch(/cancelling a chat or picture model download stops cleanup right away without deleting other models/i);
    expect(readme).toMatch(/chat waiting its turn holds onto its model during automatic download cleanup/i);
    expect(readme).toMatch(/\*\*Workbench\*\* folder tree/i);
    expect(readme).toMatch(/forced-colors/i);
  });

  it("documents post-v2.6.1 steer-first guidance, follow-up queue, durable undo, and idle learning", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const memoryUi = readFileSync(path.join(repoRoot, "apps/web/src/components/settings/MemorySection.tsx"), "utf8");
    expect(memoryUi).toContain("Learn from finished tasks when idle");
    expect(readme).toContain("Learn from finished tasks when idle");
    expect(readme).toContain("Guide this reply");
    expect(readme).toContain("Alt+Enter");
    expect(readme).toContain("65,536 tokens");
    expect(html).toContain("Learn from finished tasks when idle");
    expect(html).toContain("Alt+Enter");
    expect(html).toContain("Undo survives restarts");
  });

  it("documents post-v2.6.1 MLX Stop recovery, vision download cancellation, and shared picture-engine progress", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const backendRouter = readFileSync(path.join(repoRoot, "apps/server/src/runtime/backendRouter.ts"), "utf8");
    expect(backendRouter).toContain("CLOUDLESS_DISABLE_AUTO_MLX");
    expect(readme).toContain("CLOUDLESS_DISABLE_AUTO_MLX=1");
    expect(readme).toContain("Engine preference");
    expect(readme).toMatch(/stopping during an Apple MLX model switch also clears the loading indicator/i);
    expect(readme).toMatch(/cancelling a turn while a vision projector downloads stops promptly/i);
    expect(readme).toMatch(/every picture request waiting on the first-time `stable-diffusion\.cpp` engine install receives live progress/i);
    expect(html).toMatch(/pressing Stop during an MLX model switch clears the loading state/i);
    expect(html).toMatch(/every waiting picture request receives live install progress/i);
  });

  it("wires accessible live-region feedback for the memory picker, offline demo, and copy buttons", () => {
    const js = readSite("app.js");
    const motionJs = readSite("motion.js");

    // The memory picker is a radio group that drives the tiers table and announces only the visitor's own picks.
    expect(html).toMatch(/<div\b[^>]*\srole="radiogroup"[^>]*\saria-controls="tiers-table"/);
    expect(html).toMatch(/<p\b[^>]*\sid="pick-status"[^>]*\saria-live="polite"/);
    expect(html).toMatch(/<table\b[^>]*\sclass="tiers"[^>]*\sid="tiers-table"/);
    expect(motionJs).toContain("#pick-status");
    expect(motionJs).toContain('"aria-checked"');
    expect(motionJs).toMatch(/ArrowRight|ArrowDown/);

    // The offline demo is a real switch, and its reply is announced.
    expect(html).toMatch(/<button class="wifi" type="button" role="switch" aria-checked="true"/);
    expect(html).toMatch(/<p\b[^>]*\sdata-dome-reply[^>]*\saria-live="polite"/);

    // Copy buttons and the download row for this computer.
    expect(html).toMatch(/<p\b[^>]*\sid="copy-status"[^>]*\saria-live="polite"/);
    expect(js).toContain('setAttribute("aria-current", "true")');
    expect(js).toContain("let statusTimer = 0;");
  });
  it("keeps iOS minimum version and no-sync / backup behavior aligned across docs and mobile code", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const iosYml = readFileSync(path.join(repoRoot, "apps/ios/project.yml"), "utf8");
    const iosTarget = iosYml.match(/deploymentTarget:\s*\r?\n\s*iOS:\s*"?([\d.]+)"?/)?.[1]?.replace(/\.0$/, "");
    expect(iosTarget).toBeTruthy();
    expect(readme).toContain(`iOS ${iosTarget} or later`);
    expect(html).toContain(`iOS ${iosTarget} or later`);

    const androidManifest = readFileSync(path.join(repoRoot, "apps/android/app/src/main/AndroidManifest.xml"), "utf8");
    const iosChatStore = readFileSync(path.join(repoRoot, "apps/ios/Cloudless/Storage/ChatStore.swift"), "utf8");
    expect(androidManifest).toContain('android:allowBackup="false"');
    expect(iosChatStore).toContain("values.isExcludedFromBackup = true");
    expect(readme).toMatch(/does not sync[\s\S]*?across devices/i);
    expect(readme).toContain('android:allowBackup="false"');
    expect(readme).toContain("iCloud Backup");
    expect(readme).toContain("cloudless.db");
    expect(html).toMatch(/do not sync across devices/i);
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

  it("wires direct verified release installer and SHA256SUMS.txt links in HTML and llms.txt", () => {
    const js = readSite("app.js");
    const llms = readSite("llms.txt");
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");
    const releaseVersion = readme.match(/releases\/download\/v([\d.]+)\/Cloudless-/)?.[1];
    expect(releaseVersion).toBeTruthy();
    const base = `https://github.com/aryarashid/cloudless/releases/download/v${releaseVersion}/`;

    expect(html).toContain(`<a data-checksums href="${base}SHA256SUMS.txt">SHA256SUMS.txt</a>`);
    expect(js).toContain("checksums: { pattern: /^SHA256SUMS\\.txt$/i");
    expect(js).toContain('document.querySelectorAll("a[data-checksums]")');

    for (const file of [
      `Cloudless-${releaseVersion}-mac-arm64.dmg`,
      `Cloudless-${releaseVersion}-mac-x64.dmg`,
      `Cloudless-${releaseVersion}-win-x64.exe`,
      `Cloudless-${releaseVersion}-linux-x86_64.AppImage`,
      `Cloudless-${releaseVersion}-android-arm64.apk`,
      "SHA256SUMS.txt",
    ]) {
      expect(html).toContain(`${base}${file}`);
      expect(llms).toContain(`${base}${file}`);
    }
    expect(llms).not.toContain("—");
    expect(llms).toContain(SITE_URL);

    // The Homebrew cask for Macs, with a Copy button on the page.
    expect(html).toMatch(/<div class="cmd"><pre><code>brew install --cask <span class="nowrap">rubix-labs-hq\/tap\/cloudless<\/span><\/code><\/pre><button class="copy"/);
    expect(llms).toContain("`brew install --cask rubix-labs-hq/tap/cloudless`");
  });

  it("highlights the detected platform row and upgrades direct download links when a newer release ships", async () => {
    const appJs = readSite("app.js");
    const makeEl = (attrs: Record<string, string> = {}) => {
      const classes = new Set<string>();
      const dataset: Record<string, string> = { ...attrs };
      const attrMap: Record<string, string> = {};
      return {
        href: "",
        textContent: "",
        dataset,
        classList: {
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
          toggle: (name: string, force?: boolean) => (force ? classes.add(name) : classes.delete(name)),
          contains: (name: string) => classes.has(name),
        },
        setAttribute: (k: string, v: string) => {
          attrMap[k] = v;
        },
        removeAttribute: (k: string) => {
          delete attrMap[k];
        },
        getAttribute: (k: string) => attrMap[k] ?? null,
        querySelector: (_sel: string) => null as unknown,
        closest: (_sel: string) => null as unknown,
      };
    };

    const heroIcon = makeEl();
    const heroLabel = makeEl();
    const heroBtn = makeEl();
    heroBtn.querySelector = (sel: string) => (sel === ".label" ? heroLabel : sel === "use" ? heroIcon : null);

    const winRow = makeEl();
    const winLabel = makeEl();
    const winIcon = makeEl();
    const winLink = makeEl({ platform: "win" });
    winLink.querySelector = (sel: string) => (sel === ".dl-label" ? winLabel : sel === "use" ? winIcon : null);
    winLink.closest = () => winRow;

    const macRow = makeEl();
    const macLabel = makeEl();
    const macIcon = makeEl();
    const macLink = makeEl({ platform: "mac-arm64" });
    macLink.href = "https://github.com/aryarashid/cloudless/releases/download/v2.7.4/Cloudless-2.7.4-mac-arm64.dmg";
    macLink.querySelector = (sel: string) => (sel === ".dl-label" ? macLabel : sel === "use" ? macIcon : null);
    macLink.closest = () => macRow;

    const noteEl = makeEl();
    const tagEl = makeEl();
    tagEl.textContent = "v2.7.4";
    const checksumLink = makeEl();
    const rootEl = {
      dataset: { theme: "daylight", target: "win" } as Record<string, string>,
      classList: { add: () => {}, remove: () => {}, contains: () => false },
      scrollHeight: 1000,
    };

    const targets = {
      win: { label: "Download for Windows", asset: "win", detail: "Windows 10 or 11 (64-bit)" },
      desktop: { label: "Download v2.7.4", jump: true },
    };

    const sandbox = {
      window: {
        scrollY: 0,
        innerHeight: 800,
        CSS: { supports: () => true },
        cloudlessDownload: {
          releaseTag: "v2.7.4",
          targets,
          formatNote: (t: { detail: string }, tag: string, size: string) =>
            `${tag} for ${t.detail}${size ? `, ${size}` : ""}. Free and MIT-licensed.`,
          decorate: () => {},
        },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        addEventListener: () => {},
      },
      document: {
        documentElement: rootEl,
        querySelector: (sel: string) => (sel === "#download-note" ? noteEl : null),
        querySelectorAll: (sel: string) => {
          if (sel === "[data-download]") return [heroBtn];
          if (sel === ".platform-link[data-platform]") return [winLink, macLink];
          if (sel === "[data-release-tag]") return [tagEl];
          if (sel === "a[data-checksums]") return [checksumLink];
          return [];
        },
        addEventListener: () => {},
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          tag_name: "v2.8.0",
          html_url: "https://github.com/aryarashid/cloudless/releases/tag/v2.8.0",
          assets: [
            {
              name: "Cloudless-2.8.0-win-x64.exe",
              size: 130_000_000,
              browser_download_url: "https://github.com/aryarashid/cloudless/releases/download/v2.8.0/Cloudless-2.8.0-win-x64.exe",
            },
            {
              name: "SHA256SUMS.txt",
              size: 800,
              browser_download_url: "https://github.com/aryarashid/cloudless/releases/download/v2.8.0/SHA256SUMS.txt",
            },
          ],
        }),
      }),
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: {},
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
    };

    new Script(appJs, { filename: "app.js" }).runInNewContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(winLink.classList.contains("dl--match")).toBe(true);
    expect(winRow.classList.contains("is-match")).toBe(true);
    expect(winRow.getAttribute("aria-current")).toBe("true");
    expect(heroBtn.href).toBe("https://github.com/aryarashid/cloudless/releases/download/v2.8.0/Cloudless-2.8.0-win-x64.exe");
    expect(heroLabel.textContent).toBe("Download for Windows");
    expect(noteEl.textContent).toBe("v2.8.0 for Windows 10 or 11 (64-bit), 130 MB. Free and MIT-licensed.");
    expect(tagEl.textContent).toBe("v2.8.0");
    expect(winLabel.textContent).toBe("Download .exe (130 MB)");
    expect(checksumLink.href).toBe("https://github.com/aryarashid/cloudless/releases/download/v2.8.0/SHA256SUMS.txt");
    // Unmatched platform on a newer release must point to that release page so installers stay consistent with SHA256SUMS.txt.
    expect(macLink.href).toBe("https://github.com/aryarashid/cloudless/releases/tag/v2.8.0");
    expect(macLabel.textContent).toBe("View release on GitHub");
    expect(macIcon.getAttribute("href")).toBe("#i-arrow");
  });

  it("opens on first light, keeps the WebGL sky as a sundown mid-page, and ends on the last light", () => {
    const css = readSite("styles.css");
    const motionJs = readSite("motion.js");
    // The page runs from the first-light hero, through the story, the WebGL sky and the night, to the last light.
    const order = ["hero", "story", "interlude", "night", "band", "faq", "finale"].map((name) => html.indexOf(`<section class="${name}"`));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    // motion.js paints the first and last skies; sky.js only draws the two held skies further down.
    const hero = html.slice(order[0], order[1]);
    expect(hero).toContain('<canvas class="hero-sky" data-paint="hero" aria-hidden="true"></canvas>');
    expect(hero).not.toContain("data-sky");
    expect(motionJs).toContain(`paint('[data-paint="hero"]'`);
    expect(motionJs).toContain(`paint('[data-paint="finale"]'`);
    // In Twilight the first sky rests in the blue hour.
    expect(motionJs).toMatch(/REST = \{ daylight: 0\.2, twilight: 0\.86 \}/);
    // The opening plays in six staged pieces, only when motion is welcome, and ends by itself in CSS.
    for (let i = 1; i <= 6; i++) expect(hero).toMatch(new RegExp(`class="[^"]*\\bi-${i}\\b`));
    expect(html).toContain('if (!location.hash && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) root.classList.add("intro");');
    const motionStart = css.indexOf("@media (prefers-reduced-motion: no-preference)");
    expect(css.indexOf(".intro .i-6 { animation: stageUp")).toBeGreaterThan(motionStart);
    // Without motion.js the dawn still gives way to the morning one, so the dark headline stays readable.
    expect(css).toContain(".motion-off .hero-sky { background: var(--hero-still); }");
    // The last light is the Download target, and its button is picked for the visitor's system.
    expect(html.slice(order[6])).toMatch(/<section class="finale" id="download"/);
    expect(html.slice(order[6])).toContain('data-download="finale"');
  });

  it("lets keyboards reach the story's calculator and stops every loop when less motion is asked for", () => {
    const html = readSite("index.html");
    const motionJs = readSite("motion.js");
    // The tip calculator is the one scene a visitor can use. Once the story runs it joins the tab order while on screen.
    expect(html).toMatch(/data-scene="2" data-usable>/);
    expect(html).toContain('<div class="tipcalc" data-tip role="group" aria-label="Tip calculator">');
    expect(motionJs).toContain('mac.removeAttribute("aria-hidden")');
    expect(motionJs).toContain("s.inert = !on;");
    expect(motionJs).toContain("c.tabIndex = open ? 0 : -1;");
    // Turning on reduced motion mid-visit stops the download ring, the scan, the typing and the model picker.
    expect(motionJs.match(/calm\.push\(/g)?.length).toBe(4);
    expect(motionJs).toContain("calm.forEach(function (f) { f(); });");
    expect(motionJs).toContain("if (es[0].isIntersecting && !still) on(); else off();");
    // A card that keeps its model after a quick second pick settles to Ready.
    expect(motionJs).toContain('if (h.textContent === name) { h.classList.remove("swap"); st.textContent = "Ready"; return; }');
  });

  it("offers the Intel Mac build in the hero only when the browser hides the Mac's chip", () => {
    const html = readSite("index.html");
    const head = html.match(/<script>\s*\/\/ Runs before first paint\.[\s\S]*?<\/script>/)?.[0].replace(/^<script>|<\/script>$/g, "");
    expect(head).toBeTruthy();
    const hero = html.slice(html.indexOf('<div class="hero-inner">'), html.indexOf("window.cloudlessDownload.decorate();"));
    // The link must come before the inline decorate() call, or the first decorate() cannot find it.
    expect(hero).toMatch(/<p class="hero-alt i-5" data-download-alt hidden>On an Intel Mac\? <a data-asset="mac-x64" href="https:\/\/github\.com\/aryarashid\/cloudless\/releases\/download\/v[\d.]+\/Cloudless-[\d.]+-mac-x64\.dmg">/);

    const run = (navigator: Record<string, unknown>) => {
      const buttons = [...html.matchAll(/<a\b[^>]*\bdata-download="([^"]+)"[^>]*>/g)].map(([tag, slot]) => ({
        href: "",
        getAttribute: (name: string) => name === "data-download" ? slot : tag.match(/data-ios-href="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&"),
        querySelector: () => null,
      }));
      const altLink = { href: "" };
      const altSize = { textContent: "" };
      const alt = { hidden: true, querySelector: (sel: string) => (sel === "a" ? altLink : sel === "[data-download-alt-size]" ? altSize : null) };
      const root = { dataset: {} as Record<string, string>, classList: { add: () => {} } };
      const window: Record<string, unknown> = { matchMedia: () => ({ matches: false }) };
      const sandbox = {
        window,
        location: { hash: "" },
        navigator,
        localStorage: { removeItem: () => {} },
        sessionStorage: { getItem: () => null },
        document: {
          documentElement: root,
          querySelectorAll: (sel: string) => sel === "[data-download]" ? buttons : [],
          querySelector: (sel: string) => (sel === "[data-download-alt]" ? alt : null),
          getElementById: () => null,
        },
      };
      new Script(head!, { filename: "index.html head" }).runInNewContext(sandbox);
      (window.cloudlessDownload as { decorate: () => void }).decorate();
      return { target: root.dataset.target, alt, altLink, altSize, buttons };
    };

    const safariMac = run({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 0 });
    expect(safariMac.target).toBe("mac-any");
    expect(safariMac.alt.hidden).toBe(false);
    expect(safariMac.altLink.href).toMatch(/\/Cloudless-[\d.]+-mac-x64\.dmg$/);
    expect(safariMac.altSize.textContent).toMatch(/^\d+ MB$/);

    // Chromium reports the chip after load (app.js), so the hero waits for it instead of flashing a second link.
    const chromeMac = run({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0", platform: "MacIntel", maxTouchPoints: 0, userAgentData: { platform: "macOS", mobile: false, getHighEntropyValues: async () => ({}) } });
    expect(chromeMac.target).toBe("mac");
    expect(chromeMac.alt.hidden).toBe(true);

    const windows = run({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32", maxTouchPoints: 0 });
    expect(windows.target).toBe("win");
    expect(windows.alt.hidden).toBe(true);

    const iPad = run({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 5 });
    expect(iPad.target).toBe("ios");
    expect(iPad.alt.hidden).toBe(true);
    expect(iPad.buttons.map(button => new URL(button.href).searchParams.get("ct"))).toEqual([
      "site-home-hero", "site-home-releases", "site-home-closing", "site-home-floating",
    ]);
  });

  it("tells Windows and Linux visitors the step that finishes the install, right under the hero button", () => {
    const html = readSite("index.html");
    const head = html.match(/<script>\s*\/\/ Runs before first paint\.[\s\S]*?<\/script>/)?.[0].replace(/^<script>|<\/script>$/g, "");
    expect(head).toBeTruthy();
    const note = { textContent: "" };
    const window: Record<string, unknown> = { matchMedia: () => ({ matches: false }) };
    const noteFor = (userAgent: string, platform: string) => {
      const root = { dataset: {} as Record<string, string>, classList: { add: () => {} } };
      new Script(head!, { filename: "index.html head" }).runInNewContext({
        window,
        location: { hash: "#download" },
        navigator: { userAgent, platform, maxTouchPoints: 0 },
        localStorage: { removeItem: () => {} },
        sessionStorage: { getItem: () => null },
        document: { documentElement: root, querySelectorAll: () => [], querySelector: () => null, getElementById: (id: string) => (id === "download-note" ? note : null) },
      });
      (window.cloudlessDownload as { decorate: () => void }).decorate();
      return { target: root.dataset.target, note: note.textContent };
    };

    const windows = noteFor("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32");
    expect(windows.target).toBe("win");
    expect(windows.note).toMatch(/^v[\d.]+ for Windows 10 or 11 \(64-bit\), \d+ MB\. Unsigned installer\. Check the SHA-256 checksum before opening it\.$/);
    const linux = noteFor("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0", "Linux x86_64");
    expect(linux.target).toBe("linux");
    expect(linux.note).toMatch(/^v[\d.]+ for Linux \(x86_64 AppImage\), \d+ MB\. Make the AppImage executable, then open it\.$/);
    // The hero repeats the steps the FAQ and Under the hood give, so the two must not drift apart.
    expect(html).toContain("Check its SHA-256 checksum against the GitHub release before opening it.");
    expect(html).toContain("make the AppImage executable, then open it.");
  });

  it.each([
    { shipped: "v2.7.4", upgrade: true },
    { shipped: "v2.10.0", upgrade: false },
  ])("only upgrades the Intel Mac link when the API is newer than $shipped", async ({ shipped, upgrade }) => {
    const appJs = readSite("app.js");
    const sizeEl = { textContent: "129 MB" };
    const altLink = { href: "old", dataset: { asset: "mac-x64" }, querySelector: (sel: string) => (sel === "[data-download-alt-size]" ? sizeEl : null) };
    const root = { dataset: { theme: "daylight", target: "mac-any" } as Record<string, string>, classList: { add: () => {}, remove: () => {}, contains: () => false } };
    const sandbox = {
      window: {
        cloudlessDownload: {
          releaseTag: shipped,
          targets: { "mac-any": { label: "Download for Apple Silicon", asset: "mac-arm64", alt: "mac-x64", detail: "Apple Silicon" } },
          formatNote: () => "",
          decorate: () => {},
        },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        addEventListener: () => {},
      },
      document: {
        documentElement: root,
        querySelector: (sel: string) => (sel === "[data-download-alt] a[data-asset]" ? altLink : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          tag_name: "v2.8.0",
          html_url: "https://github.com/aryarashid/cloudless/releases/tag/v2.8.0",
          assets: [{ name: "Cloudless-2.8.0-mac-x64.dmg", size: 131_400_000, browser_download_url: "https://github.com/aryarashid/cloudless/releases/download/v2.8.0/Cloudless-2.8.0-mac-x64.dmg" }],
        }),
      }),
      navigator: {},
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
    };
    new Script(appJs, { filename: "app.js" }).runInNewContext(sandbox);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(altLink.href).toBe(upgrade ? "https://github.com/aryarashid/cloudless/releases/download/v2.8.0/Cloudless-2.8.0-mac-x64.dmg" : "old");
    expect(sizeEl.textContent).toBe(upgrade ? "131 MB" : "129 MB");
  });

  it("keeps the closing direct downloads on the latest release, like the table", () => {
    const html = readSite("index.html");
    const appJs = readSite("app.js");
    const finale = html.slice(html.indexOf('<section class="finale"'));
    const play = "https://play.google.com/store/apps/details?id=ai.cloudless.android";
    expect(finale).toContain(`<a class="platform" href="${play}">`);
    expect(html).toContain(`android: { label: "Get it on Google Play", store: "${play}"`);
    expect(html).toContain('data-platform="android" href="https://github.com/aryarashid/cloudless/releases/download/');
    expect(appJs).toContain("if (!target.jump && !target.store)");
    for (const asset of ["mac-arm64", "mac-x64", "win", "linux"]) {
      expect(finale).toContain(`<a class="platform" data-asset="${asset}" href="https://github.com/aryarashid/cloudless/releases/download/`);
    }
    expect(appJs).toContain('document.querySelectorAll("a.platform[data-asset]")');
  });

  it("keeps the top bar readable over the night sections and the floating Download out of the way", () => {
    const css = readSite("styles.css");
    const motionJs = readSite("motion.js");
    // Over the always-dark night and footer, the glass bar turns dark so its links keep their contrast.
    expect(css).toContain(".on-dark .nav {");
    expect(motionJs).toContain('"on-dark"');
    // The floating Download appears only after the first screen and hides on narrow screens and without motion.js.
    expect(css).toMatch(/@media \(max-width: 760px\) \{ \.float-dl \{ display: none; \} \}/);
    expect(css).toContain("html:not(.motion-on) .float-dl { display: none; }");
    expect(html).toMatch(/<a class="float-dl[^"]*"[^>]*data-float/);
  });
  it("keeps footer ledger host text spaced", () => {
    const appJs = readSite("app.js");

    // Execute setupLedger in a minimal DOM sandbox and verify host + reason text keeps whitespace separation.
    interface FakeNode {
      className: string;
      textContent: string;
      hidden?: boolean;
      children: Array<FakeNode | string>;
      append: (...items: Array<FakeNode | string>) => void;
      replaceChildren: (...items: Array<FakeNode | string>) => void;
      querySelector: (sel: string) => FakeNode | null;
      fullText: () => string;
    }
    const makeNode = (): FakeNode => {
      const node: FakeNode = {
        className: "",
        textContent: "",
        children: [],
        append(...items) {
          this.children.push(...items);
        },
        replaceChildren(...items) {
          this.children = [...items];
        },
        querySelector: () => null,
        fullText() {
          if (this.children.length === 0) return this.textContent;
          return this.children.map((c) => (typeof c === "string" ? c : c.fullText())).join("");
        },
      };
      return node;
    };

    const countEl = makeNode();
    const textEl = makeNode();
    const hostsEl = makeNode();
    const ownEl = makeNode();
    const ledgerBox = makeNode();
    ledgerBox.hidden = true;
    ledgerBox.querySelector = (sel: string) => {
      if (sel === "[data-ledger-count]") return countEl;
      if (sel === "[data-ledger-text]") return textEl;
      if (sel === "[data-ledger-hosts]") return hostsEl;
      if (sel === "[data-ledger-own]") return ownEl;
      return null;
    };

    const ledgerSrc = appJs.slice(appJs.indexOf("(function setupLedger()"));
    new Script(ledgerSrc, { filename: "app.js#setupLedger" }).runInNewContext({
      document: {
        querySelector: (sel: string) => (sel === "[data-ledger]" ? ledgerBox : null),
        createElement: () => makeNode(),
      },
      location: { href: "https://becloudless.app/", host: "becloudless.app" },
      URL,
      performance: {
        getEntriesByType: (type: string) =>
          type === "navigation"
            ? [{ entryType: "navigation", name: "https://becloudless.app/", startTime: 0 }]
            : [
                { entryType: "resource", name: "https://becloudless.app/styles.css", startTime: 1 },
                { entryType: "resource", name: "https://api.github.com/repos/aryarashid/cloudless/releases/latest", startTime: 2 },
              ],
      },
    });

    expect(ledgerBox.hidden).toBe(false);
    expect(countEl.textContent).toBe("1");
    expect(hostsEl.children.length).toBe(1);
    expect((hostsEl.children[0] as FakeNode).fullText()).toBe("api.github.com to check for a newer release");
  });

  it("keeps the footer dark in both themes, forced-colors Wi-Fi switch contrast, and 320px compare table readability", () => {
    const css = readSite("styles.css");

    const blockIn = (source: string, selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = source.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `CSS block for ${selector}`).toBeTruthy();
      return match![1]!;
    };

    // The page ends at night in both themes, so the footer and the models section never take the theme's paper.
    expect(blockIn(css, ".foot")).toContain("background: var(--night);");
    expect(blockIn(css, ".foot")).toContain("color-scheme: dark;");
    expect(css).toMatch(/\.night \{[^}]*background: var\(--night\);/);

    // In forced-colors mode, the Wi-Fi switch must use W3C system color pairs
    // (HighlightText on Highlight when checked; ButtonText on ButtonFace when unchecked).
    const forcedStart = css.indexOf("@media (forced-colors: active)");
    expect(forcedStart).toBeGreaterThan(-1);
    const forced = css.slice(forcedStart);
    const onTrack = blockIn(forced, ".switch");
    expect(onTrack).toContain("forced-color-adjust: none;");
    expect(onTrack).toContain("border: 1px solid Highlight;");
    expect(onTrack).toContain("background: Highlight;");
    expect(blockIn(forced, ".switch::after")).toContain("background: HighlightText;");
    const offTrack = blockIn(forced, '.wifi[aria-checked="false"] .switch');
    expect(offTrack).toContain("border-color: ButtonText;");
    expect(offTrack).toContain("background: ButtonFace;");
    expect(blockIn(forced, '.wifi[aria-checked="false"] .switch::after')).toContain("background: ButtonText;");

    // .compare sits inside .table-scroll and must keep min-width >= 20.5rem without any narrower override.
    const compareBlocks = [...css.matchAll(/(?:^|\n)\s*\.compare\s*\{([^}]*)\}/g)].map((m) => m[1]!);
    expect(compareBlocks.length).toBeGreaterThanOrEqual(1);
    expect(compareBlocks[0]).toMatch(/min-width:\s*20\.5rem;/);
    for (const block of compareBlocks.slice(1)) {
      expect(block).not.toMatch(/\bmin-width\s*:/);
    }
  });
  it("keeps the hero chat cards whole and the tiers table readable on phones", () => {
    const css = readSite("styles.css");

    // The hero window grows to fit its chat, and no chat part may shrink, so a phone never squeezes the cards.
    expect(css).toMatch(/(?:^|\n)\.mac--hero \.mac-body \{[^}]*height: auto;/);
    expect(css).toMatch(/(?:^|\n)\.thread > \* \{ flex-shrink: 0; \}/);

    // On a phone the tiers table stacks, and every model cell carries the column it belongs to.
    expect(css).toMatch(/@media \(max-width: 560px\) \{\n[^@]*\.tiers \{ min-width: 0; \}/);
    const rows = [...html.matchAll(/<tr data-tier="\d"[^>]*>(.*?)<\/tr>/g)].map((m) => m[1]!);
    expect(rows.length).toBe(4);
    for (const row of rows) {
      expect([...row.matchAll(/<td data-label="(\w+)">/g)].map((m) => m[1])).toEqual(["Fast", "Balanced", "Smart"]);
    }
  });
  it("includes Vercel Web Analytics on public pages and only links to site files that exist", () => {
    const analyticsTag = '<script defer src="/_vercel/insights/script.js"></script>';
    expect(html).toContain(analyticsTag);
    expect(readSite("privacy.html")).toContain(analyticsTag);
    expect(readSite("terms.html")).toContain(analyticsTag);
    for (const url of referencedUrls(html)) {
      if (url === "/_vercel/insights/script.js") continue;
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

  it("uses root-absolute links, because Vercel serves it at any path depth", () => {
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
    expect(linkHref(html, "manifest")).toBe(`${SITE_PATH}site.webmanifest`);
    expect(html).toContain(`<link rel="icon" href="${SITE_PATH}favicon.ico" sizes="16x16 32x32 48x48">`);
    expect(html).toContain(`<link rel="apple-touch-icon" href="${SITE_PATH}apple-touch-icon.png" sizes="180x180">`);
    expect(meta(html, "viewport")).toContain("viewport-fit=cover");
    expect(html).toContain("min-height: 100svh");
    expect(html).toContain("env(safe-area-inset-top, 0px)");
    expect(html).toContain("@media (forced-colors: active)");
    expect(html).toContain(".mark circle { fill: CanvasText; }");
    expect(html).toContain("1.0625rem/1.5");
    expect(html).toContain("overflow-wrap: break-word");
    expect(html).toContain("max-width: 100%");
    expect(html).toContain("--focus: #184687");
    expect(html).toContain("outline: 2px solid var(--focus)");
  });
});
