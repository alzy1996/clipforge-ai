#!/usr/bin/env node
/**
 * Text parity (docs/05 §8.9, T3 package C): the app draws every text, for the preview canvas and for
 * the export sprites, from one layout. This checks in Chromium (Playwright, taken from the machine
 * like scripts/shots.cjs, never added to package.json) and FFmpeg (the machine's; the overlay chain
 * is LGPL: scale, format, overlay, png):
 *
 *   1. DOM = canvas: the real preview/TextLayer.tsx at rest, its DOM words shown (test mode,
 *      :root[data-text-dom="dom"]) against its .pv-gfx canvas, same frame size, for EN, AR, a
 *      Latin-first mixed line, an Arabic-first mixed line and a justified multi-line text, in both UI
 *      languages: every word's ink box within 1 px on all four sides; whole-frame PSNR ≥ 35 dB.
 *   2. Arabic: the end of Typewriter and Word by word (drawn word by word) against the whole-line
 *      drawing: PSNR ≥ 40 dB, or max difference ≤ 24 with ≤ 0.1 % of pixels over.
 *   3. Per-letter detector: mid-animation, each drawn Arabic word's ink equals its isolated shaped
 *      drawing within 1 px (a letter-by-letter drawing is wider; its width is printed as the control).
 *   4. Overlay: every animation (12 kinds; In and Out at k = 0, 1, mid, last; word by word In) plus
 *      a rest frame, in EN (Nunito), AR (Cairo) and mixed ("GG يا شباب"): the export path (sprites.ts
 *      renderSprites PNG → ffmpeg scale=in_range=pc:out_range=tv:out_color_matrix=bt709 →
 *      format=yuva444p → overlay=format=yuv444 on a BT.709 limited yuv444p picture) against the
 *      preview path (graphics.ts on a canvas over the same picture) at 1920 × 1080; and at 960 × 540
 *      (canvas transform 0.5, blur radii × 0.5) the sprite of that size (the same drawing on a
 *      transparent canvas) through the same overlay chain on the 960 picture: one sprite, both sides,
 *      minimum PSNR ≥ 42 dB at both sizes. The radii: every Blur frame whose radius at 960 is ≥ 1 px
 *      is closer to the 1920 export area-scaled with radii × 0.5 than a control drawn with unscaled
 *      radii (gated); that
 *      cross-size PSNR itself is reported only (resampling: ≈ 44 dB already at rest).
 *
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/parity-text.cjs [--out=<dir>] [--no-build] [--only=dom,arabic,overlay]
 *
 * Builds a small test page with Vite (the app's own modules), serves it on 127.0.0.1, prints one
 * line per check and a summary, writes report.json in --out, and exits 1 when a gate fails.
 * Nothing it makes goes into git (default --out: the system temp folder).
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const APP = path.resolve(__dirname, "..");
const SRC = path.join(APP, "src");
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const OUT = path.resolve(args.out || path.join(os.tmpdir(), "clipforge-parity-text"));
const ONLY = new Set(String(args.only || "dom,arabic,overlay").split(","));
const HARNESS = path.join(OUT, "harness");
const DIST = path.join(OUT, "dist");
const WORK = path.join(OUT, "work");

/** Gates (docs/05 §8.9). */
const GATE = { inkPx: 1, domPsnr: 35, arPsnr: 40, arMaxDiff: 24, arOverShare: 0.001, letterPx: 1, overlayPsnr: 42 };

// --- the test page ------------------------------------------------------------------------------

const MAIN_TS = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "@app/editor/preview/textFonts.css";
import "@app/editor/panels.css";
import "@app/editor/preview/text.css";
import { TextLayer } from "@app/editor/preview/TextLayer";
import { useEditor } from "@app/editor/state";
import { useApp } from "@app/state/store";
import { drawGraphics, drawTextState } from "@app/editor/preview/graphics";
import { ensureFonts, layoutText, styleFor } from "@app/editor/preview/textLayout";
import { REST, animAtQ, textAnimAt } from "@app/editor/model/textAnim";
import { renderSprites } from "@app/editor/export/sprites";
import { DEFAULT_TEXT_STYLE } from "@app/editor/model/types";

const root = document.getElementById("root");
let reactRoot = null;

