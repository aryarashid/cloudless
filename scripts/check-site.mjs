// Checks the public website and README for broken local links, share metadata, OS minimums and a data folder name that have drifted.
// Runs offline with no dependencies: node scripts/check-site.mjs
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = path.join(root, "apps/site");
const siteUrl = "https://becloudless.app/";
const problems = [];
const read = (file) => readFileSync(path.join(root, file), "utf8");

/** Value of the first <meta>/<link> whose attribute matches, or undefined. */
function tag(html, attr, value, field) {
  const match = html.match(new RegExp(`<(?:meta|link)[^>]*${attr}="${value}"[^>]*>`));
  return match?.[0].match(new RegExp(`${field}="([^"]*)"`))?.[1];
}

/** Every href and src (srcset entries included) in an HTML page that points at a file on this site. */
function localRefs(html) {
  const refs = [];
  for (const [, name, value] of html.matchAll(/\s(href|src|srcset)="([^"]+)"/g)) {
    if (value.startsWith("data:")) continue; // Inline images hold commas, so they must not be split as a srcset.
    const parts = name === "srcset" ? value.split(",").map((entry) => entry.trim().split(/\s+/)[0]) : [value];
    for (const ref of parts) {
      if (!ref || /^(https?:|mailto:|data:|#)/.test(ref)) continue;
      refs.push(ref.split("#")[0].split("?")[0]);
    }
  }
  return refs;
}

function sitePath(ref, pageDir) {
  if (ref.startsWith("/")) return path.join(site, ref.slice(1));
  return path.join(pageDir, ref);
}

const VERCEL_ANALYTICS_SCRIPT = "/_vercel/insights/script.js";

const guides = ["local-projects", "private-documents", "offline-phone", "private-pdf-chat", "offline-ai", "local-coding", "switch-to-local"];
const guidePages = guides.map(slug => `apps/site/guides/${slug}.html`);
const index = read("apps/site/index.html");
const pageIds = html => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
const homeIds = pageIds(index);
for (const page of ["apps/site/index.html", "apps/site/404.html", "apps/site/privacy.html", "apps/site/terms.html", ...guidePages]) {
  const html = read(page);
  const ids = pageIds(html);
  for (const ref of localRefs(html)) {
    if (ref === "" || ref === "/" || ref === VERCEL_ANALYTICS_SCRIPT) continue;
    const file = sitePath(ref, path.dirname(path.join(root, page)));
    if (!file || !existsSync(file) || (ref.endsWith("/") && !existsSync(path.join(file, "index.html")))) {
      problems.push(`${page}: links to ${ref}, which is not in apps/site`);
    }
  }
  for (const [, anchor] of html.matchAll(/\shref="#([^"]+)"/g)) {
    if (!ids.has(anchor)) problems.push(`${page}: links to #${anchor}, which no element has as its id`);
  }
  for (const [, anchor] of html.matchAll(/\shref="\/#([^"]+)"/g)) {
    if (!homeIds.has(anchor)) problems.push(`${page}: links to /#${anchor}, which is missing from the homepage`);
  }
  for (const icon of ["icon", "apple-touch-icon", "manifest"]) {
    if (!tag(html, "rel", icon, "href")) problems.push(`${page}: has no <link rel="${icon}">`);
  }
  if (tag(html, "rel", "apple-touch-icon", "sizes") !== "180x180") {
    problems.push(`${page}: <link rel="apple-touch-icon"> must declare sizes="180x180"`);
  }
  const viewport = tag(html, "name", "viewport", "content") ?? "";
  if (!viewport.includes("viewport-fit=cover")) {
    problems.push(`${page}: viewport meta must include viewport-fit=cover for safe-area insets`);
  }
}

