"use strict";

// Cloudless site script. It runs the theme toggle, fills the download links from the latest GitHub release, adds
// Copy buttons to the commands, and keeps the request count in the footer. The two skies are sky.js, and the
// rest of the page's motion is motion.js. The page works without any of them.

const root = document.documentElement;
const themeKey = "cloudless-site-theme";

// Two toggles share one state: the button in the top bar, and the sun in each sky (sky.js). Every change goes
// through apply(), and sky.js gets the same functions through window.cloudlessTheme. When a sky is on screen, the
// button hands the change to it, so the sun crosses the horizon and the theme flips as it does.
function setupTheme() {
  const buttons = Array.from(document.querySelectorAll("[data-theme-toggle]"));
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  let fadeTimer = 0;

  function syncControls(night) {
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(night));
      if (button.classList.contains("theme")) button.title = night ? "Switch to light theme" : "Switch to dark theme";
    }
  }

  // Every change after the first fades the page's colours over 300 ms (see .theme-fade in styles.css), unless the
  // visitor asks for less motion.
  function apply(value, first = false) {
    const night = value === "twilight";
    const next = night ? "twilight" : "daylight";
    if (!first && !reduce.matches && root.dataset.theme !== next) {
      root.classList.add("theme-fade");
      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(() => root.classList.remove("theme-fade"), 400);
    }
    root.dataset.theme = next;
    for (const meta of metas) meta.content = night ? "#111113" : "#FFFFFF";
    syncControls(night);
  }

  // The theme follows the system. A pick from a toggle or the sun lasts for this tab's visit only (sessionStorage),
  // and the system changing its theme ends it, so the page never stays stuck on a choice made long ago.
  let saved = null;
  try { saved = sessionStorage.getItem(themeKey); } catch { /* ignore storage restrictions */ }
  if (saved === "twilight" || saved === "daylight") apply(saved, true);
  else apply(darkQuery.matches ? "twilight" : "daylight", true);

  darkQuery.addEventListener?.("change", event => {
    try { sessionStorage.removeItem(themeKey); } catch { /* ignore storage restrictions */ }
    const next = event.matches ? "twilight" : "daylight";
    window.cloudlessSky?.show(next);
    apply(next);
  });

  function save(value) {
    try { sessionStorage.setItem(themeKey, value); } catch { /* theme still applies for this page */ }
  }

  window.cloudlessTheme = { apply, save, syncControls };

  for (const button of buttons) {
    button.addEventListener("click", () => {
      const sky = window.cloudlessSky;
      const now = sky?.heading() || root.dataset.theme;
      const value = now === "daylight" ? "twilight" : "daylight";
      save(value);
      if (sky?.go(value)) {
        syncControls(value === "twilight");
        return;
      }
      apply(value);
    });
    button.hidden = false;
  }
}

// Installer sizes in decimal units, as the visitor's own file manager shows them on macOS and Linux.
function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

