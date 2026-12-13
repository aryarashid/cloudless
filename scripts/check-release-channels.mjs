import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export async function checkReleaseChannels(channels, request = fetch, { githubToken = process.env.GITHUB_TOKEN } = {}) {
  const { github, apple, googlePlay } = channels;
  const ghUrl = `https://api.github.com/repos/${github.repository}/releases/latest`;
  const appleUrl = new URL("https://itunes.apple.com/lookup");
  appleUrl.search = new URLSearchParams({ id: String(apple.id), country: apple.storefront, entity: "software" });
  const playUrl = new URL("https://play.google.com/store/apps/details");
  playUrl.search = new URLSearchParams({ id: googlePlay.id, gl: googlePlay.storefront, hl: "en_US" });

  const ghHeaders = { Accept: "application/vnd.github+json", "User-Agent": "cloudless-channel-check" };
  if (githubToken) ghHeaders.Authorization = `Bearer ${githubToken}`;
  const [releaseResponse, appleResponse, play] = await Promise.all([
    request(ghUrl, { headers: ghHeaders, signal: AbortSignal.timeout(20000) }),
    request(appleUrl, { signal: AbortSignal.timeout(20000) }),
    request(playUrl, { signal: AbortSignal.timeout(20000) }),
  ]);
  assert.equal(releaseResponse.status, 200, `GitHub release lookup returned ${releaseResponse.status}`);
  const release = await releaseResponse.json();
  assert.equal(release.tag_name, github.tag, "Website GitHub release needs updating");
  assert.equal(release.draft, false, "GitHub release is a draft");
  assert.equal(release.prerelease, false, "GitHub release is a prerelease");
  const version = github.tag.slice(1);
  for (const suffix of ["mac-arm64.dmg", "mac-x64.dmg", "win-x64.exe", "linux-x86_64.AppImage", "android-arm64.apk", "android.aab"]) {
    const name = `Cloudless-${version}-${suffix}`;
    const asset = release.assets.find(item => item.name === name);
    assert.equal(asset?.browser_download_url, `https://github.com/${github.repository}/releases/download/${github.tag}/${name}`, `Missing public install asset ${name}`);
    assert.ok(asset.size > 0 && asset.state === "uploaded", `Incomplete release asset ${name}`);
  }
  assert.equal(appleResponse.status, 200, `App Store lookup returned ${appleResponse.status}`);
  const app = (await appleResponse.json()).results.find(item => item.trackId === apple.id && item.bundleId === apple.bundleId);
  assert.ok(app, "App Store lookup did not return Cloudless");
  assert.equal(app.version, apple.version, "Website iOS version needs updating");

  assert.ok(play.status === 404 || play.status === 200, `Google Play availability unknown (HTTP ${play.status})`);
  if (play.status === 200) {
    const page = await play.text();
    assert.ok(/<meta[^>]+property="og:title"[^>]+content="[^"]*Cloudless/i.test(page), "Google Play returned an unidentified page");
  }
  assert.equal(play.status === 200, googlePlay.public, "Website Google Play availability needs updating");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const channels = JSON.parse(await readFile(new URL("../apps/site/channels.json", import.meta.url), "utf8"));
  await checkReleaseChannels(channels);
  console.log(`Public channels verified: GitHub ${channels.github.tag}, iOS ${channels.apple.version}, Google Play ${channels.googlePlay.public ? "live" : "unlisted"}.`);
}
