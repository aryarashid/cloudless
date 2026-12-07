"use strict";

// Cloudless site: the chapters between the first screen and the closing band. Four small pieces, each optional.
// The step limits count up as the ladder comes into view. The memory field draws every catalog model as a dot and
// lights what fits the memory chosen on the picker. The roster sends every catalog model's name drifting past. The
// Wi-Fi switch strikes out every outside request while a sample reply keeps writing. Without this file the page
// reads the same, minus those four. No outside requests.

(() => {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const sunrise = t => 1 - Math.pow(1 - t, 3);

  // Run a callback once, the first time an element comes into view.
  function onceInView(el, fn, margin = "0px 0px -15% 0px") {
    if (!("IntersectionObserver" in window)) return fn();
    const io = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      io.disconnect();
      fn();
    }, { rootMargin: margin });
    io.observe(el);
  }

  // The step limits: 10, 16 and 30 count up from zero on the sunrise curve, once.
  function setupCounts() {
    const counts = Array.from(document.querySelectorAll(".rung-num .count[data-count]"));
    if (!counts.length || reduce.matches) return;
    const ladder = counts[0].closest(".ladder");
    if (!ladder) return;
    const rect = ladder.getBoundingClientRect();
    // Already on screen at load, as after a reload part way down: leave the numbers as they are.
    if (rect.top < window.innerHeight && rect.bottom > 0) return;
    for (const el of counts) el.textContent = "0";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const el of counts) el.textContent = el.dataset.count;
    };
    reduce.addEventListener?.("change", () => { if (reduce.matches) finish(); });
    onceInView(ladder, () => {
      if (reduce.matches || settled) return finish();
      counts.forEach((el, i) => {
        const to = Number(el.dataset.count);
        const start = performance.now() + i * 160;
        const ms = 1100;
        const tick = now => {
          if (settled || reduce.matches) return finish();
          const t = Math.min(1, Math.max(0, (now - start) / ms));
          el.textContent = String(Math.round(to * sunrise(t)));
          if (t < 1) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });
  }

  // The memory field. Its data is the catalog table on this page and the table of picks, so nothing is typed twice.
  function setupField() {
    const field = document.querySelector("[data-field]");
    const pick = document.querySelector("[data-pick]");
    const catalog = document.querySelectorAll(".table--catalog tbody tr");
    const tiers = Array.from(document.querySelectorAll(".tiers tbody tr"));
    if (!field || !pick || !catalog.length || !tiers.length) return;

    const nameOf = cell => {
      let text = "";
      for (const node of cell.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.classList.contains("cat-role")) continue;
        text += node.textContent;
      }
      return text.replace(/\s+/g, " ").trim();
    };
    const gb = text => Number(String(text).replace(/[^\d.]/g, ""));

    const models = [];
    for (const row of catalog) {
      const name = nameOf(row.querySelector("th"));
      const needs = gb(row.querySelector("td.num")?.textContent);
      if (name && needs) models.push({ name, needs });
    }
    if (!models.length) return;

    // Columns by the memory a model needs. The picker's track stops at 48 GB, so larger needs share its last
    // column: at 48 GB the one that fits lights and the others stay open.
    const TOP = 48;
    const columns = new Map();
    for (const m of models) {
      const key = Math.min(m.needs, TOP);
      if (!columns.has(key)) columns.set(key, []);
      columns.get(key).push(m);
    }
    for (const list of columns.values()) list.sort((a, b) => a.needs - b.needs);

    let rows = 0;
    const axis = document.createElement("span");
    axis.className = "field-axis";
    field.append(axis);
    const hint = document.createElement("p");
    hint.className = "field-hint";
    hint.textContent = `All ${models.length} models, by the memory each needs. Choose your memory below.`;
    field.append(hint);

    // Where a size sits on the field. It uses the picker's own insets, so a column stands right above its stop.
    const x = key => `calc(var(--in-l) + (100% - var(--in-l) - var(--in-r)) * ${(key / TOP).toFixed(4)})`;
    for (const [key, list] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
      rows = Math.max(rows, list.length);
      const col = document.createElement("div");
      col.className = "field-col";
      col.style.setProperty("--x", x(key));
      list.forEach(m => {
        const dot = document.createElement("span");
        dot.className = "field-dot";
        dot.style.setProperty("--wave", `${Math.round((key / TOP) * 900)}ms`);
        m.dot = dot;
        col.append(dot);
      });
      field.append(col);
    }
    for (const key of [4, 8, 16, 24, 32, 48]) {
      const tick = document.createElement("span");
      // 4 and 32 GB are only marks between the picker's sizes, so narrow containers leave them out;
      // 16 and 24 GB drop out at ultra-narrow widths or 200% text size so labels never collide.
      tick.className = key === 4 || key === 32
        ? "field-tick field-tick--minor"
        : (key === 16 || key === 24 ? "field-tick field-tick--mid" : "field-tick");
      tick.style.setProperty("--x", x(key));
      tick.textContent = key === TOP ? "48 GB+" : `${key} GB`;
      field.append(tick);
    }
    field.style.setProperty("--rows", String(rows));
    // One label for each pick, each on its own row above the dots, with a stem down to its column. The pill slides
    // along its stem with the size, so a label at either end of the field stays inside it.
    const ROLES = ["Fast", "Balanced", "Smart"];
    const labels = ROLES.map((role, i) => {
      const label = document.createElement("span");
      label.className = "field-label";
      label.style.setProperty("--row", String(i));
      const pill = document.createElement("span");
      pill.className = "field-pill";
      const tag = document.createElement("b");
      tag.textContent = role;
      const name = document.createElement("span");
      pill.append(tag, " ", name);
      label.append(pill);
      field.prepend(label);
      return { role, label, name };
    });
    // The picker's track holds the inset values the columns use.
    const track = pick.querySelector(".pick-track");
    const syncInsets = () => {
      if (!track) return;
      const style = getComputedStyle(track);
      field.style.setProperty("--in-l", style.getPropertyValue("--in-l") || "0px");
      field.style.setProperty("--in-r", style.getPropertyValue("--in-r") || "0px");
    };
    syncInsets();
    window.addEventListener("resize", syncInsets, { passive: true });

    function light(input) {
      const row = tiers[Number(input.value)];
      const mem = gb(row?.querySelector(".mem")?.textContent);
      if (!row || !mem) return;
      const clean = el => (el?.textContent || "").replace(/\s+/g, " ").trim();
      const picks = new Set(Array.from(row.querySelectorAll(".model"), clean));
      field.classList.add("is-set");
      for (const m of models) {
        const fit = m.needs <= mem;
        // The wave runs left to right across the fitting columns, about a second end to end.
        m.dot.style.setProperty("--wave", `${Math.round((Math.min(m.needs, TOP) / TOP) * 900)}ms`);
        m.dot.classList.toggle("is-fit", fit);
        m.dot.classList.toggle("is-pick", picks.has(m.name));
      }
      for (const l of labels) {
        const name = clean(row.querySelector(`[data-label="${l.role}"] .model`));
        const m = models.find(model => model.name === name);
        // Hidden for a frame so its arrival plays again for each choice.
        l.label.hidden = true;
        if (!m) continue;
        void l.label.offsetWidth;
        l.label.hidden = false;
        const key = Math.min(m.needs, TOP);
        l.name.textContent = name;
        l.label.style.setProperty("--x", x(key));
        l.label.style.setProperty("--along", (key / TOP).toFixed(4));
        l.label.style.setProperty("--wave", `${Math.round((key / TOP) * 900) + 250}ms`);
      }
    }

    pick.addEventListener("change", event => {
      if (event.target.matches?.('input[name="memory"]')) light(event.target);
    });
    const restored = pick.querySelector("input:checked");
    if (restored) light(restored);
    field.hidden = false;
    // Before anything is chosen, one wave of light runs across the dots when the field first comes into view, so
    // it reads as something to try. A choice made first, or reduced motion, skips it.
    if (!restored && !reduce.matches) {
      onceInView(field, () => {
        if (field.classList.contains("is-set")) return;
        field.classList.add("is-glimpse");
        setTimeout(() => field.classList.remove("is-glimpse"), 2200);
      }, "0px 0px -30% 0px");
    }
  }

  // The roster: every catalog model, in two rows that drift in opposite directions. Each row holds its names twice,
  // so the loop has no seam. It is decoration: the catalog table is the list for every reader.
  function setupRoster() {
    const roster = document.querySelector("[data-roster]");
    const rows = Array.from(document.querySelectorAll(".table--catalog tbody th"));
    if (!roster || rows.length < 4) return;
    const names = rows.map(th => {
      let text = "";
      for (const node of th.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.classList.contains("cat-role")) continue;
        text += node.textContent;
      }
      return text.replace(/\s+/g, " ").trim();
    }).filter(Boolean);
    const half = Math.ceil(names.length / 2);
    // Small models on the first row, large on the second, so each row reads as a size of computer.
    for (const list of [names.slice(0, half), names.slice(half)]) {
      const row = document.createElement("div");
      row.className = "roster-row";
      for (let copy = 0; copy < 2; copy++) {
        const run = document.createElement("div");
        run.className = "roster-run";
        for (const name of list) {
          const item = document.createElement("span");
          item.className = "roster-name";
          item.textContent = name;
          run.append(item);
        }
        row.append(run);
      }
      roster.append(row);
    }
    roster.hidden = false;
    // The drift runs only while the roster is on screen, so a reader far down the page pays nothing for it.
    if ("IntersectionObserver" in window) {
      roster.classList.add("is-idle");
      new IntersectionObserver(entries => {
        roster.classList.toggle("is-idle", !entries[entries.length - 1].isIntersecting);
      }).observe(roster);
    }
  }

  // Turn off Wi-Fi. A picture of the idea, not a test of the reader's network.
  function setupOffline() {
    const box = document.querySelector("[data-offline]");
    const section = box?.closest("section");
    const button = box?.querySelector(".wifi");
    const state = box?.querySelector(".wifi-state");
    const status = box?.querySelector(".reply-status");
    const out = box?.querySelector(".reply-text");
    if (!box || !section || !button || !state || !status || !out) return;

    section.querySelectorAll(".table--leaves tbody tr").forEach((row, i) => row.style.setProperty("--i", String(i)));

    const REPLY = "Here is a plan for three days in Lisbon. Day one: Alfama in the morning, the castle before the crowds, and dinner in Graça. Day two: Belém, the tower and the monastery, then pastries on the way back. Day three: a train to Sintra, and the gardens before noon.";
    let at = 0;
    let timer = 0;
    let visible = false;

    function write() {
      timer = 0;
      if (!visible || document.hidden) return;
      if (reduce.matches) {
        out.textContent = REPLY;
        return;
      }
      if (at >= REPLY.length) {
        // A pause at the end, then it starts the reply again.
        timer = setTimeout(() => { at = 0; out.textContent = ""; write(); }, 2400);
        return;
      }
      // A word at a time, at about 30 characters a second, and never a pause for the switch.
      const next = REPLY.indexOf(" ", at + 1);
      at = next === -1 ? REPLY.length : next;
      out.textContent = REPLY.slice(0, at);
      timer = setTimeout(write, 40 + 28 * (at - out.textContent.lastIndexOf(" ", at - 1)));
    }

    function run() {
      if (reduce.matches) {
        clearTimeout(timer);
        timer = 0;
        out.textContent = REPLY;
        return;
      }
      if (timer) return;
      write();
    }

    reduce.addEventListener?.("change", () => {
      if (reduce.matches) {
        clearTimeout(timer);
        timer = 0;
        out.textContent = REPLY;
      } else if (visible) {
        at = 0;
        out.textContent = "";
        run();
      }
    });

    if ("IntersectionObserver" in window) {
      new IntersectionObserver(entries => {
        visible = entries[entries.length - 1].isIntersecting;
        if (visible) run();
      }).observe(box);
    } else {
      visible = true;
      run();
    }
    document.addEventListener("visibilitychange", () => { if (!document.hidden) run(); });

    button.addEventListener("click", () => {
      const off = button.getAttribute("aria-checked") === "true";
      button.setAttribute("aria-checked", String(!off));
      state.textContent = off ? "Off" : "On";
      section.classList.toggle("is-offline", off);
      status.textContent = off ? "Wi-Fi off. Still writing on this computer" : "Writing on this computer";
    });
    box.hidden = false;
  }

  setupCounts();
  setupField();
  setupRoster();
  setupOffline();
})();
