"use strict";

// Cloudless site script. It runs the theme toggle and the product stills that follow it, closes the narrow-width
// menu after a choice, fills the download links from the latest GitHub release, and adds small touches: the top
// bar's rule on scroll, the reading sun on that rule, stills that fade in as they arrive, and Copy buttons on the
// commands. The sky at the top is sky.js. The page works without either.

const root = document.documentElement;
const themeKey = "cloudless-site-theme";

// Each <picture> lists its Twilight files behind a prefers-color-scheme query, so they work with scripts off.
// The toggle can disagree with the system, so point those sources at the chosen theme instead.
function syncStills(night) {
  for (const source of document.querySelectorAll("source[data-dark]")) {
    source.media = night ? source.dataset.dark : "not all";
  }
}

// The app picture under the hero crossfades when the theme changes. A copy of the still on screen, already
// loaded, lies over it while the other theme's file loads, then fades out. Nothing loads early, and the copy sits
// inside the window's own box, so nothing moves. Only the picture in view does this.
function holdHeroStill() {
  const img = Array.from(document.querySelectorAll("#interface img.still")).find(el => el.getClientRects().length);
  const frame = img?.closest(".window");
  if (!img || !frame || !img.complete || !img.currentSrc) return;
  const box = img.getBoundingClientRect();
  if (box.bottom <= 0 || box.top >= window.innerHeight) return;
  frame.querySelector(".still-ghost")?.remove();

  const ghost = new Image();
  ghost.className = "still-ghost";
  ghost.alt = "";
  ghost.setAttribute("aria-hidden", "true");
  ghost.src = img.currentSrc;
  ghost.style.left = `${img.offsetLeft}px`;
  ghost.style.top = `${img.offsetTop}px`;
  ghost.style.width = `${img.offsetWidth}px`;
  ghost.style.height = `${img.offsetHeight}px`;
  frame.append(ghost);

  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    ghost.classList.add("is-out");
    ghost.addEventListener("transitionend", () => ghost.remove(), { once: true });
    setTimeout(() => ghost.remove(), 600);
  };
  img.addEventListener("load", release, { once: true });
  img.addEventListener("error", release, { once: true });
  setTimeout(release, 2000);
}

// Two toggles share one state: the one in the top bar, and the one in the menu at narrow widths. The sun in the
// sky is a third (sky.js). Every change goes through apply(), and sky.js gets the same functions through
// window.cloudlessTheme. When the sky is on screen, a toggle hands the change to it, so the sun crosses the
// horizon and the theme flips as it does.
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
      holdHeroStill();
    }
    root.dataset.theme = next;
    for (const meta of metas) meta.content = night ? "#111113" : "#FFFFFF";
    syncStills(night);
    syncControls(night);
  }

  let saved = null;
  try { saved = localStorage.getItem(themeKey); } catch { /* ignore storage restrictions */ }
  let userPinned = saved === "twilight" || saved === "daylight";
  if (userPinned) {
    apply(saved, true);
  } else {
    apply(darkQuery.matches ? "twilight" : "daylight", true);
  }

  darkQuery.addEventListener?.("change", event => {
    if (userPinned) return;
    const next = event.matches ? "twilight" : "daylight";
    window.cloudlessSky?.show(next);
    apply(next);
  });

  window.addEventListener("storage", event => {
    if (event.key !== themeKey) return;
    if (event.newValue === "twilight" || event.newValue === "daylight") {
      userPinned = true;
      window.cloudlessSky?.show(event.newValue);
      apply(event.newValue);
    } else if (event.newValue === null) {
      userPinned = false;
      const next = darkQuery.matches ? "twilight" : "daylight";
      window.cloudlessSky?.show(next);
      apply(next);
    }
  });

  function save(value) {
    userPinned = true;
    try { localStorage.setItem(themeKey, value); } catch { /* theme still applies for this visit */ }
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

// The narrow-width menu is a plain <details>, so it opens and closes with scripts off. This adds what a menu is
// expected to do: close after a link is chosen, on Escape, and on a click anywhere else.
function setupMenu() {
  const menu = document.querySelector(".menu");
  if (!menu) return;
  const masthead = document.querySelector(".masthead");
  const syncMastHeight = () => {
    if (masthead) root.style.setProperty("--mast-actual", `${masthead.offsetHeight}px`);
  };
  syncMastHeight();
  menu.addEventListener("toggle", () => { if (menu.open) syncMastHeight(); });
  if (masthead && "ResizeObserver" in window) {
    new ResizeObserver(syncMastHeight).observe(masthead);
  }
  const summary = menu.querySelector("summary");
  for (const link of menu.querySelectorAll("a")) {
    link.addEventListener("click", () => { menu.open = false; });
  }
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.open) {
      menu.open = false;
      summary?.focus();
    }
  });
  document.addEventListener("click", event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("focusin", event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
}

// Installer sizes in decimal units, as the visitor's own file manager shows them on macOS and Linux.
function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

// Every download control works from first paint with direct verified v2.7.5 installers. With scripts on,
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
  const safeReleaseUrl = url => typeof url === "string" && url.startsWith(allowedReleasePrefix) ? url : null;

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
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const tag = typeof release.tag_name === "string" ? release.tag_name.slice(0, 24) : "";
      const releaseUrl = safeReleaseUrl(release.html_url);
      const isNewer = Boolean(tag && tag !== shared.releaseTag);
      if (isNewer && !releaseUrl) return;

      if (tag) {
        for (const el of document.querySelectorAll("[data-release-tag]")) el.textContent = tag;
      }

      if (!target.jump) {
        const primary = findAsset(assets, asset);
        const primaryUrl = safeDownloadUrl(primary?.browser_download_url);
        if (primaryUrl) {
          setHref(primaryUrl, target.label, "#i-download");
          const size = formatSize(primary?.size);
          if (tag && typeof shared.formatNote === "function") {
            setNote(shared.formatNote(target, tag, size));
          }
        } else if (isNewer && releaseUrl) {
          setHref(releaseUrl, "View release on GitHub", "#i-arrow");
          if (typeof shared.formatNote === "function") {
            setNote(shared.formatNote(target, tag, ""));
          }
        }
      } else if (tag && !target.note && typeof shared.formatNote === "function") {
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
        } else if (isNewer && releaseUrl) {
          anchor.href = releaseUrl;
          anchor.querySelector("use")?.setAttribute("href", "#i-arrow");
          if (label) label.textContent = "View release on GitHub";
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
      /* Offline or rate-limited: every link keeps its verified direct v2.7.5 installer URL. */
    }
  }).catch(() => { /* The controls keep their verified direct v2.7.5 installer URLs. */ });
}

