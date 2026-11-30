"use strict";

// Mirrors the desktop catalog's four default trios and GGUF download sizes (binary GiB, matching the app).
const models = {
  mini: { name: "Qwen 3.5", size: "0.8B", bytes: 532517120 },
  swift: { name: "Qwen 3.5", size: "2B", bytes: 1280835840 },
  everyday: { name: "Qwen 3.5", size: "4B", bytes: 2740937888 },
  gemma: { name: "Gemma 4", size: "E4B", bytes: 4977171584 },
  plus: { name: "Qwen 3.5", size: "9B", bytes: 5680522464 },
  gemmaMoe: { name: "Gemma 4", size: "26B-A4B MoE", bytes: 16947541728 },
  max: { name: "Qwen 3.5", size: "35B-A3B MoE", bytes: 22016023168 }
};

const profiles = {
  compact: {
    trio: ["mini", "swift", "everyday"],
    engine: "Metal / Vulkan / CPU",
    context: "4,096 tokens",
    note: "Fits comfortably on 8 GB machines while keeping RAM headroom for your browser and desktop apps."
  },
  standard: {
    trio: ["swift", "gemma", "plus"],
    engine: "MLX / Metal / CUDA / Vulkan",
    context: "8,192 tokens",
    note: "Balances instant replies on the 2B Fast model with Gemma 4 and Qwen 3.5 9B for charts, code, and reasoning."
  },
  performance: {
    trio: ["swift", "plus", "gemmaMoe"],
    engine: "MLX / Metal / CUDA / ROCm",
    context: "16,384 tokens",
    note: "Runs the Gemma 4 26B-A4B mixture-of-experts model locally while activating only 4B parameters per token."
  },
  workstation: {
    trio: ["swift", "gemmaMoe", "max"],
    engine: "MLX / Metal / CUDA / ROCm",
    context: "32,768 tokens",
    note: "Pairs Gemma 4 26B-A4B with Qwen 3.5 35B-A3B MoE for deep multi-file code and long reasoning sessions."
  }
};

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function formatGB(bytes) {
  const gb = bytes / GIB;
  return gb < 1 ? `${Math.round(bytes / MIB)} MB` : `${gb.toFixed(1)} GB`;
}

function setupMachineGuide() {
  const group = document.querySelector(".machine-pills");
  const result = document.querySelector("#machine-result");
  const roles = ["Fast", "Balanced", "Smart"];
  const descriptions = [
    "Short questions and quick rewrites",
    "Everyday writing, charts, and code",
    "Longer reasoning and complex tasks"
  ];

  function select(button) {
    const profile = profiles[button.dataset.tier];
    const trio = profile.trio.map(id => models[id]);
    const totalBytes = trio.reduce((sum, model) => sum + model.bytes, 0);
    const rows = trio.map((model, i) => `
      <li class="spec-row ${roles[i].toLowerCase()}">
        <span class="spec-role"><i class="spec-dot" aria-hidden="true"></i>${roles[i]}</span>
        <span class="spec-model">${model.name} <span>${model.size}</span></span>
        <span class="spec-desc">${descriptions[i]}</span>
        <span class="spec-size">${formatGB(model.bytes)}</span>
      </li>`).join("");

    result.innerHTML = `
      <div class="spec-sheet">
        <ul class="spec-rows">${rows}</ul>
        <dl class="spec-summary">
          <div><dt>Local acceleration</dt><dd>${profile.engine}</dd></div>
          <div><dt>Context window</dt><dd>${profile.context}</dd></div>
          <div><dt>Combined weight size</dt><dd>${formatGB(totalBytes)}</dd></div>
        </dl>
      </div>
      <p class="estimate">${profile.note} Apple Silicon uses Apple MLX when installed and falls back to the bundled native Metal engine; Windows and Linux auto-detect CUDA, ROCm, Vulkan, or CPU.</p>`;

    for (const option of group.querySelectorAll("button")) {
      option.setAttribute("aria-pressed", String(option === button));
    }
  }

  for (const button of group.querySelectorAll("button")) {
    button.addEventListener("click", () => select(button));
  }
  select(group.querySelector('[aria-pressed="true"]'));
  group.hidden = false;
  result.hidden = false;
}

function setupTheme() {
  const button = document.querySelector(".theme");
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const key = "cloudless-site-theme";

  function apply(value) {
    const night = value === "twilight";
    document.documentElement.dataset.theme = night ? "twilight" : "daylight";
    themeColor.content = night ? "#111214" : "#F5F6F4";
    button.setAttribute("aria-pressed", String(night));
    button.title = night ? "Switch to Clear Air light theme" : "Switch to Observatory dark theme";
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

function setAnchorIcon(anchor, symbolId) {
  const use = anchor.querySelector("use");
  if (use) use.setAttribute("href", `#${symbolId}`);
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

  // Exact platform matchers only — never serve an Intel DMG to Apple Silicon or vice versa.
  const assetMatchers = {
    "mac-arm64": { pattern: /-mac-arm64\.dmg$/i, cta: "Download .dmg" },
    "mac-x64": { pattern: /-mac-x64\.dmg$/i, cta: "Download .dmg" },
    win: { pattern: /\.exe$/i, cta: "Download .exe" },
    linux: { pattern: /\.AppImage$/i, cta: "Download .AppImage" }
  };

  async function detectTarget() {
    if (mobile) return { kind: "other", label: "Get Cloudless for desktop", detail: "Desktop app" };
    if (/Mac/i.test(platform)) {
      let arch = "unknown";
      try {
        const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
        if (data?.architecture === "arm") arch = "arm64";
        else if (data?.architecture === "x86") arch = "x64";
      } catch { /* Safari and Firefox omit CPU architecture */ }
      if (arch === "x64") return { kind: "mac-x64", label: "Download for Mac (Intel)", detail: "Intel Mac" };
      if (arch === "arm64") return { kind: "mac-arm64", label: "Download for Mac", detail: "Apple Silicon" };
      // When CPU arch is hidden, jump to the Downloads section where Apple Silicon and Intel sit side by side.
      return { kind: "mac-unknown", label: "Download for Mac", detail: "Apple Silicon or Intel" };
    }
    if (/Win/i.test(platform)) return { kind: "win", label: "Download for Windows", detail: "Windows" };
    if (/Linux/i.test(platform)) {
      let arch = "unknown";
      try {
        const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
        if (data?.architecture === "arm") arch = "arm64";
        else if (data?.architecture === "x86") arch = "x64";
      } catch { /* Firefox omits userAgentData */ }
      if (arch === "arm64" || /aarch64|arm64/i.test(navigator.userAgent)) {
        return { kind: "linux-arm", label: "View Linux releases", detail: "Linux (x86_64 AppImage)" };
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
    const jumpToPlatforms = target.kind === "mac-unknown" || target.kind === "linux-arm";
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
          anchor.querySelector("span").textContent = assetMatchers[kind].cta;
          setAnchorIcon(anchor, "i-download");
        } else if (releaseUrl) {
          anchor.href = releaseUrl;
          anchor.querySelector("span").textContent = "View release";
          setAnchorIcon(anchor, "i-arrow");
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
    if (image.complete && image.naturalWidth > 0) {
      image.classList.add("loaded");
    } else {
      image.addEventListener("load", () => image.classList.add("loaded"), { once: true });
    }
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
setupMachineGuide();
