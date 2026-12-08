#!/usr/bin/env node
/**
 * Catalog maintenance utility for Cloudless.
 *
 * Usage:
 *   node scripts/sync-catalog.mjs --write     Generate apps/site/catalog.json from the bundled catalog
 *   node scripts/sync-catalog.mjs --check     Verify apps/site/catalog.json matches the bundled catalog
 *   node scripts/sync-catalog.mjs --verify    Check every model's HF revision, file size, and SHA-256 live
 *   node scripts/sync-catalog.mjs --discover  Search Hugging Face for notable new open-weight GGUF releases
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE_MANIFEST_PATH = path.join(ROOT, "apps/site/catalog.json");
const DIST_SYNC_PATH = path.join(ROOT, "apps/server/dist/models/catalogSync.js");

const TRUSTED_GGUF_ORGS = ["ggml-org", "unsloth", "bartowski", "lmstudio-community"];
const TRUSTED_PUBLISHERS = [
  "Qwen",
  "google",
  "openai",
  "thinkingmachines",
  "mistralai",
  "deepseek-ai",
  "zai-org",
  "nvidia",
  "microsoft",
  "NousResearch",
  "poolside",
  "openbmb",
  "RecursiveSI",
  "XiaomiMiMo",
  "deepreinforce-ai",
  "JetBrains",
  "XHToken",
  "meta-models",
];

async function loadCatalogSync() {
  if (!existsSync(DIST_SYNC_PATH)) {
    throw new Error(
      `Built server artifacts not found at ${path.relative(ROOT, DIST_SYNC_PATH)}. Run \`pnpm --filter @cloudless/shared build && pnpm --filter @cloudless/server build\` first.`,
    );
  }
  return import(pathToFileURL(DIST_SYNC_PATH).href);
}

function formatManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

async function cmdWrite() {
  const { buildBundledCatalogManifest, parseCatalogManifest } = await loadCatalogSync();
  const manifest = buildBundledCatalogManifest();
  const validated = parseCatalogManifest(manifest, Number.MAX_SAFE_INTEGER);
  if (!validated || validated.models.length !== manifest.models.length) {
    throw new Error(
      `Catalog manifest failed self-validation (${validated?.models.length ?? 0}/${manifest.models.length} valid).`,
    );
  }
  const output = formatManifest(manifest);
  await writeFile(SITE_MANIFEST_PATH, output, "utf8");
  console.log(
    `Wrote ${path.relative(ROOT, SITE_MANIFEST_PATH)} (${manifest.models.length} models, ${Object.keys(manifest.mlx).length} MLX pins, updatedAt=${manifest.updatedAt}).`,
  );
}

async function cmdCheck() {
  const { buildBundledCatalogManifest, parseCatalogManifest } = await loadCatalogSync();
  if (!existsSync(SITE_MANIFEST_PATH)) {
    throw new Error(`Missing ${path.relative(ROOT, SITE_MANIFEST_PATH)}. Run \`node scripts/sync-catalog.mjs --write\`.`);
  }
  const expected = formatManifest(buildBundledCatalogManifest());
  const actual = await readFile(SITE_MANIFEST_PATH, "utf8");
  const parsed = parseCatalogManifest(JSON.parse(actual), Number.MAX_SAFE_INTEGER);
  if (!parsed) {
    throw new Error(`${path.relative(ROOT, SITE_MANIFEST_PATH)} failed schema/security validation.`);
  }
  if (actual !== expected) {
    throw new Error(
      `${path.relative(ROOT, SITE_MANIFEST_PATH)} is out of sync with apps/server/src/models/catalog.ts. Run \`node scripts/sync-catalog.mjs --write\`.`,
    );
  }
  console.log(`Catalog manifest is in sync (${parsed.models.length} models, updatedAt=${parsed.updatedAt}).`);
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "Cloudless-Catalog-Sync/1.0" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function verifyHfFile(repo, revision, fileName, expectedBytes, expectedSha) {
  const dir = fileName.includes("/") ? `/${fileName.split("/").slice(0, -1).join("/")}` : "";
  const url = `https://huggingface.co/api/models/${repo}/tree/${revision}${dir}`;
  const tree = await fetchJson(url);
  const entry = Array.isArray(tree) ? tree.find((item) => item.path === fileName) : null;
  if (!entry) throw new Error(`Missing ${fileName} in ${repo}@${revision}`);
  const actualSize = entry.lfs?.size ?? entry.size;
  const actualSha = entry.lfs?.oid;
  if (actualSize !== expectedBytes) {
    throw new Error(`Size mismatch for ${repo}/${fileName}: expected ${expectedBytes}, got ${actualSize}`);
  }
  if (expectedSha && actualSha && actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${repo}/${fileName}: expected ${expectedSha}, got ${actualSha}`);
  }
  // Also verify the exact resolve download URL responds cleanly (catches repo renames/history rewrites).
  const downloadUrl = `https://huggingface.co/${repo}/resolve/${revision}/${fileName}`;
  const head = await fetch(downloadUrl, {
    method: "HEAD",
    redirect: "manual",
    headers: { "User-Agent": "Cloudless-Catalog-Sync/1.0" },
  });
  if (head.status !== 200 && head.status !== 302 && head.status !== 307) {
    throw new Error(`HEAD ${head.status} for ${downloadUrl}`);
  }
  const linkedSizeHeader = head.headers.get("x-linked-size") ?? head.headers.get("content-length");
  if (linkedSizeHeader && Number(linkedSizeHeader) !== expectedBytes) {
    throw new Error(
      `HEAD size mismatch for ${downloadUrl}: expected ${expectedBytes}, got ${linkedSizeHeader}`,
    );
  }
}

async function cmdVerify() {
  const { buildBundledCatalogManifest } = await loadCatalogSync();
  const manifest = buildBundledCatalogManifest();
  let failures = 0;
  for (const model of manifest.models) {
    try {
      await verifyHfFile(model.hfRepo, model.hfRevision, model.hfFile, model.sizeBytes, model.sha256);
      if (model.mmproj) {
        await verifyHfFile(
          model.hfRepo,
          model.hfRevision,
          model.mmproj.hfFile,
          model.mmproj.sizeBytes,
          model.mmproj.sha256,
        );
      }
      console.log(`OK  ${model.id} (${model.hfRepo}@${model.hfRevision.slice(0, 8)})`);
    } catch (error) {
      failures += 1;
      console.error(`ERR ${model.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const [id, mlx] of Object.entries(manifest.mlx)) {
    try {
      const info = await fetchJson(`https://huggingface.co/api/models/${mlx.repo}/revision/${mlx.revision}`);
      if (!info?.sha) throw new Error("Missing revision sha");
      console.log(`OK  mlx:${id} (${mlx.repo}@${mlx.revision.slice(0, 8)})`);
    } catch (error) {
      failures += 1;
      console.error(`ERR mlx:${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures > 0) {
    throw new Error(`Catalog verification finished with ${failures} error(s).`);
  }
  console.log(`All ${manifest.models.length} models and ${Object.keys(manifest.mlx).length} MLX entries verified.`);
}

async function cmdDiscover() {
  const { buildBundledCatalogManifest } = await loadCatalogSync();
  const manifest = buildBundledCatalogManifest();
  const knownRepos = new Set(manifest.models.map((m) => m.hfRepo.toLowerCase()));
  const knownNames = new Set(manifest.models.map((m) => m.displayName.toLowerCase()));
  const findings = [];

  for (const org of TRUSTED_GGUF_ORGS) {
    try {
      const list = await fetchJson(
        `https://huggingface.co/api/models?author=${encodeURIComponent(org)}&sort=lastModified&direction=-1&limit=30`,
      );
      for (const item of Array.isArray(list) ? list : []) {
        const repoId = String(item.id || "");
        if (!repoId || knownRepos.has(repoId.toLowerCase())) continue;
        if (!/gguf$/i.test(repoId)) continue;
        const downloads = Number(item.downloads || 0);
        const likes = Number(item.likes || 0);
        if (downloads < 2500 && likes < 25) continue;
        const lower = repoId.toLowerCase();
        if (knownNames.has(lower)) continue;
        findings.push({
          repo: repoId,
          downloads,
          likes,
          lastModified: item.lastModified || "",
        });
      }
    } catch (error) {
      console.error(`Warning: failed to query ${org}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  findings.sort((a, b) => b.likes - a.likes || b.downloads - a.downloads);
  const top = findings.slice(0, 20);
  console.log(`# Cloudless Catalog Discovery (${new Date().toISOString().slice(0, 10)})`);
  console.log(`Trusted publishers tracked: ${TRUSTED_PUBLISHERS.join(", ")}\n`);
  if (top.length === 0) {
    console.log("No notable new GGUF releases found outside the current catalog.");
    return;
  }
  console.log("| Repository | Likes | Downloads | Last Modified |");
  console.log("| --- | ---: | ---: | --- |");
  for (const item of top) {
    console.log(
      `| [${item.repo}](https://huggingface.co/${item.repo}) | ${item.likes} | ${item.downloads} | ${String(item.lastModified).slice(0, 10)} |`,
    );
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--write")) {
    await cmdWrite();
  } else if (args.has("--check")) {
    await cmdCheck();
  } else if (args.has("--verify")) {
    await cmdVerify();
  } else if (args.has("--discover")) {
    await cmdDiscover();
  } else {
    console.log("Usage: node scripts/sync-catalog.mjs [--write | --check | --verify | --discover]");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