// robots.txt and site.webmanifest must exist, stay valid, and point at real site files.
const robotsPath = path.join(site, "robots.txt");
if (!existsSync(robotsPath)) {
  problems.push("apps/site/robots.txt is missing");
} else {
  const robots = read("apps/site/robots.txt");
  if (!robots.includes(`Sitemap: ${siteUrl}sitemap.xml`)) {
    problems.push(`robots.txt: missing Sitemap: ${siteUrl}sitemap.xml`);
  }
}
const manifestPath = path.join(site, "site.webmanifest");
let manifest = null;
if (!existsSync(manifestPath)) {
  problems.push("apps/site/site.webmanifest is missing");
} else {
  try {
    manifest = JSON.parse(read("apps/site/site.webmanifest"));
    if (!manifest.name || !Array.isArray(manifest.icons) || !manifest.icons.length) {
      problems.push("site.webmanifest: missing name or icons");
    } else {
      if (manifest.id !== "/") problems.push('site.webmanifest: id must be "/"');
      if (manifest.lang !== "en" || manifest.dir !== "ltr") problems.push('site.webmanifest: must set lang "en" and dir "ltr"');
      if (!Array.isArray(manifest.categories) || !manifest.categories.length) problems.push("site.webmanifest: missing categories");
      for (const [sizes, purpose] of [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]) {
        if (!manifest.icons.some((icon) => icon.type === "image/png" && icon.sizes === sizes && icon.purpose === purpose)) {
          problems.push(`site.webmanifest: needs a ${sizes} PNG icon with purpose "${purpose}" for installs and Android`);
        }
      }
      for (const icon of manifest.icons) {
        const iconFile = sitePath(icon.src, site);
        if (!iconFile || !existsSync(iconFile)) problems.push(`site.webmanifest: icon ${icon.src} is missing`);
        if (!icon.purpose) problems.push(`site.webmanifest: icon ${icon.src} is missing purpose`);
        if (icon.type === "image/png" && iconFile && existsSync(iconFile)) {
          const size = imageSize(readFileSync(iconFile));
          if (!size || icon.sizes !== `${size.width}x${size.height}`) problems.push(`site.webmanifest: icon ${icon.src} sizes does not match the file`);
        }
      }
    }
  } catch (error) {
    problems.push(`site.webmanifest: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
}

// Every public site script must parse cleanly as valid JavaScript.
for (const scriptFile of ["apps/site/app.js", "apps/site/sky.js", "apps/site/motion.js"]) {
  try {
    new Script(read(scriptFile), { filename: scriptFile });
  } catch (error) {
    problems.push(`${scriptFile}: syntax error (${error instanceof Error ? error.message : String(error)})`);
  }
}

// The home page's canonical address, share card and sitemap must agree.
const canonical = tag(index, "rel", "canonical", "href");
if (canonical !== siteUrl) problems.push(`index.html: canonical is ${canonical}, expected ${siteUrl}`);
if (tag(index, "property", "og:url", "content") !== canonical) problems.push("index.html: og:url differs from the canonical link");
if (!read("apps/site/sitemap.xml").includes(`<loc>${canonical}</loc>`)) problems.push("sitemap.xml: does not list the canonical address");
if (!/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/.test(read("apps/site/sitemap.xml"))) problems.push("sitemap.xml: missing <lastmod> date");
for (const [attr, name] of [["property", "og:title"], ["property", "og:description"], ["property", "og:image"], ["property", "og:image:alt"], ["name", "twitter:card"], ["name", "twitter:image"], ["name", "description"], ["name", "color-scheme"]]) {
  if (!tag(index, attr, name, "content")) problems.push(`index.html: missing ${name}`);
}
const pageDescription = tag(index, "name", "description", "content");
if (manifest && manifest.description !== pageDescription) {
  problems.push("site.webmanifest: description differs from index.html meta description");
}

/** Pixel size of a PNG or baseline/progressive JPEG, or null for anything else. */
function imageSize(bytes) {
  if (bytes.subarray(1, 4).toString("latin1") === "PNG") return { type: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 9 < bytes.length; ) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { type: "image/jpeg", width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return null;
}

// The share card must be a real 1200x630 PNG or JPEG on this site, and every image tag must point at the same file.
const cardUrl = tag(index, "property", "og:image", "content") ?? "";
if (tag(index, "name", "twitter:image", "content") !== cardUrl) problems.push("index.html: twitter:image differs from og:image");
if (!cardUrl.startsWith(siteUrl)) {
  problems.push(`index.html: og:image ${cardUrl} is not on ${siteUrl}`);
} else {
  const cardFile = path.join(site, cardUrl.slice(siteUrl.length));
  if (!existsSync(cardFile)) {
    problems.push(`index.html: og:image file ${path.relative(root, cardFile)} is missing`);
  } else {
    const size = imageSize(readFileSync(cardFile));
    const declared = [tag(index, "property", "og:image:width", "content"), tag(index, "property", "og:image:height", "content")];
    if (!size) problems.push("social card is not a PNG or JPEG");
    else {
      if (String(size.width) !== declared[0] || String(size.height) !== declared[1]) {
        problems.push(`social card is ${size.width}x${size.height}, but og:image:width/height say ${declared.join("x")}`);
      }
      if (size.width !== 1200 || size.height !== 630) problems.push(`social card is ${size.width}x${size.height}, expected 1200x630`);
      if (tag(index, "property", "og:image:type", "content") !== size.type) problems.push(`index.html: og:image:type must be ${size.type}`);
    }
  }
}

// The privacy and terms pages share the home page's card under their own canonical address, title and description.
const cardAlt = tag(index, "property", "og:image:alt", "content") ?? "";
const sitemapXml = read("apps/site/sitemap.xml");
for (const page of ["privacy", "terms"]) {
  const html = read(`apps/site/${page}.html`);
  const url = `${siteUrl}${page}.html`;
  if (tag(html, "rel", "canonical", "href") !== url) problems.push(`${page}.html: canonical must be ${url}`);
  if (tag(html, "property", "og:url", "content") !== url) problems.push(`${page}.html: og:url must be ${url}`);
  if (!sitemapXml.includes(`<loc>${url}</loc>`)) problems.push(`sitemap.xml: does not list ${url}`);
  if (tag(html, "property", "og:image", "content") !== cardUrl || tag(html, "name", "twitter:image", "content") !== cardUrl) {
    problems.push(`${page}.html: og:image and twitter:image must be the home page's card`);
  }
  if (tag(html, "property", "og:image:alt", "content") !== cardAlt || tag(html, "name", "twitter:image:alt", "content") !== cardAlt) {
    problems.push(`${page}.html: og:image:alt and twitter:image:alt must match index.html`);
  }
  const description = tag(html, "name", "description", "content");
  if (!description || tag(html, "property", "og:description", "content") !== description) problems.push(`${page}.html: og:description must match the meta description`);
  if (!tag(html, "property", "og:title", "content") || tag(html, "name", "twitter:card", "content") !== "summary_large_image") {
    problems.push(`${page}.html: missing og:title or twitter:card summary_large_image`);
  }
}

for (const slug of guides) {
  const name = `guides/${slug}.html`;
  const publicUrl = `${siteUrl}${name}`;
  const guide = read(`apps/site/${name}`);
  if (!index.includes(`href="/${name}"`) || !sitemapXml.includes(`<loc>${publicUrl}</loc>`)) {
    problems.push(`${name}: missing a homepage or sitemap link`);
  }
  if (tag(guide, "rel", "canonical", "href") !== publicUrl || tag(guide, "property", "og:url", "content") !== publicUrl) {
    problems.push(`${name}: incorrect canonical or social URL`);
  }
}

/** Strips fenced code blocks (``` or ~~~) so headings and links inside examples are ignored. */
function stripFencedCodeBlocks(markdown) {
  const out = [];
  let fence = null;
  for (const line of markdown.split(/\r?\n/)) {
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (!fence) {
      if (open) {
        fence = { ch: open[1][0], len: open[1].length };
        continue;
      }
      out.push(line);
    } else if (new RegExp(`^\\s{0,3}${fence.ch}{${fence.len},}\\s*$`).test(line)) {
      fence = null;
    }
  }
  return out.join("\n");
}

/** GitHub-compatible heading slugs, including -1/-2 suffixes for duplicate headings. */
function markdownHeadingSlugs(markdown) {
  const slugs = new Set();
  const seen = new Map();
  for (const [, heading] of markdown.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = heading
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s+/g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    slugs.add(count === 0 ? base : `${base}-${count}`);
  }
  return slugs;
}

// README: local files and internal heading anchors exist, and every direct download link names the same release.
const readme = read("README.md");
const readmeOutsideFences = stripFencedCodeBlocks(readme);
const readmeHeadingSlugs = markdownHeadingSlugs(readmeOutsideFences);
for (const [, target] of readmeOutsideFences.matchAll(/\]\(([^)\s]+)\)/g)) {
  if (/^(https?:|mailto:)/.test(target)) continue;
  if (target.startsWith("#")) {
    if (!readmeHeadingSlugs.has(target.slice(1))) {
      problems.push(`README.md: links to ${target}, which does not match any heading`);
    }
    continue;
  }
  if (!existsSync(path.join(root, target.split("#")[0]))) problems.push(`README.md: links to ${target}, which does not exist`);
}
if (!readmeHeadingSlugs.has("troubleshooting")) {
  problems.push("README.md: missing ## Troubleshooting section");
}
const releaseTags = new Set([...readme.matchAll(/releases\/download\/(v[\d.]+)\/Cloudless-([\d.]+)-/g)].map(([, tagName, version]) => {
  if (tagName !== `v${version}`) problems.push(`README.md: ${tagName} download link names a ${version} file`);
  return tagName;
}));
if (releaseTags.size > 1) problems.push(`README.md: download links mix releases ${[...releaseTags].join(", ")}`);

