"use strict";

// Cloudless site script. It runs the theme toggle and the product stills that follow it, fills the download
// links from the latest GitHub release, and adds small touches: the top bar's rule on scroll, stills that fade
// in as they arrive, and Copy buttons on the commands. The page works without it.

const root = document.documentElement;
const themeKey = "cloudless-site-theme";

// Each <picture> lists its Twilight files behind a prefers-color-scheme query, so they work with scripts off.
// The toggle can disagree with the system, so point those sources at the chosen theme instead.
function syncStills(night) {
  for (const source of document.querySelectorAll("source[data-dark]")) {
    source.media = night ? source.dataset.dark : "not all";
  }
}

function setupTheme() {
  const button = document.querySelector(".theme");
  const metas = document.querySelectorAll('meta[name="theme-color"]');

  function apply(value) {
    const night = value === "twilight";
    root.dataset.theme = night ? "twilight" : "daylight";
    for (const meta of metas) meta.content = night ? "#111113" : "#FFFFFF";
    syncStills(night);
    if (button) {
      button.setAttribute("aria-pressed", String(night));
      button.title = night ? "Switch to light theme" : "Switch to dark theme";
    }
  }

  let saved = null;
  try { saved = localStorage.getItem(themeKey); } catch { /* ignore storage restrictions */ }
  if (saved === "twilight" || saved === "daylight") {
    apply(saved);
  } else {
    apply(window.matchMedia("(prefers-color-scheme: dark)").matches ? "twilight" : "daylight");
  }

  window.addEventListener("storage", event => {
    if (event.key === themeKey && (event.newValue === "twilight" || event.newValue === "daylight")) {
      apply(event.newValue);
    }
  });

  if (!button) return;
  button.addEventListener("click", () => {
    const value = root.dataset.theme === "daylight" ? "twilight" : "daylight";
    apply(value);
    try { localStorage.setItem(themeKey, value); } catch { /* theme still applies for this visit */ }
  });
  button.hidden = false;
}

// Installer sizes in decimal units, as the visitor's own file manager shows them on macOS and Linux.
function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

// Every download control works from first paint: the buttons read "Download Cloudless" and open the latest
// release page. This only makes them more specific. The note under the hero button keeps a fixed height, so an
// answer from GitHub can fill it whenever it arrives without moving anything.
function setupDownload() {
  const buttons = Array.from(document.querySelectorAll("[data-download]"));
  const noteEl = document.querySelector("#download-note");
  const releasesPage = "https://github.com/aryarashid/cloudless/releases/latest";
  const releaseApi = "https://api.github.com/repos/aryarashid/cloudless/releases/latest";
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  const mobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1);

  const assetMatchers = {
    "mac-arm64": { pattern: /-mac-arm64\.dmg$/i, cta: "Download .dmg" },
    "mac-x64": { pattern: /-mac-x64\.dmg$/i, cta: "Download .dmg" },
    win: { pattern: /\.exe$/i, cta: "Download .exe" },
    linux: { pattern: /\.AppImage$/i, cta: "Download .AppImage" },
    android: { pattern: /-android-arm64\.apk$/i, cta: "Download .apk" }
  };

  function setLabel(text) {
    for (const button of buttons) {
      const label = button.querySelector(".label");
      if (label) label.textContent = text;
    }
  }
  function setHref(href) {
    for (const button of buttons) button.href = href;
  }
  function setNote(text) {
    if (noteEl) noteEl.textContent = text;
  }

  async function architecture() {
    try {
      const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
      if (data?.architecture === "arm") return "arm64";
      if (data?.architecture === "x86") return "x64";
    } catch { /* Safari and Firefox do not report the CPU architecture */ }
    return "unknown";
  }

  // `detail` names the build in the note once the release is known. `note` is a fixed note that does not
  // depend on the release.
  async function detectTarget() {
    if (/Android/i.test(navigator.userAgent)) {
      return { kind: "android", label: "Download for Android", note: "The Android app is separate and smaller. It does chat and charts only." };
    }
    // No iOS build ships on GitHub Releases, so send iPhone and iPad visitors to the downloads table.
    if (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)) {
      return { kind: "ios", label: "See iPhone & iPad options", note: "No iPhone or iPad build is published. MIT licensed." };
    }
    if (mobile) return { kind: "other", label: "Get Cloudless" };
    if (/Mac/i.test(platform)) {
      const arch = await architecture();
      if (arch === "x64") return { kind: "mac-x64", label: "Download for Mac (Intel)", detail: "Intel Macs" };
      if (arch === "arm64") return { kind: "mac-arm64", label: "Download for Mac", detail: "Apple Silicon" };
      return { kind: "mac-unknown", label: "Download for Mac", detail: "Apple Silicon and Intel Macs" };
    }
    if (/Win/i.test(platform)) return { kind: "win", label: "Download for Windows", detail: "Windows (64-bit)" };
    if (/Linux/i.test(platform)) {
      const arch = await architecture();
      if (arch === "arm64" || /aarch64|arm64/i.test(navigator.userAgent)) {
        return { kind: "linux-arm", label: "View Linux releases", note: "No Linux ARM64 build is published. MIT licensed." };
      }
      return { kind: "linux", label: "Download for Linux", detail: "Linux (x86_64)" };
    }
    return { kind: "other", label: "Get Cloudless for desktop" };
  }

  const allowedDownloadPrefix = "https://github.com/aryarashid/cloudless/releases/download/";
  const allowedReleasePrefix = "https://github.com/aryarashid/cloudless/releases/";
  const safeDownloadUrl = url => typeof url === "string" && url.startsWith(allowedDownloadPrefix) ? url : null;
  const safeReleaseUrl = url => typeof url === "string" && url.startsWith(allowedReleasePrefix) ? url : null;

  function findAsset(assets, kind) {
    const matcher = assetMatchers[kind];
    if (!matcher) return null;
    return assets.find(asset => matcher.pattern.test(asset.name || "") && safeDownloadUrl(asset.browser_download_url)) || null;
  }

  detectTarget().then(async target => {
    const jumpToPlatforms = target.kind === "mac-unknown" || target.kind === "linux-arm" || target.kind === "ios";
    setHref(jumpToPlatforms ? "#releases" : releasesPage);
    setLabel(target.label);
    if (target.note) setNote(target.note);

    try {
      const response = await fetch(releaseApi, { headers: { Accept: "application/vnd.github+json" } });
      if (!response.ok) return;
      const release = await response.json();
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const tag = typeof release.tag_name === "string" ? release.tag_name.slice(0, 24) : "";
      const releaseUrl = safeReleaseUrl(release.html_url);
      let note = tag ? (target.detail ? `${tag} for ${target.detail}. MIT licensed.` : `${tag}, the latest release. MIT licensed.`) : "";

      if (!jumpToPlatforms) {
        const primary = findAsset(assets, target.kind);
        const primaryUrl = safeDownloadUrl(primary?.browser_download_url);
        if (primaryUrl) {
          setHref(primaryUrl);
          const size = formatSize(primary?.size);
          if (tag && size && target.detail) note = `${tag} for ${target.detail}, ${size}. MIT licensed.`;
        } else if (releaseUrl) {
          setHref(releaseUrl);
          if (target.kind !== "other") setLabel("View the latest release");
        }
      }
      if (note && !target.note) setNote(note);

      for (const anchor of document.querySelectorAll(".platform-link[data-platform]")) {
        const kind = anchor.dataset.platform;
        const label = anchor.querySelector(".dl-label");
        const asset = findAsset(assets, kind);
        const assetUrl = safeDownloadUrl(asset?.browser_download_url);
        if (assetUrl) {
          anchor.href = assetUrl;
          const size = formatSize(asset?.size);
          if (label && assetMatchers[kind]) label.textContent = size ? `${assetMatchers[kind].cta} (${size})` : assetMatchers[kind].cta;
        } else if (releaseUrl) {
          anchor.href = releaseUrl;
          if (label) label.textContent = "View release";
        }
      }
    } catch {
      /* Offline or rate-limited: every link keeps its fallback, the latest release page. */
    }
  }).catch(() => { /* The controls keep their fallbacks. */ });
}