/** A one-text project (30 fps, 90 frames); the text on TEXT 1 (captions role when asked). */
function project(spec, anim) {
  const style = { ...DEFAULT_TEXT_STYLE, ...spec.style };
  const item = {
    id: "i1", kind: "text", trackId: "t5", start: 0, dur: 90, text: spec.text, style,
    x: spec.x ?? 0.5, y: spec.y ?? 0.5, animIn: null, animOut: null, wordAt: null, at916: null,
  };
  if (anim) {
    if (anim.side === "in") item.animIn = { kind: anim.kind, dur: anim.kind === "kinetic" ? 90 : 12 };
    else item.animOut = { kind: anim.kind, dur: 12 };
  }
  return {
    v: 2, jobId: "j", vodId: "v", fps: 30, rate: { num: 30, den: 1 }, aspect: "16x9",
    tracks: [
      { id: "t1", kind: "media", n: 1, main: true, hidden: false, locked: false },
      { id: "t5", kind: "text", n: 1, main: false, hidden: false, locked: false, ...(spec.captions ? { role: "captions" } : {}) },
    ],
    items: [item], transitions: [], fadeIn: null, fadeOut: null, nextId: 10,
  };
}

const frames = (n = 2) => new Promise((r) => { const step = (k) => (k <= 0 ? r() : requestAnimationFrame(() => step(k - 1))); step(n); });

function setLang(lang) {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
  useApp.setState({ lang });
}

/** Mounts the real TextLayer over a plain frame; returns each word's DOM rects. */
async function mountText(spec, w, h, bg) {
  const p = project(spec, null);
  await ensureFonts(p.items[0].style, spec.text);
  useEditor.setState({ project: p, playhead: 30, selection: [], status: "ready", playing: false });
  root.innerHTML = "";
  const host = document.createElement("div");
  host.className = "pv-frame";
  Object.assign(host.style, { position: "absolute", left: "0px", top: "0px", width: w + "px", height: h + "px", borderRadius: "0", background: bg, overflow: "hidden" });
  root.appendChild(host);
  if (reactRoot) reactRoot.unmount();
  reactRoot = createRoot(host);
  const grab = { current: null };
  flushSync(() => reactRoot.render(createElement(TextLayer, { frame: { left: 0, top: 0, width: w, height: h }, grips: [], grab, onPlaced: () => {}, onGripRest: () => {} })));
  await document.fonts.ready;
  await frames(3);
  const words = document.querySelector(".pv-words");
  const node = words && words.firstChild;
  const out = [];
  if (node) {
    const re = /\\S+/gu;
    let m;
    const range = document.createRange();
    while ((m = re.exec(spec.text)) !== null) {
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      out.push({ text: m[0], rects: [...range.getClientRects()].map((r) => ({ left: r.left, top: r.top, width: r.width, height: r.height })) });
    }
  }
  const fs = parseFloat(getComputedStyle(document.querySelector(".pv-text")).fontSize);
  return { words: out, fontPx: fs };
}

function textDom(mode) {
  if (mode) document.documentElement.dataset.textDom = mode;
  else delete document.documentElement.dataset.textDom;
}

/** The control: hides (or shows again) the canvas, so a canvas-mode frame must then show no words. */
function hideCanvas(hide) {
  for (const c of document.querySelectorAll(".pv-gfx")) c.style.visibility = hide ? "hidden" : "";
}

/** RGBA of a drawing on a canvas of the frame (transparent ground) at scale 1. */
function drawn(item, state, w = 1920, h = 1080) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  const layout = layoutText(item, "16x9");
  drawTextState(g, item, layout, state, 1);
  return { data: g.getImageData(0, 0, w, h).data, layout };
}

function psnr(a, b) {
  let se = 0, max = 0, over = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a[i + c] - b[i + c]);
      se += d * d; n++;
      if (d > max) max = d;
    }
    const dm = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
    if (dm > 24) over++;
  }
  const mse = se / n;
  return { psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), max, overShare: over / (a.length / 4) };
}

/** Ink (alpha > 32) bounds inside a region of an RGBA picture w wide. */
function inkBox(data, w, x0, y0, x1, y1) {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.ceil(y1); y++)
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++)
      if (data[(y * w + x) * 4 + 3] > 32) { if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y; }
  return r < l ? null : { l, t, r, b, w: r - l + 1 };
}

