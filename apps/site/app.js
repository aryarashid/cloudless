"use strict";

function setupTheme() {
  const button = document.querySelector(".theme");
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const key = "cloudless-site-theme";

  function apply(value) {
    const night = value === "twilight";
    document.documentElement.dataset.theme = night ? "twilight" : "daylight";
    if (themeColor) themeColor.content = night ? "#111113" : "#FFFFFF";
    button.setAttribute("aria-pressed", String(night));
    button.title = night ? "Switch to light theme" : "Switch to dark theme";
  }

  let saved = null;
  try { saved = localStorage.getItem(key); } catch { /* ignore storage restrictions */ }
  if (saved === "twilight" || saved === "daylight") {
    apply(saved);
  } else {
    apply(window.matchMedia("(prefers-color-scheme: dark)").matches ? "twilight" : "daylight");
  }

  button.addEventListener("click", () => {
    const value = document.documentElement.dataset.theme === "daylight" ? "twilight" : "daylight";
    apply(value);
    try { localStorage.setItem(key, value); } catch { /* theme still applies for this visit */ }
  });

  window.addEventListener("storage", event => {
    if (event.key === key && (event.newValue === "twilight" || event.newValue === "daylight")) {
      apply(event.newValue);
    }
  });
  button.hidden = false;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  // A non-breaking space keeps the number and its unit on one line when a narrow table wraps the label.
  return mb >= 1000 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

function setupDownload() {
  const link = document.querySelector("#download");
  const labelEl = link.querySelector("span");
  const versionEl = document.querySelector("#download-version");
  const platformEl = document.querySelector("#download-platform");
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

  async function detectTarget() {
    if (/Android/i.test(navigator.userAgent)) {
      return { kind: "android", label: "Download for Android", detail: "Android (ARM64)" };
    }
    // No iOS build ships on GitHub Releases, so send iPhone and iPad visitors to the platform table.
    if (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)) {
      return { kind: "ios", label: "See iPhone & iPad options", detail: "iPhone & iPad (build from source)" };
    }
    if (mobile) return { kind: "other", label: "Get Cloudless", detail: "Desktop, iOS & Android" };
    if (/Mac/i.test(platform)) {
      let arch = "unknown";
      try {
        const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
        if (data?.architecture === "arm") arch = "arm64";
        else if (data?.architecture === "x86") arch = "x64";
      } catch { /* Safari and Firefox omit CPU architecture */ }
      if (arch === "x64") return { kind: "mac-x64", label: "Download for Mac (Intel)", detail: "Intel Mac" };
      if (arch === "arm64") return { kind: "mac-arm64", label: "Download for Mac", detail: "Apple Silicon" };
      return { kind: "mac-unknown", label: "Download for Mac", detail: "Apple Silicon or Intel" };
    }
    if (/Win/i.test(platform)) return { kind: "win", label: "Download for Windows", detail: "Windows (64-bit)" };
    if (/Linux/i.test(platform)) {
      let arch = "unknown";
      try {
        const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
        if (data?.architecture === "arm") arch = "arm64";
        else if (data?.architecture === "x86") arch = "x64";
      } catch { /* Firefox omits userAgentData */ }
      if (arch === "arm64" || /aarch64|arm64/i.test(navigator.userAgent)) {
        return { kind: "linux-arm", label: "View Linux releases", detail: "Linux ARM64 (build from source)" };
      }
      return { kind: "linux", label: "Download for Linux", detail: "Linux (x86_64)" };
    }
    return { kind: "other", label: "Get Cloudless for desktop", detail: "Desktop app" };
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
    link.href = jumpToPlatforms ? "#releases" : releasesPage;
    labelEl.textContent = target.label;
    platformEl.textContent = target.detail;

    try {
      const response = await fetch(releaseApi, { headers: { Accept: "application/vnd.github+json" } });
      if (!response.ok) return;
      const release = await response.json();
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const tag = typeof release.tag_name === "string" ? release.tag_name : "";
      const releaseUrl = safeReleaseUrl(release.html_url);
      if (tag) versionEl.textContent = tag;

      if (!jumpToPlatforms) {
        const primary = findAsset(assets, target.kind);
        const primaryUrl = safeDownloadUrl(primary?.browser_download_url);
        if (primaryUrl) {
          link.href = primaryUrl;
          const size = formatSize(primary?.size);
          if (size) platformEl.textContent = `${target.detail} (${size})`;
        } else if (releaseUrl) {
          link.href = releaseUrl;
          if (target.kind !== "other") labelEl.textContent = `View ${target.detail} release`;
        }
      }

      for (const anchor of document.querySelectorAll(".platform-link[data-platform]")) {
        const kind = anchor.dataset.platform;
        const asset = findAsset(assets, kind);
        const assetUrl = safeDownloadUrl(asset?.browser_download_url);
        if (assetUrl) {
          anchor.href = assetUrl;
          const size = formatSize(asset?.size);
          anchor.querySelector("span").textContent = size ? `${assetMatchers[kind].cta} (${size})` : assetMatchers[kind].cta;
        } else if (releaseUrl) {
          anchor.href = releaseUrl;
          anchor.querySelector("span").textContent = "View release";
        }
      }
    } catch { /* Offline or rate-limited: fallback links remain /releases/latest */ }
  });
}

function setupTour() {
  const tablist = document.querySelector(".tour-tabs");
  const tabs = Array.from(tablist.querySelectorAll("button"));
  const slides = tabs.map(tab => document.getElementById(tab.getAttribute("aria-controls")));
  const dialog = document.querySelector("dialog");
  const expanded = document.querySelector("#zoom-content");
  const expand = document.querySelector(".expand");
  let current = 0;

  function select(index, focus = false) {
    current = index;
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(index === i));
      tab.tabIndex = index === i ? 0 : -1;
      slides[i].hidden = index !== i;
    });
    if (focus) tabs[index].focus();
  }

  slides.forEach(slide => {
    slide.setAttribute("role", "tabpanel");
    slide.tabIndex = 0;
  });

  tabs.forEach((tab, i) => tab.addEventListener("click", () => select(i)));
  tablist.addEventListener("keydown", event => {
    const next = {
      ArrowRight: (current + 1) % tabs.length,
      ArrowLeft: (current + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1
    };
    if (Object.hasOwn(next, event.key)) {
      event.preventDefault();
      select(next[event.key], true);
    }
  });
  select(0);
  tablist.hidden = false;

  if (typeof dialog.showModal !== "function") return;
  expand.hidden = false;
  expand.addEventListener("click", () => {
    const board = slides[current].querySelector(".artboard").cloneNode(true);
    const image = board.querySelector(".capture");
    image.loading = "eager";
    document.querySelector("#zoom-title").textContent = slides[current].querySelector("strong").textContent;
    expanded.replaceChildren(board);
    dialog.showModal();
    dialog.querySelector("button").focus();
  });
  dialog.querySelector(".close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    }
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open) expanded.replaceChildren();
  });
}

setupTheme();
setupDownload();
setupTour();
