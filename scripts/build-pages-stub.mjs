// Builds the GitHub Pages site for the old aryarashid.github.io/cloudless/ address.
// App releases before v2.7.4 fetch catalog.json from there, so it is copied byte for byte.
// Every other path sends visitors to the same path on becloudless.app.
// Usage: node scripts/build-pages-stub.mjs <out-dir>
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.resolve(process.argv[2] ?? "pages-stub");
const target = "https://becloudless.app/";

mkdirSync(out, { recursive: true });
copyFileSync(path.join(root, "apps/site/catalog.json"), path.join(out, "catalog.json"));

const page = (script) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Cloudless has moved to becloudless.app</title>
  <meta name="robots" content="noindex">
  <link rel="canonical" href="${target}">
  <meta http-equiv="refresh" content="0; url=${target}">
  <script>${script}</script>
</head>
<body>
  <p>Cloudless has moved to <a href="${target}">becloudless.app</a>.</p>
</body>
</html>
`;

// Keep the path after /cloudless/ plus any query and hash, so old deep links still land.
const keepPath = `var p=location.pathname.replace(/^\\/cloudless\\/?/,"");location.replace(${JSON.stringify(target)}+p+location.search+location.hash);`;
writeFileSync(path.join(out, "index.html"), page(keepPath));
writeFileSync(path.join(out, "404.html"), page(keepPath));
writeFileSync(path.join(out, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${target}sitemap.xml\n`);
console.log(`Wrote the GitHub Pages redirect stub to ${out}`);