/** Checks 2 and 3 (see the script's comment). */
async function arabic(spec) {
  const base = project(spec, null).items[0];
  await ensureFonts(base.style, spec.text);
  const nWords = spec.text.split(/\\s+/).filter(Boolean).length;
  const whole = drawn(base, { ...REST });
  const res = { text: spec.text, tolerance: [], letters: [] };
  // 2. The end of each per-word animation against the whole-line drawing.
  const tw = { ...base, animIn: { kind: "typewriter", dur: 12 } };
  const kin = { ...base, animIn: { kind: "kinetic", dur: 90 } };
  for (const [name, item, st] of [
    ["typewriter end", tw, animAtQ("typewriter", 1, tw)],
    ["word by word end", kin, textAnimAt(kin, 89, 30)],
  ]) {
    const d = drawn(item, st);
    res.tolerance.push({ name, ...psnr(d.data, whole.data) });
  }
  // 3. Mid-animation: each drawn word against its isolated shaped drawing.
  for (const [name, item, st] of [
    ["typewriter mid", tw, animAtQ("typewriter", Math.min(0.99, (nWords - 1) / nWords + 0.01), tw)],
    ["word by word mid", kin, textAnimAt(kin, 60, 30)],
  ]) {
    const d = drawn(item, st);
    const L = d.layout;
    const shown = st.reveal ? st.reveal.n : st.words.filter((x) => x.opacity >= 1).length;
    for (const w of L.words) {
      if (w.i >= shown) continue;
      const pad = L.font.px * 0.12;
      const x0 = L.box.x + w.x - pad, x1 = L.box.x + w.x + w.w + pad;
      const ln = L.lines[w.line];
      const y0 = L.box.y + ln.top - pad, y1 = L.box.y + ln.top + L.font.lineHeightPx + pad;
      const got = inkBox(d.data, 1920, x0, y0, x1, y1);
      // The word alone, shaped whole, at the same place.
      const solo = drawn({ ...base, text: w.text, x: (L.box.x + w.x + w.w / 2) / 1920, y: (L.box.y + ln.top + L.font.lineHeightPx / 2) / 1080 }, { ...REST });
      const sb = inkBox(solo.data, 1920, 0, 0, 1920, 1080);
      // The control: the same word drawn letter by letter (each letter its own fillText: isolated forms).
      const c = document.createElement("canvas"); c.width = 1920; c.height = 400;
      const g = c.getContext("2d");
      g.font = L.font.css; g.direction = "rtl"; g.textAlign = "right"; g.textBaseline = "alphabetic";
      let x = 1800;
      for (const ch of [...w.text]) { g.fillText(ch, x, 300); x -= g.measureText(ch).width; }
      const pl = inkBox(g.getImageData(0, 0, 1920, 400).data, 1920, 0, 0, 1920, 400);
      res.letters.push({ name, word: w.text, drawn: got && got.w, isolated: sb && sb.w, perLetter: pl && pl.w, dTop: got && sb ? Math.abs((got.t - y0) - (sb.t - (solo.layout.box.y + solo.layout.lines[0].top - pad))) : null });
    }
  }
  return res;
}

function b64(blob) {
  return blob.arrayBuffer().then((buf) => {
    let s = "";
    const u = new Uint8Array(buf);
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  });
}

let bgCache = {};
async function bgImage(name) {
  if (!bgCache[name]) {
    const img = new Image();
    img.src = name;
    await img.decode();
    bgCache[name] = img;
  }
  return bgCache[name];
}

/**
 * Check 4 for one animation: the export sprites (renderSprites, the real export path) for the given
 * item frames, and the preview drawing over the background at each size, all as PNG base64.
 */