// Once the page's own download buttons are out of view, the top bar's Download fills in, so the main action
// is never the faintest control on the screen.
function setupNavAction() {
  const masthead = document.querySelector(".masthead");
  const targets = document.querySelectorAll("[data-download]");
  if (!masthead || !targets.length || !("IntersectionObserver" in window)) return;
  const inView = new Set();
  let queued = false;
  function sync() {
    queued = false;
    masthead.classList.toggle("is-past-action", inView.size === 0 && window.scrollY > 4);
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) inView.add(entry.target);
      else inView.delete(entry.target);
    }
    sync();
  }, { rootMargin: "-72px 0px 0px 0px" });
  for (const target of targets) observer.observe(target);
  window.addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(sync);
  }, { passive: true });
  // Narrow screens hide the top bar's Download until this has run, so the first screen shows one.
  root.classList.add("nav-watch");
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

// The reading sun on the top bar's rule. CSS moves it where scroll-driven animation is supported. Elsewhere this
// sets its place from a passive scroll listener, once per frame at most. Stopped when motion is reduced.
function setupProgress() {
  const bar = document.querySelector(".progress");
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (!bar || reduce.matches || window.CSS?.supports?.("animation-timeline: scroll()")) return;
  let queued = false;
  function update() {
    queued = false;
    if (reduce.matches) return;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const share = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    bar.style.setProperty("--progress", share.toFixed(4));
  }
  const queue = () => {
    if (queued || reduce.matches) return;
    queued = true;
    requestAnimationFrame(update);
  };
  window.addEventListener("scroll", queue, { passive: true });
  window.addEventListener("resize", queue, { passive: true });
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

// The memory picker above the models table. It is a group of plain radios, so arrow keys, Tab, clicks and taps all
// work as they do in any form. Nothing is chosen at first, so every row reads the same until the visitor picks one.
// The chosen row is lit and its bar fills from empty on the sunrise curve. Nothing animates when motion is reduced.
function setupModels() {
  const pick = document.querySelector("[data-pick]");
  const rows = Array.from(document.querySelectorAll(".tiers tbody tr"));
  if (!pick || !rows.length) return;
  const table = rows[0].closest("table");
  const status = document.querySelector("#pick-status");
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  let fill = null;

  function choose(input, animate) {
    const row = rows[Number(input.value)];
    const stop = input.closest(".pick-stop");
    if (!row || !stop) return;
    pick.style.setProperty("--sun-at", stop.style.getPropertyValue("--at"));
    pick.style.setProperty("--sun-even", stop.style.getPropertyValue("--even"));
    pick.classList.add("is-set");
    table.classList.add("has-pick");
    for (const other of rows) {
      const lit = other === row;
      other.classList.toggle("is-lit", lit);
      if (lit) other.setAttribute("aria-current", "true");
      else other.removeAttribute("aria-current");
    }

    if (animate && status) {
      const mem = row.querySelector(".mem")?.textContent?.trim();
      const fast = row.querySelector('[data-label="Fast"] .model')?.textContent?.trim();
      const balanced = row.querySelector('[data-label="Balanced"] .model')?.textContent?.trim();
      const smart = row.querySelector('[data-label="Smart"] .model')?.textContent?.trim();
      const total = row.querySelector(".total-num")?.textContent?.trim();
      if (mem && fast && balanced && smart && total) {
        status.textContent = `${mem} highlighted: Fast ${fast}, Balanced ${balanced}, Smart ${smart}, total download ${total}.`;
      }
    }

    // A quick second choice cancels the first fill, so every bar ends full.
    fill?.cancel();
    fill = null;
    const bar = row.querySelector(".bar-fill");
    if (animate && bar?.animate && !reduce.matches) {
      fill = bar.animate(
        [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }],
        { duration: 900, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
      );
    }
  }

  pick.addEventListener("change", event => choose(event.target, true));
  // A browser that restores the form on reload or Back keeps the choice, so the page shows it.
  const restored = pick.querySelector("input:checked");
  if (restored) choose(restored, false);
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

setupTheme();
setupMenu();
setupDownload();
setupNavAction();
setupMasthead();
setupProgress();
setupStills();
setupModels();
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
