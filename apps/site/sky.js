"use strict";

// Cloudless sky. It draws the first screen's sky with WebGL: a clear sky for the sun's height, a glow round the
// sun, a thin haze on the horizon, stars once the sun is down, and fine dither so the gradient never bands. No
// clouds. The sun is also the theme switch: drag it under the horizon for Twilight and above it for Daylight, or
// use the keyboard. Without WebGL the same controls move the still SVG sun. Without this file the still stays.

(() => {
  const root = document.documentElement;
  const sky = document.querySelector("[data-sky]");
  const theme = window.cloudlessTheme;
  if (!sky || !theme) return;

  const canvas = sky.querySelector(".sky-canvas");
  const control = sky.querySelector(".sun");
  const stillSun = sky.querySelector(".sky-sun");
  const head = document.querySelector(".hero-head");
  const title = document.querySelector("#hero-title");
  const note = document.querySelector(".sky-note");
  const hint = document.querySelector("#sky-hint");
  const masthead = document.querySelector(".masthead");
  const ground = document.querySelector(".hero .ground");
  const stage = document.querySelector(".stage--sky");
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (!canvas || !control || !stillSun || !head || !title) return;

  // Where the sun rests, in sun radii above the horizon. CSS --hero-sun-u uses the same two numbers. In Twilight
  // its crown shows above the rule, so there is always a sun to grab.
  const DAY = 1.4;
  const NIGHT = -0.5;
  // The time of day the sky shows at each rest, as keys in the ramp below. The headline's contrast is set there.
  const SKY_DAY = 2.3;
  const SKY_NIGHT = -1.3;
  const rest = value => (value === "twilight" ? NIGHT : DAY);
  const themeAt = u => (u >= 0 ? "daylight" : "twilight");
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const smooth = (a, b, v) => {
    const t = clamp((v - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };

  // The sky's time of day for a height of the sun. It scales each side so the rests land on their keys, and
  // blends the two scales near the horizon so the colours never jump there.
  function skyAt(u) {
    const night = SKY_NIGHT / NIGHT, day = SKY_DAY / DAY;
    return u * (night + (day - night) * smooth(-0.6, 0.6, u));
  }

  // A cubic-bezier easing, solved for x.
  function bezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    return x => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let t = x;
      for (let i = 0; i < 8; i++) {
        const f = ((ax * t + bx) * t + cx) * t - x;
        const d = (3 * ax * t + 2 * bx) * t + cx;
        if (Math.abs(f) < 1e-5 || d === 0) break;
        t = clamp(t - f / d, 0, 1);
      }
      return ((ay * t + by) * t + cy) * t;
    };
  }
  // The sunrise curve from the brand spec, for the load moment and for settling after a drag.
  const sunrise = bezier(0.22, 1, 0.36, 1);
  // The theme change eases in and out, so the sun crosses the horizon near the middle of the move (at about 41%
  // going up and 59% going down) instead of in its first tenth.
  const crossing = bezier(0.65, 0, 0.35, 1);
  const CHANGE_MS = 1300;
  // The load moment, on the same clock as the CSS still: it starts at first paint and lasts 1100 ms.
  const INTRO_DELAY = 0;
  const INTRO_MS = 1100;
  // How far the sun lifts on hover or focus, in sun radii.
  const LIFT = 0.22;

  // The sky for each time of day, from the ramp in the brand spec. Between two keys the colours mix in linear
  // light. The resting keys, 2.3 and -1.3, keep the headline past 4.5:1 in its theme's ink. The ramp is smooth
  // through the horizon. The page's colours fade over the same moment, so neither side cuts.
  const KEYS = [
    { u: -3.0, zen: "#070B1A", belt: "#0B1128", hor: "#141C3A", glow: "#F2A65A", glowAmt: 0, halo: "#F2A65A", haloAmt: 0, stars: 1 },
    { u: -1.3, zen: "#0A1029", belt: "#1A1F48", hor: "#4A3858", glow: "#F2A65A", glowAmt: 0.42, halo: "#F2A65A", haloAmt: 0.12, stars: 0.6 },
    { u: -0.6, zen: "#1B2A5C", belt: "#3E4180", hor: "#B87A60", glow: "#F2A65A", glowAmt: 0.8, halo: "#F7C987", haloAmt: 0.3, stars: 0.12 },
    { u: 0, zen: "#5A73B0", belt: "#857CB2", hor: "#F2A65A", glow: "#F4AE6E", glowAmt: 0.85, halo: "#F7C987", haloAmt: 0.4, stars: 0 },
    { u: 1.0, zen: "#5A8DD4", belt: "#A9B9DF", hor: "#F7C987", glow: "#F7C987", glowAmt: 0.55, halo: "#F8E3BD", haloAmt: 0.35, stars: 0 },
    { u: 2.3, zen: "#6FA8E8", belt: "#A9CBF0", hor: "#DCE9F7", glow: "#F8E3BD", glowAmt: 0.3, halo: "#F8E3BD", haloAmt: 0.24, stars: 0 },
    { u: 5.0, zen: "#4B8FE2", belt: "#93BEEE", hor: "#CFE3F7", glow: "#F8E3BD", glowAmt: 0.12, halo: "#FFF4DE", haloAmt: 0.2, stars: 0 }
  ];
  const linear = hex => [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  const COLOUR_FIELDS = ["zen", "belt", "hor", "glow", "halo"];
  for (const key of KEYS) for (const field of COLOUR_FIELDS) key[field] = linear(key[field]);
  // The brand mark is a flat brass disc, so the sun is one colour with only a faint darker rim.
  const DISC_CORE = linear("#E4A747");
  const DISC_EDGE = linear("#D8963A");

  function palette(u) {
    let i = 0;
    while (i < KEYS.length - 2 && u > KEYS[i + 1].u) i++;
    const a = KEYS[i], b = KEYS[i + 1];
    const t = clamp((u - a.u) / (b.u - a.u), 0, 1);
    const s = t * t * (3 - 2 * t);
    const out = {};
    for (const field of COLOUR_FIELDS) out[field] = a[field].map((v, k) => v + (b[field][k] - v) * s);
    for (const field of ["glowAmt", "haloAmt", "stars"]) out[field] = a[field] + (b[field] - a[field]) * s;
    return out;
  }

  const VERTEX = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

  const FRAGMENT = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 uRes;
uniform float uScale;
uniform vec3 uSun;
uniform vec3 uZen;
uniform vec3 uBelt;
uniform vec3 uHor;
uniform vec3 uGlow;
uniform vec3 uHalo;
uniform vec3 uDisc0;
uniform vec3 uDisc1;
uniform vec3 uAmt;
uniform vec4 uQuiet;
uniform vec4 uQuiet2;
uniform float uTop;
uniform float uTime;

float hash(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.x + p.y) * p.x);
}

vec3 encode(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 px = gl_FragCoord.xy;
  float h = px.y / uRes.y;

  // Horizon to zenith, through a belt low in the sky.
  vec3 col = mix(uHor, uBelt, smoothstep(0.0, 0.42, h));
  col = mix(col, uZen, smoothstep(0.28, 1.0, h));

  // Warm light along the horizon, strongest under the sun.
  float dx = (px.x - uSun.x) / uRes.x;
  float band = exp(-h * 9.0) * (0.4 + 0.6 * exp(-dx * dx * 6.0));
  col = mix(col, uGlow, clamp(band * uAmt.x, 0.0, 1.0));

  // A thin haze right on the horizon.
  float haze = exp(-px.y / (7.0 * uScale));
  col = mix(col, mix(uHor, vec3(1.0), 0.3), haze * 0.45);

  // Light round the sun: a close halo and a wide, soft glow.
  float d = length(px - uSun.xy) / uSun.z;
  col += uHalo * uAmt.y * (0.5 * exp(-max(d - 1.0, 0.0) * 3.2) + 0.2 * exp(-d * 0.6));

  // Stars: one chance in each 28 px cell, kept clear of the headline, the caption and the top bar.
  if (uAmt.z > 0.001) {
    vec2 cp = px / uScale;
    vec2 cell = floor(cp / 28.0);
    float r = hash(cell);
    if (r > 0.8) {
      vec2 at = (cell + 0.2 + 0.6 * vec2(hash(cell + 7.1), hash(cell + 3.7))) * 28.0;
      float size = 0.7 + 0.8 * hash(cell + 1.3);
      float twinkle = 0.72 + 0.28 * sin(uTime * (0.4 + 0.8 * r) + r * 60.0);
      float lit = (1.0 - smoothstep(0.0, size, length(cp - at))) * (0.35 + 0.65 * hash(cell + 9.2)) * twinkle;
      float quiet = step(uQuiet.x, px.x) * step(px.x, uQuiet.z) * step(uQuiet.y, px.y) * step(px.y, uQuiet.w);
      quiet = max(quiet, step(uQuiet2.x, px.x) * step(px.x, uQuiet2.z) * step(uQuiet2.y, px.y) * step(px.y, uQuiet2.w));
      lit *= smoothstep(0.1, 0.4, h) * (1.0 - quiet) * step(px.y, uTop);
      col = mix(col, vec3(0.888, 0.888, 0.905), clamp(lit * uAmt.z, 0.0, 1.0));
    }
  }

  // The sun: a flat brass disc with a crisp edge.
  float edge = clamp((uSun.z - length(px - uSun.xy)) / uScale + 0.5, 0.0, 1.0);
  col = mix(col, mix(uDisc0, uDisc1, smoothstep(0.9, 1.0, d)), edge);

  // Triangular dither of about one 8-bit step, so the gradient never bands.
  vec3 outc = encode(col) + (hash(px) + hash(px + 17.31) - 1.0) / 255.0;
  gl_FragColor = vec4(outc, 1.0);
}`;

  const restSky = value => (value === "twilight" ? SKY_NIGHT : SKY_DAY);
  const state = {
    sun: rest(root.dataset.theme), // the sun's height, in radii above the horizon
    sky: restSky(root.dataset.theme), // the time of day the colours show
    lift: 0, // the hover and focus lift, drawn only
    lifted: { hover: false, focus: false },
    last: 0,
    heading: null, // the theme a running move is going to
    move: null,
    drag: null
  };
  let gl = null;
  let uni = {};
  let live = false;
  let visible = true;
  let raf = 0;
  let timer = 0;
  let dpr = 1;
  let sunR = 40;
  let quiet = [0, 0, 0, 0];
  let quiet2 = [0, 0, 0, 0];
  let suppressClick = false;
  let intro = null;

  // The sun's animation on the CSS still is the one clock for the load moment. The canvas reads its time.
  if (root.classList.contains("sky-intro") && stillSun.getAnimations) {
    intro = stillSun.getAnimations().find(a => a.animationName === "sky-rise" || a.animationName === "sky-settle") || null;
  }
  if (!intro) root.classList.remove("sky-intro");

  function endIntro() {
    if (!intro && !root.classList.contains("sky-intro")) return;
    intro = null;
    root.classList.remove("sky-intro");
    state.sun = rest(root.dataset.theme);
    state.sky = restSky(root.dataset.theme);
  }

  // Where the load moment is at a time on its clock: Daylight rises from dawn, Twilight settles from dusk.
  function introAt(time) {
    const p = sunrise((time - INTRO_DELAY) / INTRO_MS);
    if (root.dataset.theme === "twilight") return { sun: NIGHT * p, sky: -0.35 + (SKY_NIGHT + 0.35) * p };
    return { sun: DAY - 2.4 * (1 - p), sky: SKY_DAY * p };
  }

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
  }

  function setupGL() {
    const vs = compile(gl.VERTEX_SHADER, VERTEX);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
    if (!vs || !fs) return false;
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const at = gl.getAttribLocation(program, "aPos");
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    uni = {};
    for (const name of ["uRes", "uScale", "uSun", "uZen", "uBelt", "uHor", "uGlow", "uHalo", "uDisc0", "uDisc1", "uAmt", "uQuiet", "uQuiet2", "uTop", "uTime"]) {
      uni[name] = gl.getUniformLocation(program, name);
    }
    return true;
  }

  function startGL() {
    try {
      gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "low-power" });
    } catch {
      gl = null;
    }
    if (!gl || !setupGL()) gl = null;
  }

  // Sizes in CSS px come from the still sun, which CSS sizes at eight radii.
  function measure() {
    const rect = sky.getBoundingClientRect();
    sunR = stillSun.getBoundingClientRect().width / 8 || 40;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    if (gl) {
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      // Measured as if the page were at the top, where the headline sits over the sky. The headline block starts
      // where the sky would be unscrolled. The text's own line boxes reach past the h1's box, so take the larger.
      const top = head.getBoundingClientRect().top + window.scrollY;
      const range = document.createRange();
      range.selectNodeContents(title);
      let box = title.getBoundingClientRect();
      for (const line of range.getClientRects()) {
        box = {
          left: Math.min(box.left, line.left),
          right: Math.max(box.right, line.right),
          top: Math.min(box.top, line.top),
          bottom: Math.max(box.bottom, line.bottom)
        };
      }
      const y0 = box.top + window.scrollY - top;
      const y1 = box.bottom + window.scrollY - top;
      const pad = 12;
      // In GL pixels, with y up from the horizon.
      const zone = (b, y0, y1) => [
        (b.left - rect.left - pad) * dpr,
        (rect.height - y1 - pad) * dpr,
        (b.right - rect.left + pad) * dpr,
        (rect.height - y0 + pad) * dpr
      ];
      quiet = zone(box, y0, y1);
      if (note) {
        const n = note.getBoundingClientRect();
        quiet2 = zone(n, n.top + window.scrollY - top, n.bottom + window.scrollY - top);
      }
    }
    // The sky scrolls with the ground until the top of the app window reaches the horizon. From there the sky
    // holds still and the window rises over the sun, so the plain ground never covers it first.
    if (ground && stage) {
      const reach = Math.max(0, stage.getBoundingClientRect().top - ground.getBoundingClientRect().top);
      sky.style.setProperty("--sky-top", `${(-reach).toFixed(1)}px`);
    }
  }

  function maxSun() {
    const top = masthead ? masthead.offsetHeight : 64;
    return Math.max(DAY, (sky.clientHeight - top - sunR - 8) / sunR);
  }

  // Place the still sun, the control and its label. The control keeps 44 px above the horizon when the sun is down.
  function place() {
    const u = state.sun + state.lift;
    // During the load moment CSS moves the still sun itself, so it keeps its resting value here.
    sky.style.setProperty("--sun-u", (intro ? rest(root.dataset.theme) : u).toFixed(4));
    const height = sky.clientHeight;
    const half = sunR + 12;
    const centre = Math.min(height - u * sunR, height - 44 + half);
    control.style.translate = `0 ${(centre - half).toFixed(2)}px`;
    sky.style.setProperty("--sun-cy", `${Math.min(height - u * sunR, height - 22).toFixed(1)}px`);
    sky.style.setProperty("--sun-top", `${(height - (u + 1) * sunR).toFixed(1)}px`);
  }

  function paint(now) {
    place();
    if (!gl || gl.isContextLost()) return;
    const p = palette(state.sky);
    const r = sunR * dpr;
    gl.uniform2f(uni.uRes, canvas.width, canvas.height);
    gl.uniform1f(uni.uScale, dpr);
    gl.uniform3f(uni.uSun, canvas.width / 2, (state.sun + state.lift) * r, r);
    gl.uniform3fv(uni.uZen, p.zen);
    gl.uniform3fv(uni.uBelt, p.belt);
    gl.uniform3fv(uni.uHor, p.hor);
    gl.uniform3fv(uni.uGlow, p.glow);
    gl.uniform3fv(uni.uHalo, p.halo);
    gl.uniform3fv(uni.uDisc0, DISC_CORE);
    gl.uniform3fv(uni.uDisc1, DISC_EDGE);
    gl.uniform3f(uni.uAmt, p.glowAmt, p.haloAmt, p.stars);
    gl.uniform4fv(uni.uQuiet, quiet);
    gl.uniform4fv(uni.uQuiet2, quiet2);
    gl.uniform1f(uni.uTop, canvas.height - (masthead ? masthead.offsetHeight : 64) * dpr);
    gl.uniform1f(uni.uTime, reduce.matches ? 0 : now / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!live) {
      live = true;
      sky.classList.add("is-live");
    }
  }

  // Advance whatever is moving. Returns true while something still is.
  function step(now) {
    let moving = false;
    const dt = state.last ? Math.min(100, now - state.last) : 16;
    state.last = now;
    if (intro) {
      const time = typeof intro.currentTime === "number" ? intro.currentTime : 0;
      if (intro.playState === "finished" || time >= INTRO_DELAY + INTRO_MS) {
        endIntro();
      } else {
        const at = introAt(time);
        state.sun = at.sun;
        state.sky = at.sky;
        moving = true;
      }
    }
    // The lift eases toward its target in about 150 ms, and never during a drag or a move.
    const want = (state.lifted.hover || state.lifted.focus) && !state.drag && !state.move && !intro ? LIFT : 0;
    if (reduce.matches) {
      state.lift = want;
    } else if (Math.abs(want - state.lift) > 0.002) {
      state.lift += (want - state.lift) * (1 - Math.exp(-dt / 50));
      moving = true;
    } else {
      state.lift = want;
    }
    if (state.move) {
      const m = state.move;
      const t = m.duration > 0 ? clamp((now - m.start) / m.duration, 0, 1) : 1;
      const u = m.from + (m.to - m.from) * m.ease(t);
      state.sun = u;
      state.sky = skyAt(u);
      // The page's theme flips as the sun crosses the horizon.
      const side = themeAt(u);
      if (m.flip && side !== root.dataset.theme) theme.apply(side);
      if (t >= 1) {
        state.move = null;
        state.heading = null;
      } else {
        moving = true;
      }
    }
    return moving || !!state.drag;
  }

  function frame(now) {
    raf = 0;
    clearTimeout(timer);
    const moving = step(now);
    paint(now);
    if (!visible || document.hidden) {
      state.last = 0;
      return;
    }
    if (moving) {
      request();
    } else if (live && !reduce.matches && palette(state.sky).stars > 0.01) {
      // Only the stars move now, so twinkle at about 12 frames a second.
      timer = setTimeout(request, 80);
    }
  }

  function request() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function moveTo(target, duration, flip, ease) {
    state.move = { from: state.sun, to: target, start: performance.now(), duration: reduce.matches ? 0 : duration, flip, ease };
    request();
  }

  // The toggles call this. It returns false when the sky is out of sight or motion is reduced, and the change
  // then happens at once.
  // Finish an unfinished move at once. A move that waits while the sky is out of sight would otherwise carry
  // on later and undo a choice made in the meantime.
  function settle() {
    const m = state.move;
    if (!m) return;
    state.move = null;
    state.heading = null;
    state.sun = m.to;
    state.sky = skyAt(m.to);
    const side = themeAt(m.to);
    if (m.flip && side !== root.dataset.theme) theme.apply(side);
  }

  // A change from outside this page, such as another tab. It ends any move, so the move cannot undo it.
  function show(value) {
    state.move = null;
    state.heading = null;
    if (state.drag) return;
    endIntro();
    state.sun = rest(value);
    state.sky = restSky(value);
    request();
  }

  function go(value) {
    if (state.drag) return false;
    if (reduce.matches || !visible || document.hidden) {
      settle();
      return false;
    }
    endIntro();
    state.heading = value;
    label();
    theme.syncControls?.(value === "twilight");
    moveTo(rest(value), CHANGE_MS, true, crossing);
    return true;
  }

  function label() {
    const night = (state.heading || root.dataset.theme) === "twilight";
    control.setAttribute("aria-checked", String(night));
    if (hint) {
      hint.textContent = night
        ? "Drag the sun up from the horizon for the light theme."
        : "Drag the sun below the horizon for the dark theme.";
    }
  }

  // The label by the sun stops showing once the theme has changed by any route.
  const HINT_KEY = "cloudless-sky-hint";
  function hintDone() {
    sky.classList.add("is-hint-done");
    try { localStorage.setItem(HINT_KEY, "done"); } catch { /* the label still hides for this visit */ }
  }
  try {
    if (localStorage.getItem(HINT_KEY) === "done") sky.classList.add("is-hint-done");
  } catch { /* ignore storage restrictions */ }

  // Any other change of theme, such as another tab or a toggle while the sky is out of sight, puts the sun at
  // its resting place at once.
  new MutationObserver(() => {
    label();
    hintDone();
    if (!state.move && !state.drag) {
      endIntro();
      state.sun = rest(root.dataset.theme);
      state.sky = restSky(root.dataset.theme);
      request();
    }
  }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });

  function toggle() {
    if (state.drag) return;
    const now = state.heading || root.dataset.theme;
    const value = now === "daylight" ? "twilight" : "daylight";
    theme.save(value);
    if (!go(value)) theme.apply(value);
  }

  control.addEventListener("pointerdown", event => {
    if (event.button !== 0 || state.drag) return;
    suppressClick = false;
    endIntro();
    const cutShort = !!state.heading;
    state.move = null;
    state.heading = null;
    // The lift is drawn only. Drop it, so the grab point is the sun's real height.
    state.lift = 0;
    if (themeAt(state.sun) !== root.dataset.theme) theme.apply(themeAt(state.sun));
    // A change the grab cut short was saved when it began. Save the side the sun is on now instead, so a
    // reload shows what the page shows.
    if (cutShort) {
      theme.save(root.dataset.theme);
      label();
      theme.syncControls?.(root.dataset.theme === "twilight");
    }
    const bottom = sky.getBoundingClientRect().bottom;
    state.drag = { id: event.pointerId, y0: event.clientY, grab: event.clientY - (bottom - state.sun * sunR), moved: false };
    try { control.setPointerCapture(event.pointerId); } catch { /* the drag still works while over the sun */ }
    control.classList.add("is-dragging");
  });

  control.addEventListener("pointermove", event => {
    const drag = state.drag;
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.moved && Math.abs(event.clientY - drag.y0) < 4) return;
    drag.moved = true;
    const bottom = sky.getBoundingClientRect().bottom;
    const u = clamp((bottom - (event.clientY - drag.grab)) / sunR, -1.6, maxSun());
    state.sun = u;
    state.sky = skyAt(u);
    const side = themeAt(u);
    if (side !== root.dataset.theme) {
      theme.apply(side);
      theme.save(side);
    }
    request();
  });

  function release(event) {
    const drag = state.drag;
    if (!drag || event.pointerId !== drag.id) return;
    state.drag = null;
    state.heading = null;
    control.classList.remove("is-dragging");
    if (drag.moved) suppressClick = event.type === "pointerup";
    label();
    theme.syncControls?.(root.dataset.theme === "twilight");
    // Back to the resting place on this side of the horizon, so the page only ever rests in two states.
    moveTo(rest(root.dataset.theme), 900, false, sunrise);
  }
  control.addEventListener("pointerup", release);
  control.addEventListener("pointercancel", release);

  control.addEventListener("click", () => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    toggle();
  });

  control.addEventListener("keydown", event => {
    const want = { ArrowUp: "daylight", ArrowRight: "daylight", ArrowDown: "twilight", ArrowLeft: "twilight" }[event.key];
    if (!want || state.drag) return;
    event.preventDefault();
    if ((state.heading || root.dataset.theme) !== want) toggle();
  });

  // A small lift on hover and focus says the sun can be moved.
  control.addEventListener("pointerenter", event => {
    if (event.pointerType === "mouse") {
      state.lifted.hover = true;
      request();
    }
  });
  control.addEventListener("pointerleave", () => {
    state.lifted.hover = false;
    request();
  });
  control.addEventListener("blur", () => {
    state.lifted.focus = false;
    request();
  });

  // The window covers the sun once the page scrolls, so bring the sky back into view if focus lands on it.
  control.addEventListener("focus", () => {
    // Where overflow: clip is missing, focus can scroll the sky's own box. Put it back.
    sky.scrollTop = 0;
    state.lifted.focus = true;
    request();
    if (!visible) window.scrollTo({ top: 0, behavior: reduce.matches ? "auto" : "smooth" });
  });

  // The headline block spans the sky above the ground. While any of it is in view, so is some sky.
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(entries => {
      visible = entries[entries.length - 1].isIntersecting;
      if (visible) request();
      else settle();
    }).observe(head);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) settle();
    else request();
  });
  reduce.addEventListener?.("change", () => {
    if (!reduce.matches) return;
    endIntro();
    settle();
    clearTimeout(timer);
    state.lift = (state.lifted.hover || state.lifted.focus) && !state.drag ? LIFT : 0;
    request();
  });

  canvas.addEventListener("webglcontextlost", event => {
    event.preventDefault();
    live = false;
    sky.classList.remove("is-live");
    clearTimeout(timer);
    // The still sky takes over. Keep stepping, so a move under way still ends where it was heading.
    request();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    if (setupGL()) {
      measure();
      request();
    } else {
      gl = null;
    }
  });

  startGL();
  measure();
  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(() => {
      measure();
      request();
    });
    observer.observe(sky);
    if (ground) observer.observe(ground);
  }
  // The headline's box moves once Jost has loaded.
  document.fonts?.ready.then(() => {
    measure();
    request();
  });

  label();
  if (hint) hint.hidden = false;
  control.hidden = false;
  window.cloudlessSky = { go, show, heading: () => state.heading };
  request();
})();