async function overlay(spec, anim, ks, sizes) {
  const p = project(spec, anim);
  const item = p.items[0];
  const { manifest, files } = await renderSprites(p, {}, "16x9");
  const byName = new Map(files.map((f) => [f.name, f.blob]));
  const out = [];
  for (const k of ks) {
    const run = manifest.runs.find((r) => r.f0 <= k && k < r.f1);
    const sprite = await b64(byName.get(run.file));
    const previews = [];
    const sprites = [];
    const controls = [];
    const opts = { currentColor: spec.captions ? "#FFD60A" : null };
    const png = async (c) => b64(await new Promise((r) => c.toBlob(r, "image/png")));
    for (const [w, h, bg] of sizes) {
      // drawScale: the radii scale handed to drawGraphics (the control passes 1 at a 0.5 transform).
      const draw = async (withBg, drawScale) => {
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        const g = c.getContext("2d");
        if (withBg) g.drawImage(await bgImage(bg), 0, 0);
        const scale = h / 1080;
        g.setTransform(scale, 0, 0, scale, 0, 0);
        drawGraphics(g, item, layoutText(item, "16x9"), k, 30, drawScale ?? scale, opts);
        return png(c);
      };
      previews.push(await draw(true));
      // At a canvas size below the export's, the sprite of that size: the same drawing (layout at
      // export size, transform canvasH / outH) on a transparent canvas, for the export overlay chain.
      sprites.push(w === 1920 ? null : await draw(false));
      // Control for the radii (blur): the preview drawn with radii NOT scaled to the canvas.
      controls.push(w !== 1920 && anim && anim.kind === "blur" ? await draw(true, 1) : null);
    }
    // The blur radius in canvas px at the second size (the control only means something where it is ≥ 1 px).
    const L = layoutText(item, "16x9");
    const blurPx = sizes.map(([, h]) => textAnimAt(item, k, 30).blurEm * (L ? L.font.px : 0) * (h / 1080));
    out.push({ k, sprite, sprites, previews, controls, blurPx });
  }
  return out;
}

window.cf = { setLang, mountText, textDom, hideCanvas, arabic, overlay };
window.cfReady = true;
`;

const INDEX_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>parity-text</title>
<style>html,body{margin:0;background:#0b0d10;overflow:hidden}#root{position:relative;width:1920px;height:1080px}</style>
</head><body><div id="root"></div><script type="module" src="./main.ts"></script></body></html>`;

async function buildPage() {
  fs.rmSync(HARNESS, { recursive: true, force: true });
  fs.mkdirSync(HARNESS, { recursive: true });
  fs.writeFileSync(path.join(HARNESS, "index.html"), INDEX_HTML);
  fs.writeFileSync(path.join(HARNESS, "main.ts"), MAIN_TS);
  const { build } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8"));
  await build({
    configFile: false,
    root: HARNESS,
    logLevel: "warn",
    plugins: [react()],
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    resolve: {
      alias: [
        { find: /^@app\//, replacement: `${SRC}/` },
        { find: /^react$/, replacement: path.join(APP, "node_modules/react/index.js") },
        { find: /^react-dom$/, replacement: path.join(APP, "node_modules/react-dom/index.js") },
        { find: /^react-dom\/client$/, replacement: path.join(APP, "node_modules/react-dom/client.js") },
      ],
    },
    build: { outDir: DIST, emptyOutDir: true, target: "chrome111", sourcemap: false, chunkSizeWarningLimit: 4000 },
  });
}

// --- serving, ffmpeg, pixels ----------------------------------------------------------------------

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".json": "application/json",
};
function serve(dirs) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent((req.url || "/").split("?")[0]);
      for (const dir of dirs) {
        const file = path.join(dir, url === "/" ? "index.html" : url);
        if (file.startsWith(dir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
          fs.createReadStream(file).pipe(res);
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const SWS = "-sws_flags";
const SWS_FLAGS = "bicubic+accurate_rnd+full_chroma_int+bitexact";
function ffmpeg(argv, input) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-y", ...argv], { input, maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`ffmpeg ${argv.join(" ")}\n${r.stderr}`);
  return r.stdout;
}
/** A PNG (buffer) as packed RGB bytes (ffmpeg decodes it: no PNG library needed). */
function rgbOfPng(buf) {
  return ffmpeg(["-f", "png_pipe", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], buf);
}
function psnrRgb(a, b) {
  if (a.length !== b.length) throw new Error(`size ${a.length} vs ${b.length}`);
  let se = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    se += d * d;
    if (d > max) max = d;
    else if (-d > max) max = -d;
  }
  const mse = se / a.length;
  return { psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), max };
}
/** Ink bounds (differs from the ground colour by > 40 in a channel) of packed RGB w wide inside a region. */
function ink(rgb, w, h, ground, x0, y0, x1, y1) {
  let l = Infinity;
  let t = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++)
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
      const i = (y * w + x) * 3;
      if (Math.max(Math.abs(rgb[i] - ground[0]), Math.abs(rgb[i + 1] - ground[1]), Math.abs(rgb[i + 2] - ground[2])) > 40) {
        if (x < l) l = x;
        if (x > r) r = x;
        if (y < t) t = y;
        if (y > b) b = y;
      }
    }
  return r < l ? null : { l, t, r, b };
}
const fmt = (x) => (x === Infinity ? "inf" : Number.isFinite(x) ? x.toFixed(2) : String(x));