// Once the page's own download buttons are out of view, the top bar's Download fills in, so the main action
// is never the faintest control on the screen.
function setupNavAction() {
  const masthead = document.querySelector(".masthead");
  const targets = document.querySelectorAll("[data-download]");
  if (!masthead || !targets.length || !("IntersectionObserver" in window)) return;
  const inView = new Set();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) inView.add(entry.target);
      else inView.delete(entry.target);
    }
    masthead.classList.toggle("is-past-action", inView.size === 0 && window.scrollY > 0);
  }, { rootMargin: "-72px 0px 0px 0px" });
  for (const target of targets) observer.observe(target);
}

// The top bar gains its rule once the page scrolls under it.
function setupMasthead() {
  const masthead = document.querySelector(".masthead");
  if (!masthead) return;
  let queued = false;
  function update() {
    queued = false;
    masthead.classList.toggle("is-scrolled", window.scrollY > 4);
  }
  window.addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(update);
  }, { passive: true });
  update();
}

// Stills further down the page fade in once they have loaded. Any still that is already there stays as it is.
function setupStills() {
  for (const img of document.querySelectorAll('img.still[loading="lazy"]')) {
    const show = () => img.classList.add("is-in");
    if (img.complete && (img.naturalWidth > 0 || img.currentSrc)) {
      show();
      continue;
    }
    img.addEventListener("load", show, { once: true });
    img.addEventListener("error", show, { once: true });
  }
  root.classList.add("fade");
}

// A Copy button on each command. It shows only where the browser lets the page write to the clipboard.
function setupCopy() {
  if (!navigator.clipboard?.writeText) return;
  const status = document.querySelector("#copy-status");
  for (const button of document.querySelectorAll(".cmd .copy")) {
    const code = button.closest(".cmd")?.querySelector("code");
    const label = button.querySelector(".copy-label");
    if (!code || !label) continue;
    const text = code.textContent.trim();
    let timer = 0;
    button.setAttribute("aria-label", `Copy ${text}`);
    button.addEventListener("click", async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(text);
        button.classList.add("is-done");
        label.textContent = "Copied";
        if (status) status.textContent = "Copied the command.";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        if (status) status.textContent = "Could not copy. The command is selected, so copy it with the keyboard.";
      }
      timer = setTimeout(() => {
        button.classList.remove("is-done");
        label.textContent = "Copy";
        if (status) status.textContent = "";
      }, 2000);
    });
    button.hidden = false;
  }
}

setupTheme();
setupDownload();
setupNavAction();
setupMasthead();
setupStills();
setupCopy();
