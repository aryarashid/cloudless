"use strict";

// Cloudless page motion. This file paints the first screen's sky as it comes up at the opening, the app model
// under that horizon, the story pinned to a day of sky, the night over the models, the three steps, the Wi-Fi
// switch, the last light at the end, and sections that rise in as they are reached. sky.js draws the two held
// WebGL skies in between. No libraries and no outside requests. Without this file every part is still there and
// readable, only still.

(function () {
  var root = document.documentElement;
  try {
    run();
  } catch (error) {
    // Anything that was waiting to be revealed shows at once.
    root.classList.add("motion-off");
    if (window.console) console.error(error);
  }

  function run() {
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    var still = reduce.matches;
    var calm = []; // Each loop that runs on its own clock leaves a way here to stop and rest where it ends.
    var $ = function (s, el) { return (el || document).querySelector(s); };
    var $$ = function (s, el) { return Array.prototype.slice.call((el || document).querySelectorAll(s)); };
    var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };
    var lerp = function (a, b, t) { return a + (b - a) * t; };
    var easeOut = function (t) { return 1 - Math.pow(1 - t, 3); };
    var easeInOut = function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
    var smooth = function (a, b, x) { var t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
    var watch = "IntersectionObserver" in window;

    /* ── The desk sky behind the story ─────────────────────────────────────
       A small Canvas 2D painter. Time of day t runs from 0 (before dawn) to 1 (night). */
    function hex(h) { var n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
    var KEYS = [
      { at: 0.00, top: "#141B3E", mid: "#3A3E72", hor: "#B87468", seaT: "#2B3361", seaB: "#141A3C", hill: "#262850", sun: "#F0B169", glow: 0.45, stars: 0.9, e: -0.12 },
      { at: 0.20, top: "#C9D8EE", mid: "#E1E8F3", hor: "#F7E3C9", seaT: "#A7C2DA", seaB: "#D9E4EE", hill: "#B3BED3", sun: "#F6CB7F", glow: 0.6, stars: 0, e: 0.5 },
      { at: 0.42, top: "#86AEE6", mid: "#BDD4F2", hor: "#EEF2F7", seaT: "#5A8DC4", seaB: "#A9C7E4", hill: "#93AACB", sun: "#FFF2D4", glow: 0.38, stars: 0, e: 0.92 },
      { at: 0.62, top: "#6787C6", mid: "#B3A5C8", hor: "#F4C48A", seaT: "#6C7CA6", seaB: "#D7A27A", hill: "#7A7596", sun: "#F2B45E", glow: 0.72, stars: 0, e: 0.3 },
      { at: 0.80, top: "#1F2858", mid: "#574C84", hor: "#DB8A61", seaT: "#2D3667", seaB: "#7C5873", hill: "#2C2A4C", sun: "#EC8A4B", glow: 0.62, stars: 0.35, e: 0.02 },
      { at: 1.00, top: "#070B1E", mid: "#111734", hor: "#272B52", seaT: "#0D1330", seaB: "#141B3A", hill: "#0E1026", sun: "#E9E5D6", glow: 0.12, stars: 1, e: -0.45 }
    ];
    KEYS.forEach(function (k) { ["top", "mid", "hor", "seaT", "seaB", "hill", "sun"].forEach(function (c) { k[c] = hex(k[c]); }); });
    function mixc(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
    function rgba(c, a) { return "rgba(" + (c[0] | 0) + "," + (c[1] | 0) + "," + (c[2] | 0) + "," + (a == null ? 1 : a) + ")"; }
    function paletteAt(t) {
      t = clamp(t, 0, 1);
      var i = 0;
      while (i < KEYS.length - 2 && t > KEYS[i + 1].at) i++;
      var a = KEYS[i], b = KEYS[i + 1], u = easeInOut(clamp((t - a.at) / (b.at - a.at), 0, 1)), o = {};
      for (var k in a) o[k] = Array.isArray(a[k]) ? mixc(a[k], b[k], u) : lerp(a[k], b[k], u);
      return o;
    }
    // Seeded noise, so the hills keep their shape between frames.
    function rand(seed) { return function () { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }; }
    function ridge(x, seed) {
      return 0.55 * Math.sin(x * 6.1 + seed) + 0.28 * Math.sin(x * 13.7 + seed * 2.1) + 0.17 * Math.sin(x * 31.3 + seed * 0.7);
    }
    var grain = (function () {
      var c = document.createElement("canvas"); c.width = c.height = 160;
      var g = c.getContext("2d"), d = g.createImageData(160, 160), r = rand(7);
      for (var i = 0; i < d.data.length; i += 4) { var v = r() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
      g.putImageData(d, 0, 0); return c;
    })();

    function Painter(canvas, opts) {
      this.c = canvas; this.g = canvas.getContext("2d");
      this.t = opts.t; this.horizon = opts.horizon; this.sunX = opts.sunX; this.hills = opts.hills !== false;
      this.visible = !watch; this.dirty = true;
      var r = rand(opts.seed || 3); this.stars = [];
      for (var i = 0; i < 140; i++) this.stars.push([r(), Math.pow(r(), 1.6) * 0.92, r() * 6.28, 0.6 + r() * 1.6, r() < 0.12 ? 2 : 1]);
      this.resize();
    }
    Painter.prototype.resize = function () {
      var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      var w = this.c.clientWidth, h = this.c.clientHeight;
      if (!w || !h) return;
      this.c.width = Math.round(w * dpr); this.c.height = Math.round(h * dpr);
      this.w = w; this.h = h; this.dpr = dpr; this.pattern = this.g.createPattern(grain, "repeat"); this.dirty = true;
      if (this.anchor) this.anchor();
    };
    Painter.prototype.draw = function (time) {
      var g = this.g, W = this.w, H = this.h; if (!W) return;
      var p = paletteAt(this.t), hy = H * this.horizon, s = Math.min(W, H);
      g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      g.globalCompositeOperation = "source-over"; g.globalAlpha = 1;

      var sky = g.createLinearGradient(0, 0, 0, hy);
      sky.addColorStop(0, rgba(p.top)); sky.addColorStop(0.58, rgba(p.mid)); sky.addColorStop(1, rgba(p.hor));
      g.fillStyle = sky; g.fillRect(0, 0, W, hy + 1);

      if (p.stars > 0.01) {
        for (var i = 0; i < this.stars.length; i++) {
          var st = this.stars[i], a = p.stars * (0.55 + 0.45 * Math.sin(time * st[3] + st[2])) * (1 - st[1] * 0.6);
          g.fillStyle = "rgba(255,255,255," + a.toFixed(3) + ")";
          g.fillRect(st[0] * W, st[1] * hy, st[4], st[4]);
        }
      }

      var sx = W * this.sunX, r = clamp(s * 0.055, 18, 64), sy = this.lift ? hy - (p.e / 0.5) * this.lift : hy - p.e * hy * 0.78;
      var glow = g.createRadialGradient(sx, sy, 0, sx, sy, r * 11);
      glow.addColorStop(0, rgba(p.sun, p.glow)); glow.addColorStop(0.25, rgba(p.sun, p.glow * 0.38)); glow.addColorStop(1, rgba(p.sun, 0));
      g.fillStyle = glow; g.fillRect(0, 0, W, hy);
      if (sy - r < hy) {
        g.save(); g.beginPath(); g.rect(0, 0, W, hy); g.clip();
        var disc = g.createRadialGradient(sx - r * 0.3, sy - r * 0.3, r * 0.1, sx, sy, r);
        disc.addColorStop(0, rgba(mixc(p.sun, [255, 255, 255], 0.45))); disc.addColorStop(1, rgba(p.sun));
        g.fillStyle = disc; g.beginPath(); g.arc(sx, sy, r, 0, 6.2832); g.fill();
        g.restore();
      }

      if (this.hills) {
        var far = mixc(p.hill, p.hor, 0.55), near = p.hill;
        [[far, 0.05, 1.3, 0.38], [near, 0.085, 4.2, 0.3]].forEach(function (L) {
          g.fillStyle = rgba(L[0]); g.beginPath(); g.moveTo(0, hy + 1);
          for (var x = 0; x <= W; x += 6) {
            var u = x / W, env = smooth(L[3] + 0.12, 0.02, u) + smooth(1 - L[3] - 0.12, 0.98, u);
            var hh = env * H * L[1] * (0.72 + 0.28 * ridge(u, L[2]));
            g.lineTo(x, hy - Math.max(0, hh));
          }
          g.lineTo(W, hy + 1); g.closePath(); g.fill();
        });
      }

      var sea = g.createLinearGradient(0, hy, 0, H);
      sea.addColorStop(0, rgba(p.seaT)); sea.addColorStop(1, rgba(p.seaB));
      g.fillStyle = sea; g.fillRect(0, hy, W, H - hy);
      g.fillStyle = rgba(mixc(p.hor, [255, 255, 255], 0.35), 0.55); g.fillRect(0, hy, W, 1);

      // The sun on the water: short strokes that widen toward you and shimmer.
      if (p.e > -0.2) {
        var depth = H - hy, vis = clamp((p.e + 0.2) / 0.3, 0, 1) * p.glow;
        for (var y = 2; y < depth; y += 3) {
          var k = y / depth, n = Math.sin(y * 0.9 + time * 2.2) * 0.5 + Math.sin(y * 0.37 - time * 1.3) * 0.5;
          var wv = r * (0.5 + 4.5 * k) * (0.55 + 0.45 * n);
          var a2 = vis * (0.9 - k * 0.7) * (0.45 + 0.55 * Math.abs(n));
          if (a2 < 0.02) continue;
          g.fillStyle = rgba(mixc(p.sun, [255, 255, 255], 0.3), a2.toFixed(3));
          g.fillRect(sx - wv / 2 + Math.sin(y * 1.7 + time) * r * 0.25 * k, hy + y, wv, 1.4);
        }
        // A few loose glints across the water.
        for (var j = 0; j < 40; j++) {
          var gx = (Math.sin(j * 91.7) * 0.5 + 0.5) * W, gk = (Math.sin(j * 47.3) * 0.5 + 0.5), gy = hy + 4 + gk * gk * depth;
          var ga = vis * 0.35 * Math.max(0, Math.sin(time * 1.4 + j * 2.3));
          if (ga < 0.02) continue;
          g.fillStyle = "rgba(255,255,255," + ga.toFixed(3) + ")";
          g.fillRect(gx, gy, 6 + gk * 18, 1);
        }
      }

      if (this.pattern) {
        g.globalCompositeOperation = "soft-light"; g.globalAlpha = 0.16;
        g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = this.pattern; g.fillRect(0, 0, this.c.width, this.c.height);
        g.globalCompositeOperation = "source-over"; g.globalAlpha = 1;
      }
      this.dirty = false;
    };

    function watchPainter(painter, canvas) {
      if (!watch) return;
      new IntersectionObserver(function (entries) {
        painter.visible = entries[0].isIntersecting;
        if (!painter.visible) return;
        if (still) drawOnce(); else start();
      }).observe(canvas);
    }

    var desk = paint('[data-paint="desk"]', { t: 0.2, horizon: 0.7, sunX: 0.3, seed: 5 });

    /* ── First light and last light ───────────────────────────────────────
       The first screen's sky comes up from before dawn to morning while the words rise in. In Twilight it stops
       in the blue hour instead. The sundown at the end of the page sinks toward night as it is scrolled. */
    function paint(sel, opts) {
      var c = $(sel); if (!c || !c.getContext) return null;
      var p = new Painter(c, opts);
      watchPainter(p, c);
      return p;
    }
    var REST = { daylight: 0.2, twilight: 0.86 };
    var night = function () { return root.dataset.theme === "twilight"; };
    var heroRest = function () { return night() ? REST.twilight : REST.daylight; };
    var hero = paint('[data-paint="hero"]', { t: heroRest(), horizon: 0.73, sunX: 0.5, seed: 11 });
    // The horizon sits just under the buttons and the sun behind the headline's last line, at any window size.
    if (hero) {
      hero.anchor = function () {
        var cr = hero.c.getBoundingClientRect(), acts = $(".hero .hero-actions"), lines = $$(".hero-title .line");
        if (!acts || !lines.length || !cr.height) return;
        // Leave room for the hills too: find their tallest point under the buttons.
        var ar = acts.getBoundingClientRect(), rise = 0;
        for (var u = (ar.left - cr.left) / cr.width; u <= (ar.right - cr.left) / cr.width; u += 0.01) {
          [[0.05, 0.38], [0.085, 0.3]].forEach(function (L) {
            var env = smooth(L[1] + 0.12, 0.02, u) + smooth(1 - L[1] - 0.12, 0.98, u);
            rise = Math.max(rise, env * cr.height * L[0]);
          });
        }
        // The small print under the buttons stays above the horizon too.
        var note = $(".hero .hero-note"), low = note && note.offsetHeight ? Math.max(ar.bottom, note.getBoundingClientRect().bottom) : ar.bottom;
        var ab = low - cr.top + 20 + rise;
        hero.horizon = clamp(ab / cr.height, 0.5, 0.9);
        var lr = lines[lines.length - 1].getBoundingClientRect(), target = lr.top + lr.height * 0.5 - cr.top;
        hero.lift = Math.max(40, hero.horizon * cr.height - target);
      };
      hero.anchor();
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { hero.anchor(); if (still) hero.draw(0); });
    }
    var fin = paint('[data-paint="finale"]', { t: 0.64, horizon: 0.64, sunX: 0.5, seed: 9, hills: true });

    // The opening runs on its own clock from first paint. A theme change, at any time, eases the sky to its rest.
    var t0 = performance.now();
    var introDone = still || !root.classList.contains("intro");
    var heroRise = 0, heroBase = heroRest();
    function heroT(now) {
      var rest = heroRest();
      if (!introDone) {
        var k = clamp((now - t0) / 650, 0, 1);
        if (k < 1) return lerp(night() ? 0.97 : 0, rest, easeOut(k)) + heroRise;
        introDone = true; heroBase = rest;
      }
      heroBase = still || Math.abs(heroBase - rest) < 0.002 ? rest : lerp(heroBase, rest, 0.045);
      return heroBase + heroRise;
    }
    if ("MutationObserver" in window) new MutationObserver(function () {
      if (still) drawOnce(); else start();
    }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });

    /* ── Sections pause their endless CSS loops while off screen ──────────── */
    if (watch) {
      var idle = new IntersectionObserver(function (es) {
        es.forEach(function (e) { e.target.classList.toggle("is-idle", !e.isIntersecting); });
      });
      $$("[data-idle]").forEach(function (el) { idle.observe(el); });
    }

    /* ── One loop for everything that draws ─────────────────────────────── */
    var dither = null, looping = false;
    function frame(now) {
      looping = false;
      var time = now / 1000;
      if (hero && hero.visible) { hero.t = heroT(now); hero.draw(time); }
      if (fin && fin.visible) fin.draw(time);
      if (desk && desk.visible) desk.draw(time);
      if (dither && dither.visible && now - dither.last > 90) { dither.last = now; dither.draw(time); }
      start();
    }
    function drawOnce() {
      var now = performance.now();
      if (hero && hero.visible) { hero.t = heroT(now); hero.draw(0); }
      if (fin && fin.visible) fin.draw(0);
      if (desk && desk.visible) desk.draw(0);
      if (dither && dither.visible) dither.draw(0);
      return now;
    }
    function start() {
      if (looping || still || document.hidden) return;
      if (!(hero && hero.visible || fin && fin.visible || desk && desk.visible || dither && dither.visible)) return;
      looping = true;
      requestAnimationFrame(frame);
    }
    if (still) setTimeout(drawOnce, 30);
    else start();
    document.addEventListener("visibilitychange", function () { if (!document.hidden) start(); });
    window.addEventListener("resize", function () {
      if (hero) { hero.resize(); hero.anchor(); }
      if (fin) fin.resize();
      if (desk) desk.resize();
      if (dither) dither.resize();
      if (still) drawOnce();
      onScroll();
    });

    /* ── Words that stream in ────────────────────────────────────────────── */
    function splitWords(el) {
      if (el.dataset.split) return; el.dataset.split = "1";
      var words = el.textContent.split(/(\s+)/);
      el.textContent = "";
      words.forEach(function (w) {
        if (/^\s+$/.test(w)) { el.appendChild(document.createTextNode(w)); return; }
        var s = document.createElement("span"); s.className = "w"; s.textContent = w; el.appendChild(s);
      });
    }
    function stream(el, gap, timers) {
      splitWords(el);
      var ws = $$(".w", el);
      ws.forEach(function (w) { w.classList.toggle("on", still); });
      if (still) return 0;
      ws.forEach(function (w, i) { timers.push(setTimeout(function () { w.classList.add("on"); }, i * gap)); });
      return ws.length * gap;
    }

    function countUp(el) {
      if (el.dataset.counted) return; el.dataset.counted = "1";
      var end = parseFloat(el.dataset.count), pre = el.dataset.prefix || "", suf = el.dataset.suffix || "", sep = el.hasAttribute("data-sep");
      var fmt = function (v) { var s = String(Math.round(v)); if (sep) s = s.replace(/\B(?=(\d{3})+(?!\d))/g, ","); return pre + s + suf; };
      if (still || !end) { el.textContent = fmt(end); return; }
      var t0 = performance.now();
      (function tick(now) {
        var k = clamp((now - t0) / 1400, 0, 1);
        el.textContent = fmt(end * easeOut(k));
        if (k < 1) requestAnimationFrame(tick);
      })(t0);
    }

    /* ── The app under the first horizon ─────────────────────────────────
       Its chat plays once, when the window has risen into view. */
    var heroApp = $("[data-hero-app]");
    (function heroBeats() {
      var steps = $$(".h-step");
      if (!steps.length || !heroApp) return;
      var timers = [], played = false;
      var beats = [0, 900, 1900, 2900];
      function play() {
        if (played) return; played = true;
        var base = still ? 0 : Math.max(500, 1100 - (performance.now() - t0));
        steps.forEach(function (el) {
          var at = beats[+el.dataset.at] + base;
          timers.push(setTimeout(function () {
            el.classList.add("is-in");
            var typed = $("[data-type]", el); if (typed) stream(typed, 55, timers);
            $$("[data-count]", el).forEach(countUp);
          }, still ? 0 : at));
        });
      }
      if (!watch) { play(); return; }
      var io = new IntersectionObserver(function (es) {
        if (es[0].isIntersecting) { play(); io.disconnect(); }
      }, { threshold: 0.05 });
      io.observe(heroApp);
    })();

    /* ── Reveal on scroll ────────────────────────────────────────────────── */
    if (watch) {
      var revealer = new IntersectionObserver(function (es) {
        es.forEach(function (e) {
          if (!e.isIntersecting) return;
          e.target.classList.add("is-in");
          $$("[data-count]", e.target).forEach(countUp);
          revealer.unobserve(e.target);
        });
      }, { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });
      $$("[data-reveal]").forEach(function (el) { revealer.observe(el); });
    } else {
      $$("[data-reveal]").forEach(function (el) { el.classList.add("is-in"); });
    }
    root.classList.add("motion-on");

    /* ── The story, pinned to a day of sky ───────────────────────────────── */
    var story = (function () {
      var track = $(".story-track"); if (!track) return null;
      var scenes = $$(".scene", track), items = $$("[data-story-list] li"), steps = scenes.length;
      var title = $("[data-story-title]"), model = $("[data-story-model]"), net = $("[data-story-net]");
      var titles = ["Thank-you note for Priya", "Grocery spending split", "Tip calculator page", "Fix noon showing as 12:00 AM", "Weeknight dinners for two", "First half marathon plan"];
      var models = ["Qwen 3.5 Swift", "Gemma 4 Everyday", "Gemma 4 Everyday", "Qwen 3.5 Plus", "Gemma 4 Everyday", "Gemma 4 Everyday"];
      var current = -1, timers = [];
      var mac = $(".mac--story", track), bar = mac && $(".mac-bar", mac);
      if (mac) { mac.removeAttribute("aria-hidden"); if (bar) bar.setAttribute("aria-hidden", "true"); }
      function activate(i) {
        if (i === current) return; current = i;
        timers.forEach(clearTimeout); timers = [];
        scenes.forEach(function (s, j) {
          var on = j === i, open = on && s.hasAttribute("data-usable");
          s.classList.toggle("is-on", on); s.classList.toggle("is-past", j < i);
          // Scenes off screen take no focus; the pictures of a chat stay hidden from screen readers, the list beside them reads the story.
          s.inert = !on;
          if (open) s.removeAttribute("aria-hidden"); else s.setAttribute("aria-hidden", "true");
          $$("input, button", s).forEach(function (c) { c.tabIndex = open ? 0 : -1; });
        });
        items.forEach(function (li, j) {
          li.classList.toggle("is-on", j === i);
          var b = li.querySelector("button");
          if (j === i) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current");
        });
        if (title) title.textContent = titles[i] || "";
        if (model) model.textContent = models[i] || "";
        // The last scene is the one with Wi-Fi off.
        var off = i === steps - 1;
        if (net) {
          net.classList.toggle("is-off", off);
          $("use", net).setAttribute("href", off ? "#i-wifi-off" : "#i-wifi");
          $("span", net).textContent = off ? "Offline" : "Wi-Fi on";
        }
        var scene = scenes[i], wait = 250;
        $$("[data-stream]", scene).forEach(function (el) {
          var delay = wait;
          timers.push(setTimeout(function () { stream(el, 38, timers); }, delay));
          splitWords(el);
          if (!still) $$(".w", el).forEach(function (w) { w.classList.remove("on"); });
          wait += $$(".w", el).length * 38 + 250;
        });
        var ap = $("[data-approve]", scene);
        if (ap) {
          ap.classList.remove("is-done"); var btn = $("[data-allow]", ap); btn.classList.remove("is-press");
          if (still) ap.classList.add("is-done");
          else {
            timers.push(setTimeout(function () { btn.classList.add("is-press"); }, 1500));
            timers.push(setTimeout(function () { ap.classList.add("is-done"); }, 1800));
          }
        }
      }
      items.forEach(function (li) {
        $("button", li).addEventListener("click", function () {
          var i = +li.dataset.i, top = track.getBoundingClientRect().top + window.scrollY;
          var total = track.offsetHeight - window.innerHeight;
          window.scrollTo({ top: top + total * (i + 0.5) / steps, behavior: still ? "auto" : "smooth" });
        });
      });
      activate(0);
      return {
        update: function () {
          var r = track.getBoundingClientRect(), total = Math.max(1, track.offsetHeight - window.innerHeight);
          var p = clamp(-r.top / total, 0, 1);
          activate(Math.min(steps - 1, Math.floor(p * steps)));
          if (desk) {
            desk.t = 0.2 + p * 0.82; desk.sunX = 0.22 + p * 0.56;
            if (still && desk.visible) desk.draw(0);
          }
        }
      };
    })();

    /* ── The tip calculator, working ─────────────────────────────────────── */
    (function tip() {
      var box = $("[data-tip]"); if (!box) return;
      var bill = $("[data-tip-bill]", box), out = $("[data-tip-out]", box), nEl = $("[data-tip-n]", box);
      var pct = 18, n = 3;
      function calc() {
        var b = Math.max(0, parseFloat(bill.value) || 0), each = b * (1 + pct / 100) / n;
        out.textContent = "$" + each.toFixed(2);
      }
      $$("[data-pct]", box).forEach(function (btn) {
        btn.addEventListener("click", function () {
          pct = +btn.dataset.pct;
          $$("[data-pct]", box).forEach(function (o) {
            o.classList.toggle("on", o === btn);
            o.setAttribute("aria-pressed", String(o === btn));
          });
          calc();
        });
      });
      $$("[data-ppl]", box).forEach(function (btn) {
        btn.addEventListener("click", function () { n = clamp(n + +btn.dataset.ppl, 1, 20); nEl.textContent = n; calc(); });
      });
      bill.addEventListener("input", calc);
      calc();
    })();

    /* ── Night: a dithered sky over pixel hills ──────────────────────────── */
    (function night() {
      var c = $("[data-dither]"); if (!c || !c.getContext) return;
      var CELL = 3, BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
      var g = c.getContext("2d"), r = rand(21), stars = [];
      for (var i = 0; i < 260; i++) stars.push([r(), Math.pow(r(), 1.4) * 0.78, r() * 6.28, 0.5 + r() * 2]);
      var sec = $("#models"), anchor = $(".rig-computer");
      dither = {
        visible: !watch, last: 0, w: 0, h: 0, img: null,
        resize: function () {
          this.w = Math.max(1, Math.ceil(c.clientWidth / CELL)); this.h = Math.max(1, Math.ceil(c.clientHeight / CELL));
          c.width = this.w; c.height = this.h; this.img = g.createImageData(this.w, this.h); this.R1 = this.R2 = this.R3 = null;
        },
        draw: function (time) {
          var W = this.w, H = this.h, d = this.img.data, shift = sec ? -sec.getBoundingClientRect().top * 0.04 : 0;
          d.fill(0);
          var cr = c.getBoundingClientRect(), ar = anchor ? anchor.getBoundingClientRect() : null;
          var gx = ar ? (ar.left + ar.width / 2 - cr.left) / CELL : W * 0.5, gy = ar ? (ar.top + ar.height / 2 - cr.top) / CELL : H * 0.6;
          // Three ridges, nearer ones lower and brighter at their rim. Heights depend only on the column.
          var R1 = this.R1 || (this.R1 = new Float32Array(W)), R2 = this.R2 || (this.R2 = new Float32Array(W)), R3 = this.R3 || (this.R3 = new Float32Array(W));
          for (var cx = 0; cx < W; cx++) {
            var cu = cx / W;
            R1[cx] = 0.8 + 0.045 * ridge(cu * 0.9 + time * 0.004 + shift * 0.002, 1.1);
            R2[cx] = 0.87 + 0.035 * ridge(cu * 1.3 - time * 0.006 + shift * 0.004, 3.3);
            R3[cx] = 0.93 + 0.03 * ridge(cu * 2.1 + time * 0.01 + shift * 0.007, 5.9);
          }
          for (var y = 0; y < H; y++) {
            for (var x = 0; x < W; x++) {
              var v = y / H, idx = (y * W + x) * 4, th = BAYER[(y & 3) * 4 + (x & 3)] / 16;
              var r1 = R1[x], r2 = R2[x], r3 = R3[x];
              var b = 0, warm = 0;
              if (v > r3) b = 0.34 - (v - r3) * 2.2 + (v - r3 < 0.012 ? 0.5 : 0);
              else if (v > r2) b = 0.24 - (v - r2) * 2.4 + (v - r2 < 0.01 ? 0.42 : 0);
              else if (v > r1) b = 0.14 - (v - r1) * 1.6 + (v - r1 < 0.008 ? 0.34 : 0);
              else {
                // The last light, low over the far ridge.
                var dx = (x - gx) / W, dy = (y - gy) / H, dist = Math.sqrt(dx * dx * 4 + dy * dy * 44);
                warm = Math.max(0, 0.42 - dist * 1.5);
                b = warm;
              }
              if (b > th) {
                d[idx] = warm > 0 ? 242 : 220; d[idx + 1] = warm > 0 ? 202 : 226; d[idx + 2] = warm > 0 ? 122 : 255;
                d[idx + 3] = warm > 0 ? 130 : 56;
              }
            }
          }
          for (var s = 0; s < stars.length; s++) {
            var st = stars[s], a = 0.5 + 0.5 * Math.sin(time * st[3] + st[2]);
            if (a < 0.35) continue;
            var sxp = (st[0] * W) | 0, syp = (st[1] * H) | 0, k = (syp * W + sxp) * 4;
            d[k] = d[k + 1] = d[k + 2] = 255; d[k + 3] = (a * 200) | 0;
          }
          g.putImageData(this.img, 0, 0);
        }
      };
      dither.resize();
      watchPainter(dither, c);
    })();

    /* ── The model rig ───────────────────────────────────────────────────
       A radio group: arrow keys move the choice, as in any radio group. It cycles by itself until the visitor
       picks, and only a visitor's pick is read out. The table under it lights the same row. */
    (function rig() {
      var box = $("[data-rig]"); if (!box) return;
      var SETS = [
        { mem: "8 GB", names: ["Qwen 3.5 Mini", "Gemma 4 Light", "Qwen 3.5 Everyday"], total: "6 GB" },
        { mem: "16 GB", names: ["Qwen 3.5 Swift", "Gemma 4 Everyday", "Qwen 3.5 Plus"], total: "12 GB" },
        { mem: "24 GB", names: ["Qwen 3.5 Swift", "Gemma 4 Everyday", "OpenAI gpt-oss 20B"], total: "18 GB" },
        { mem: "48 GB", names: ["Qwen 3.5 Swift", "Gemma 4 Fast Pro", "Inkling 2 Mini"], total: "35 GB" }
      ];
      var btns = $$("[data-mem]", box), cards = $$(".model", box), total = $("[data-total]", box);
      var rows = $$("#tiers-table [data-tier]"), status = $("#pick-status");
      var current = 1, auto = !still, visible = false, timer = null, swaps = [];
      function pick(i, byVisitor) {
        if (i === current) return; current = i;
        /* A quick second pick cancels the name swaps the first one queued. */
        swaps.forEach(clearTimeout); swaps = [];
        btns.forEach(function (b, j) {
          var on = j === i;
          b.classList.toggle("on", on);
          b.setAttribute("aria-checked", on ? "true" : "false");
          b.tabIndex = on ? 0 : -1;
        });
        rows.forEach(function (row, j) { row.classList.toggle("on", j === i); });
        total.textContent = SETS[i].total;
        if (byVisitor && status) status.textContent = SETS[i].mem + ": " + SETS[i].names.join(", ") + ". " + SETS[i].total + " to download.";
        cards.forEach(function (card, j) {
          var h = $("[data-model-name]", card), st = $("[data-model-state]", card), name = SETS[i].names[j];
          /* Timers are cleared above, so the text on screen is what this card shows. */
          if (h.textContent === name) { h.classList.remove("swap"); st.textContent = "Ready"; return; }
          h.classList.add("swap");
          swaps.push(setTimeout(function () {
            h.textContent = name; h.classList.remove("swap");
            card.classList.remove("is-loading"); void card.offsetWidth; card.classList.add("is-loading");
            st.textContent = still ? "Ready" : "Downloading…";
            if (!still) swaps.push(setTimeout(function () { st.textContent = "Ready"; }, 1300));
          }, still ? 0 : 260 + j * 90));
        });
      }
      function choose(i) { auto = false; if (timer) { clearInterval(timer); timer = null; } pick(i, true); }
      btns.forEach(function (b, i) {
        b.addEventListener("click", function () { choose(i); });
        b.addEventListener("keydown", function (event) {
          var step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
          var to = event.key === "Home" ? 0 : event.key === "End" ? btns.length - 1 : step ? (i + step + btns.length) % btns.length : -1;
          if (to < 0) return;
          event.preventDefault();
          choose(to);
          btns[to].focus();
        });
      });
      /* The picker stops cycling for good once keyboard focus is inside it, so nothing moves under a screen reader. */
      box.addEventListener("focusin", function () { auto = false; if (timer) { clearInterval(timer); timer = null; } });
      function loop() { if (auto && visible && !still) pick((current + 1) % SETS.length, false); }
      calm.push(function () { auto = false; if (timer) { clearInterval(timer); timer = null; } });
      if (watch) new IntersectionObserver(function (es) {
        visible = es[0].isIntersecting;
        if (visible && !timer && auto && !still) timer = setInterval(loop, 3400);
        if (!visible && timer) { clearInterval(timer); timer = null; }
      }, { threshold: 0.3 }).observe(box);
    })();

    /* ── Model names drifting past ───────────────────────────────────────── */
    $$("[data-drift]").forEach(function (row) {
      var names = row.dataset.drift.split("|");
      names.concat(names).forEach(function (n) {
        var s = document.createElement("span"); s.textContent = n;
        row.appendChild(s);
      });
    });

    /* ── Step cards: each runs only while on screen ──────────────────────── */
    function whileVisible(el, on, off) {
      if (!watch) { if (!still) on(); return; }
      new IntersectionObserver(function (es) { if (es[0].isIntersecting && !still) on(); else off(); }, { threshold: 0.25 }).observe(el);
    }
    (function stepArt() {
      var dl = $('[data-step-art="dl"]');
      if (dl) {
        var ring = $(".dl-prog", dl), mb = $("[data-dl-mb]", dl), raf = 0, s0 = 0;
        var installerSize = window.cloudlessDownload.assets["mac-arm64"].size;
        var installerMB = parseInt(installerSize, 10);
        var spin = function (now) {
          var k = ((now - s0) % 4200) / 3200, p = easeInOut(clamp(k, 0, 1));
          ring.style.setProperty("--p", 1 - p);
          mb.textContent = k >= 1 ? "Ready to open" : Math.round(p * installerMB) + " of " + installerSize;
          raf = requestAnimationFrame(spin);
        };
        var dlRest = function () { cancelAnimationFrame(raf); raf = 0; ring.style.setProperty("--p", 0); mb.textContent = "Ready to open"; };
        calm.push(dlRest);
        if (still) dlRest();
        else whileVisible(dl, function () { if (!raf) { s0 = performance.now(); raf = requestAnimationFrame(spin); } }, function () { cancelAnimationFrame(raf); raf = 0; });
      }
      var scan = $('[data-step-art="scan"]');
      if (scan) {
        var lis = $$(".scan-list li", scan), txt = $("[data-scan-text]", scan), tmr = [];
        var cycle = function () {
          lis.forEach(function (li) { li.classList.remove("on"); }); txt.textContent = "Reading this computer…";
          tmr.push(setTimeout(function () { txt.textContent = "16 GB memory · Apple silicon"; }, 1100));
          lis.forEach(function (li, i) { tmr.push(setTimeout(function () { li.classList.add("on"); }, 1600 + i * 550)); });
          tmr.push(setTimeout(function () { txt.textContent = "Three models picked"; }, 3400));
          tmr.push(setTimeout(cycle, 6000));
        };
        var scanRest = function () { tmr.forEach(clearTimeout); tmr = []; lis.forEach(function (li) { li.classList.add("on"); }); txt.textContent = "Three models picked"; };
        calm.push(scanRest);
        if (still) scanRest();
        else whileVisible(scan, function () { if (!tmr.length) cycle(); }, function () { tmr.forEach(clearTimeout); tmr = []; });
      }
      var typer = $("[data-typer]");
      if (typer) {
        var lines = typer.dataset.typer.split("|"), li = 0, ci = 0, dir = 1, tt = null;
        var type = function () {
          var line = lines[li];
          ci += dir; typer.textContent = line.slice(0, ci);
          var wait = dir > 0 ? 55 + Math.random() * 60 : 22;
          if (dir > 0 && ci >= line.length) { dir = -1; wait = 1700; }
          else if (dir < 0 && ci <= 0) { dir = 1; li = (li + 1) % lines.length; wait = 400; }
          tt = setTimeout(type, wait);
        };
        var typeRest = function () { clearTimeout(tt); tt = null; li = 0; ci = 0; dir = 1; typer.textContent = lines[0]; };
        calm.push(typeRest);
        if (still) typeRest();
        else whileVisible(typer, function () { if (!tt) type(); }, function () { clearTimeout(tt); tt = null; });
      }
    })();

    /* ── The Wi-Fi switch ────────────────────────────────────────────────
       A picture of the idea: it changes this card only, not the reader's network. */
    (function dome() {
      var card = $("[data-dome]"); if (!card) return;
      var btn = $("[data-wifi]", card), state = $("[data-wifi-state]", card), reply = $("[data-dome-reply]", card), timers = [];
      var ON = "Ask anything. Your chats are answered here, on this computer.";
      var OFF = "Offline, still writing. For Lisbon in March, pack a light rain jacket, layers for 12 to 18 °C, and shoes that can handle the hills.";
      function say(text) {
        timers.forEach(clearTimeout); timers = [];
        reply.textContent = text; delete reply.dataset.split;
        stream(reply, 40, timers);
      }
      btn.addEventListener("click", function () {
        var off = !card.classList.contains("is-off");
        card.classList.toggle("is-off", off);
        btn.setAttribute("aria-checked", off ? "false" : "true");
        state.textContent = off ? "Off" : "On";
        say(off ? OFF : ON);
      });
      reply.textContent = ON;
    })();

    /* ── Scroll: the app's tilt, the sky's climb, the story, the bar, the sundown, the floating button ── */
    var nav = $(".masthead"), float = $("[data-float]"), nightSec = $(".night"), foot = $(".foot");
    var heroSec = $(".hero"), finSec = $("[data-finale]"), band = $('[data-sky="home"]');
    var ticking = false;
    function onScroll() {
      ticking = false;
      var vh = window.innerHeight, y = window.scrollY;
      if (heroApp) {
        if (still) heroApp.style.transform = "";
        else {
          var q = clamp(y / (vh * 0.7), 0, 1);
          heroApp.style.transform = "perspective(1800px) rotateX(" + ((1 - q) * 9).toFixed(2) + "deg) scale(" + (0.95 + 0.05 * q).toFixed(4) + ")";
        }
      }
      heroRise = clamp(y / vh, 0, 1) * 0.07;
      if (story) story.update();
      var dark = false;
      [nightSec, finSec, foot].forEach(function (sec) { if (!sec) return; var r = sec.getBoundingClientRect(); if (r.top < 40 && r.bottom > 40) dark = true; });
      if (nav) nav.classList.toggle("on-dark", dark);
      if (finSec && fin) {
        var fr = finSec.getBoundingClientRect(), fp = clamp(1 - fr.top / vh, 0, 1.4);
        fin.t = 0.6 + fp * 0.16;
      }
      if (float && heroSec) {
        var past = heroSec.getBoundingClientRect().bottom < vh * 0.4;
        var br = band && band.getBoundingClientRect();
        var overBand = br && br.top < vh * 0.85 && br.bottom > vh * 0.15;
        var nearEnd = finSec && finSec.getBoundingClientRect().top < vh * 0.85;
        float.classList.toggle("is-on", past && !overBand && !nearEnd);
      }
      if (still) {
        if (hero && hero.visible) { hero.t = heroT(performance.now()); hero.draw(0); }
        if (fin && fin.visible) fin.draw(0);
      }
    }
    window.addEventListener("scroll", function () { if (!ticking) { ticking = true; requestAnimationFrame(onScroll); } }, { passive: true });
    onScroll();

    // Less motion, asked for while the page is open: loops stop and what was moving rests where it ends.
    if (reduce.addEventListener) reduce.addEventListener("change", function () {
      still = reduce.matches;
      if (still) {
        $$(".h-step").forEach(function (el) { el.classList.add("is-in"); });
        $$("[data-stream] .w, [data-type] .w").forEach(function (w) { w.classList.add("on"); });
        calm.forEach(function (f) { f(); });
        drawOnce();
      } else {
        start();
      }
      onScroll();
    });
  }
})();