// Every download control works from first paint with direct verified v2.7.21 installers. With scripts on,
// the head script sets the OS-aware CTA immediately, and this refines Chromium architecture detection,
// highlights the matching row in #releases, and upgrades links automatically when a newer release ships.
function setupDownload() {
  const shared = window.cloudlessDownload;
  if (!shared) return;
  const buttons = Array.from(document.querySelectorAll("[data-download]"));
  const noteEl = document.querySelector("#download-note");
  const releaseApi = "https://api.github.com/repos/aryarashid/cloudless/releases/latest";

  const assetMatchers = {
    "mac-arm64": { pattern: /-mac-arm64\.dmg$/i, cta: "Download .dmg" },
    "mac-x64": { pattern: /-mac-x64\.dmg$/i, cta: "Download .dmg" },
    win: { pattern: /\.exe$/i, cta: "Download .exe" },
    linux: { pattern: /\.AppImage$/i, cta: "Download .AppImage" },
    android: { pattern: /-android-arm64\.apk$/i, cta: "Download .apk" },
    checksums: { pattern: /^SHA256SUMS\.txt$/i, cta: "SHA256SUMS.txt" }
  };

  function setHref(href, downloadLabel, iconId = "#i-download") {
    for (const button of buttons) {
      button.href = href;
      if (!downloadLabel) continue;
      const label = button.querySelector(".label");
      const icon = button.querySelector("use");
      if (label) label.textContent = downloadLabel;
      if (icon) icon.setAttribute("href", iconId);
    }
  }
  function setNote(text) {
    if (noteEl && text) noteEl.textContent = text;
  }

  function markPlatformRow(assetKey) {
    for (const anchor of document.querySelectorAll(".platform-link[data-platform]")) {
      const match = Boolean(assetKey) && anchor.dataset.platform === assetKey;
      anchor.classList.toggle("dl--match", match);
      const row = anchor.closest("tr");
      if (!row) continue;
      row.classList.toggle("is-match", match);
      if (match) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
  }

  async function architecture() {
    try {
      const data = await navigator.userAgentData?.getHighEntropyValues?.(["architecture"]);
      if (data?.architecture === "arm") return "arm64";
      if (data?.architecture === "x86") return "x64";
    } catch { /* Safari and Firefox do not report the CPU architecture */ }
    return "unknown";
  }

  // Refine Chromium CPU hints; Safari and Firefox stay on mac-any (Apple Silicon direct + Intel link beside it).
  async function resolve() {
    let kind = root.dataset.target;
    let target = shared.targets[kind] || shared.targets.desktop;
    if (kind === "mac") {
      const arch = await architecture();
      if (arch === "arm64") {
        kind = "mac-arm64";
      } else if (arch === "x64") {
        kind = "mac-x64";
      } else {
        kind = "mac-any";
      }
      root.dataset.target = kind;
      shared.decorate();
      target = shared.targets[kind] || shared.targets.desktop;
    }
    // Chromium on Linux ARM reports x86_64 in its user agent, and only its CPU hint says otherwise.
    if (kind === "linux" && await architecture() === "arm64") {
      kind = "linux-arm";
      root.dataset.target = kind;
      shared.decorate();
      target = shared.targets[kind];
    }
    markPlatformRow(!target.jump ? target.asset : null);
    return { target, asset: target.asset };
  }

  const allowedDownloadPrefix = "https://github.com/aryarashid/cloudless/releases/download/";
  const allowedReleasePrefix = "https://github.com/aryarashid/cloudless/releases/";
  const safeDownloadUrl = url => typeof url === "string" && url.startsWith(allowedDownloadPrefix) ? url : null;

  function findAsset(assets, kind) {
    const matcher = assetMatchers[kind];
    if (!matcher) return null;
    return assets.find(asset => matcher.pattern.test(asset.name || "") && safeDownloadUrl(asset.browser_download_url)) || null;
  }

  resolve().then(async ({ target, asset }) => {
    try {
      const response = await fetch(releaseApi, { headers: { Accept: "application/vnd.github+json" } });
      if (!response.ok) return;
      const release = await response.json();
      // Cached responses can lag a site deploy. Never replace a verified installer with an older build.
      const tag = release.tag_name;
      if (release.draft || release.prerelease || typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag)) return;
      if (tag.localeCompare(shared.releaseTag, "en", { numeric: true }) < 0) return;
      const releaseUrl = allowedReleasePrefix + "tag/" + tag;
      if (release.html_url !== releaseUrl || !Array.isArray(release.assets)) return;
      const assets = release.assets.filter(file => file && (!file.state || file.state === "uploaded") &&
        file.browser_download_url === allowedDownloadPrefix + tag + "/" + file.name);
      const isNewer = tag !== shared.releaseTag;
      for (const el of document.querySelectorAll("[data-release-tag]")) el.textContent = tag;

      if (!target.jump && !target.store) {
        const primary = findAsset(assets, asset);
        const primaryUrl = safeDownloadUrl(primary?.browser_download_url);
        if (primaryUrl) {
          setHref(primaryUrl, target.label, "#i-download");
          const size = formatSize(primary?.size);
          if (typeof shared.formatNote === "function") {
            setNote(shared.formatNote(target, tag, size));
          }
        } else if (isNewer) {
          setHref(releaseUrl, "View release on GitHub", "#i-arrow");
          if (typeof shared.formatNote === "function") {
            setNote(shared.formatNote(target, tag, ""));
          }
        }
      } else if (!target.note && typeof shared.formatNote === "function") {
        setNote(shared.formatNote(target, tag, ""));
      }

      for (const anchor of document.querySelectorAll(".platform-link[data-platform]")) {
        const kind = anchor.dataset.platform;
        const label = anchor.querySelector(".dl-label");
        const file = findAsset(assets, kind);
        const fileUrl = safeDownloadUrl(file?.browser_download_url);
        if (fileUrl) {
          anchor.href = fileUrl;
          anchor.querySelector("use")?.setAttribute("href", "#i-download");
          const size = formatSize(file?.size);
          if (label && assetMatchers[kind]) label.textContent = size ? `${assetMatchers[kind].cta} (${size})` : assetMatchers[kind].cta;
        } else if (isNewer) {
          anchor.href = releaseUrl;
          anchor.querySelector("use")?.setAttribute("href", "#i-arrow");
          if (label) label.textContent = "View release on GitHub";
        }
      }
      // The direct downloads at the end of the page get the same files, with their sizes.
      for (const anchor of document.querySelectorAll("a.platform[data-asset]")) {
        const file = findAsset(assets, anchor.dataset.asset);
        const fileUrl = safeDownloadUrl(file?.browser_download_url);
        const small = anchor.querySelector("small");
        if (fileUrl) {
          anchor.href = fileUrl;
          const size = formatSize(file?.size);
          if (small && size) small.textContent = size;
        } else if (isNewer) {
          anchor.href = releaseUrl;
          if (small) small.textContent = "On GitHub";
        }
      }
      // The hero's Intel Mac link, shown beside the Apple Silicon button when the browser hides the chip.
      const altLink = document.querySelector("[data-download-alt] a[data-asset]");
      if (altLink) {
        const file = findAsset(assets, altLink.dataset.asset);
        const fileUrl = safeDownloadUrl(file?.browser_download_url);
        const sizeEl = altLink.querySelector("[data-download-alt-size]");
        if (fileUrl) {
          altLink.href = fileUrl;
          const size = formatSize(file?.size);
          if (sizeEl && size) sizeEl.textContent = size;
        } else if (isNewer) {
          altLink.href = releaseUrl;
          if (sizeEl) sizeEl.textContent = "on GitHub";
        }
      }
      const checksums = findAsset(assets, "checksums");
      const checksumsUrl = safeDownloadUrl(checksums?.browser_download_url) || (isNewer ? releaseUrl : null);
      if (checksumsUrl) {
        for (const anchor of document.querySelectorAll("a[data-checksums]")) {
          anchor.href = checksumsUrl;
        }
      }
    } catch {
      /* Offline or rate-limited: every link keeps its verified direct v2.7.21 installer URL. */
    }
  }).catch(() => { /* The controls keep their verified direct v2.7.21 installer URLs. */ });
}