// --- the cases ------------------------------------------------------------------------------------

const EN = { text: "NICE SHOT", style: { font: "Nunito", weight: 900, size: 110, color: "#5BFF93", border: "#000000", borderOpacity: 1, letterSpacing: 1.5 } };
const AR = {
  text: "يا شباب الحلوين",
  style: { font: "Cairo", weight: 900, size: 110, color: "#FFFFFF", border: "#000000", borderOpacity: 1, letterSpacing: 0 },
};
const MIX_L = {
  text: "GG يا شباب",
  style: { font: "Nunito", weight: 800, size: 110, color: "#FFD60A", border: "#000000", borderOpacity: 1, letterSpacing: 1.5 },
};
const MIX_A = { text: "يا شباب GG", style: { font: "Cairo", weight: 900, size: 110, color: "#FFFFFF", border: "#101010", borderOpacity: 1, letterSpacing: 0 } };
const JUST = {
  text: "Clutch with the last mag, three kills and a stim, then extract under fire before the timer ends",
  style: {
    font: "Inter",
    weight: 700,
    size: 100,
    color: "#FFFFFF",
    border: "#000000",
    borderOpacity: 0.8,
    letterSpacing: 0,
    align: "justify",
    lineHeight: 1.3,
  },
};
const DOM_CASES = [
  ["en", EN],
  ["ar", AR],
  ["latin-first", MIX_L],
  ["arabic-first", MIX_A],
  ["justified", JUST],
];
const GROUND = "#1d2733";
const GROUND_RGB = [0x1d, 0x27, 0x33];

async function checkDom(page, report) {
  const out = [];
  let ok = true;
  for (const lang of ["en", "ar"]) {
    await page.evaluate((l) => window.cf.setLang(l), lang);
    for (const [name, spec] of DOM_CASES) {
      for (const [W, H, gate] of [
        [1920, 1080, true],
        [960, 540, false],
      ]) {
        const m = await page.evaluate(([s, w, h, g]) => window.cf.mountText(s, w, h, g), [spec, W, H, GROUND]);
        await page.evaluate(() => window.cf.textDom("dom"));
        await page.waitForTimeout(50);
        const dom = rgbOfPng(await page.screenshot({ clip: { x: 0, y: 0, width: W, height: H } }));
        await page.evaluate(() => window.cf.textDom(null));
        await page.waitForTimeout(50);
        const cvs = rgbOfPng(await page.screenshot({ clip: { x: 0, y: 0, width: W, height: H } }));
        // Control: in canvas mode the DOM words are transparent, so without the canvas no ink is left.
        await page.evaluate(() => window.cf.hideCanvas(true));
        await page.waitForTimeout(50);
        const bare = rgbOfPng(await page.screenshot({ clip: { x: 0, y: 0, width: W, height: H } }));
        await page.evaluate(() => window.cf.hideCanvas(false));
        const leak = ink(bare, W, H, GROUND_RGB, 0, 0, W, H);
        const drew = ink(cvs, W, H, GROUND_RGB, 0, 0, W, H);
        if (leak || !drew) {
          ok = false;
          console.log(`dom=canvas ${lang} ${name} ${W}x${H}: CONTROL FAILED (${leak ? "DOM words visible in canvas mode" : "canvas drew nothing"})`);
        }
        const whole = psnrRgb(dom, cvs);
        let worst = 0;
        const words = [];
        for (const w of m.words) {
          const rs = w.rects;
          if (!rs.length) continue;
          const pad = 0.1 * m.fontPx;
          const x0 = Math.min(...rs.map((r) => r.left)) - pad;
          const x1 = Math.max(...rs.map((r) => r.left + r.width)) + pad;
          const y0 = Math.min(...rs.map((r) => r.top)) - pad;
          const y1 = Math.max(...rs.map((r) => r.top + r.height)) + pad;
          const a = ink(dom, W, H, GROUND_RGB, x0, y0, x1, y1);
          const b = ink(cvs, W, H, GROUND_RGB, x0, y0, x1, y1);
          const d = a && b ? Math.max(Math.abs(a.l - b.l), Math.abs(a.t - b.t), Math.abs(a.r - b.r), Math.abs(a.b - b.b)) : Infinity;
          worst = Math.max(worst, d);
          words.push({ word: w.text, dom: a, canvas: b, d });
        }
        const pass = worst <= GATE.inkPx && whole.psnr >= GATE.domPsnr;
        if (gate && !pass) ok = false;
        const line = `dom=canvas ${lang} ${name} ${W}x${H}: worst word edge ${fmt(worst)} px, frame PSNR ${fmt(whole.psnr)} dB ${pass ? "PASS" : gate ? "FAIL" : "(reported)"}`;
        console.log(line);
        out.push({ lang, name, W, H, gate, worstPx: worst, psnr: whole.psnr, pass, words });
      }
    }
  }
  report.dom = out;
  return ok;
}

