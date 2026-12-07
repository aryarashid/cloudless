"use strict";

// Cloudless sky. Two screens of this page are skies: the first one, where the headline stands on the horizon with
// the sun behind it, and the download band, where the sun comes back along the horizon and lands in the o of the
// word-mark. Both are drawn here with WebGL, by one context whose canvas moves to whichever sky is on screen.
//
// Each frame is two passes. The first, at low resolution, works out how much of the sun the letters hide from
// every pixel, by walking toward the sun through a mask drawn from the real text. The second draws the sky, the
// sun, the shafts of light past the letters, their shadows on the ground and the horizon rule.
//
// The sun is also the theme switch: drag it under the horizon for Twilight and above it for Daylight, or use the
// keyboard. Frames are drawn only while something moves. Without WebGL the same controls work over the still sky
// that CSS draws. Without this file the still stays.

(() => {
  const root = document.documentElement;
  const theme = window.cloudlessTheme;
  const canvas = document.querySelector(".sky-canvas");
  const masthead = document.querySelector(".masthead");
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const forced = window.matchMedia("(forced-colors: active)");
  const skies = Array.from(document.querySelectorAll("[data-sky]"));
  if (!theme || !canvas || !skies.length) {
    // Nothing here will run, so the page takes its still form: no held screens, and the sun stays in the word-mark.
    root.classList.add("no-gl", "sky-off");
    return;
  }

  const INK = "#111214";
  const CHALK = "#F2F2F4";
  const PAPER = { daylight: [247, 246, 242], twilight: [20, 20, 22] };

  // Where the sun rests, in sun radii above the horizon.
  const DAWN = 0.55;   // Daylight at the top of the page: low behind the last line of the headline.
  const NIGHT = -0.5;  // Twilight: its crown shows above the rule, so there is a sun to take hold of.
  const DEEP = -1.25;  // Twilight once the first screen has been scrolled through: gone under the rule.
  const STILL = 0.85;  // Daylight with reduced motion: one composed frame. CSS --still-u is the same number.
  // The o of the word-mark, in ems: its radius, and how far its centre sits above the baseline.
  const O_RADIUS = 0.24;
  const O_RISE = 0.23;
  const CHANGE_MS = 1300;
  const INTRO_MS = 2000;
  const PAPER_MS = 300;
  const LEAN = 0.85;   // How far the first screen's sun leans toward the pointer, in sun radii.
  const LIFT = 0.2;    // How far a sun lifts on hover or focus, in sun radii.

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const smooth = (a, b, v) => {
    const t = clamp((v - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const themeAt = u => (u >= 0 ? "daylight" : "twilight");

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
  // The theme change eases in and out, so the sun crosses the horizon near the middle of the move.
  const crossing = bezier(0.65, 0, 0.35, 1);
  // The page's own colours fade with CSS ease-out (see .theme-fade). The ground in the canvas keeps the same time.
  const easeOut = bezier(0, 0, 0.58, 1);

  const toLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const linear = hex => [1, 3, 5].map(i => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255));

  // The sky for each time of day: the ramp from the brand spec, plus how strongly the air shows shafts of light.
  // Between two keys the colours mix in linear light.
  const KEYS = [
    { u: -3.0, zen: "#070B1A", belt: "#0B1128", hor: "#141C3A", glow: "#F2A65A", glowAmt: 0, halo: "#F2A65A", haloAmt: 0, stars: 1, ray: 0 },
    { u: -1.3, zen: "#0A1029", belt: "#1A1F48", hor: "#4A3858", glow: "#F2A65A", glowAmt: 0.42, halo: "#F2A65A", haloAmt: 0.12, stars: 0.6, ray: 0.2 },
    { u: -0.6, zen: "#1B2A5C", belt: "#3E4180", hor: "#B87A60", glow: "#F2A65A", glowAmt: 0.8, halo: "#F7C987", haloAmt: 0.3, stars: 0.12, ray: 0.46 },
    { u: 0, zen: "#5A73B0", belt: "#857CB2", hor: "#F2A65A", glow: "#F4AE6E", glowAmt: 0.85, halo: "#F7C987", haloAmt: 0.4, stars: 0, ray: 0.62 },
    { u: 1.0, zen: "#5A8DD4", belt: "#A9B9DF", hor: "#F7C987", glow: "#F7C987", glowAmt: 0.55, halo: "#F8E3BD", haloAmt: 0.35, stars: 0, ray: 0.5 },
    { u: 2.3, zen: "#6FA8E8", belt: "#A9CBF0", hor: "#DCE9F7", glow: "#F8E3BD", glowAmt: 0.3, halo: "#F8E3BD", haloAmt: 0.24, stars: 0, ray: 0.26 },
    { u: 5.0, zen: "#4B8FE2", belt: "#93BEEE", hor: "#CFE3F7", glow: "#F8E3BD", glowAmt: 0.12, halo: "#FFF4DE", haloAmt: 0.2, stars: 0, ray: 0.12 }
  ];
  const COLOUR_FIELDS = ["zen", "belt", "hor", "glow", "halo"];
  const AMOUNT_FIELDS = ["glowAmt", "haloAmt", "stars", "ray"];
  for (const key of KEYS) for (const field of COLOUR_FIELDS) key[field] = linear(key[field]);
  // The brand mark is a flat brass disc, so the sun is one colour with only a faint darker rim.
  const DISC_CORE = linear("#E4A747");
  const DISC_EDGE = linear("#D8963A");
  const EMBER_CORE = linear("#B9722E");
  const EMBER_EDGE = linear("#A9641F");
  const INK_LINEAR = { [INK]: linear(INK), [CHALK]: linear(CHALK) };

  function palette(k) {
    let i = 0;
    while (i < KEYS.length - 2 && k > KEYS[i + 1].u) i++;
    const a = KEYS[i], b = KEYS[i + 1];
    const t = clamp((k - a.u) / (b.u - a.u), 0, 1);
    const e = t * t * (3 - 2 * t);
    const out = {};
    for (const field of COLOUR_FIELDS) out[field] = a[field].map((v, n) => v + (b[field][n] - v) * e);
    for (const field of AMOUNT_FIELDS) out[field] = a[field] + (b[field] - a[field]) * e;
    return out;
  }

  // What is shared by both skies.
  const state = {
    heading: null,   // the theme a running change is going to
    paper: root.dataset.theme === "twilight" ? 0 : 1,
    paperFade: null,
    last: 0
  };

  // One per sky on the page. Lengths are CSS px inside the sky's box, with y down from its top.
  function makeSky(el) {
    const title = el.querySelector(".sky-title");
    const control = el.querySelector(".sun");
    if (!title || !control) return null;
    return {
      el,
      title,
      control,
      home: el.dataset.sky === "home",
      pin: el.closest(".sky-pin") || el,
      hint: el.querySelector(".sky-hint"),
      probe: el.querySelector(".sun-probe"),
      stillSun: el.querySelector(".sky-still-sun"),
      g: { W: 1, H: 1, r: 40, big: 40, ctl: 40, ax: 0, far: 0, dock: O_RISE / O_RADIUS, horizon: 1, letterH: 100, mask: [0, 0, 1, 1], box: [0, 0, 1, 1], texel: 1, span: 0, lead: 0, hintW: 0, hintH: 0 },
      mask: null,      // this sky's letters, as a texture
      drawn: "",       // what the last frame drawn here showed
      visible: false,
      live: false,
      docked: false,
      stick: 0,        // where the sky holds while pinned, in px from the top of the screen
      at: 0,           // where its top edge is now
      p: 0,            // how far its scroll has run, 0 to 1
      u: 0,            // the sun's height, in radii above the horizon
      x: 0,            // the sun's offset from its anchor, in px
      grow: 0,         // 1 while the homecoming sun is still at its travelling size
      lean: 0,
      leanTo: 0,
      lift: 0,
      lifted: { hover: false, focus: false },
      key: 0,          // the sky's hour
      rule: 1,         // how much of the horizon rule is drawn, from the centre out
      seam: 1,         // 1 when the foot of the sky must be plain paper, less during the load moment
      inks: { a: "", b: "" },
      move: null,
      drag: null,
      intro: null,
      suppressClick: false
    };
  }
  const stages = skies.map(makeSky).filter(Boolean);
  if (!stages.length) {
    root.classList.add("no-gl", "sky-off");
    return;
  }

  let active = null;
  let mastH = 64;
  let viewH = window.innerHeight;
  let others = 0;       // other little suns on screen (see [data-one-sun])
  const flags = { over: null, docked: null };

  // Without WebGL, and with reduced motion, each sky rests in one composed frame.
  const calm = () => reduce.matches || !gl;

  function maxU(s) {
    return Math.max(2.4, (s.g.horizon + s.stick - mastH - s.g.r - 14) / s.g.r);
  }

  // The sky's hour is always read from the sun's height: straight lines between these knots.
  function hourAt(s, u) {
    const knots = s.home
      ? [[DEEP, -3], [NIGHT, -1.3], [0, 0], [s.g.dock, 0.92], [s.g.dock + 6, 3.2]]
      : [[DEEP, -3], [NIGHT, -1.3], [0, 0], [DAWN, 0.85], [maxU(s), 4.4]];
    if (u <= knots[0][0]) return knots[0][1];
    for (let i = 1; i < knots.length; i++) {
      if (u <= knots[i][0]) {
        const [u0, k0] = knots[i - 1], [u1, k1] = knots[i];
        return k0 + (k1 - k0) * (u - u0) / (u1 - u0);
      }
    }
    return knots[knots.length - 1][1];
  }

  // Where the sun belongs for a theme, given how far this sky's scroll has run.
  function rest(s, value) {
    const night = value === "twilight";
    if (s.home) {
      // Daylight: the sun comes in level from the right edge, at the height of the o, and shrinks to fit it over
      // the last stretch. Twilight: it waits under the o and shows its crown once the sky is in place.
      const p = calm() ? 1 : s.p;
      if (night) return { u: DEEP + (NIGHT - DEEP) * smooth(0, 1, p), x: 0, grow: 0 };
      return { u: s.g.dock, x: s.g.far * (1 - p) * (1 - p), grow: 1 - smooth(0.6, 1, p) };
    }
    if (calm()) return { u: night ? NIGHT : STILL, x: 0, grow: 0 };
    const e = smooth(0, 1, s.p);
    return { u: night ? NIGHT + (DEEP - NIGHT) * e : DAWN + (maxU(s) - DAWN) * e, x: 0, grow: 0 };
  }

  function snap(s, value = root.dataset.theme) {
    const to = rest(s, value);
    s.u = to.u;
    s.x = to.x;
    s.grow = to.grow;
    s.key = hourAt(s, s.u);
  }

  // ---- WebGL ----

  const VERTEX = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

  const PRECISION = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif`;

  // Pass one, at low resolution: for each pixel, how much of the sun the letters hide. It walks from the pixel
  // toward the sun through the part of that line that crosses the headline, reading a softer copy of the letters
  // the farther it goes, so a shadow is crisp at a letter's foot and wide far from it.
  const LIGHT = `
uniform sampler2D uTex;
uniform vec2 uPx;
uniform vec2 uSun;
uniform vec4 uMask;
uniform vec4 uShape;
uniform float uHorizon;
uniform float uTexel;

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec2 P = gl_FragCoord.xy * uPx;
  vec2 toSun = uSun - P;
  float dist = length(toSun);
  vec2 dir = toSun / max(dist, 0.001);
  vec2 safe = vec2(abs(dir.x) < 1e-4 ? 1e-4 : dir.x, abs(dir.y) < 1e-4 ? 1e-4 : dir.y);
  vec2 t0 = (uMask.xy - P) / safe;
  vec2 t1 = (uMask.zw - P) / safe;
  vec2 lo = min(t0, t1);
  vec2 hi = max(t0, t1);
  float sA = max(max(lo.x, lo.y), 0.0);
  float sB = min(min(hi.x, hi.y), dist);
  float shade = 0.0;
  if (sB > sA) {
    bool ground = P.y < uHorizon;
    float reach = ground ? uShape.x : uShape.y;
    float soft = ground ? uShape.z : uShape.w;
    float jitter = ign(gl_FragCoord.xy);
    vec2 size = uMask.zw - uMask.xy;
    for (int i = 0; i < SAMPLES; i++) {
      float s = sA + (sB - sA) * (float(i) + jitter) / float(SAMPLES);
      vec2 uv = (P + dir * s - uMask.xy) / size;
      float lod = log2(max(1.0, (0.9 + s * soft) / uTexel));
      float hit = TEXL(uTex, uv, lod).r;
      shade = max(shade, hit * exp(-s / reach));
    }
  }
  gl_FragColor = vec4(shade, 0.0, 0.0, 1.0);
}`;

  // Pass two, at full resolution: the sky, the sun, the ground and the rule, lit through pass one.
  const SCENE = `
uniform sampler2D uLight;
uniform sampler2D uTex;
uniform vec2 uRes;
uniform vec2 uLightPx;
uniform float uScale;
uniform float uHorizon;
uniform vec3 uSun;
uniform vec3 uZen;
uniform vec3 uBelt;
uniform vec3 uHor;
uniform vec3 uGlow;
uniform vec3 uHalo;
uniform vec3 uDisc0;
uniform vec3 uDisc1;
uniform vec4 uAmt;
uniform vec3 uPaper;
uniform vec3 uTint;
uniform vec3 uWarm;
uniform vec3 uDusk;
uniform vec4 uGround;
uniform vec4 uMask;
uniform vec3 uInk;
uniform float uInkAmt;
uniform vec4 uRule;
uniform float uRuleLen;
uniform vec4 uQuiet;
uniform vec2 uCopy;
uniform float uTop;
uniform float uTexel;
uniform float uLetter;
uniform float uTime;

float hash(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.x + p.y) * p.x);
}

// For the dither: even at pixel coordinates in the thousands, where the star hash above shows a pattern.
float grain(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

vec3 encode(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// Horizon to zenith through a belt low in the sky, with warm light along the horizon under the sun.
vec3 sky(float h, float x) {
  vec3 c = mix(uHor, uBelt, smoothstep(0.0, 0.42, h));
  c = mix(c, uZen, smoothstep(0.28, 1.0, h));
  float dx = (x - uSun.x) / uRes.x;
  float band = exp(-h * 9.0) * (0.4 + 0.6 * exp(-dx * dx * 6.0));
  return mix(c, uGlow, clamp(band * uAmt.x, 0.0, 1.0));
}

void main() {
  vec2 px = gl_FragCoord.xy;
  vec2 uv = px / uRes;
  // The light pass is small and jittered. Five taps make it smooth.
  float shade = 0.36 * texture2D(uLight, uv).r
    + 0.16 * (texture2D(uLight, uv + vec2(uLightPx.x, 0.0)).r + texture2D(uLight, uv - vec2(uLightPx.x, 0.0)).r
    + texture2D(uLight, uv + vec2(0.0, uLightPx.y)).r + texture2D(uLight, uv - vec2(0.0, uLightPx.y)).r);

  float y = px.y - uHorizon;
  float skyH = uRes.y - uHorizon;
  float d = length(px - uSun.xy) / uSun.z;
  vec3 col;

  if (y >= 0.0) {
    float h = y / skyH;
    col = sky(h, px.x);

    // A thin haze right on the horizon.
    float haze = exp(-y / (7.0 * uScale));
    col = mix(col, mix(uHor, vec3(1.0), 0.3), haze * 0.45);

    // Light in the air: a close halo, a wide glow, and the shafts. The letters cut all three.
    float clear = 1.0 - shade;
    float halo = uAmt.y * (0.5 * exp(-max(d - 1.0, 0.0) * 3.2) + 0.2 * exp(-d * 0.6));
    float shaft = uAmt.w * (0.62 * exp(-d * 0.26) + 0.1);
    col += uHalo * (halo * mix(1.0, clear, 0.7) + shaft * clear);
    col *= 1.0 - shade * uAmt.w * 0.34;

    // Stars: one chance in each 28 px cell, kept clear of the headline and the top bar.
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
        lit *= smoothstep(0.08, 0.34, h) * (1.0 - quiet) * step(px.y, uTop);
        col = mix(col, vec3(0.888, 0.888, 0.905), clamp(lit * uAmt.z, 0.0, 1.0));
      }
    }

    // The sun: a flat brass disc with a crisp edge.
    float edge = clamp((uSun.z - length(px - uSun.xy)) / uScale + 0.5, 0.0, 1.0);
    col = mix(col, mix(uDisc0, uDisc1, smoothstep(0.9, 1.0, d)), edge);
  } else {
    // The ground is the page. Near the horizon it takes the sun's warmth, the letters' shadows, and a thin
    // sheen of the sky. By the foot of the screen it is plain paper again, so the page carries on from it.
    float depth = -y;
    float dn = depth / uHorizon;
    float near = exp(-dn * 3.4);
    float fade = 1.0 - smoothstep(0.5, 1.0, dn);
    col = uPaper;
    col *= mix(vec3(1.0), uDusk, mix(1.0, fade * (0.35 + 0.65 * near), uGround.y));
    col *= mix(vec3(1.0), uWarm, uGround.w * near);
    col = mix(col, col * uTint, clamp(shade * uGround.x, 0.0, 1.0) * fade);

    float fres = uGround.z * exp(-depth / (uLetter * 0.3)) * (1.0 - smoothstep(0.6, 1.15, depth / uLetter));
    // The reflection is held back where the copy begins, so words on it keep their contrast.
    fres *= mix(1.0, uCopy.y, smoothstep(uCopy.x * 0.45, uCopy.x, depth));
    if (fres > 0.002) {
      vec3 mirror = sky(depth / skyH, px.x);
      vec2 muv = (vec2(px.x, uHorizon + depth) - uMask.xy) / (uMask.zw - uMask.xy);
      float inside = step(0.0, muv.x) * step(muv.x, 1.0) * step(0.0, muv.y) * step(muv.y, 1.0);
      float lod = log2(max(1.0, (1.0 + depth * 0.1) / uTexel));
      float letters = TEXL(uTex, muv, lod).r * inside;
      mirror = mix(mirror, uInk, letters * uInkAmt);
      col = mix(col, mirror, fres);
    }
  }

  // The horizon rule, drawn from the centre outwards.
  float line = 1.0 - smoothstep(0.55 * uScale, 1.0 * uScale, abs(y - 0.25 * uScale));
  float span = step(abs(px.x - uRes.x * 0.5), uRuleLen * uRes.x * 0.5);
  col = mix(col, uRule.rgb, line * span * uRule.a);

  // Triangular dither of about one 8-bit step, so the gradient never bands.
  vec3 outc = encode(col) + (grain(px) + grain(px + 17.31) - 1.0) / 255.0;
  gl_FragColor = vec4(outc, 1.0);
}`;

  let gl = null;
  let ready = false;    // true once the headline's font has settled, so the mask is drawn in the right letters
  let raf = 0;
  let timer = 0;
  let dpr = 1;
  let scale = 1;
  let frames = 0;
  let draws = 0;
  // How much is drawn, as [canvas pixels at most, light pass size against CSS size]. It starts at the top and
  // steps down for good when frames run long, so a slower machine keeps its frame rate and gets a softer sky.
  const TIERS = [[3.6e6, 0.7], [2e6, 0.5], [1.1e6, 0.36]];
  let tier = 0;
  let slow = 0;
  let lastFrame = 0;
  let watching = true;
  const one = new Uint8Array(4);
  const progs = {};
  let lightTex = null;
  let fbo = null;
  let lightSize = [0, 0];
  // What the light texture holds now. The stars twinkle without moving the light, so those frames reuse it.
  let lit = "";
  const maskCanvas = document.createElement("canvas");

  // The shaders compile beside the page, off its main thread. Asking whether a compile worked waits for it to
  // finish, and on a first visit that wait was a third of a second with nothing on screen able to respond. So the
  // programs are only started here. linked() reads the answer once the browser says it is ready, and the canvas
  // draws nothing until then: the still sky stands in, as it does while the font loads.
  let parallel = null;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  }

  function program(fragment, names) {
    const prog = gl.createProgram();
    if (!prog) return null;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragment));
    gl.bindAttribLocation(prog, 0, "aPos");
    gl.linkProgram(prog);
    return { prog, names, uni: null };
  }

  // True once both programs are linked, false if one failed, null while the browser is still compiling.
  function linked() {
    const list = [progs.light, progs.scene];
    if (list.every(p => p.uni)) return true;
    if (gl.isContextLost()) return null;
    if (parallel && !list.every(p => gl.getProgramParameter(p.prog, parallel.COMPLETION_STATUS_KHR))) return null;
    if (!list.every(p => gl.getProgramParameter(p.prog, gl.LINK_STATUS))) return false;
    for (const p of list) {
      p.uni = {};
      for (const name of p.names) p.uni[name] = gl.getUniformLocation(p.prog, name);
    }
    return true;
  }

  // Calls then() once the programs are settled. If they failed, the page keeps its still sky for good.
  function whenLinked(then) {
    const check = () => {
      const state = gl ? linked() : true;
      if (state === null) {
        if (gl && !gl.isContextLost()) requestAnimationFrame(check);
        return;
      }
      if (!state) {
        gl = null;
        root.classList.add("no-gl");
        root.classList.remove("sky-on");
      }
      then();
    };
    check();
  }

  function setupGL() {
    // Must be asked for before the first compile.
    parallel = gl.getExtension("KHR_parallel_shader_compile");
    // Reading a softer copy of the letters needs explicit mip levels. Without the extension the shadows are
    // the same shape, only a little grainier.
    const lod = gl.getExtension("EXT_shader_texture_lod");
    const head = (lod ? "#extension GL_EXT_shader_texture_lod : enable\n" : "") + PRECISION
      + (lod ? "\n#define TEXL(s, uv, l) texture2DLodEXT(s, uv, l)\n" : "\n#define TEXL(s, uv, l) texture2D(s, uv)\n");
    progs.light = program(head + "#define SAMPLES 40\n" + LIGHT, ["uTex", "uPx", "uSun", "uMask", "uShape", "uHorizon", "uTexel"]);
    progs.scene = program(head + SCENE, ["uLight", "uTex", "uRes", "uLightPx", "uScale", "uHorizon", "uSun", "uZen", "uBelt", "uHor", "uGlow", "uHalo", "uDisc0", "uDisc1", "uAmt", "uPaper", "uTint", "uWarm", "uGround", "uMask", "uInk", "uInkAmt", "uDusk", "uRule", "uRuleLen", "uQuiet", "uCopy", "uTop", "uTexel", "uLetter", "uTime"]);
    if (!progs.light || !progs.scene) return false;

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    for (const s of stages) s.mask = gl.createTexture();
    lightTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, lightTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    fbo = gl.createFramebuffer();
    lightSize = [0, 0];
    lit = "";
    return true;
  }

  function startGL() {
    // In forced colours the page is the visitor's own palette, and the still's plain rule and sun are right.
    if (!forced.matches) {
      try {
        gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "low-power" });
      } catch {
        gl = null;
      }
      if (gl && !setupGL()) gl = null;
    }
    root.classList.toggle("no-gl", !gl);
    // While the canvas can draw, it draws the sun. Otherwise the still's own sun shows, in the o as well.
    root.classList.toggle("sky-on", !!gl);
  }

  // ---- Measuring, and the mask of the letters ----

  const pow2 = v => Math.pow(2, Math.ceil(Math.log2(Math.max(2, v))));

  // Each letter is drawn where the page put it, so the mask lines up with the real headline, kerning, wrapping
  // and all. The o of the word-mark is left out: that is where the sun goes.
  function measure(s) {
    const g = s.g;
    const rect = s.el.getBoundingClientRect();
    g.W = rect.width;
    g.H = rect.height;
    const style = getComputedStyle(s.title);
    const size = parseFloat(style.fontSize) || 100;
    const spacing = parseFloat(style.letterSpacing) || 0;
    g.letterH = size * 0.72;
    g.big = (s.probe && s.probe.getBoundingClientRect().width) || 40;

    const glyphs = [];
    const walker = document.createTreeWalker(s.title, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let lastNode = null;
    let hole = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.data;
      const skip = !!node.parentElement.closest("[data-sky-skip]");
      for (let i = 0; i < text.length; i++) {
        if (!text[i].trim()) continue;
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const box = range.getBoundingClientRect();
        if (!box.width) continue;
        const glyph = { ch: text[i], x: box.left - rect.left, top: box.top - rect.top, right: box.right - rect.left, skip };
        glyphs.push(glyph);
        lastNode = node;
        // The glyph's own box ends before its letter-spacing, which is negative here.
        if (skip) hole = (box.left + box.right - spacing) / 2 - rect.left;
      }
    }
    if (!glyphs.length) return;

    // A zero-size inline box sits on the baseline of its line, so one of them after the last letter gives how far
    // the baseline is below the top of a letter's box. Every letter shares the font, so that holds on every line.
    const mark = document.createElement("span");
    mark.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    lastNode.parentElement.appendChild(mark);
    const ascent = mark.getBoundingClientRect().bottom - rect.top - glyphs[glyphs.length - 1].top;
    mark.remove();

    let left = Infinity, right = -Infinity, top = Infinity, foot = -Infinity;
    for (const glyph of glyphs) {
      glyph.base = glyph.top + ascent;
      left = Math.min(left, glyph.x);
      right = Math.max(right, glyph.right);
      top = Math.min(top, glyph.base - size * 0.8);
      foot = Math.max(foot, glyph.base);
    }

    // The horizon is the last baseline, on a whole device pixel.
    dpr = Math.min(2, window.devicePixelRatio || 1);
    g.horizon = Math.round(foot * dpr) / dpr;
    const pad = 8;
    g.box = [left, top, right, g.horizon];
    g.mask = [left - pad, top - pad, right + pad, g.horizon + 2];

    if (s.home) {
      g.r = size * O_RADIUS;
      g.ctl = g.r;
      g.ax = hole === null ? g.W / 2 : hole;
      g.far = g.W - g.ax + g.big + 8;
    } else {
      g.r = g.big;
      g.ctl = g.big;
      g.ax = g.W / 2;
      g.far = 0;
    }
    if (s.hint) {
      g.hintW = s.hint.offsetWidth;
      g.hintH = s.hint.offsetHeight;
    }

    // The sky holds still for a stretch of scrolling. A sky a little taller than the screen holds with its foot on
    // the foot of the screen. One too tall to keep its headline in view does not hold at all.
    const over = g.H - viewH;
    let hold = !calm();
    s.stick = 0;
    if (over > 1) {
      if (over <= top - mastH - 8) s.stick = -over;
      else hold = false;
    }
    s.el.style.top = s.stick ? `${s.stick.toFixed(1)}px` : "";
    if (hold) s.pin.style.removeProperty("--scrub");
    else s.pin.style.setProperty("--scrub", "0px");
    g.span = Math.max(0, s.pin.offsetHeight - s.el.offsetHeight);
    // The homecoming starts once the horizon is a little way into the screen.
    g.lead = Math.max(viewH * 0.12, viewH * 0.88 - g.horizon);
    // How far under the rule the copy on the ground begins.
    const first = s.el.querySelector(".sky-copy > *");
    g.copy = first ? Math.max(8, first.getBoundingClientRect().top - rect.top - g.horizon) : g.H;

    if (!gl || gl.isContextLost() || !ready) return;

    // The mask: white letters on black, in a power-of-two texture so it can carry mip levels.
    const mw = g.mask[2] - g.mask[0];
    const mh = g.mask[3] - g.mask[1];
    maskCanvas.width = Math.min(2048, pow2(mw * 1.5));
    maskCanvas.height = Math.min(1024, pow2(mh * 1.5));
    const sx = maskCanvas.width / mw;
    const sy = maskCanvas.height / mh;
    g.texel = Math.max(1 / sx, 1 / sy);
    const ctx = maskCanvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, maskCanvas.width, maskCanvas.height);
    ctx.setTransform(sx, 0, 0, sy, -g.mask[0] * sx, -g.mask[1] * sy);
    ctx.fillStyle = "#fff";
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`;
    for (const glyph of glyphs) if (!glyph.skip) ctx.fillText(glyph.ch, glyph.x, glyph.base);

    s.drawn = "";
    gl.bindTexture(gl.TEXTURE_2D, s.mask);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    lit = "";
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  // Size the canvas and the light pass for the sky they are drawing.
  function fit(s) {
    if (!gl || gl.isContextLost()) return;
    const g = s.g;
    s.drawn = "";
    // Cap the canvas at about 3.6 million pixels, or fewer on a slow machine. The text is real text, so only the
    // sky is softer for it.
    scale = Math.min(dpr, Math.sqrt(TIERS[tier][0] / Math.max(1, g.W * g.H)));
    const w = Math.max(1, Math.round(g.W * scale));
    const h = Math.max(1, Math.round(g.H * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    // The light pass runs at about 0.7 of CSS size, whatever the screen's density.
    const lw = Math.max(2, Math.round(g.W * TIERS[tier][1]));
    const lh = Math.max(2, Math.round(g.H * TIERS[tier][1]));
    if (lightSize[0] !== lw || lightSize[1] !== lh) {
      lightSize = [lw, lh];
      lit = "";
      gl.bindTexture(gl.TEXTURE_2D, lightTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, lw, lh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, lightTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }

  function measureAll() {
    mastH = masthead ? masthead.offsetHeight : 64;
    viewH = window.innerHeight;
    for (const s of stages) measure(s);
    if (active) fit(active);
  }

  // ---- Scroll ----

  function setFlag(name, key, value) {
    if (!masthead || flags[key] === value) return;
    flags[key] = value;
    masthead.classList.toggle(name, value);
  }

  // The top bar is clear while it lies over a sky, and it keeps one sun on the screen: while a sky's sun is in
  // view the o of its word-mark is an empty ring, and when there is none the sun comes up into it.
  function setFlags(s) {
    let over = false;
    let sun = false;
    if (s && s.visible) {
      const g = s.g;
      over = s.at <= mastH * 0.5 && s.at + g.box[1] >= mastH + 12;
      const line = s.at + g.horizon;
      // During the load moment the sun is on its way up, so the word-mark does not take it for a beat first.
      sun = line > mastH && line - g.letterH < viewH && (!!s.intro || s.u + s.lift > -0.98);
    }
    setFlag("is-over-sky", "over", over);
    setFlag("is-docked", "docked", !sun && others === 0);
  }

  // Read once a frame, and only for the sky on screen.
  function readScroll(s) {
    const g = s.g;
    const top = s.pin.getBoundingClientRect().top;
    const gone = s.stick - top;   // how far the page has scrolled since this sky reached its place
    if (s.home) {
      const run = (g.lead + g.span) * 0.88;
      s.p = run > 1 ? clamp((g.lead + gone) / run, 0, 1) : 1;
    } else {
      // Where the first screen does not hold, the sun climbs as it scrolls away instead.
      s.p = clamp(gone / (g.span > 1 ? g.span : Math.max(1, g.horizon * 0.8)), 0, 1);
    }
    s.at = top > s.stick ? top : Math.min(s.stick, top + g.span);
  }

  // ---- Placing the DOM parts that follow the sun ----

  // Styles are written only when they change.
  const written = new WeakMap();
  function write(el, prop, value) {
    if (!el) return;
    let seen = written.get(el);
    if (!seen) written.set(el, (seen = {}));
    if (seen[prop] === value) return;
    seen[prop] = value;
    el.style[prop] = value;
  }

  function place(s) {
    const g = s.g;
    const u = s.u + s.lift;
    const x = g.ax + s.x + s.lean;
    const half = g.ctl + 12;
    // The handle keeps 44 px above the horizon when the sun is down.
    const centre = Math.min(g.horizon - u * g.r, g.horizon - 44 + half);
    write(s.control, "transform", `translate(${x.toFixed(1)}px, ${(centre - half).toFixed(1)}px)`);
    if (s.hint && !s.el.classList.contains("is-hint-done")) {
      const reach = g.hintW / 2 + 12;
      const hx = reach * 2 < g.W ? clamp(x, reach, g.W - reach) : g.W / 2;
      const hy = Math.max(mastH - s.at + g.hintH + 8, g.horizon - (Math.max(u, 0) + 1) * g.r - 14);
      write(s.hint, "transform", `translate(calc(${hx.toFixed(0)}px - 50%), calc(${hy.toFixed(0)}px - 100%))`);
    }
    // Under the canvas, the still's own sun follows too, so the page reads the same if the canvas is not drawing.
    if (s.stillSun && !s.live) {
      write(s.stillSun, "transform", `translate(${(x - g.W / 2).toFixed(1)}px, ${((1 - u) * g.r).toFixed(1)}px)`);
    }
    if (s.home) {
      const docked = !!gl && root.dataset.theme === "daylight" && Math.abs(s.x) < 0.6 && s.grow < 0.02 && Math.abs(s.u - g.dock) < 0.02;
      if (docked !== s.docked) {
        s.docked = docked;
        s.el.classList.toggle("is-home", docked);
      }
    }
  }

  // Each line of the headline takes the ink that reads on the sky behind it. The lower line stands in the
  // horizon's glow, so it stays dark later into dusk than the line above it. Only the live sky changes with the
  // sun, so over the still the lines keep the theme's own ink.
  function setInks(s) {
    let a = "", b = "";
    if (gl && ready) {
      a = s.key > (s.inks.a === INK ? -0.62 : -0.5) ? INK : CHALK;
      b = s.key > (s.inks.b === INK ? -0.92 : -0.8) ? INK : CHALK;
    }
    if (a !== s.inks.a) {
      s.inks.a = a;
      if (a) s.el.style.setProperty("--head-a", a);
      else s.el.style.removeProperty("--head-a");
    }
    if (b !== s.inks.b) {
      s.inks.b = b;
      if (b) s.el.style.setProperty("--head-b", b);
      else s.el.style.removeProperty("--head-b");
    }
  }

  // ---- Drawing ----

  function paint(s, now, force) {
    place(s);
    setInks(s);
    if (!gl || !ready || gl.isContextLost()) return;

    const g = s.g;
    const p = palette(s.key);
    const u = s.u + s.lift;
    const radius = g.r + (g.big - g.r) * s.grow;
    const sunX = g.ax + s.x + s.lean;
    const sunY = g.H - g.horizon + u * g.r;   // CSS px, y up from the foot of the sky
    const maskUp = [g.mask[0], g.H - g.mask[3], g.mask[2], g.H - g.mask[1]];
    const day = state.paper;
    const paper = PAPER.twilight.map((v, i) => v + (PAPER.daylight[i] - v) * day);
    const top = Math.max(0, mastH - s.at);
    const time = reduce.matches || p.stars <= 0.01 ? 0 : now / 1000;

    // A frame that would come out the same as the last one is not drawn again.
    const same = [u.toFixed(4), sunX.toFixed(2), radius.toFixed(2), s.key.toFixed(4), s.rule.toFixed(3), s.seam.toFixed(3), day.toFixed(3), top.toFixed(0), s.inks.b, time, g.copy.toFixed(0), canvas.width, canvas.height, tier].join(" ");
    if (!force && s.live && same === s.drawn) return;
    s.drawn = same;
    draws++;

    // Pass one: the light. It depends only on where the sun and the letters are.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.mask);
    let uni = progs.light.uni;
    const light = [s.el.dataset.sky, sunX.toFixed(2), sunY.toFixed(2), g.W, g.H, g.r, g.horizon, g.letterH, g.texel, maskUp.join()].join("|");
    if (force || light !== lit) {
      lit = light;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, lightSize[0], lightSize[1]);
      gl.useProgram(progs.light.prog);
      gl.uniform1i(uni.uTex, 0);
      gl.uniform2f(uni.uPx, g.W / lightSize[0], g.H / lightSize[1]);
      gl.uniform2f(uni.uSun, sunX, sunY);
      gl.uniform4fv(uni.uMask, maskUp);
      // Shadows on the ground are long when the sun is low and short when it is high.
      const groundReach = g.letterH * (0.75 + 2.6 / Math.max(u, 0.3));
      gl.uniform4f(uni.uShape, groundReach, g.H * 0.66, 0.02, 0.034);
      gl.uniform1f(uni.uHorizon, g.H - g.horizon);
      gl.uniform1f(uni.uTexel, g.texel);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Pass two: the scene.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(progs.scene.prog);
    uni = progs.scene.uni;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, lightTex);
    gl.uniform1i(uni.uLight, 1);
    gl.uniform1i(uni.uTex, 0);
    gl.uniform2f(uni.uRes, canvas.width, canvas.height);
    gl.uniform2f(uni.uLightPx, 1 / lightSize[0], 1 / lightSize[1]);
    gl.uniform1f(uni.uScale, scale);
    gl.uniform1f(uni.uHorizon, (g.H - g.horizon) * scale);
    gl.uniform3f(uni.uSun, sunX * scale, sunY * scale, radius * scale);
    gl.uniform3fv(uni.uZen, p.zen);
    gl.uniform3fv(uni.uBelt, p.belt);
    gl.uniform3fv(uni.uHor, p.hor);
    gl.uniform3fv(uni.uGlow, p.glow);
    gl.uniform3fv(uni.uHalo, p.halo);
    // Under the horizon the disc cools to an ember, so light letters still read over its crown.
    const ember = 1 - smooth(-0.45, 0.25, u);
    gl.uniform3fv(uni.uDisc0, DISC_CORE.map((v, i) => v + (EMBER_CORE[i] - v) * ember));
    gl.uniform3fv(uni.uDisc1, DISC_EDGE.map((v, i) => v + (EMBER_EDGE[i] - v) * ember));
    gl.uniform4f(uni.uAmt, p.glowAmt, p.haloAmt, p.stars, p.ray);
    gl.uniform3fv(uni.uPaper, paper.map(v => toLinear(v / 255)));
    // Shadows are cool at dawn and nearer to grey by noon.
    const noon = smooth(0.4, 3.6, s.key);
    gl.uniform3f(uni.uTint, 0.4 + 0.3 * noon, 0.48 + 0.26 * noon, 0.8 + 0.04 * noon);
    gl.uniform3f(uni.uWarm, 1.0, 0.925, 0.78);
    const shadow = day * smooth(0.0, 0.4, u) * (0.92 - 0.3 * noon);
    // Before the sun is up the page takes the colour of the low sky. By dawn it is plain paper.
    const duskAmt = day * (1 - smooth(-0.6, 0.75, s.key));
    const dusk = p.belt.map((v, i) => 1 + (Math.min(1, (v * 0.8 + p.hor[i] * 0.2) * 1.55 + 0.06) - 1) * duskAmt);
    gl.uniform3fv(uni.uDusk, dusk);
    const sheen = 0.16 + 0.38 * (1 - day);
    const warm = day * smooth(-0.1, 0.3, u) * (1 - smooth(0.6, 3.2, s.key));
    gl.uniform4f(uni.uGround, shadow, s.seam, sheen, warm);
    gl.uniform1f(uni.uInkAmt, 0.22 + 0.4 * (1 - day));
    gl.uniform4f(uni.uMask, maskUp[0] * scale, maskUp[1] * scale, maskUp[2] * scale, maskUp[3] * scale);
    gl.uniform3fv(uni.uInk, INK_LINEAR[s.inks.b] || INK_LINEAR[INK]);
    // The rule, at the weight and colour of the CSS one (--horizon) in each theme.
    if (day > 0.5) gl.uniform4f(uni.uRule, 0.0056, 0.006, 0.007, 0.5);
    else gl.uniform4f(uni.uRule, 0.888, 0.888, 0.905, 0.34);
    gl.uniform1f(uni.uRuleLen, s.rule);
    gl.uniform4f(uni.uQuiet, (g.box[0] - 14) * scale, (g.H - g.box[3]) * scale, (g.box[2] + 14) * scale, (g.H - g.box[1] + 14) * scale);
    // In Twilight the reflections are light on a dark page, and the copy is light too.
    gl.uniform2f(uni.uCopy, g.copy * scale, 0.3 + 0.7 * day);
    gl.uniform1f(uni.uTop, canvas.height - top * scale);
    gl.uniform1f(uni.uTexel, g.texel * scale);
    gl.uniform1f(uni.uLetter, g.letterH * scale);
    gl.uniform1f(uni.uTime, time);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (!s.live) {
      s.live = true;
      s.el.classList.add("is-live");
    }
  }

  // What a frame really costs: draw one and wait for it. Long gaps between frames can also come from a screen
  // held at 30 frames a second or a busy page, and drawing less would not help those.
  function cost() {
    const start = performance.now();
    paint(active, start, true);
    // Reading a pixel back is what waits for the frame. gl.finish() returns before the drawing is done.
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
    return performance.now() - start;
  }

  function stepDown() {
    if (!gl || !active || tier >= TIERS.length - 1) return false;
    tier++;
    slow = 0;
    lastFrame = 0;
    fit(active);
    return true;
  }

  // ---- The clock ----

  // The load moment runs on the clock of the CSS still, which started at first paint: the still's sun has an
  // animation of the same length, and the canvas reads its time. So the canvas joins the moment where it is.
  function startIntro(s) {
    if (!s.stillSun || !s.stillSun.getAnimations || !root.classList.contains("sky-intro")) return false;
    const clock = s.stillSun.getAnimations().find(a => a.animationName === "sky-rise" || a.animationName === "sky-settle");
    if (!clock) return false;
    const night = root.dataset.theme === "twilight";
    // Daylight: the sun comes up from under the rule at first light. Twilight: it goes down from just above.
    s.intro = { clock, from: night ? 0.3 : -1.12, key: night ? 0.35 : -0.42 };
    s.u = s.intro.from;
    s.x = 0;
    s.rule = 0;
    s.seam = night ? 1 : 0;
    return true;
  }

  function endIntro(s) {
    if (s.intro) {
      s.intro = null;
      s.rule = 1;
      s.seam = 1;
    }
    if (!s.home) root.classList.remove("sky-intro");
  }

  // Advance whatever is moving. Returns true while something still is.
  function step(s, now) {
    let moving = false;
    const dt = state.last ? Math.min(100, now - state.last) : 16;
    state.last = now;
    const still = reduce.matches;

    if (state.paperFade) {
      const f = state.paperFade;
      const t = clamp((now - f.start) / PAPER_MS, 0, 1);
      state.paper = f.from + (f.to - f.from) * easeOut(t);
      if (t >= 1) state.paperFade = null;
      else moving = true;
    }

    let fixedKey = null;
    if (s.intro) {
      const time = typeof s.intro.clock.currentTime === "number" ? s.intro.clock.currentTime : INTRO_MS;
      const t = s.intro.clock.playState === "finished" ? 1 : clamp(time / INTRO_MS, 0, 1);
      const e = sunrise(clamp((t - 0.1) / 0.9, 0, 1));
      const to = rest(s, root.dataset.theme);
      s.u = s.intro.from + (to.u - s.intro.from) * e;
      s.x = 0;
      s.rule = sunrise(clamp(t / 0.42, 0, 1));
      if (s.seam < 1) s.seam = e;
      // The sky keeps its own time through the load moment: first light to dawn, or sunset to dusk.
      fixedKey = s.intro.key + (hourAt(s, to.u) - s.intro.key) * e;
      if (t >= 1) {
        endIntro(s);
        fixedKey = null;
      } else {
        moving = true;
      }
    } else if (s.drag) {
      moving = true;
    } else if (s.move) {
      const m = s.move;
      const t = m.duration > 0 ? clamp((now - m.start) / m.duration, 0, 1) : 1;
      const e = m.ease(t);
      const to = rest(s, m.theme);
      s.u = m.fromU + (to.u - m.fromU) * e;
      s.x = m.fromX + (to.x - m.fromX) * e;
      // The page's theme flips as the sun crosses the horizon.
      const side = t >= 1 ? m.theme : themeAt(s.u);
      if (m.flip && side !== root.dataset.theme) theme.apply(side);
      if (t >= 1) {
        s.move = null;
        if (m.flip) state.heading = null;
      } else {
        moving = true;
      }
    } else {
      // At rest the sun follows the hour that scroll says, a little behind, so wheel steps come out smooth.
      const to = rest(s, root.dataset.theme);
      const k = still ? 1 : 1 - Math.exp(-dt / 110);
      if (Math.abs(to.u - s.u) > 0.003) {
        s.u += (to.u - s.u) * k;
        moving = true;
      } else {
        s.u = to.u;
      }
      if (Math.abs(to.x - s.x) > 0.3) {
        s.x += (to.x - s.x) * k;
        moving = true;
      } else {
        s.x = to.x;
      }
    }

    // The homecoming sun shrinks to the size of the o as it arrives.
    const grow = s.drag ? s.grow : rest(s, state.heading || root.dataset.theme).grow;
    if (!still && Math.abs(grow - s.grow) > 0.004) {
      s.grow += (grow - s.grow) * (1 - Math.exp(-dt / 110));
      moving = true;
    } else {
      s.grow = grow;
    }

    // The first screen's sun leans toward the pointer, so the shadows turn as it moves.
    const leanTo = s.drag || s.intro || still ? 0 : s.leanTo;
    if (Math.abs(leanTo - s.lean) > 0.2) {
      s.lean += (leanTo - s.lean) * (1 - Math.exp(-dt / 160));
      moving = true;
    } else {
      s.lean = leanTo;
    }

    // A small lift on hover and focus says the sun can be moved. It is drawn only, never part of the sun's height.
    const want = (s.lifted.hover || s.lifted.focus) && !s.drag && !s.move && !s.intro ? LIFT : 0;
    if (still) {
      s.lift = want;
    } else if (Math.abs(want - s.lift) > 0.002) {
      s.lift += (want - s.lift) * (1 - Math.exp(-dt / 50));
      moving = true;
    } else {
      s.lift = want;
    }

    s.key = fixedKey === null ? hourAt(s, s.u) : fixedKey;
    return moving;
  }

  function frame(now) {
    raf = 0;
    clearTimeout(timer);
    const s = active;
    // With no sky on screen there is nothing to read and nothing to draw.
    if (!s) {
      state.last = 0;
      lastFrame = 0;
      return;
    }
    readScroll(s);
    const moving = step(s, now);
    paint(s, now);
    setFlags(s);
    frames++;
    if (document.hidden) {
      state.last = 0;
      lastFrame = 0;
      return;
    }
    if (moving) {
      // Twelve more long frames than short ones in a run of movement: if the drawing is what takes the time,
      // draw less from here on. If it is not, stop watching.
      const dt = lastFrame ? now - lastFrame : 0;
      lastFrame = now;
      if (watching && gl && s.live) {
        if (dt > 24 && dt < 250) slow++;
        else if (dt > 0 && slow > 0) slow--;
        if (slow >= 12) {
          slow = 0;
          if (Math.min(cost(), cost()) > 10) watching = stepDown();
          else watching = false;
        }
      }
      request();
    } else {
      state.last = 0;
      lastFrame = 0;
      // Only the stars move now, so twinkle at about 12 frames a second.
      if (s.live && !reduce.matches && palette(s.key).stars > 0.01) timer = setTimeout(request, 80);
    }
  }

  function request() {
    if (!raf && active) raf = requestAnimationFrame(frame);
  }

  // Finish whatever is under way at once: used when a sky leaves the screen or motion is turned down. A move that
  // waited while its sky was out of sight would otherwise carry on later and undo a choice made in the meantime.
  function settle(s) {
    endIntro(s);
    const m = s.move;
    s.move = null;
    if (m && m.flip) {
      state.heading = null;
      if (m.theme !== root.dataset.theme) theme.apply(m.theme);
    }
    if (state.paperFade) {
      state.paper = state.paperFade.to;
      state.paperFade = null;
    }
    if (!s.drag) snap(s);
    s.lean = 0;
    s.leanTo = 0;
  }

  // The canvas goes to whichever sky is on screen. With none, nothing is drawn and no frames are asked for.
  function choose() {
    const next = active && active.visible ? active : stages.find(s => s.visible) || null;
    if (next === active) return;
    if (active) {
      settle(active);
      active.live = false;
      active.el.classList.remove("is-live");
    }
    active = next;
    clearTimeout(timer);
    if (!active) {
      setFlags(null);
      return;
    }
    if (canvas.parentElement !== active.el) active.el.insertBefore(canvas, active.control);
    fit(active);
    readScroll(active);
    if (!active.intro && !active.drag && !active.move) snap(active);
    request();
  }

  // ---- Theme ----

  function label() {
    const night = (state.heading || root.dataset.theme) === "twilight";
    for (const s of stages) {
      s.control.setAttribute("aria-checked", String(night));
      if (s.hint) {
        s.hint.textContent = night
          ? "Drag the sun up from the horizon for the light theme."
          : "Drag the sun below the horizon for the dark theme.";
      }
    }
  }

  // The label by the sun stops showing once the theme has changed by any route.
  const HINT_KEY = "cloudless-sky-hint";
  function hintDone() {
    for (const s of stages) s.el.classList.add("is-hint-done");
    try { localStorage.setItem(HINT_KEY, "done"); } catch { /* the label still hides for this visit */ }
  }
  try {
    if (localStorage.getItem(HINT_KEY) === "done") for (const s of stages) s.el.classList.add("is-hint-done");
  } catch { /* ignore storage restrictions */ }

  // The toggles call this. When a sky is on screen it takes the change: the sun crosses the horizon and the theme
  // flips as it does, and this returns true. Otherwise it returns false and the change happens at once.
  function go(value, from) {
    const s = from && from.visible ? from : active;
    if (!s || s.drag) return false;
    // The still in the download band has no sun of its own to move.
    if (reduce.matches || document.hidden || (!gl && s.home)) {
      settle(s);
      return false;
    }
    endIntro(s);
    state.heading = value;
    label();
    theme.syncControls?.(value === "twilight");
    s.move = { fromU: s.u, fromX: s.x, theme: value, start: performance.now(), duration: CHANGE_MS, ease: crossing, flip: true };
    request();
    return true;
  }

  // A change from outside the page, such as the system switching theme. It ends any move, so the move cannot undo it.
  function show(value) {
    state.heading = null;
    for (const s of stages) {
      s.move = null;
      if (s.drag) continue;
      endIntro(s);
      snap(s, value);
    }
    request();
  }

  function toggle(s) {
    if (s.drag) return;
    const now = state.heading || root.dataset.theme;
    const value = now === "daylight" ? "twilight" : "daylight";
    theme.save(value);
    if (!go(value, s)) theme.apply(value);
  }

  // Every change of theme, by any route, ends up here. The ground in the canvas fades with the page, and a sky
  // that is not in the middle of the change puts its sun at rest on the new side.
  new MutationObserver(() => {
    label();
    hintDone();
    const to = root.dataset.theme === "twilight" ? 0 : 1;
    if (reduce.matches || !active || !active.live) {
      state.paper = to;
      state.paperFade = null;
    } else if (to !== state.paper) {
      state.paperFade = { from: state.paper, to, start: performance.now() };
    }
    for (const s of stages) {
      if (s.move || s.drag) continue;
      endIntro(s);
      snap(s);
    }
    request();
  }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });

  // ---- The sun as a handle ----

  function bind(s) {
    const { control, g } = s;

    control.addEventListener("pointerdown", event => {
      if (event.button !== 0 || s.drag) return;
      s.suppressClick = false;
      endIntro(s);
      const cutShort = !!state.heading;
      s.move = null;
      state.heading = null;
      // The lean and the lift are drawn only. Fold the lean in and drop the lift, so the grab point is true.
      s.x += s.lean;
      s.lean = 0;
      s.lift = 0;
      if (themeAt(s.u) !== root.dataset.theme) theme.apply(themeAt(s.u));
      // A change the grab cut short was saved when it began. Save the side the sun is on now instead, so a
      // reload shows what the page shows.
      if (cutShort) {
        theme.save(root.dataset.theme);
        label();
        theme.syncControls?.(root.dataset.theme === "twilight");
      }
      const rect = s.el.getBoundingClientRect();
      const sunX = rect.left + g.ax + s.x;
      const sunY = rect.top + g.horizon - s.u * g.r;
      s.drag = { id: event.pointerId, x0: event.clientX, y0: event.clientY, gx: event.clientX - sunX, gy: event.clientY - sunY, moved: false };
      try { control.setPointerCapture(event.pointerId); } catch { /* the drag still works while over the sun */ }
      control.classList.add("is-dragging");
      request();
    });

    control.addEventListener("pointermove", event => {
      const drag = s.drag;
      if (!drag || event.pointerId !== drag.id) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.x0, event.clientY - drag.y0) < 4) return;
      drag.moved = true;
      const rect = s.el.getBoundingClientRect();
      s.u = clamp((rect.top + g.horizon - (event.clientY - drag.gy)) / g.r, -1.6, maxU(s));
      const edge = g.r + 8;
      s.x = clamp(event.clientX - drag.gx - rect.left, Math.min(edge, g.ax), Math.max(g.W - edge, g.ax)) - g.ax;
      const side = themeAt(s.u);
      if (side !== root.dataset.theme) {
        theme.apply(side);
        theme.save(side);
      }
      request();
    });

    const release = event => {
      const drag = s.drag;
      if (!drag || event.pointerId !== drag.id) return;
      s.drag = null;
      state.heading = null;
      control.classList.remove("is-dragging");
      if (drag.moved) s.suppressClick = event.type === "pointerup";
      label();
      theme.syncControls?.(root.dataset.theme === "twilight");
      // Back to where scroll says the sun belongs, on this side of the horizon.
      s.move = { fromU: s.u, fromX: s.x, theme: root.dataset.theme, start: performance.now(), duration: reduce.matches ? 0 : 900, ease: sunrise, flip: false };
      request();
    };
    control.addEventListener("pointerup", release);
    control.addEventListener("pointercancel", release);

    control.addEventListener("click", () => {
      if (s.suppressClick) {
        s.suppressClick = false;
        return;
      }
      toggle(s);
    });

    control.addEventListener("keydown", event => {
      const want = { ArrowUp: "daylight", ArrowRight: "daylight", ArrowDown: "twilight", ArrowLeft: "twilight" }[event.key];
      if (!want || s.drag) return;
      event.preventDefault();
      if ((state.heading || root.dataset.theme) !== want) toggle(s);
    });

    control.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") {
        s.lifted.hover = true;
        request();
      }
    });
    control.addEventListener("pointerleave", () => {
      s.lifted.hover = false;
      request();
    });
    control.addEventListener("focus", () => {
      // Where overflow: clip is missing, focus can scroll the sky's own box. Put it back.
      s.el.scrollTop = 0;
      s.lifted.focus = true;
      request();
    });
    control.addEventListener("blur", () => {
      s.lifted.focus = false;
      request();
    });

    // A mouse anywhere over the first screen tips the light toward it.
    if (!s.home) {
      s.el.addEventListener("pointermove", event => {
        if (event.pointerType !== "mouse" || s.drag) return;
        const rect = s.el.getBoundingClientRect();
        s.leanTo = clamp((event.clientX - rect.left - g.W / 2) / (g.W / 2), -1, 1) * LEAN * g.r;
        request();
      });
      s.el.addEventListener("pointerleave", () => {
        s.leanTo = 0;
        request();
      });
    }
  }

  // ---- Watching the page ----

  // The listener only asks for a frame. The frame reads the scroll, once.
  window.addEventListener("scroll", request, { passive: true });

  if ("IntersectionObserver" in window) {
    const watch = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const s = stages.find(item => item.el === entry.target);
        if (s) s.visible = entry.isIntersecting;
      }
      choose();
    });
    for (const s of stages) watch.observe(s.el);

    // Other small suns on the page count toward the one-sun rule too: while one is in view the word-mark keeps
    // its ring. Mark any element that draws a sun with data-one-sun.
    const suns = document.querySelectorAll("[data-one-sun], .pick-sun");
    if (suns.length) {
      const seen = new Set();
      const sunWatch = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) seen.add(entry.target);
          else seen.delete(entry.target);
        }
        others = seen.size;
        setFlags(active);
      }, { rootMargin: "-64px 0px 0px 0px" });
      for (const el of suns) sunWatch.observe(el);
    }

    // The app window rises over the ground as it comes into view, once.
    const shot = document.querySelector("#interface");
    if (shot && !reduce.matches) {
      root.classList.add("sky-rises");
      const reveal = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          shot.classList.add("is-in");
          reveal.disconnect();
        }
      }, { threshold: 0.08 });
      reveal.observe(shot);
    }
  } else {
    for (const s of stages) s.visible = true;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (active) settle(active);
    } else {
      request();
    }
  });

  reduce.addEventListener?.("change", () => {
    for (const s of stages) settle(s);
    clearTimeout(timer);
    root.classList.remove("sky-rises");
    measureAll();
    for (const s of stages) if (!s.drag) snap(s);
    request();
  });

  canvas.addEventListener("webglcontextlost", event => {
    event.preventDefault();
    for (const s of stages) {
      s.live = false;
      s.el.classList.remove("is-live");
    }
    root.classList.remove("sky-on");
    clearTimeout(timer);
    // The still sky takes over. Keep stepping, so a move under way still ends where it was heading.
    request();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    if (setupGL()) {
      root.classList.add("sky-on");
      // Nothing is drawn until the new programs are linked, and not before the font has settled either.
      ready = false;
      whenLinked(() => {
        ready = begun;
        measureAll();
        request();
      });
    } else {
      gl = null;
      root.classList.add("no-gl");
      measureAll();
    }
  });

  let resizeTimer = 0;
  const remeasure = () => {
    measureAll();
    if (active) {
      readScroll(active);
      if (!active.intro && !active.drag && !active.move) snap(active);
    }
    request();
  };
  // The mask is rebuilt just after a resize, when the size has stopped changing.
  const queueMeasure = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(remeasure, 60);
  };
  window.addEventListener("resize", queueMeasure);
  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(queueMeasure);
    for (const s of stages) {
      observer.observe(s.el);
      observer.observe(s.title);
    }
    if (masthead) observer.observe(masthead);
  }

  // ---- Start ----

  startGL();
  label();
  for (const s of stages) {
    if (s.hint) s.hint.hidden = false;
    s.control.hidden = false;
    bind(s);
  }
  mastH = masthead ? masthead.offsetHeight : 64;
  for (const s of stages) {
    measure(s);
    const box = s.el.getBoundingClientRect();
    s.visible = box.bottom > 0 && box.top < viewH;
  }
  const first = stages[0];
  choose();
  // The load moment plays on the first screen, when the page opens at its top. Without WebGL the still plays it
  // by itself, in CSS, and it is only ended here if it has no place.
  const opening = active === first && !first.home && !reduce.matches && !document.hidden && first.p < 0.02;
  if (opening && gl) startIntro(first);
  if (!opening || (gl && !first.intro)) endIntro(first);
  if (first.stillSun) first.stillSun.addEventListener("animationend", () => endIntro(first));
  request();

  // The letters must be in Jost before the mask is drawn from them.
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    whenLinked(() => {
      ready = true;
      remeasure();
    });
  };
  if (document.fonts && document.fonts.load) {
    document.fonts.load('500 1em "Jost"').then(begin, begin);
    setTimeout(begin, 1500);
    // A font that arrives after that still changes where the letters are.
    document.fonts.ready.then(() => {
      if (begun) remeasure();
    });
  } else {
    begin();
  }

  window.cloudlessSky = {
    go,
    show,
    heading: () => state.heading,
    // For checking the page from a console or a test.
    debug: {
      live: () => !!(active && active.live),
      active: () => (active ? active.el.dataset.sky : null),
      frames: () => frames,
      draws: () => draws,
      tier: () => tier,
      size: () => [canvas.width, canvas.height, lightSize[0], lightSize[1]],
      sun: () => (active ? { u: active.u, x: active.x, p: active.p, key: active.key, grow: active.grow } : null),
      geometry: () => (active ? active.g : null),
      // The colour the canvas shows at a point in the sky on screen, as 0 to 255. It draws a frame first.
      pixel(x, y) {
        if (!gl || !active || !active.live) return null;
        paint(active, performance.now(), true);
        const out = new Uint8Array(4);
        gl.readPixels(Math.round(x * scale), Math.round((active.g.H - y) * scale), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
        return [out[0], out[1], out[2]];
      }
    }
  };
})();