// JSON-LD SoftwareApplication and WebSite metadata must stay valid and match README's release version and share card.
const jsonLdMatches = [...index.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
if (!jsonLdMatches.length) {
  problems.push("index.html: missing JSON-LD structured data");
} else {
  const parsedJsonLd = [];
  for (let i = 0; i < jsonLdMatches.length; i++) {
    try {
      parsedJsonLd.push(JSON.parse(jsonLdMatches[i][1]));
    } catch (error) {
      problems.push(`index.html: invalid JSON-LD block #${i + 1} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const jsonLd = parsedJsonLd[0] ?? null;
  if (jsonLd) {
    if (jsonLd.screenshot !== cardUrl) problems.push("index.html: JSON-LD screenshot differs from og:image");
    const readmeTag = [...releaseTags][0];
    if (readmeTag && `v${jsonLd.softwareVersion}` !== readmeTag) {
      problems.push(`index.html: JSON-LD softwareVersion is ${jsonLd.softwareVersion}, expected ${readmeTag.slice(1)}`);
    }
    if (typeof jsonLd.softwareRequirements !== "string" || !jsonLd.softwareRequirements.trim()) {
      problems.push("index.html: JSON-LD missing softwareRequirements");
    }
    if (jsonLd.softwareHelp?.["@type"] !== "WebPage" || jsonLd.softwareHelp?.url !== "https://github.com/aryarashid/cloudless#troubleshooting") {
      problems.push('index.html: JSON-LD softwareHelp must be a WebPage pointing to https://github.com/aryarashid/cloudless#troubleshooting');
    }
    if ("aggregateRating" in jsonLd || "review" in jsonLd) {
      problems.push("index.html: JSON-LD must not include unverified aggregateRating or review fields");
    }
    if (jsonLd.isAccessibleForFree !== true || Number(jsonLd.offers?.price) !== 0) {
      problems.push("index.html: JSON-LD must honestly declare Cloudless as free (isAccessibleForFree: true, offers.price: 0)");
    }
    if (jsonLd.offers?.availability !== "https://schema.org/InStock") {
      problems.push("index.html: JSON-LD offers.availability must be https://schema.org/InStock");
    }
    if (jsonLd.offers?.url !== "https://github.com/aryarashid/cloudless/releases/latest") {
      problems.push("index.html: JSON-LD offers.url must point to GitHub latest release");
    }
    if (jsonLd.inLanguage !== "en") {
      problems.push('index.html: JSON-LD inLanguage must be "en"');
    }
    if (jsonLd.author?.["@type"] !== "Organization" || !jsonLd.author?.name || !jsonLd.author?.url) {
      problems.push("index.html: JSON-LD author must be an Organization with name and url");
    }
    if (jsonLd["@id"] !== `${siteUrl}#software`) {
      problems.push(`index.html: JSON-LD @id must be ${siteUrl}#software`);
    }
    if (jsonLd.publisher?.["@type"] !== "Organization" || jsonLd.publisher?.name !== jsonLd.author?.name) {
      problems.push("index.html: JSON-LD publisher must match author");
    }
    if (typeof jsonLd.applicationSubCategory !== "string" || !jsonLd.applicationSubCategory.trim()) {
      problems.push("index.html: JSON-LD missing applicationSubCategory");
    }
    if (typeof jsonLd.memoryRequirements !== "string" || !jsonLd.memoryRequirements.includes("4 GB")) {
      problems.push("index.html: JSON-LD memoryRequirements must mention 4 GB");
    }
    if (typeof jsonLd.storageRequirements !== "string" || !jsonLd.storageRequirements.trim()) {
      problems.push("index.html: JSON-LD missing storageRequirements");
    }
    if (jsonLd.installUrl !== "https://github.com/aryarashid/cloudless/releases/latest") {
      problems.push("index.html: JSON-LD installUrl must point to GitHub latest release");
    }
    if (typeof jsonLd.permissions !== "string" || !jsonLd.permissions.trim()) {
      problems.push("index.html: JSON-LD missing permissions summary");
    }
    if (!Array.isArray(jsonLd.featureList) || jsonLd.featureList.length < 4) {
      problems.push("index.html: JSON-LD featureList must list Cloudless's core capabilities");
    }
    const sitemapLastmod = read("apps/site/sitemap.xml").match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/)?.[1];
    if (
      jsonLd.mainEntityOfPage?.["@type"] !== "WebPage" ||
      jsonLd.mainEntityOfPage?.url !== siteUrl ||
      jsonLd.mainEntityOfPage?.isPartOf?.["@id"] !== `${siteUrl}#website` ||
      (sitemapLastmod && jsonLd.mainEntityOfPage?.dateModified !== sitemapLastmod) ||
      (sitemapLastmod && jsonLd.dateModified !== sitemapLastmod)
    ) {
      problems.push(`index.html: JSON-LD mainEntityOfPage and SoftwareApplication dateModified must match sitemap.xml <lastmod> for ${siteUrl}`);
    }
  }
  const websiteLd = parsedJsonLd.find((entry) => entry?.["@type"] === "WebSite");
  if (!websiteLd || websiteLd["@id"] !== `${siteUrl}#website` || websiteLd.url !== siteUrl || websiteLd.mainEntity?.["@id"] !== `${siteUrl}#software`) {
    problems.push(`index.html: missing WebSite JSON-LD block linking ${siteUrl}#website to ${siteUrl}#software`);
  }
  const faqLd = parsedJsonLd.find((entry) => entry?.["@type"] === "FAQPage");
  if (!faqLd || faqLd["@id"] !== `${siteUrl}#faq` || faqLd.isPartOf?.["@id"] !== `${siteUrl}#webpage` || !Array.isArray(faqLd.mainEntity) || faqLd.mainEntity.length < 4) {
    problems.push(`index.html: missing valid FAQPage JSON-LD block at ${siteUrl}#faq with at least 4 questions`);
  } else {
    const visibleText = index.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    for (const item of faqLd.mainEntity) {
      if (item?.["@type"] !== "Question" || typeof item?.name !== "string" || item?.acceptedAnswer?.["@type"] !== "Answer" || typeof item?.acceptedAnswer?.text !== "string") {
        problems.push("index.html: FAQPage mainEntity entries must be valid Question/Answer pairs");
        break;
      }
      if (!visibleText.includes(item.name)) {
        problems.push(`index.html: FAQPage question "${item.name}" is not visible in the page body`);
      }
    }
  }
}

// Direct release download links in index.html and llms.txt must agree with README.md's release version.
const expectedReleaseTag = [...releaseTags][0];
const publishedChannels = JSON.parse(read("apps/site/channels.json"));
if (expectedReleaseTag !== publishedChannels.github.tag) problems.push("GitHub download links and channels.json disagree");
const softwareSchemas = [...index.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map(match => JSON.parse(match[1])).filter(schema => schema["@type"] === "MobileApplication");
const iosSchema = softwareSchemas.find(schema => schema.downloadUrl?.startsWith("https://apps.apple.com/"));
if (iosSchema?.softwareVersion !== publishedChannels.apple.version) problems.push("iOS softwareVersion and channels.json disagree");
for (const [name, content] of [["index.html", index], ["llms.txt", read("apps/site/llms.txt")], ["README.md", readme]]) {
  if (!content.includes(`v${publishedChannels.apple.version}`)) problems.push(`${name}: missing verified iOS version`);
  if (publishedChannels.googlePlay.public && !content.includes(`https://play.google.com/store/apps/details?id=${publishedChannels.googlePlay.id}`)) {
    problems.push(`${name}: missing the public Google Play link`);
  }
  if (!publishedChannels.googlePlay.public && content.includes("https://play.google.com/store/apps/details")) {
    problems.push(`${name}: links customers to an unavailable Google Play listing`);
  }
}

const llmsPath = path.join(site, "llms.txt");
if (!existsSync(llmsPath)) {
  problems.push("apps/site/llms.txt is missing");
} else {
  const llms = read("apps/site/llms.txt");
  if (!llms.includes(siteUrl)) problems.push(`llms.txt: missing website URL ${siteUrl}`);
  if (llms.includes("—")) problems.push("apps/site/llms.txt: contains an em dash");
  if (expectedReleaseTag) {
    const llmsTags = new Set([...llms.matchAll(/releases\/download\/(v[\d.]+)\/(?:Cloudless-([\d.]+)-|SHA256SUMS\.txt)/g)].map(([, tagName, version]) => {
      if (version && tagName !== `v${version}`) problems.push(`llms.txt: ${tagName} download link names a ${version} file`);
      return tagName;
    }));
    if (llmsTags.size !== 1 || !llmsTags.has(expectedReleaseTag)) {
      problems.push(`llms.txt: direct download links must match README release ${expectedReleaseTag}`);
    }
    for (const assetName of [
      `Cloudless-${expectedReleaseTag.slice(1)}-mac-arm64.dmg`,
      `Cloudless-${expectedReleaseTag.slice(1)}-mac-x64.dmg`,
      `Cloudless-${expectedReleaseTag.slice(1)}-win-x64.exe`,
      `Cloudless-${expectedReleaseTag.slice(1)}-linux-x86_64.AppImage`,
      `Cloudless-${expectedReleaseTag.slice(1)}-android-arm64.apk`,
      "SHA256SUMS.txt",
    ]) {
      const expectedUrl = `https://github.com/aryarashid/cloudless/releases/download/${expectedReleaseTag}/${assetName}`;
      if (!llms.includes(expectedUrl)) problems.push(`llms.txt: missing direct download URL ${expectedUrl}`);
      if (!index.includes(expectedUrl)) problems.push(`index.html: missing direct download URL ${expectedUrl}`);
    }
  }
}

// Landmarks, skip link, keyboard-scrollable table region, sun focus contrast, memory picker live status, and reduced-motion scroll guardrails on the home page.
if (!/<a[^>]*class="skip"[^>]*href="#main"/.test(index) || !/<main[^>]*id="main"[^>]*tabindex="-1"/.test(index)) {
  problems.push("index.html: skip link must target <main id=\"main\" tabindex=\"-1\">");
}
const scrollRegionTags = [...index.matchAll(/<div\b[^>]*\sclass="(?:[^"]*\s)?table-scroll(?:\s[^"]*)?"[^>]*>/g)].map((match) => match[0]);
if (
  !scrollRegionTags.length ||
  scrollRegionTags.some(
    (scrollRegionTag) =>
      !/\s+tabindex="0"(?=[\s>])/.test(scrollRegionTag) ||
      !/\s+role="region"(?=[\s>])/.test(scrollRegionTag) ||
      !/\s+aria-(?:label|labelledby)="[^"]+"(?=[\s>])/.test(scrollRegionTag),
  )
) {
  problems.push('index.html: every .table-scroll must include tabindex="0", role="region", and an aria-label or aria-labelledby for keyboard scrolling');
}
const pickGroupTag = index.match(/<div\b[^>]*\srole="radiogroup"[^>]*>/)?.[0] ?? "";
if (!pickGroupTag || !/\s+aria-controls="tiers-table"(?=[\s>])/.test(pickGroupTag) || !/<table\b[^>]*\sid="tiers-table"/.test(index)) {
  problems.push('index.html: memory picker radiogroup must reference <table id="tiers-table"> with aria-controls="tiers-table"');
}
if (!/<p\b[^>]*\sid="pick-status"[^>]*\saria-live="polite"/.test(index)) {
  problems.push('index.html: missing <p id="pick-status" aria-live="polite"> live region for the memory picker');
}
const navLabels = [...index.matchAll(/<nav\b[^>]*aria-label="([^"]+)"/g)].map((match) => match[1]);
if (navLabels.length !== new Set(navLabels).size) {
  problems.push(`index.html: duplicate <nav aria-label> values (${navLabels.join(", ")})`);
}
const siteCss = read("apps/site/styles.css");
if (/@supports\s*\(animation-timeline:\s*scroll\(\)\)\s*\{\s*\.progress-sun\b/.test(siteCss)) {
  problems.push("styles.css: .progress-sun scroll animation must be gated on prefers-reduced-motion: no-preference");
}
const sunFocusBlock = siteCss.match(/(?:^|\n)\.sun:focus-visible::before\s*\{([^}]*)\}/)?.[1] ?? "";
if (!sunFocusBlock.includes("box-shadow: 0 0 0 2px var(--bg)") || !sunFocusBlock.includes("outline: 2px solid var(--focus)")) {
  problems.push("styles.css: .sun:focus-visible::before must use a dual focus ring (outline + box-shadow with var(--bg)) for WCAG 3:1 contrast over the twilight sky");
}
if (!siteCss.includes("@media (forced-colors: active)")) {
  problems.push("styles.css: missing @media (forced-colors: active) support for Windows High Contrast mode");
} else {
  const forcedCss = siteCss.slice(siteCss.indexOf("@media (forced-colors: active)"));
  if (!forcedCss.includes(".sky-canvas")) {
    problems.push("styles.css: @media (forced-colors: active) must hide .sky-canvas so forced CanvasText stays readable");
  }
  if (!forcedCss.includes(".bar:nth-child(n) i")) {
    problems.push("styles.css: @media (forced-colors: active) must give .bar fills Highlight at the specificity of their delayed rules");
  }
  if (!forcedCss.includes(".mem button.on") || !forcedCss.includes(".tiers tbody tr.on") || !forcedCss.includes(".dl--match")) {
    problems.push("styles.css: @media (forced-colors: active) must keep the selected memory button, its lit tiers row and this computer's download distinct");
  }
}
const navBlock = siteCss.match(/(?:^|\n)\.nav\s*\{([^}]*)\}/)?.[1] ?? "";
if (!navBlock.includes("flex-wrap: wrap")) {
  problems.push("styles.css: .nav must set flex-wrap: wrap so navigation links do not overflow horizontally at 200% text scaling");
}
const hostBlock = siteCss.match(/(?:^|\n)\.ledger-host\s*\{([^}]*)\}/)?.[1] ?? "";
if (!hostBlock.includes("overflow-wrap: anywhere")) {
  problems.push("styles.css: .ledger-host must set overflow-wrap: anywhere so hostnames do not overflow a 320px screen");
}
const releasesBodyBlock = siteCss.match(/(?:^|\n)\.releases-body\s*\{([^}]*)\}/)?.[1] ?? "";
if (!releasesBodyBlock.includes("container: band / inline-size") || !siteCss.includes("@container band (max-width: 46rem)")) {
  problems.push("styles.css: .releases-body must declare container: band / inline-size and turn .downloads rows into cards under @container band (max-width: 46rem) for 200% text scaling");
}
const cmdBlock = siteCss.match(/(?:^|\n)\.cmd\s*\{([^}]*)\}/)?.[1] ?? "";
if (!cmdBlock.includes("flex-wrap: wrap")) {
  problems.push("styles.css: .cmd must set flex-wrap: wrap so verification commands do not collide with Copy at 320px or 200% text scaling");
}
const catalogBlock = siteCss.match(/(?:^|\n)\.table--catalog\s*\{([^}]*)\}/)?.[1] ?? "";
if (!catalogBlock.includes("min-width:")) {
  problems.push("styles.css: .table--catalog must set min-width inside .table-scroll so columns do not collapse to 0px at 200% text scaling");
}
const memBlock = siteCss.match(/(?:^|\n)\.mem\s*\{([^}]*)\}/)?.[1] ?? "";
if (!memBlock.includes("flex-wrap: wrap")) {
  problems.push("styles.css: .mem must set flex-wrap: wrap so the memory buttons reflow at 320px and 200% text scaling");
}
if (!index.includes(`<script defer src="${VERCEL_ANALYTICS_SCRIPT}"></script>`)) {
  problems.push(`index.html: missing Vercel Web Analytics script ${VERCEL_ANALYTICS_SCRIPT}`);
}
if (!index.includes("<noscript>")) {
  problems.push("index.html: missing <noscript> fallback note for visitors with JavaScript disabled");
}
if (!read("apps/site/404.html").includes("@media (forced-colors: active)")) {
  problems.push("404.html: missing @media (forced-colors: active) support for Windows High Contrast mode");
}
for (const inset of ["safe-area-inset-top", "safe-area-inset-right", "safe-area-inset-bottom", "safe-area-inset-left"]) {
  if (!siteCss.includes(inset)) problems.push(`styles.css: missing env(${inset})`);
  if (!read("apps/site/404.html").includes(inset)) problems.push(`404.html: missing env(${inset})`);
}
const siteAppJs = read("apps/site/app.js");
if (!/darkQuery\.addEventListener\?\.\(\s*["']change["']/.test(siteAppJs)) {
  problems.push("app.js: setupTheme must follow live prefers-color-scheme changes");
}
// The theme follows the system by default. A manual pick lasts for the tab's visit only, so neither script may
// keep the theme in localStorage, and the first-paint script clears the pin older visits left there.
if (/localStorage\.(?:get|set)Item\(\s*themeKey/.test(siteAppJs) || !/sessionStorage\.setItem\(\s*themeKey/.test(siteAppJs)) {
  problems.push("app.js: a manual theme pick must be kept in sessionStorage, never localStorage, so the site follows the system on the next visit");
}
{
  const firstPaint = read("apps/site/index.html");
  if (/localStorage\.(?:get|set)Item\(\s*"cloudless-site-theme"/.test(firstPaint) || !/localStorage\.removeItem\(\s*"cloudless-site-theme"/.test(firstPaint)) {
    problems.push("index.html: the first-paint script must read the theme from sessionStorage and clear the old localStorage pin");
  }
  // Every element decorate() fills must exist in the hero before its inline decorate() call. The Intel Mac link
  // went missing once (#139) and Safari visitors on Intel Macs were offered only the Apple Silicon download.
  const heroUntilDecorate = firstPaint.slice(firstPaint.indexOf('<section class="hero"'), firstPaint.indexOf("window.cloudlessDownload.decorate();"));
  for (const selector of ['data-download="hero"', "data-download-detail", 'id="download-note"', "data-download-alt", "data-download-alt-size"]) {
    if (!heroUntilDecorate.includes(selector)) problems.push(`index.html: the hero needs ${selector} before its inline decorate() call`);
  }
}
const page404 = read("apps/site/404.html");
if (!page404.includes("overflow-wrap: break-word") || !page404.includes("max-width: 100%")) {
  problems.push("404.html: must set overflow-wrap: break-word and button max-width: 100% for 320px/200% reflow");
}
const siteSkyJs = read("apps/site/sky.js");
if (!/reduce\.addEventListener\?\.\(\s*["']change["']/.test(siteSkyJs)) {
  problems.push("sky.js: must respond to live prefers-reduced-motion changes");
}
if (!/state\.heading\s*\|\|\s*root\.dataset\.theme/.test(siteSkyJs.match(/function label\(\)\s*\{[\s\S]*?\n  \}/)?.[0] ?? "")) {
  problems.push("sky.js: label() must reflect state.heading immediately so aria-checked updates as soon as the theme switch is activated");
}
if (!siteCss.includes("--switch-off:")) {
  problems.push("styles.css: missing --switch-off high-contrast token for the unchecked Wi-Fi switch");
}

// Keep user-facing docs and site copy free of em dashes.
for (const [file, text] of [["README.md", readme], ["apps/site/index.html", index], ["apps/site/404.html", read("apps/site/404.html")], ["apps/site/privacy.html", read("apps/site/privacy.html")], ["apps/site/terms.html", read("apps/site/terms.html")]]) {
  if (text.includes("—")) problems.push(`${file}: contains an em dash`);
}

// Web search & page reader, Local API, taint rules, no-sync, and recent reliability clarity.
const indexText = index.replace(/<[^>]+>/g, "").replace(/&gt;/g, ">");
if (!readme.includes("CLOUDLESS_DISABLE_AUTO_MLX")) {
  problems.push("README.md: missing CLOUDLESS_DISABLE_AUTO_MLX troubleshooting note");
}
if (!/MLX[\s\S]*?loading/i.test(readme) || !/MLX[\s\S]*?Stop/i.test(indexText)) {
  problems.push("README.md / index.html: missing MLX Stop loading-state recovery note");
}
if (!/waiting[\s\S]*?progress/i.test(readme) || !/waiting picture request[\s\S]*?progress/i.test(indexText)) {
  problems.push("README.md / index.html: missing shared picture-engine install progress note");
}
if (!readme.includes("Settings > This computer > Advanced")) {
  problems.push("README.md: missing Settings > This computer > Advanced path for Advanced settings");
}
if (!indexText.includes("Settings > This computer > Advanced")) {
  problems.push("apps/site/index.html: missing Settings > This computer > Advanced path for Advanced settings");
}
if (!readme.includes("local files read on this computer")) {
  problems.push("README.md: missing local files read approval note matching api.ts taint rules");
}
if (!indexText.includes("local files read on this computer")) {
  problems.push("apps/site/index.html: missing local files read approval note matching api.ts taint rules");
}
if (!/does not sync[\s\S]*?across devices/i.test(readme)) {
  problems.push("README.md: missing clear note that Cloudless does not sync data across devices");
}
if (!/do not sync across devices/i.test(indexText)) {
  problems.push("apps/site/index.html: missing clear note that data does not sync across devices");
}
if (!readme.includes("Learn from finished tasks when idle") || !indexText.includes("Learn from finished tasks when idle")) {
  problems.push("README.md / index.html: missing post-v2.6.1 idle learning toggle documentation");
}
if (!readme.includes("Alt+Enter") || !indexText.includes("Alt+Enter")) {
  problems.push("README.md / index.html: missing post-v2.6.1 mid-turn steer / Alt+Enter follow-up queue documentation");
}
// Core feature docs in README stay concise and current.
if (!/320px/i.test(readme) || !/forced-colors/i.test(readme) || !/Workbench\*\* folder tree/i.test(readme)) {
  problems.push("README.md: missing keyboard, 320px reflow, and forced-colors accessibility documentation");
}
if (!/without deleting other models/i.test(readme) || !/holds onto its model during automatic download cleanup/i.test(readme)) {
  problems.push("README.md: missing cancel-safe download cleanup and waiting-chat model hold documentation");
}

// The oldest macOS, Android, and iOS versions the builds accept must match what the README and the site tell people.
const macMinimum = read("apps/desktop/electron-builder.yml").match(/minimumSystemVersion:\s*"?([\d.]+)"?/)?.[1];
const androidMinSdk = Number(read("apps/android/app/build.gradle.kts").match(/minSdk\s*=\s*(\d+)/)?.[1]);
const iosMinimumRaw = read("apps/ios/project.yml").match(/deploymentTarget:\s*\r?\n\s*iOS:\s*"?([\d.]+)"?/)?.[1];
const iosMinimum = iosMinimumRaw?.replace(/\.0$/, "");
// Android 10 is API 29; each later version adds one, through Android 12 (API 31).
const androidVersion = { 26: "8", 27: "8.1", 28: "9", 29: "10", 30: "11", 31: "12" }[androidMinSdk];
if (!macMinimum) problems.push("electron-builder.yml: no minimumSystemVersion found");
if (!androidVersion) problems.push(`build.gradle.kts: minSdk ${androidMinSdk} has no Android version name in check-site.mjs`);
if (!iosMinimum) problems.push("apps/ios/project.yml: no iOS deploymentTarget found");
for (const [file, text] of [["README.md", readme], ["apps/site/index.html", index]]) {
  const macClaims = [...text.matchAll(/macOS ([\d.]+) or later/g)].map((match) => match[1]);
  if (!macClaims.length) problems.push(`${file}: never says which macOS version Cloudless needs`);
  for (const claim of macClaims) if (claim !== macMinimum) problems.push(`${file}: says macOS ${claim} or later, but the build needs ${macMinimum}`);
  const androidClaims = [...text.matchAll(/Android ([\d.]+) or later/g)].map((match) => match[1]);
  if (!androidClaims.length) problems.push(`${file}: never says which Android version Cloudless needs`);
  for (const claim of androidClaims) if (claim !== androidVersion) problems.push(`${file}: says Android ${claim} or later, but the build needs Android ${androidVersion}`);
  const iosClaims = [...text.matchAll(/iOS ([\d.]+) or later/g)].map((match) => match[1].replace(/\.0$/, ""));
  if (!iosClaims.length) problems.push(`${file}: never says which iOS version the source build needs`);
  for (const claim of iosClaims) if (claim !== iosMinimum) problems.push(`${file}: says iOS ${claim} or later, but apps/ios/project.yml targets iOS ${iosMinimum}`);
}

// The data folder and preferred desktop server port the README and the site name must match the codebase.
const dataFolder = read("apps/server/src/paths.ts").match(/os\.homedir\(\),\s*"([^"]+)"\)\)/)?.[1];
if (!dataFolder) problems.push("apps/server/src/paths.ts: no default data folder found");
for (const [file, text, wanted] of [
  ["README.md", readme, [`~/${dataFolder}`, `%USERPROFILE%\\${dataFolder}`, "CLOUDLESS_DATA_DIR"]],
  ["apps/site/index.html", index, [`<code>${dataFolder}</code> in your home folder`]],
]) {
  for (const phrase of wanted) if (!text.includes(phrase)) problems.push(`${file}: does not say ${phrase}, where Cloudless keeps its data`);
}
const preferredPort = read("apps/desktop/src/serverPort.ts").match(/preferredServerPort\s*=\s*(\d+)/)?.[1];
if (!preferredPort) {
  problems.push("apps/desktop/src/serverPort.ts: no preferredServerPort found");
} else {
  const localApiUrl = `http://127.0.0.1:${preferredPort}/v1`;
  for (const [file, text] of [["README.md", readme], ["apps/site/index.html", index]]) {
    if (!text.includes(localApiUrl)) problems.push(`${file}: does not document preferred Local API URL ${localApiUrl}`);
  }
}

if (problems.length) {
  console.error(`Site check found ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("Site check passed: local links, icons, canonical address, share card, README downloads, OS minimums and the data folder agree.");
