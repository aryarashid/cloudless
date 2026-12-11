import test from "node:test";
import assert from "node:assert/strict";
import { checkReleaseChannels } from "./check-release-channels.mjs";

const channels = {
  github: { repository: "example/cloudless", tag: "v7.1.2" },
  apple: { id: 123, bundleId: "ai.cloudless.ios", version: "1.0.3", storefront: "us" },
  googlePlay: { id: "ai.cloudless.android", storefront: "US", public: false },
};

async function check({ tag = channels.github.tag, version = channels.apple.version, google = new Response(null, { status: 404 }), omit = "" } = {}) {
  return checkReleaseChannels(channels, async url => {
    const host = new URL(url).hostname;
    if (host === "itunes.apple.com") return Response.json({ results: [{ trackId: 123, bundleId: "ai.cloudless.ios", version }] });
    if (host === "play.google.com") return google;
    assert.equal(host, "api.github.com");
    const assets = ["mac-arm64.dmg", "mac-x64.dmg", "win-x64.exe", "linux-x86_64.AppImage", "android-arm64.apk", "android.aab"]
      .filter(suffix => suffix !== omit).map(suffix => {
        const name = `Cloudless-${tag.slice(1)}-${suffix}`;
        return { name, size: 23, state: "uploaded", browser_download_url: `https://github.com/example/cloudless/releases/download/${tag}/${name}` };
      });
    return Response.json({ draft: false, prerelease: false, tag_name: tag, assets });
  });
}

test("matches each public channel and its install assets", async () => check());
test("detects iOS and GitHub version drift and missing installers", async () => {
  await assert.rejects(check({ version: "1.1.0" }), /iOS version needs updating/);
  await assert.rejects(check({ tag: "v7.1.3" }), /GitHub release needs updating/);
  await assert.rejects(check({ omit: "win-x64.exe" }), /Missing public install asset/);
});
test("distinguishes a published Play listing from transient or unidentified pages", async () => {
  await assert.rejects(check({ google: new Response('<meta property="og:title" content="Cloudless">') }), /Play availability needs updating/);
  await assert.rejects(check({ google: new Response("Invalid request") }), /unidentified page/);
  await assert.rejects(check({ google: new Response(null, { status: 503 }) }), /availability unknown/);
});
