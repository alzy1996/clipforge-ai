#!/usr/bin/env node
/**
 * Transition parity for the WebGL preview (docs/05 §8.4, §8.9; T3 package B). Runs the REAL
 * preview/gl.ts compositor (glsl.ts shaders) in headless Chromium (Playwright from the machine, like
 * scripts/shots.cjs: never added to package.json) and compares it with the numpy reference
 * engine/tests/xfade_ref.py (E0; through tools/parity/xfade_ref_cli.py and the engine's Python):
 *
 *   kinds     every catalog kind, all n = 15 window frames, at 640 × 360, plus fade, wipeL,
 *             circleOpen, pixelate, whipL and blur at 1920 × 1080. Sources: two RGB-generated
 *             patterns (testsrc2; smptehdbars + noise; `xfade_ref_cli.py sources`): the export side
 *             gets their BT.709 limited yuv444p, the preview side the untagged raw RGB, so neither
 *             colour-manages. Gate: the minimum RGB PSNR of any frame ≥ the kind's group (G1 45,
 *             G2 42, G3 40 dB); pushL / pushU / whipL skip k = 0 (ffmpeg reads out of bounds there).
 *             The frames before and after a window (the clip alone) must round-trip at 0 difference.
 *             `--vs=export` (or both) also compares against the real ffmpeg chunk (E0's graphs).
 *   t4        T4 (docs/05 §9.1): blur, glow, RGB split, looks (lutrgb + colorchannelmixer + lut3d +
 *             blend on a closed-form test cube), crop at 42 dB; transform, zoom punch, shake and
 *             rotate at 35 dB (resampled: swscale / rotate bilinear vs GPU bilinear) against the
 *             filters of the export recipe run by ffmpeg on the same 640 × 360 frame; geometry on a
 *             grid: the placed box's edges within 0 px.
 *   upload    the 0-difference upload check: an sRGB + gAMA-tagged PNG uploaded with the UNPACK flags
 *             reads back byte-exact; the same upload with the browser's default colour conversion is
 *             the control (it must differ, or the check proves nothing).
 *   video     the video path: a BT.709 patch proxy (libx264, 4:2:0, 960 × 540, BT.709 tags) played
 *             in a <video crossOrigin>, uploaded, read back per cell against ffmpeg's decode of the
 *             same file through the reference matrix: greys ≤ 2 levels, every cell ≤ 12 levels.
 *   cost      1080p Blur and Whip frame time ≤ 2 × Crossfade's in the same run (two uploads + draw
 *             + finish, median of 9 frames); passes ≤ ⌈log₂ W⌉ + 2.
 *   fallback  no WebGL (`--disable-webgl`): Compositor.create returns null (the DOM path). CORS: a
 *             proxy served WITHOUT Access-Control-Allow-Origin fails to load in a crossOrigin slot
 *             and probeCors says "cors" (the session switch); with the header it loads and uploads;
 *             without the crossOrigin attribute the upload throws SecurityError (why slots need it).
 *
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/parity.cjs [--out=<dir>] [--no-build]
 *     [--only=kinds,upload,video,cost,fallback] [--kinds=fade,wipeL] [--sizes=640x360,1920x1080]
 *     [--vs=ref|export|both] [--python=<engine python>] [--ffmpeg=<path>] [--fixture-ffmpeg=<path with libx264>]
 *
 * Builds a small test page with Vite (the app's own modules), serves it on 127.0.0.1, prints one
 * line per check and a PSNR table, writes report.json in --out, exits 1 when a gate fails. Nothing
 * it makes goes into git (default --out: the system temp folder).
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const APP = path.resolve(__dirname, "..");
const REPO = path.resolve(APP, "..");
const SRC = path.join(APP, "src");
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const OUT = path.resolve(args.out || path.join(os.tmpdir(), "clipforge-parity"));
const ONLY = new Set(String(args.only || "kinds,t4,upload,video,cost,fallback").split(","));
const VS = String(args.vs || "ref");
const HARNESS = path.join(OUT, "harness");
const DIST = path.join(OUT, "dist");
const WORK = path.join(OUT, "work");
const PY = String(args.python || path.join(REPO, "engine/.venv/bin/python"));
const CLI = path.join(REPO, "tools/parity/xfade_ref_cli.py");
const FFMPEG = String(args.ffmpeg || process.env.CLIPFORGE_FFMPEG || "ffmpeg");
/**
 * The ffmpeg that makes and decodes the video-path patch proxy (libx264, like the engine's proxies on
 * dev / CI). The shipped LGPL build (--ffmpeg in parity.yml) has no libx264, so this one is separate.
 */
const FIXTURE_FFMPEG = String(args["fixture-ffmpeg"] || "ffmpeg");
const N = 15;
/** The six kinds §8.9 checks at 1080p too. */
const BIG_KINDS = ["fade", "wipeL", "circleOpen", "pixelate", "whipL", "blur"];
const SIZES = String(args.sizes || "640x360,1920x1080")
  .split(",")
  .map((s) => s.split("x").map(Number));
const GATE = { greyLevels: 2, cellLevels: 12, costRatio: 2 };

// --- the test page ------------------------------------------------------------------------------