async function checkArabic(page, report) {
  let ok = true;
  const out = [];
  for (const spec of [AR, MIX_A, MIX_L]) {
    const r = await page.evaluate((s) => window.cf.arabic(s), spec);
    for (const t of r.tolerance) {
      const pass = t.psnr >= GATE.arPsnr || (t.max <= GATE.arMaxDiff && t.overShare <= GATE.arOverShare);
      if (!pass) ok = false;
      console.log(
        `arabic tolerance "${spec.text}" ${t.name}: PSNR ${fmt(t.psnr)} dB, max ${t.max}, over ${(t.overShare * 100).toFixed(3)} % ${pass ? "PASS" : "FAIL"}`,
      );
    }
    for (const l of r.letters) {
      if (!/[؀-ۿ]/.test(l.word)) continue;
      const d = l.drawn == null || l.isolated == null ? Infinity : Math.abs(l.drawn - l.isolated);
      const pass = d <= GATE.letterPx;
      if (!pass) ok = false;
      console.log(
        `per-letter detector "${l.word}" (${l.name}): drawn ${l.drawn} px, isolated ${l.isolated} px, letter by letter ${l.perLetter} px ${pass ? "PASS" : "FAIL"}`,
      );
    }
    out.push(r);
  }
  report.arabic = out;
  return ok;
}

/** The 12 kinds, In and Out (word by word In only), at k = 0, 1, mid, last; plus a rest frame. */
const KINDS = ["fade", "pop", "typewriter", "slideUp", "slideDown", "slideLeft", "slideRight", "bounce", "glitch", "zoom", "blur", "kinetic"];
function animCases() {
  const cases = [{ anim: null, ks: [30], label: "rest" }];
  for (const kind of KINDS) {
    if (kind === "kinetic") cases.push({ anim: { kind, side: "in" }, ks: [0, 1, 45, 89], label: `${kind} in` });
    else {
      cases.push({ anim: { kind, side: "in" }, ks: [0, 1, 6, 11], label: `${kind} in` });
      cases.push({ anim: { kind, side: "out" }, ks: [78, 79, 84, 89], label: `${kind} out` });
    }
  }
  return cases;
}