// A Copy button on each command. It shows only where the browser lets the page write to the clipboard.
function setupCopy() {
  if (!navigator.clipboard?.writeText) return;
  const status = document.querySelector("#copy-status");
  let statusTimer = 0;
  let statusFrame = 0;
  function announce(message) {
    if (!status) return;
    clearTimeout(statusTimer);
    cancelAnimationFrame(statusFrame);
    status.textContent = "";
    statusFrame = requestAnimationFrame(() => {
      statusFrame = 0;
      status.textContent = message;
    });
    statusTimer = setTimeout(() => { status.textContent = ""; }, 2000);
  }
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
        announce(`Copied ${text}.`);
      } catch {
        const range = document.createRange();
        range.selectNodeContents(code);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        announce("Could not copy. The command is selected, so copy it with the keyboard.");
      }
      timer = setTimeout(() => {
        button.classList.remove("is-done");
        label.textContent = "Copy";
      }, 2000);
    });
    button.hidden = false;
  }
}

function setupNavigation() {
  const toggle = document.querySelector(".nav-toggle");
  const links = document.querySelector("#nav-links");
  if (!toggle || !links) return;
  const isOpen = () => toggle.getAttribute("aria-expanded") === "true";
  const close = () => toggle.setAttribute("aria-expanded", "false");
  function dismiss(event) {
    if (isOpen() && !toggle.contains(event.target) && !links.contains(event.target)) close();
  }
  toggle.hidden = false;
  toggle.addEventListener("click", () => toggle.setAttribute("aria-expanded", String(!isOpen())));
  links.addEventListener("click", close);
  document.addEventListener("pointerdown", dismiss);
  document.addEventListener("focusin", dismiss);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && isOpen()) {
      close();
      toggle.focus();
    }
  });
  window.matchMedia("(max-width: 860px)").addEventListener?.("change", close);
}