const MAIN_TS = `
import { Compositor, prefixPasses } from "@app/editor/preview/gl";
import { parseCube } from "@app/editor/model/plan";
import { probeCors } from "@app/editor/preview/media";

const canvas = document.createElement("canvas");
document.body.appendChild(canvas);
let comp = null;

async function getFrame(file, k, bytes) {
  const r = await fetch("/frame?f=" + encodeURIComponent(file) + "&k=" + k + "&bytes=" + bytes);
  if (!r.ok) throw new Error("frame " + file + " " + k + ": " + r.status);
  return new Uint8Array(await r.arrayBuffer());
}
async function put(file, k, data) {
  const r = await fetch("/put?f=" + encodeURIComponent(file) + "&k=" + k + "&bytes=" + data.length, { method: "PUT", body: data });
  if (!r.ok) throw new Error("put " + file + ": " + r.status);
}
function setup(w, h) {
  if (!comp) comp = Compositor.create(canvas);
  if (!comp) throw new Error("no WebGL2");
  comp.setSize(w, h);
  return comp;
}
const wait = (el, ev) => new Promise((res, rej) => { el.addEventListener(ev, () => res(), { once: true }); el.addEventListener("error", () => rej(new Error("media error " + (el.error && el.error.code))), { once: true }); });

window.cf = {
  info() {
    const c = Compositor.create(document.createElement("canvas"));
    return c ? { gl: true, renderer: c.renderer, software: c.software, sums: c.sums } : { gl: false };
  },
  /** Every window frame of a kind: raw rgb24 A and B frames in, RGBA of the last target out. */
  async run({ kind, w, h, n, a, b, out }) {
    const c = setup(w, h);
    const ta = c.texture();
    const tb = c.texture();
    let passes = 0;
    for (let k = 0; k < n; k++) {
      c.upload(ta, { data: await getFrame(a, k, w * h * 3), w, h, channels: 3 });
      c.upload(tb, { data: await getFrame(b, k, w * h * 3), w, h, channels: 3 });
      passes = Math.max(passes, c.draw({ layers: [{ tex: ta }, { tex: tb }], trans: { kind, k, n } }, { present: false }).passes);
      await put(out, k, c.read());
    }
    c.deleteTexture(ta);
    c.deleteTexture(tb);
    return { passes, prefixPasses: prefixPasses(w) };
  },
  /** The clip alone (the frame before / after a window): the layer pass only. */
  async still({ w, h, file, k, out }) {
    const c = setup(w, h);
    const t = c.texture();
    c.upload(t, { data: await getFrame(file, k, w * h * 3), w, h, channels: 3 });
    c.draw({ layers: [{ tex: t }] }, { present: false });
    await put(out, 0, c.read());
    c.deleteTexture(t);
  },
  /** T4: one frame of a raw rgb24 source drawn as \`frame\` (layers' tex "A" = the source), optional look cube. */
  async t4({ w, h, file, frame, cube, out }) {
    const c = setup(w, h);
    const t = c.texture();
    c.upload(t, { data: await getFrame(file, 0, w * h * 3), w, h, channels: 3 });
    if (cube) c.setLook("test", parseCube(cube));
    const fix = (ls) => (ls || []).map((l) => ({ ...l, tex: l.tex === "A" ? t : null }));
    c.draw({ ...frame, layers: fix(frame.layers), over: fix(frame.over) }, { present: false });
    await put(out, 0, c.read());
    c.deleteTexture(t);
  },
  /** A PNG through an <img>, uploaded with the compositor's flags, read back (and a control with defaults). */
  async png(url) {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    const c = setup(w, h);
    const t = c.texture();
    c.upload(t, img);
    c.draw({ layers: [{ tex: t }] }, { present: false });
    const ours = c.read();
    c.deleteTexture(t);
    // Control: the browser's default colour conversion on a plain context.
    const cv = document.createElement("canvas");
    const gl = cv.getContext("webgl2");
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const def = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, def);
    await put("png-ours.rgba", 0, ours);
    await put("png-default.rgba", 0, def);
    return { w, h };
  },
  /** A video frame through the layer pass (exact texels when the video is the canvas size). */
  async video({ url, t, cross }) {
    const v = document.createElement("video");
    if (cross) v.crossOrigin = "anonymous";
    v.muted = true;
    v.preload = "auto";
    v.src = url;
    await wait(v, "loadeddata");
    v.currentTime = t;
    await wait(v, "seeked");
    const w = v.videoWidth, h = v.videoHeight;
    const c = setup(w, h);
    const tex = c.texture();
    c.upload(tex, v);
    c.draw({ layers: [{ tex }] }, { present: false });
    await put("video.rgba", 0, c.read());
    c.deleteTexture(tex);
    return { w, h };
  },
  /**
   * Frame time per kind at w × h: 2 uploads + draw, median of \`reps\` frames. The kinds take turns
   * frame by frame (round robin), so a run that slows down over time (SwiftShader did: the same
   * Crossfade went from 18 to 313 ms when measured last) slows every kind alike. Each step ends with
   * a read of the last target: gl.finish() returned before SwiftShader had drawn anything (0.2 ms for
   * 8 passes at 1080p), so only a readback proves the work is done (the same read for every kind).
   */
  async cost({ w, h, kinds, reps }) {
    const c = setup(w, h);
    const ta = c.texture(), tb = c.texture();
    const A = new Uint8Array(w * h * 4), B = new Uint8Array(w * h * 4);
    let s = 7;
    for (let i = 0; i < A.length; i++) { s = (s * 1103515245 + 12345) >>> 0; A[i] = s >>> 24; B[i] = (s >>> 16) & 255; }
    const all = {}, draw = {}, passes = {};
    for (const kind of kinds) { all[kind] = []; draw[kind] = []; passes[kind] = 0; }
    for (let r = -2; r < reps; r++) {
      const k = Math.max(0, r) % 15;
      for (const kind of kinds) {
        const t0 = performance.now();
        c.upload(ta, { data: A, w, h });
        c.upload(tb, { data: B, w, h });
        c.draw({ layers: [{ tex: ta }] }, { present: false });
        c.read();
        const t1 = performance.now();
        passes[kind] = c.draw({ layers: [{ tex: ta }, { tex: tb }], trans: { kind, k, n: 15 } }, { present: false }).passes;
        c.read();
        const t2 = performance.now();
        if (r >= 0) { all[kind].push(t2 - t0); draw[kind].push(t2 - t1); }
      }
    }
    const med = (x) => x.sort((p, q) => p - q)[x.length >> 1];
    const out = {};
    for (const kind of kinds) out[kind] = { frameMs: med(all[kind]), drawMs: med(draw[kind]), passes: passes[kind] };
    c.deleteTexture(ta);
    c.deleteTexture(tb);
    return out;
  },
  /** CORS: a crossOrigin slot on a server without ACAO, with it, and an attribute-less slot. */
  async cors({ bad, good }) {
    const r = {};
    const load = async (url, cross) => {
      const v = document.createElement("video");
      if (cross) v.crossOrigin = "anonymous";
      v.muted = true;
      v.src = url;
      try { await wait(v, "loadeddata"); return v; } catch (e) { return String(e.message || e); }
    };
    const v1 = await load(bad, true);
    r.badLoads = typeof v1 !== "string";
    r.badProbe = await probeCors(bad);
    const v2 = await load(good, true);
    r.goodLoads = typeof v2 !== "string";
    r.goodProbe = await probeCors(good);
    if (r.goodLoads) {
      const c = setup(64, 64);
      const t = c.texture();
      try { c.upload(t, v2); r.goodUpload = "ok"; } catch (e) { r.goodUpload = e.name; }
      c.deleteTexture(t);
    }
    const v3 = await load(bad, false);
    r.plainLoads = typeof v3 !== "string";
    if (r.plainLoads) {
      const c = setup(64, 64);
      const t = c.texture();
      try { c.upload(t, v3); r.plainUpload = "ok"; } catch (e) { r.plainUpload = e.name; }
      c.deleteTexture(t);
    }
    return r;
  },
};
window.cfReady = true;
`;