async function checkOverlay(page, report) {
  fs.mkdirSync(WORK, { recursive: true });
  // The picture under the text: SMPTE HD bars, RGB-made, converted once to BT.709 limited yuv444p;
  // the preview gets that same picture back as RGB (so neither side colour-manages anything).
  const bgYuv = path.join(WORK, "bg.yuv");
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "smptehdbars=s=1920x1080:r=1",
    "-frames:v",
    "1",
    SWS,
    SWS_FLAGS,
    "-vf",
    "format=rgb24,scale=out_color_matrix=bt709:out_range=tv,format=yuv444p",
    "-f",
    "rawvideo",
    bgYuv,
  ]);
  const yuvIn = ["-f", "rawvideo", "-pix_fmt", "yuv444p", "-s", "1920x1080"];
  ffmpeg([...yuvIn, "-i", bgYuv, SWS, SWS_FLAGS, "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", path.join(DIST, "bg1920.png")]);
  // The 960 × 540 picture: the 1920 one area-scaled, then made BT.709 limited yuv444p and back, like
  // the full-size one, so the export chain at that size starts from exactly what the preview shows.
  const bg960Yuv = path.join(WORK, "bg960.yuv");
  ffmpeg([
    "-i",
    path.join(DIST, "bg1920.png"),
    SWS,
    "area+accurate_rnd+full_chroma_int+bitexact",
    "-vf",
    "scale=960:540,format=rgb24,scale=out_color_matrix=bt709:out_range=tv,format=yuv444p",
    "-f",
    "rawvideo",
    bg960Yuv,
  ]);
  const yuvIn960 = ["-f", "rawvideo", "-pix_fmt", "yuv444p", "-s", "960x540"];
  ffmpeg([...yuvIn960, "-i", bg960Yuv, SWS, SWS_FLAGS, "-vf", "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", path.join(DIST, "bg960.png")]);
  const sizes = [
    [1920, 1080, "bg1920.png"],
    [960, 540, "bg960.png"],
  ];
  const results = [];
  let ok = true;
  let minAll = [Infinity, Infinity];
  /** Cross-size (reported): the 960 preview against the 1920 export area-scaled; and the radii control. */
  let crossMin = Infinity;
  const radii = [];
  const overlayAt = (inYuv, inArgs, spritePng, out) =>
    ffmpeg([
      ...inArgs, "-i", inYuv, "-i", spritePng, SWS, SWS_FLAGS, "-filter_complex",
      "[1:v]scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuva444p[t];" +
        "[0:v][t]overlay=0:0:format=yuv444:eof_action=pass,scale=in_color_matrix=bt709:in_range=tv,format=rgb24",
      "-frames:v", "1", "-f", "rawvideo", out,
    ]);
  for (const [lang, spec] of [
    ["EN", EN],
    ["AR", { ...AR, captions: true }],
    ["mixed", MIX_L],
  ]) {
    let min = [Infinity, Infinity];
    let n = 0;
    for (const c of animCases()) {
      if (
        args.kinds &&
        !String(args.kinds)
          .split(",")
          .includes(c.anim ? c.anim.kind : "rest")
      )
        continue;
      const frames = await page.evaluate(([s, a, ks, sz]) => window.cf.overlay(s, a, ks, sz), [spec, c.anim, c.ks, sizes]);
      for (const f of frames) {
        const sprite = path.join(WORK, "sprite.png");
        fs.writeFileSync(sprite, Buffer.from(f.sprite, "base64"));
        const graph =
          "[1:v]scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuva444p[t];" +
          "[0:v][t]overlay=0:0:format=yuv444:eof_action=pass,scale=in_color_matrix=bt709:in_range=tv,format=rgb24,split[a][b];" +
          "[b]scale=960:540:flags=area+accurate_rnd+full_chroma_int+bitexact,format=rgb24[c]";
        const full = path.join(WORK, "exp1920.rgb");
        const half = path.join(WORK, "exp960.rgb");
        ffmpeg([
          ...yuvIn,
          "-i",
          bgYuv,
          "-i",
          sprite,
          SWS,
          SWS_FLAGS,
          "-filter_complex",
          graph,
          "-map",
          "[a]",
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          full,
          "-map",
          "[c]",
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          half,
        ]);
        const exp = [fs.readFileSync(full), fs.readFileSync(half)];
        const row = { lang, label: c.label, k: f.k, psnr: [] };
        const tag = `${lang}_${c.label.replace(/\s+/g, "-")}_k${f.k}`;
        if (args.save) {
          fs.mkdirSync(path.join(WORK, "frames"), { recursive: true });
          fs.copyFileSync(sprite, path.join(WORK, "frames", `${tag}_sprite.png`));
          exp.forEach((b, i) => fs.writeFileSync(path.join(WORK, "frames", `${tag}_exp${i}.rgb`), b));
        }
        // The gate (§8.9 "one sprite, both sides"): at 1920 the export sprite (renderSprites) through
        // the overlay chain; at 960 that size's sprite (the same drawing at the preview's transform)
        // through the same chain on the 960 picture. Both against the preview canvas at that size.
        const sized = [exp[0]];
        if (f.sprites[1]) {
          const sp = path.join(WORK, "sprite960.png");
          fs.writeFileSync(sp, Buffer.from(f.sprites[1], "base64"));
          const out960 = path.join(WORK, "exp960sprite.rgb");
          overlayAt(bg960Yuv, yuvIn960, sp, out960);
          sized.push(fs.readFileSync(out960));
        }
        row.cross = null;
        f.previews.forEach((b64, i) => {
          if (args.save) fs.writeFileSync(path.join(WORK, "frames", `${tag}_prev${i}.png`), Buffer.from(b64, "base64"));
          const pv = rgbOfPng(Buffer.from(b64, "base64"));
          const r = psnrRgb(pv, sized[i]);
          row.psnr.push(r.psnr);
          min[i] = Math.min(min[i], r.psnr ?? Infinity);
          if ((r.psnr ?? Infinity) < GATE.overlayPsnr) ok = false;
          if (i === 1) {
            // Reported: the 960 preview against the 1920 export area-scaled (resampling floor ≈ 44 dB at rest).
            row.cross = psnrRgb(pv, exp[1]).psnr;
            crossMin = Math.min(crossMin, row.cross ?? Infinity);
            if (f.controls[1]) {
              // Radii scale: the scaled-radii preview is closer to the scaled-down export than the
              // control drawn with unscaled radii (gated when the blur is visible, PSNRs differ).
              const ctl = psnrRgb(rgbOfPng(Buffer.from(f.controls[1], "base64")), exp[1]).psnr;
              radii.push({ lang, label: c.label, k: f.k, blurPx: f.blurPx[1], scaled: row.cross, unscaled: ctl });
            }
          }
        });
        results.push(row);
        n++;
      }
    }
    minAll = minAll.map((v, i) => Math.min(v, min[i]));
    console.log(
      `overlay ${lang}: ${n} frames, min PSNR ${fmt(min[0])} dB at 1920x1080, ${fmt(min[1])} dB at 960x540 ${min.every((v) => v >= GATE.overlayPsnr) ? "PASS" : "FAIL"}`,
    );
  }
  const worst = [...results].sort((a, b) => Math.min(...a.psnr) - Math.min(...b.psnr)).slice(0, 5);
  for (const w of worst) console.log(`  lowest: ${w.lang} ${w.label} k=${w.k}: ${w.psnr.map(fmt).join(" / ")} dB`);
  // Radii: every blur frame whose radius at 960 is at least a pixel must be closer with scaled radii.
  // (Below a pixel the area-scaled export is itself softer than the canvas: k = last of In measured
  // 42.3 dB scaled against 48.6 unscaled at 0.32 px; those frames are listed, not gated.)
  const radiiCases = radii.filter((r) => r.scaled !== r.unscaled && r.blurPx >= 1);
  const radiiOk = radiiCases.length > 0 && radiiCases.every((r) => (r.scaled ?? Infinity) > (r.unscaled ?? Infinity));
  ok &&= radiiOk;
  console.log(
    `overlay cross-size (reported): 960 preview vs the 1920 export area-scaled, min ${fmt(crossMin)} dB; ` +
      `blur radii scaled vs unscaled (control): ${radiiCases.filter((r) => (r.scaled ?? Infinity) > (r.unscaled ?? Infinity)).length}/${radiiCases.length} frames closer ${radiiOk ? "PASS" : "FAIL"}`,
  );
  for (const r of radii) console.log(`  radii ${r.lang} ${r.label} k=${r.k} (${r.blurPx.toFixed(2)} px at 960${r.blurPx >= 1 ? "" : ", not gated"}): scaled ${fmt(r.scaled)} dB, unscaled ${fmt(r.unscaled)} dB`);
  report.overlay = { min1920: minAll[0], min960: minAll[1], crossMin960: crossMin, radii, radiiOk, frames: results };
  return ok;
}