// Both interactive skies are below the app tour. Wait to load WebGL until a visitor approaches either one.
function setupSkies() {
  const skies = document.querySelectorAll("[data-sky]");
  if (!skies.length) return;
  function load() {
    const script = document.createElement("script");
    script.src = "./sky.js";
    script.onerror = () => root.classList.add("no-gl", "sky-off");
    document.head.append(script);
  }
  if (!("IntersectionObserver" in window)) return load();
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    load();
  }, { rootMargin: "1000px 0px" });
  skies.forEach(sky => observer.observe(sky));
}

setupTheme();
setupNavigation();
setupSkies();
setupDownload();
setupCopy();

// The request ledger in the footer: the browser's own count of what this page has loaded while it was read,
// split into this site and everywhere else. It reads the Resource Timing record, so it counts the release check
// above like any other request, and it keeps counting as late pictures arrive. Nothing here is sent anywhere.
(function setupLedger() {
  const box = typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector("[data-ledger]") : null;
  if (!box || typeof performance === "undefined" || typeof performance.getEntriesByType !== "function" || typeof location === "undefined" || typeof URL !== "function") return;
  const countEl = box.querySelector("[data-ledger-count]");
  const textEl = box.querySelector("[data-ledger-text]");
  const hostsEl = box.querySelector("[data-ledger-hosts]");
  const ownEl = box.querySelector("[data-ledger-own]");
  if (!countEl || !textEl || !hostsEl || !ownEl) return;

  // Why this page talks to a host that is not its own. A host with no entry here is listed with no reason.
  const reasons = { "api.github.com": "to check for a newer release" };
  const maxHosts = 6;
  const seen = new Set();
  const others = new Map();
  let own = 0;
  let queued = false;
  let shown = "";

  function add(entry) {
    const key = `${entry.entryType}|${entry.name}|${entry.startTime}`;
    if (seen.has(key)) return;
    seen.add(key);
    let url;
    try {
      url = new URL(entry.name, location.href);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (url.host === location.host) own += 1;
    else others.set(url.host, (others.get(url.host) || 0) + 1);
  }

  function addAll(entries) {
    for (const entry of entries) add(entry);
  }

  function render() {
    queued = false;
    const hosts = Array.from(others).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const total = hosts.reduce((sum, host) => sum + host[1], 0);
    const state = `${own}|${hosts.map(host => host.join(":")).join(",")}`;
    if (state === shown) return;
    shown = state;

    countEl.textContent = String(total);
    textEl.textContent = total === 1
      ? "request from this page went to another site."
      : hosts.length > 1
        ? "requests from this page went to other sites."
        : "requests from this page went to another site.";

    const items = hosts.slice(0, maxHosts).map(([host, count]) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.className = "ledger-host";
      name.textContent = host;
      item.append(name);
      const notes = [];
      if (count > 1) notes.push(`${count} requests`);
      if (reasons[host]) notes.push(reasons[host]);
      if (notes.length) {
        const note = document.createElement("span");
        note.textContent = notes.join(", ");
        item.append(" ", note);
      }
      return item;
    });
    if (hosts.length > maxHosts) {
      const more = document.createElement("li");
      more.textContent = `and ${hosts.length - maxHosts} more`;
      items.push(more);
    }
    hostsEl.replaceChildren(...items);

    ownEl.textContent = `${own} ${own === 1 ? "file" : "files"} came from ${location.host}, this site.`;
    box.hidden = false;
  }

  function schedule() {
    if (queued) return;
    queued = true;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(render);
    else render();
  }

  // The page itself, then everything it has asked for so far.
  addAll(performance.getEntriesByType("navigation"));
  addAll(performance.getEntriesByType("resource"));
  render();

  if (typeof PerformanceObserver === "function") {
    try {
      new PerformanceObserver(list => {
        addAll(list.getEntries());
        schedule();
      }).observe({ type: "resource", buffered: true });
    } catch { /* An older browser: the count stays as it was when this script ran. */ }
  }
})();