const INDEX_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>parity</title>
<style>html,body{margin:0;background:#000}</style></head><body><script type="module" src="./main.ts"></script></body></html>`;

async function buildPage() {
  fs.rmSync(HARNESS, { recursive: true, force: true });
  fs.mkdirSync(HARNESS, { recursive: true });
  fs.writeFileSync(path.join(HARNESS, "index.html"), INDEX_HTML);
  fs.writeFileSync(path.join(HARNESS, "main.ts"), MAIN_TS);
  const { build } = await import("vite");
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8"));
  await build({
    configFile: false,
    root: HARNESS,
    logLevel: "warn",
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    server: { fs: { allow: [REPO] } },
    resolve: { alias: [{ find: /^@app\//, replacement: `${SRC}/` }] },
    build: { outDir: DIST, emptyOutDir: true, target: "chrome111", sourcemap: false, chunkSizeWarningLimit: 4000 },
  });
}

// --- serving --------------------------------------------------------------------------------------

let PATCH = "patch.mp4"; // set by checkVideo (patch.webm where this Chromium has no H.264)
const TYPES = { ".webm": "video/webm", ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".mp4": "video/mp4", ".json": "application/json" };

/** Static files from `roots`, /frame and /put on WORK; `acao`: send Access-Control-Allow-Origin: *. */
function serve(roots, { acao = false } = {}) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const headers = acao ? { "Access-Control-Allow-Origin": "*" } : {};
    const safe = (rel) => {
      const p = path.resolve(WORK, rel);
      if (!p.startsWith(WORK)) throw new Error("outside");
      return p;
    };
    try {
      if (u.pathname === "/frame") {
        const p = safe(u.searchParams.get("f"));
        const k = Number(u.searchParams.get("k"));
        const bytes = Number(u.searchParams.get("bytes"));
        const fd = fs.openSync(p, "r");
        const buf = Buffer.alloc(bytes);
        fs.readSync(fd, buf, 0, bytes, k * bytes);
        fs.closeSync(fd);
        res.writeHead(200, { "Content-Type": "application/octet-stream", ...headers });
        res.end(buf);
        return;
      }
      if (u.pathname === "/put" && req.method === "PUT") {
        const p = safe(u.searchParams.get("f"));
        const k = Number(u.searchParams.get("k"));
        const bytes = Number(u.searchParams.get("bytes"));
        const parts = [];
        req.on("data", (c) => parts.push(c));
        req.on("end", () => {
          const body = Buffer.concat(parts);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          const fd = fs.openSync(p, fs.existsSync(p) && k > 0 ? "r+" : "w");
          fs.writeSync(fd, body, 0, body.length, k * bytes);
          fs.closeSync(fd);
          res.writeHead(200, headers);
          res.end("ok");
        });
        return;
      }
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, "") || "index.html";
      for (const root of roots) {
        const p = path.resolve(root, rel);
        if (!p.startsWith(root) || !fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        const data = fs.readFileSync(p);
        const type = TYPES[path.extname(p)] || "application/octet-stream";
        const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
        if (range) {
          const a = Number(range[1]);
          const b = range[2] ? Number(range[2]) : data.length - 1;
          res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${a}-${b}/${data.length}`, "Content-Length": b - a + 1, ...headers });
          res.end(data.subarray(a, b + 1));
        } else {
          res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": data.length, ...headers });
          res.end(data);
        }
        return;
      }
      res.writeHead(404, headers);
      res.end();
    } catch (e) {
      res.writeHead(500, headers);
      res.end(String(e));
    }
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

// --- the reference --------------------------------------------------------------------------------

function py(cmd, extra) {
  const r = spawnSync(PY, [CLI, cmd, ...extra], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`xfade_ref_cli ${cmd}: ${r.stderr || r.error}`);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

const fmt = (x) => (x === null || x === undefined ? "inf" : x.toFixed(2));

async function checkKinds(page, report) {
  const kinds = py("kinds", []).kinds;
  const pick = args.kinds ? new Set(String(args.kinds).split(",")) : null;
  const rows = [];
  let ok = true;
  for (const [w, h] of SIZES) {
    const dir = `s${w}x${h}`;
    const big = w * h > 640 * 360;
    const list = kinds.filter((k) => (!pick || pick.has(k.id)) && (!big || BIG_KINDS.includes(k.id)));
    if (!list.length) continue;
    py("sources", ["--w", w, "--h", h, "--n", N, "--out-dir", path.join(WORK, dir), "--ffmpeg", FFMPEG].map(String));
    // The clip alone (the frame before / after a window) round-trips at 0 difference.
    for (const side of ["a", "b"]) {
      await page.evaluate((o) => window.cf.still(o), { w, h, file: `${dir}/${side}.rgb`, k: side === "a" ? 0 : N - 1, out: `${dir}/still-${side}.rgba` });
      const got = fs.readFileSync(path.join(WORK, dir, `still-${side}.rgba`));
      const want = fs.readFileSync(path.join(WORK, dir, `${side}.rgb`)).subarray((side === "a" ? 0 : N - 1) * w * h * 3, (side === "a" ? 1 : N) * w * h * 3);
      let diff = 0;
      for (let i = 0, j = 0; i < want.length; i += 3, j += 4) diff = Math.max(diff, Math.abs(want[i] - got[j]), Math.abs(want[i + 1] - got[j + 1]), Math.abs(want[i + 2] - got[j + 2]));
      const pass = diff === 0;
      ok &&= pass;
      console.log(`still ${w}x${h} ${side === "a" ? "before" : "after "} the window: max diff ${diff} ${pass ? "PASS" : "FAIL"}`);
      report.stills = [...(report.stills || []), { w, h, side, maxDiff: diff, pass }];
    }
    for (const k of list) {
      const got = `${dir}/${k.id}.rgba`;
      const ref = path.join(WORK, dir, `${k.id}.ref.yuv`);
      py("ref", ["--kind", k.id, "--w", w, "--h", h, "--a", path.join(WORK, dir, "a.yuv"), "--b", path.join(WORK, dir, "b.yuv"), "--out", ref].map(String));
      const t0 = Date.now();
      const run = await page.evaluate((o) => window.cf.run(o), { kind: k.id, w, h, n: N, a: `${dir}/a.rgb`, b: `${dir}/b.rgb`, out: got });
      const ms = Date.now() - t0;
      const cmp = py("compare", ["--kind", k.id, "--w", w, "--h", h, "--ref", ref, "--got", path.join(WORK, got)].map(String));
      const row = { kind: k.id, group: k.psnr, w, h, threshold: cmp.threshold_db, minDb: cmp.min_db, pass: cmp.pass, passes: run.passes, ms, frames: cmp.frames };
      if (VS === "export" || VS === "both") {
        const exp = path.join(WORK, dir, `${k.id}.exp.yuv`);
        const e = py("export", ["--kind", k.id, "--w", w, "--h", h, "--a", path.join(WORK, dir, "a.yuv"), "--b", path.join(WORK, dir, "b.yuv"), "--out", exp, "--ffmpeg", FFMPEG].map(String));
        if (e.skipped) row.export = { skipped: e.reason };
        else {
          const c2 = py("compare", ["--kind", k.id, "--w", w, "--h", h, "--ref", exp, "--got", path.join(WORK, got)].map(String));
          row.export = { minDb: c2.min_db, pass: c2.pass };
          ok &&= c2.pass;
        }
      }
      ok &&= cmp.pass;
      rows.push(row);
      const worst = cmp.frames.filter((f) => !f.skipped).sort((x, y) => (x.psnr_db ?? 1e9) - (y.psnr_db ?? 1e9))[0];
      console.log(
        `${k.id.padEnd(12)} ${String(w).padStart(4)}x${h} ${k.psnr} ≥ ${cmp.threshold_db}: min ${fmt(cmp.min_db).padStart(6)} dB (k=${worst?.k}, max |d| ${worst?.max_abs})` +
          `${row.export ? ` · vs ffmpeg ${row.export.skipped ? `skipped (${row.export.skipped})` : fmt(row.export.minDb) + " dB"}` : ""} · ${run.passes} passes · ${cmp.pass ? "PASS" : "FAIL"}`,
      );
    }
  }
  report.kinds = rows.map(({ frames, ...r }) => ({ ...r, frames: frames.map((f) => ({ k: f.k, db: f.psnr_db, maxAbs: f.max_abs, skipped: f.skipped })) }));
  return ok;
}

// --- T4 layers and effects vs ffmpeg ---------------------------------------------------------------

/** A test .cube (closed form, not identity): warm-ish curve, the same file for lut3d and the shader. */
function testCube(S = 33) {
  const lines = [`LUT_3D_SIZE ${S}`];
  for (let b = 0; b < S; b++) for (let g = 0; g < S; g++) for (let r = 0; r < S; r++) {
    const [x, y, z] = [r, g, b].map((v) => v / (S - 1));
    lines.push([Math.pow(x, 0.85), 0.05 + 0.9 * y, z * 0.8].map((v) => v.toFixed(6)).join(" "));
  }
  return lines.join("\n") + "\n";
}

/** Runs ffmpeg on one raw frame: input rgb24 or yuv444p, output rgb24 or yuv444p. */
function ffOne(inFile, inFmt, w, h, graph, outFile, outFmt) {
  const r = spawnSync(FFMPEG, ["-nostdin", "-hide_banner", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", inFmt, "-s", `${w}x${h}`, "-i", inFile,
    "-filter_complex", graph, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", outFmt, outFile], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg ${graph}: ${r.stderr}`);
}

/** The bounding box of pixels brighter than 128 (rgb24 / rgba). */
function bbox(buf, w, h, ch) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (buf[(y * w + x) * ch] > 128) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  return [x0, y0, x1, y1];
}

async function checkT4(page, report) {
  const [w, h] = [640, 360];
  const dir = `t4-${w}x${h}`;
  const D = path.join(WORK, dir);
  py("sources", ["--w", w, "--h", h, "--n", 1, "--out-dir", D, "--ffmpeg", FFMPEG].map(String));
  fs.mkdirSync(D, { recursive: true });
  // A grid for geometry: white lines every 16 px and a white border on black.
  const grid = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x % 16 === 0 || y % 16 === 0 || x === w - 1 || y === h - 1) grid.fill(255, (y * w + x) * 3, (y * w + x) * 3 + 3);
  fs.writeFileSync(path.join(D, "grid.rgb"), grid);
  const cube = testCube();
  fs.writeFileSync(path.join(D, "test.cube"), cube);
  const A = { tex: "A" };
  const E = 1.4142135623730951, C = 1.2, S = 1.4;
  const mix = [0, 1, 2].flatMap((o) => [0.2126, 0.7152, 0.0722].map((k, i) => Math.round((k * (1 - S) + (i === o ? S : 0)) * 1e9) / 1e9));
  const color = { expr: `clip((val*${E}-127.5)*${C}+127.5,0,255)`, mix, look: "test", strength: 0.7 };
  const cases = [
    { id: "blur", exact: true, src: "a", frame: { layers: [A], fx: [{ fx: "blur", r: 7 }] }, inFmt: "yuv444p", graph: "avgblur=sizeX=7:sizeY=7,avgblur=sizeX=7:sizeY=7", outFmt: "yuv444p" },
    { id: "glow", exact: true, src: "a", frame: { layers: [A], fx: [{ fx: "glow", r: 3, t: 0.7, amount: 0.3 }] }, inFmt: "yuv444p",
      graph: "split[o][g];[g]lutyuv=y='clip((val-178.5)/0.30000000000000004,0,255)':u=128:v=128,avgblur=sizeX=3:sizeY=3:planes=1,avgblur=sizeX=3:sizeY=3:planes=1[gg];[o][gg]blend=c0_mode=addition:c0_opacity=0.3:c1_mode=normal:c1_opacity=1:c2_mode=normal:c2_opacity=1", outFmt: "yuv444p" },
    { id: "rgbSplit", exact: true, src: "a", frame: { layers: [A], fx: [{ fx: "rgbSplit", d: 5 }] }, inFmt: "rgb24", graph: "format=gbrp,rgbashift=rh=5:bh=-5:edge=smear,format=rgb24", outFmt: "rgb24" },
    { id: "color", exact: true, src: "a", frame: { layers: [{ ...A, color: { ...color, look: null } }] }, inFmt: "rgb24",
      graph: `format=gbrp,lutrgb=r='${color.expr}':g='${color.expr}':b='${color.expr}',colorchannelmixer=${mix.map((m, i) => `${["rr", "rg", "rb", "gr", "gg", "gb", "br", "bg", "bb"][i]}=${m}`).join(":")},format=rgb24`, outFmt: "rgb24" },
    { id: "looks", exact: true, src: "a", frame: { layers: [{ ...A, color }] }, inFmt: "rgb24",
      graph: `format=gbrp,lutrgb=r='${color.expr}':g='${color.expr}':b='${color.expr}',colorchannelmixer=${mix.map((m, i) => `${["rr", "rg", "rb", "gr", "gg", "gb", "br", "bg", "bb"][i]}=${m}`).join(":")},split[c][l];[l]lut3d=file=${path.join(D, "test.cube")}:interp=trilinear[lk];[lk][c]blend=all_mode=normal:all_opacity=0.7,format=rgb24`, outFmt: "rgb24" },
    { id: "crop", exact: true, src: "a", frame: { layers: [{ ...A, crop: { x: 160, y: 90, w: 320, h: 180 }, rect: { x: 160, y: 90, w: 320, h: 180 } }] }, inFmt: "rgb24",
      graph: "crop=320:180:160:90,pad=640:360:160:90:black", outFmt: "rgb24" },
    { id: "transform", exact: false, src: "a", frame: { layers: [{ ...A, rect: { x: 100, y: 40, w: 320, h: 180 } }] }, inFmt: "rgb24",
      graph: "scale=320:180:flags=bilinear,pad=640:360:100:40:black", outFmt: "rgb24" },
    { id: "zoomPunch", exact: false, src: "a", frame: { layers: [{ ...A, rect: { x: -40, y: -22, w: 720, h: 405 } }] }, inFmt: "rgb24",
      graph: "scale=720:405:flags=bilinear,crop=640:360:40:22,format=rgb24", outFmt: "rgb24" },
    { id: "shake", exact: false, src: "a", frame: { layers: [A], fx: [{ fx: "shake", sw: 680, sh: 382, x: 13, y: 7 }] }, inFmt: "rgb24", graph: "scale=680:382:flags=bilinear,crop=640:360:13:7,format=rgb24", outFmt: "rgb24" },
    { id: "rotate", exact: false, src: "a", frame: { layers: [{ ...A, rot: 20 }] }, inFmt: "rgb24", graph: "rotate=a=20*PI/180:c=black:bilinear=1,format=rgb24", outFmt: "rgb24" },
    { id: "geometry", exact: false, geo: true, src: "grid", frame: { layers: [{ ...A, rect: { x: 96, y: 52, w: 320, h: 180 } }] }, inFmt: "rgb24",
      graph: "scale=320:180:flags=bilinear,pad=640:360:96:52:black", outFmt: "rgb24" },
  ];
  const rows = [];
  let ok = true;
  for (const c of cases) {
    const srcRgb = `${dir}/${c.src}.rgb`;
    const inFile = path.join(D, c.src === "grid" ? "grid.rgb" : c.inFmt === "yuv444p" ? "a.yuv" : "a.rgb");
    const refFile = path.join(D, `${c.id}.ref.${c.outFmt}`);
    ffOne(inFile, c.inFmt, w, h, c.graph, refFile, c.outFmt);
    const got = `${dir}/${c.id}.rgba`;
    await page.evaluate((o) => window.cf.t4(o), { w, h, file: srcRgb, frame: c.frame, cube: c.id === "looks" ? cube : null, out: got });
    const cmp = py("compare", ["--kind", "fade", "--w", w, "--h", h, "--ref", refFile, "--ref-format", c.outFmt, "--got", path.join(WORK, got)].map(String));
    const db = cmp.min_db;
    const gate = c.exact ? 42 : 35;
    // The grid's gate is its edges at 0 px: 1 px lines halved by GPU bilinear vs swscale's wider
    // downscale filter differ by design, so its PSNR is reported, not gated.
    let pass = c.geo || db === null || db >= gate;
    const row = { id: c.id, gate, db, maxAbs: cmp.frames[0].max_abs };
    if (c.geo) {
      const want = bbox(fs.readFileSync(refFile), w, h, 3);
      const have = bbox(fs.readFileSync(path.join(WORK, got)), w, h, 4);
      row.edges = { want, have };
      pass &&= want.every((v, i) => v === have[i]);
    }
    row.pass = pass;
    ok &&= pass;
    rows.push(row);
    console.log(`t4 ${c.id.padEnd(10)} ≥ ${gate} dB: ${fmt(db).padStart(6)} dB (max |d| ${row.maxAbs})${row.edges ? ` · edges ${JSON.stringify(row.edges.have)} vs ${JSON.stringify(row.edges.want)}` : ""} · ${pass ? "PASS" : "FAIL"}`);
  }
  report.t4 = rows;
  return ok;
}

// --- upload check ---------------------------------------------------------------------------------

/** A PNG with sRGB-unrelated gAMA 1.0 and cHRM-free header: tagged, so a colour-managed upload changes it. */
function tagPng(w, h, rgba) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const gama = Buffer.alloc(4);
  gama.writeUInt32BE(100000); // gamma 1.0: far from sRGB, so a managed upload must change the values
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("gAMA", gama), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

async function checkUpload(page, base, report) {
  const w = 64, h = 32;
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (i * 37) & 255;
    rgba[i * 4 + 1] = (i * 91 + 13) & 255;
    rgba[i * 4 + 2] = (i * 5 + 200) & 255;
    rgba[i * 4 + 3] = 255;
  }
  fs.writeFileSync(path.join(WORK, "tagged.png"), tagPng(w, h, rgba));
  await page.evaluate((u) => window.cf.png(u), `${base}tagged.png`);
  const ours = fs.readFileSync(path.join(WORK, "png-ours.rgba"));
  const def = fs.readFileSync(path.join(WORK, "png-default.rgba"));
  const maxd = (x) => {
    let m = 0;
    for (let i = 0; i < w * h * 4; i++) if (i % 4 !== 3) m = Math.max(m, Math.abs(x[i] - rgba[i]));
    return m;
  };
  const r = { ours: maxd(ours), control: maxd(def) };
  const pass = r.ours === 0 && r.control > 0;
  console.log(`upload: tagged PNG with UNPACK flags max diff ${r.ours}; browser default (control) ${r.control} ${pass ? "PASS" : "FAIL"}`);
  report.upload = { ...r, pass };
  return pass;
}

// --- the video path -------------------------------------------------------------------------------

/** 8 × 4 cells of 120 × 135 px at 960 × 540: two rows of greys, two of saturated colours. */
function patchCells() {
  const cells = [];
  const greys = [0, 16, 32, 64, 96, 128, 160, 192, 224, 235, 240, 255, 8, 48, 112, 208];
  const cols = [
    [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255], [200, 30, 30], [30, 200, 30],
    [30, 30, 200], [255, 128, 0], [128, 0, 255], [0, 128, 255], [255, 214, 10], [91, 255, 147], [180, 60, 120], [60, 180, 160],
  ];
  for (let i = 0; i < 16; i++) cells.push({ rgb: [greys[i], greys[i], greys[i]], grey: true });
  for (const c of cols) cells.push({ rgb: c, grey: false });
  return cells;
}

async function checkVideo(page, base, report) {
  const W = 960, H = 540, CW = 120, CH = 135;
  const cells = patchCells();
  const rgb = Buffer.alloc(W * H * 3);
  cells.forEach((c, i) => {
    const cx = (i % 8) * CW, cy = Math.floor(i / 8) * CH;
    for (let y = cy; y < cy + CH; y++) for (let x = cx; x < cx + CW; x++) rgb.set(c.rgb, (y * W + x) * 3);
  });
  const rawPath = path.join(WORK, "patch.rgb");
  fs.writeFileSync(rawPath, Buffer.concat(Array.from({ length: 30 }, () => rgb)));
  // The app's proxies are H.264 (WebView2 decodes it). Playwright's open-source Chromium (CI) has no
  // H.264 decoder ("media error 4"), so there the same patch goes through VP9 lossless instead: the
  // check is about the browser's YUV -> RGB path, which is the same for both codecs.
  const h264 = await page.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.640028"'));
  const name = (PATCH = h264 ? "patch.mp4" : "patch.webm");
  const mp4 = path.join(WORK, name);
  const codec = h264 ? ["-c:v", "libx264", "-profile:v", "high", "-crf", "1"] : ["-c:v", "libvpx-vp9", "-lossless", "1"];
  const enc = spawnSync(FIXTURE_FFMPEG, ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", "30", "-i", rawPath,
    "-vf", "scale=out_color_matrix=bt709:out_range=tv:flags=bilinear,format=yuv420p", ...codec,
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", ...(h264 ? ["-movflags", "+faststart"] : []), mp4], { encoding: "utf8" });
  console.log(`video path codec: ${h264 ? "H.264" : "VP9 (this Chromium has no H.264)"}`);
  if (enc.status !== 0) throw new Error(`patch encode: ${enc.stderr}`);
  // ffmpeg's decode of the same frame (yuv444p), shown through the reference matrix.
  const dec = spawnSync(FIXTURE_FFMPEG, ["-v", "error", "-ss", "0.5", "-i", mp4, "-frames:v", "1", "-vf", "format=yuv444p", "-f", "rawvideo", path.join(WORK, "patch.yuv"), "-y"], { encoding: "utf8" });
  if (dec.status !== 0) throw new Error(`patch decode: ${dec.stderr}`);
  const yuv = fs.readFileSync(path.join(WORK, "patch.yuv"));
  const toRgb = (Y, U, V) => {
    const y = (Y - 16) / 219, u = (U - 128) / 224, v = (V - 128) / 224;
    const r = y + 2 * (1 - 0.2126) * v, b = y + 2 * (1 - 0.0722) * u, g = (y - 0.2126 * r - 0.0722 * b) / 0.7152;
    return [r, g, b].map((x) => Math.min(255, Math.max(0, Math.floor(x * 255 + 0.5))));
  };
  await page.evaluate((o) => window.cf.video(o), { url: `${base}${name}`, t: 0.5 + 0.5 / 30, cross: true });
  const got = fs.readFileSync(path.join(WORK, "video.rgba"));
  let greyWorst = 0, cellWorst = 0;
  const per = [];
  cells.forEach((c, i) => {
    const x = (i % 8) * CW + CW / 2, y = Math.floor(i / 8) * CH + CH / 2;
    const p = y * W + x;
    const want = toRgb(yuv[p], yuv[W * H + p], yuv[2 * W * H + p]);
    const have = [got[p * 4], got[p * 4 + 1], got[p * 4 + 2]];
    const d = Math.max(...want.map((v, j) => Math.abs(v - have[j])));
    per.push({ rgb: c.rgb, ffmpeg: want, chromium: have, d });
    if (c.grey) greyWorst = Math.max(greyWorst, d);
    cellWorst = Math.max(cellWorst, d);
  });
  const pass = greyWorst <= GATE.greyLevels && cellWorst <= GATE.cellLevels;
  console.log(`video path: greys worst ${greyWorst} (≤ ${GATE.greyLevels}), any cell worst ${cellWorst} (≤ ${GATE.cellLevels}) ${pass ? "PASS" : "FAIL"}`);
  report.video = { greyWorst, cellWorst, pass, cells: per };
  return pass;
}

// --- cost -----------------------------------------------------------------------------------------

async function checkCost(page, report) {
  const r = await page.evaluate((o) => window.cf.cost(o), { w: 1920, h: 1080, kinds: ["fade", "blur", "whipL", "whipR"], reps: 9 });
  const base = r.fade.frameMs;
  const maxPasses = Math.ceil(Math.log2(1920)) + 2;
  let ok = true;
  for (const [k, v] of Object.entries(r)) {
    const ratio = v.frameMs / base;
    const pass = (k === "fade" || ratio <= GATE.costRatio) && v.passes <= maxPasses;
    ok &&= pass;
    console.log(`cost 1080p ${k.padEnd(6)} frame ${v.frameMs.toFixed(1)} ms (draw ${v.drawMs.toFixed(1)} ms) = ${ratio.toFixed(2)}× Crossfade · ${v.passes} passes (≤ ${maxPasses}) ${pass ? "PASS" : "FAIL"}`);
  }
  report.cost = { ...r, maxPasses, pass: ok };
  return ok;
}

// --- fallbacks ------------------------------------------------------------------------------------

async function checkFallback(chromium, base, report) {
  let ok = true;
  // No WebGL: Compositor.create returns null, so LivePicture keeps T2's DOM path.
  const b2 = await chromium.launch({ args: ["--disable-webgl", "--disable-webgl2"] });
  try {
    const p = await b2.newPage();
    await p.goto(base, { waitUntil: "load" });
    await p.waitForFunction(() => window.cfReady === true);
    const info = await p.evaluate(() => window.cf.info());
    const pass = info.gl === false;
    ok &&= pass;
    console.log(`fallback --disable-webgl: compositor ${info.gl ? "created (unexpected)" : "null → DOM path"} ${pass ? "PASS" : "FAIL"}`);
    report.noWebgl = { ...info, pass };
  } finally {
    await b2.close();
  }
  // CORS: the same proxy from another origin, without and with Access-Control-Allow-Origin.
  const bad = await serve([WORK], { acao: false });
  const good = await serve([WORK], { acao: true });
  try {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(base, { waitUntil: "load" });
    await page.waitForFunction(() => window.cfReady === true);
    const r = await page.evaluate((o) => window.cf.cors(o), {
      bad: `http://127.0.0.1:${bad.address().port}/${PATCH}`,
      good: `http://127.0.0.1:${good.address().port}/${PATCH}`,
    });
    await browser.close();
    const pass = !r.badLoads && r.badProbe === "cors" && r.goodLoads && r.goodProbe === "ok" && r.goodUpload === "ok" && r.plainLoads && r.plainUpload === "SecurityError";
    ok &&= pass;
    console.log(
      `fallback CORS: no ACAO → crossOrigin slot ${r.badLoads ? "loaded (unexpected)" : "fails"}, probe "${r.badProbe}"; ACAO → loads ${r.goodLoads}, probe "${r.goodProbe}", upload ${r.goodUpload}; ` +
        `no attribute → upload ${r.plainUpload} ${pass ? "PASS" : "FAIL"}`,
    );
    report.cors = { ...r, pass };
  } finally {
    bad.close();
    good.close();
  }
  return ok;
}

// --- main -----------------------------------------------------------------------------------------

async function main() {
  fs.mkdirSync(WORK, { recursive: true });
  if (!args["no-build"]) await buildPage();
  let chromium;
  try {
    ({ chromium } = require("playwright"));
  } catch {
    console.error("Playwright is not installed here: run with NODE_PATH pointing at a Playwright install (see the file comment).");
    process.exit(2);
  }
  const server = await serve([DIST, WORK], { acao: true });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const report = { started: new Date().toISOString() };
  const results = {};
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
    const notes = [];
    page.on("pageerror", (e) => notes.push(`page error: ${e.message}`));
    page.on("console", (m) => (m.type() === "error" || m.type() === "warning" ? notes.push(`console ${m.type()}: ${m.text()}`) : null));
    await page.goto(base, { waitUntil: "load" });
    await page.waitForFunction(() => window.cfReady === true);
    report.gl = await page.evaluate(() => window.cf.info());
    console.log(`Chromium ${browser.version()} · ${report.gl.renderer} · float targets ${report.gl.sums}`);
    if (ONLY.has("kinds")) results.kinds = await checkKinds(page, report);
    if (ONLY.has("t4")) results.t4 = await checkT4(page, report);
    if (ONLY.has("upload")) results.upload = await checkUpload(page, base, report);
    if (ONLY.has("video")) results.video = await checkVideo(page, base, report);
    if (ONLY.has("cost")) results.cost = await checkCost(page, report);
    if (ONLY.has("fallback")) {
      if (!fs.existsSync(path.join(WORK, "patch.mp4")) && !fs.existsSync(path.join(WORK, "patch.webm"))) await checkVideo(page, base, {});
      results.fallback = await checkFallback(chromium, base, report);
    }
    if (notes.length) console.log(notes.join("\n"));
    report.notes = notes;
  } finally {
    await browser.close();
    server.close();
  }
  report.chromium = browser.version();
  report.ffmpeg = String(spawnSync(FFMPEG, ["-version"]).stdout).split("\n")[0];
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
  console.log(`\n${Object.entries(results).map(([k, v]) => `${k} ${v ? "PASS" : "FAIL"}`).join(" · ")} (report: ${path.join(OUT, "report.json")})`);
  process.exit(Object.values(results).every(Boolean) ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