async function main() {
  if (!args["no-build"]) await buildPage();
  let chromium;
  try {
    ({ chromium } = require("playwright"));
  } catch {
    console.error("Playwright is not installed here: run with NODE_PATH pointing at a Playwright install (see the file comment).");
    process.exit(2);
  }
  const server = await serve([DIST]);
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const report = {};
  const results = {};
  try {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, colorScheme: "dark" });
    const page = await context.newPage();
    const notes = [];
    page.on("pageerror", (e) => notes.push(`page error: ${e.message}`));
    page.on("console", (m) => (m.type() === "error" ? notes.push(`console: ${m.text()}`) : null));
    await page.goto(base, { waitUntil: "load" });
    await page.waitForFunction(() => window.cfReady === true);
    if (ONLY.has("dom")) results.dom = await checkDom(page, report);
    if (ONLY.has("arabic")) results.arabic = await checkArabic(page, report);
    if (ONLY.has("overlay")) results.overlay = await checkOverlay(page, report);
    if (notes.length) console.log(notes.join("\n"));
    report.notes = notes;
  } finally {
    await browser.close();
    server.close();
  }
  report.chromium = browser.version();
  report.ffmpeg = String(spawnSync("ffmpeg", ["-version"]).stdout).split("\n")[0];
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
  const failed = Object.entries(results).filter(([, v]) => !v);
  console.log(
    `\n${Object.entries(results)
      .map(([k, v]) => `${k} ${v ? "PASS" : "FAIL"}`)
      .join(" · ")} (report: ${path.join(OUT, "report.json")})`,
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
