"use strict";

// Mirrors the desktop catalog's four default trios and GGUF download sizes.
const models = {
  mini: { name: "Qwen 3.5", size: "0.8B", bytes: 532517120 },
  swift: { name: "Qwen 3.5", size: "2B", bytes: 1280835840 },
  everyday: { name: "Qwen 3.5", size: "4B", bytes: 2740937888 },
  gemma: { name: "Gemma 4", size: "E4B", bytes: 4977171584 },
  plus: { name: "Qwen 3.5", size: "9B", bytes: 5680522464 },
  gemmaMoe: { name: "Gemma 4", size: "26B-A4B MoE", bytes: 16947541728 },
  max: { name: "Qwen 3.5", size: "35B-A3B MoE", bytes: 22016023168 }
};

const macEngine = "Apple MLX / Metal";
const profiles = {
  compact: { trio: ["mini", "swift", "everyday"], engine: macEngine, bandwidth: [15, 35] },
  standard: { trio: ["swift", "gemma", "plus"], engine: "CUDA / ROCm / Vulkan¹", bandwidth: [12, 48] },
  performance: { trio: ["swift", "plus", "gemmaMoe"], engine: macEngine, bandwidth: [40, 90] },
  workstation: { trio: ["swift", "gemmaMoe", "max"], engine: macEngine, bandwidth: [70, 140] }
};

function setupMachineGuide() {
  const group = document.querySelector(".machine-pills");
  const result = document.querySelector("#machine-result");
  const roles = ["Fast", "Balanced", "Smart"];
  const descriptions = ["Short questions and quick rewrites", "Everyday writing, charts, and code", "Longer reasoning and complex tasks"];

  function select(button) {
    const profile = profiles[button.dataset.tier];
    const trio = profile.trio.map(id => models[id]);
    const diskGB = trio.reduce((total, model) => total + model.bytes, 0) / 1e9;
    // Illustrative memory-bandwidth model for dense, batch-one Fast decoding.
    const speed = profile.bandwidth.map(rate => Math.round(rate / (trio[0].bytes / 1e9)));
    const cards = trio.map((model, i) => `
      <div class="model ${roles[i].toLowerCase()}">
        <div class="model-role"><i class="role-glyph" aria-hidden="true"></i>${roles[i]}</div>
        <h3>${model.name} <span>${model.size}</span></h3>
        <p>${descriptions[i]}</p>
      </div>`).join("");
    const engineNote = button.dataset.tier === "standard"
      ? "¹ PC acceleration depends on the GPU and driver. Apple Silicon uses MLX or Metal. CPU fallback is available. "
      : "Cloudless uses MLX when available, with Metal as the fallback. ";
    result.innerHTML = `
      <div class="models">${cards}</div>
      <dl class="specs">
        <div><dt>Acceleration</dt><dd>${profile.engine}</dd></div>
        <div><dt>Fast model estimate</dt><dd>~${speed.join("–")} tokens/s</dd></div>
        <div><dt>Three model files</dt><dd>~${diskGB.toFixed(1)} GB</dd></div>
      </dl>
      <p class="estimate">${engineNote}Speed is an illustration using ${profile.bandwidth.join("–")} GB/s of effective bandwidth divided by the Fast model’s file size. Actual speed varies by chip and context. Disk estimates cover GGUF text weights only. Low disk space can change the picks.</p>`;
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
    themeColor.content = night ? "#0A0E17" : "#FAF7F2";
    button.setAttribute("aria-pressed", String(night));
    button.title = night ? "Switch to Daylight" : "Switch to Twilight";
  }

  try { apply(localStorage.getItem(key)); } catch { apply("daylight"); }
  button.addEventListener("click", () => {
    const value = document.documentElement.dataset.theme === "daylight" ? "twilight" : "daylight";
    apply(value);
    try { localStorage.setItem(key, value); } catch { /* Theme still applies for this visit. */ }
  });
  window.addEventListener("storage", event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  button.hidden = false;
}

function setupDownload() {
  const link = document.querySelector("#download");
  const note = document.querySelector("#download-note");
  const releasesPage = "https://github.com/aryarashid/cloudless/releases/latest";
  const releaseApi = "https://api.github.com/repos/aryarashid/cloudless/releases/latest";
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  const mobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1);

  const labelEl = link.querySelector("span");
  function setButton(href, label, noteText) {
    link.href = href;
    labelEl.textContent = label;
    note.textContent = noteText;
  }

  async function detectTarget() {
    if (mobile) return { kind: "other", label: "Get Cloudless for desktop", detail: "Desktop installers" };
    if (/Mac/i.test(platform)) {
      let arch = "arm64";
      try {
        const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
        if (data?.architecture === "x86") arch = "x64";
      } catch { /* Safari/Firefox conceal CPU arch; default to Apple Silicon. */ }
      return arch === "x64"
        ? { kind: "mac-x64", label: "Download for Mac (Intel)", detail: "Intel Mac", pattern: /-mac-x64\.dmg$/i }
        : { kind: "mac-arm64", label: "Download for Mac", detail: "Apple Silicon", pattern: /-mac-arm64\.dmg$/i, fallbackPattern: /\.dmg$/i };
    }
    if (/Win/i.test(platform)) {
      return { kind: "win", label: "Download for Windows", detail: "Windows", pattern: /\.exe$/i };
    }
    if (/Linux/i.test(platform)) {
      return { kind: "linux", label: "Download for Linux", detail: "Linux", pattern: /\.AppImage$/i };
    }
    return { kind: "other", label: "Get Cloudless for desktop", detail: "Desktop installers" };
  }

  detectTarget().then(async target => {
    const baseNote = `${target.detail} · Free · MIT licensed`;
    setButton(releasesPage, target.label, baseNote);
    if (!target.pattern) return;
    try {
      const response = await fetch(releaseApi, { headers: { Accept: "application/vnd.github+json" } });
      if (!response.ok) return;
      const release = await response.json();
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const matched = assets.find(asset => target.pattern.test(asset.name || ""))
        || (target.fallbackPattern ? assets.find(asset => target.fallbackPattern.test(asset.name || "")) : null);
      const version = typeof release.tag_name === "string" && release.tag_name ? `${release.tag_name} · ` : "";
      if (matched?.browser_download_url) {
        setButton(matched.browser_download_url, target.label, `${version}${baseNote}`);
      } else {
        setButton(release.html_url || releasesPage, `View ${target.detail} releases`, `${version}Desktop installers · Free · MIT licensed`);
      }
    } catch { /* Offline or rate-limited: keep the /releases/latest fallback. */ }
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
    const image = slide.querySelector(".capture");
    const update = () => { image.classList.toggle("loaded", image.naturalWidth > 0); };
    image.addEventListener("load", update);
    image.addEventListener("error", update);
    update();
  });

  tabs.forEach((tab, i) => tab.addEventListener("click", () => select(i)));
  tablist.addEventListener("keydown", event => {
    const next = { ArrowRight: (current + 1) % tabs.length,
      ArrowLeft: (current + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 };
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
    image.addEventListener("load", () => image.classList.add("loaded"));
    image.addEventListener("error", () => image.classList.remove("loaded"));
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
