#!/usr/bin/env node
/**
 * Screenshots of every screen × state × language on the fake engine (docs/04 §2: EN + AR).
 *
 *   node scripts/shots.cjs [--no-build] [--only=<regex>] [--lang=en|ar] [--out=<dir>]
 *
 * Builds the app, serves dist/ on 127.0.0.1, drives Chromium with Playwright (taken from the
 * machine, never added to package.json) at 1280×800 (and a 1920×1080 pass), deviceScaleFactor 1,
 * reduced motion, and writes <screen>-<state>-<lang>.png plus report.json with what the page
 * itself noticed: console warnings / errors, sideways overflow, text cut off, and Latin text in
 * Arabic screens outside names, paths, numbers and keys (to read, not a verdict).
 * Screenshots never go into git.
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const APP = path.resolve(__dirname, "..");
const DIST = path.join(APP, "dist");
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const OUT = path.resolve(args.out || process.env.SHOTS_DIR || path.join(os.tmpdir(), "clipforge-ui-shots"));
const ONLY = args.only ? new RegExp(args.only) : null;
const LANGS = args.lang ? [args.lang] : ["en", "ar"];
const STRINGS = JSON.parse(fs.readFileSync(path.join(APP, "src/content/strings.json"), "utf8"));
const J1 = "j_4968e5f1a9ef";

/**
 * Each shot: id "<screen>-<state>", the deep-link query, how long to wait, an optional action.
 * Deep links (fake engine only): mock, screen, state, job, clip, tab, section, hang, fail, speed.
 */
const SHOTS = [
  // --- start-up, engine and protocol -------------------------------------------------------
  { id: "boot-starting", q: { mock: "default", hang: "hello" }, wait: 1400 },
  { id: "boot-nostart", q: { mock: "default", fail: "hello" } },
  { id: "reinstall-mismatch", q: { mock: "protocol-mismatch" } },
  { id: "home-engine_stopped", q: { mock: "engine-exit", screen: "home" }, wait: 1600 },
  {
    id: "home-engine_restarted",
    q: { mock: "engine-exit", screen: "home" },
    wait: 1600,
    act: async (page, s) => {
      await page.getByRole("button", { name: s["action.restart"] }).first().click();
      await page.waitForTimeout(1500);
    },
  },

  // --- S0 Setup ----------------------------------------------------------------------------
  { id: "setup-checking", q: { mock: "first-run", screen: "setup", hang: "system.hardware" }, wait: 1200 },
  { id: "setup-pc_ok", q: { mock: "first-run", screen: "setup" } },
  { id: "setup-pc_below_min", q: { mock: "below-min", screen: "setup" } },
  { id: "setup-pc_no_gpu", q: { mock: "no-gpu", screen: "setup" } },
  { id: "setup-pc_error", q: { mock: "hw-error", screen: "setup" } },
  { id: "setup-models_empty", q: { mock: "first-run", screen: "setup", state: "models" } },
  // Long enough for two progress samples, so the speed and the time left show.
  { id: "setup-models_downloading", q: { mock: "downloading", screen: "setup", state: "models" }, wait: 2200 },
  {
    id: "setup-models_paused",
    q: { mock: "downloading", screen: "setup", state: "models" },
    act: async (page) => {
      await page.locator(".mrow button").first().click();
      await page.waitForTimeout(900);
    },
  },
  {
    id: "setup-models_failed",
    q: { mock: "download-failed", screen: "setup", state: "models", speed: "4" },
    act: async (page) => {
      await page.locator("button.btn-primary").first().click();
      await page.waitForTimeout(1500);
    },
  },
  { id: "setup-models_ready", q: { mock: "models-ready", screen: "setup", state: "models" } },
  { id: "setup-models_load_failed", q: { mock: "first-run", screen: "setup", state: "models", fail: "models.status" } },
  { id: "setup-ready", q: { mock: "models-ready", screen: "setup", state: "ready" } },

  // --- S1 Home -------------------------------------------------------------------------------
  { id: "home-list", q: { mock: "default", screen: "home" } },
  { id: "home-loading", q: { mock: "default", screen: "home", hang: "job.list" } },
  { id: "home-empty", q: { mock: "no-jobs", screen: "home" } },
  { id: "home-load_failed", q: { mock: "default", screen: "home", fail: "job.list" } },
  { id: "home-drag_over", q: { mock: "default", screen: "home", state: "over" } },
  { id: "home-bad_type", q: { mock: "default", screen: "home", state: "bad" } },
  { id: "home-scanning", q: { mock: "running", screen: "home" } },
  {
    id: "home-remove_confirm",
    q: { mock: "default", screen: "home" },
    act: async (page, s) => {
      // Remove lives in the row's "…" menu, away from the row's main button.
      await page.getByRole("button", { name: s["home.more"] }).first().click();
      await page.waitForTimeout(200);
      await page.getByRole("menuitem", { name: s["home.remove"] }).click();
      await page.waitForTimeout(300);
    },
  },
  {
    id: "home-more_menu",
    q: { mock: "default", screen: "home" },
    act: async (page, s) => {
      await page.getByRole("button", { name: s["home.more"] }).first().click();
      await page.waitForTimeout(250);
    },
  },

  // --- S2 Job sheet --------------------------------------------------------------------------
  { id: "sheet-reading", q: { mock: "default", screen: "sheet", state: "new", hang: "vod.add" }, wait: 1400 },
  { id: "sheet-new", q: { mock: "default", screen: "sheet", state: "new" }, wait: 1600 },
  { id: "sheet-existing", q: { mock: "default", screen: "sheet" }, wait: 1600 },
  { id: "sheet-no_audio", q: { mock: "no-audio", screen: "sheet", state: "no-audio" }, wait: 1600 },
  { id: "sheet-still_recording", q: { mock: "still-recording", screen: "sheet", state: "new" }, wait: 1600 },
  { id: "sheet-unreadable", q: { mock: "unreadable", screen: "sheet", state: "new" }, wait: 1600 },

  // --- S3 Processing -------------------------------------------------------------------------
  { id: "processing-running", q: { mock: "running", screen: "processing" } },
  { id: "processing-queued", q: { mock: "queued", screen: "processing" } },
  { id: "processing-gpu_busy", q: { mock: "gpu-busy", screen: "processing" } },
  { id: "processing-failed", q: { mock: "job-failed", screen: "processing" } },
  { id: "processing-interrupted", q: { mock: "interrupted", screen: "processing" } },
  { id: "processing-cancelled", q: { mock: "cancelled", screen: "processing" } },
  { id: "processing-cancel_confirm", q: { mock: "running", screen: "processing", state: "cancel" } },
  { id: "processing-done", q: { mock: "default", screen: "processing" } },
  { id: "processing-zero_clips", q: { mock: "zero-clips", screen: "processing" } },
  { id: "processing-loading", q: { mock: "running", screen: "processing", hang: "job.status" } },
  { id: "processing-load_failed", q: { mock: "running", screen: "processing", fail: "job.status" } },

  // --- S4 Review-lite ------------------------------------------------------------------------
  { id: "review-all", q: { mock: "default", screen: "review" } },
  { id: "review-why_open", q: { mock: "default", screen: "review", state: "why" } },
  { id: "review-funny", q: { mock: "default", screen: "review", tab: "funny" } },
  { id: "review-no_funny", q: { mock: "no-funny", screen: "review", tab: "funny" } },
  {
    id: "review-show_deleted",
    q: { mock: "default", screen: "review", state: "deleted" },
    act: async (page) => {
      // The deleted card is last in the list: bring it into view.
      await page.locator(".card-del").first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
    },
  },
  { id: "review-all_deleted", q: { mock: "all-deleted", screen: "review" } },
  { id: "review-undo", q: { mock: "default", screen: "review", state: "undo" } },
  { id: "review-preview_loading", q: { mock: "default", screen: "review", hang: "clip.preview" }, wait: 1600 },
  { id: "review-preview_failed", q: { mock: "preview-failed", screen: "review" } },
  { id: "review-loading", q: { mock: "default", screen: "review", hang: "clips.list" } },
  { id: "review-load_failed", q: { mock: "default", screen: "review", fail: "clips.list" } },

  // --- S5 Export -----------------------------------------------------------------------------
  { id: "export-ready", q: { mock: "default", screen: "export" } },
  { id: "export-running", q: { mock: "export-running", screen: "export", state: "run" }, wait: 2600 },
  { id: "export-waiting", q: { mock: "running", screen: "export", job: J1, state: "run" } },
  { id: "export-done", q: { mock: "default", screen: "export", state: "run", speed: "10" }, wait: 2400 },
  { id: "export-qc_failed", q: { mock: "export-qc", screen: "export", state: "run", speed: "10" }, wait: 2400 },
  { id: "export-disk_low", q: { mock: "export-failed", screen: "export", state: "run", speed: "10" }, wait: 2400 },
  {
    id: "export-cancelled",
    q: { mock: "export-running", screen: "export", state: "run" },
    wait: 1200,
    act: async (page, s) => {
      await page.getByRole("button", { name: s["export.cancel"] }).click();
      await page.waitForTimeout(1200);
    },
  },
  { id: "export-empty", q: { mock: "export-empty", screen: "export" } },
  { id: "export-loading", q: { mock: "default", screen: "export", hang: "clips.list" } },

  // --- S6 Settings ---------------------------------------------------------------------------
  { id: "settings-output", q: { mock: "default", screen: "settings", section: "output" } },
  { id: "settings-models", q: { mock: "default", screen: "settings", section: "models" } },
  { id: "settings-models_broken", q: { mock: "model-broken", screen: "settings", section: "models" } },
  { id: "settings-models_no_gpu", q: { mock: "no-gpu", screen: "settings", section: "models" } },
  { id: "settings-models_none", q: { mock: "first-run", screen: "settings", section: "models" } },
  { id: "settings-models_load_failed", q: { mock: "default", screen: "settings", section: "models", fail: "models.status" } },
  // This build has no update hook (updater/dev.ts: dev and demo builds only), so only "off" shows here.
  { id: "settings-updates_off", q: { mock: "default", screen: "settings", section: "updates" } },
  { id: "settings-about", q: { mock: "default", screen: "settings", section: "about" } },

  // --- 1920×1080 pass ------------------------------------------------------------------------
  { id: "setup-pc_ok_1920", q: { mock: "first-run", screen: "setup" }, vp: [1920, 1080] },
  { id: "home-list_1920", q: { mock: "default", screen: "home" }, vp: [1920, 1080] },
  { id: "sheet-new_1920", q: { mock: "default", screen: "sheet", state: "new" }, vp: [1920, 1080], wait: 1600 },
  { id: "processing-running_1920", q: { mock: "running", screen: "processing" }, vp: [1920, 1080] },
  { id: "review-all_1920", q: { mock: "default", screen: "review" }, vp: [1920, 1080] },
  { id: "export-done_1920", q: { mock: "default", screen: "export", state: "run", speed: "10" }, vp: [1920, 1080], wait: 2400 },
  { id: "settings-models_1920", q: { mock: "default", screen: "settings", section: "models" }, vp: [1920, 1080] },

  // --- 1280×720 pass: the primary button and every warning must stay reachable ------------------
  { id: "setup-pc_ok_720", q: { mock: "first-run", screen: "setup" }, vp: [1280, 720] },
  { id: "setup-pc_below_min_720", q: { mock: "below-min", screen: "setup" }, vp: [1280, 720] },
  { id: "setup-models_downloading_720", q: { mock: "downloading", screen: "setup", state: "models" }, vp: [1280, 720], wait: 2200 },
  { id: "sheet-new_720", q: { mock: "default", screen: "sheet", state: "new" }, vp: [1280, 720], wait: 1600 },
  { id: "sheet-existing_720", q: { mock: "default", screen: "sheet" }, vp: [1280, 720], wait: 1600 },
  { id: "sheet-no_audio_720", q: { mock: "no-audio", screen: "sheet", state: "no-audio" }, vp: [1280, 720], wait: 1600 },
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".png": "image/png",
};

function serve(root) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let file = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, "index.html");
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** Runs inside the page: things worth a look. Observations only. */
function inspectPage(lang) {
  const out = [];
  const W = window.innerWidth;
  const doc = document.documentElement;
  if (doc.scrollWidth > W + 1) out.push(`page is ${doc.scrollWidth}px wide (window ${W}px)`);
  let off = 0;
  let cut = 0;
  for (const el of document.querySelectorAll("body *")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed") continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if ((r.right > W + 1 || r.left < -1) && off < 5) {
      off++;
      out.push(`outside the window: <${el.tagName.toLowerCase()} class="${String(el.className).slice(0, 60)}"> x ${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    const clips = cs.overflowX === "hidden" || cs.overflowX === "clip";
    if (clips && el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== "ellipsis" && el.textContent.trim() && cut < 5) {
      const tag = el.tagName.toLowerCase();
      if (["img", "video", "svg"].includes(tag) || el.querySelector("img,video")) continue;
      cut++;
      out.push(`text cut off (${el.scrollWidth} > ${el.clientWidth}px): "${el.textContent.trim().slice(0, 60)}"`);
    }
  }
  if (lang === "ar") {
    const allowed = (n) => n.parentElement && n.parentElement.closest(".ltr,.path,bdi,kbd,[lang=en],.num,.t-tc,code");
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.textContent.replace(/[⁦-⁩]/g, "").trim();
      if (!/[A-Za-z]{2,}/.test(text) || allowed(n)) continue;
      const p = n.parentElement;
      if (p && getComputedStyle(p).visibility === "hidden") continue;
      const latin = text.match(/[A-Za-z][A-Za-z0-9 .:_-]*[A-Za-z0-9]/g) || [];
      for (const l of latin) seen.add(l.trim());
    }
    if (seen.size) out.push(`Latin text in Arabic: ${[...seen].slice(0, 12).join(" | ")}`);
  }
  return out;
}

async function main() {
  if (!args["no-build"]) {
    const r = spawnSync("npm", ["run", "build"], { cwd: APP, stdio: "inherit", shell: process.platform === "win32" });
    if (r.status !== 0) process.exit(r.status || 1);
  }
  const { chromium } = require("playwright");
  fs.mkdirSync(OUT, { recursive: true });
  if (!ONLY && !args.lang) for (const f of fs.readdirSync(OUT)) if (f.endsWith(".png")) fs.unlinkSync(path.join(OUT, f));

  const server = await serve(DIST);
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const report = {};
  let n = 0;
  try {
    for (const shot of SHOTS) {
      if (ONLY && !ONLY.test(shot.id)) continue;
      for (const lang of LANGS) {
        const name = `${shot.id}-${lang}`;
        const [w, h] = shot.vp || [1280, 800];
        const context = await browser.newContext({
          viewport: { width: w, height: h },
          deviceScaleFactor: 1,
          reducedMotion: "reduce",
          colorScheme: "dark",
          locale: lang === "ar" ? "ar" : "en-US",
        });
        const page = await context.newPage();
        const notes = [];
        page.on("console", (m) => {
          if (m.type() === "warning" || m.type() === "error") notes.push(`console ${m.type()}: ${m.text().slice(0, 160)}`);
        });
        page.on("pageerror", (e) => notes.push(`page error: ${e.message.slice(0, 160)}`));
        const q = new URLSearchParams({ ...shot.q, lang });
        await page.goto(`${base}?${q}`, { waitUntil: "load" });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(shot.wait ?? 900);
        if (shot.act) await shot.act(page, STRINGS[lang]);
        await page.waitForTimeout(150);
        await page.screenshot({ path: path.join(OUT, `${name}.png`) });
        notes.push(...(await page.evaluate(inspectPage, lang)));
        if (notes.length) report[name] = notes;
        await context.close();
        n++;
        process.stdout.write(`${notes.length ? "!" : "."}`);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  console.log(`\n${n} screenshots in ${OUT}`);
  for (const [k, v] of Object.entries(report)) console.log(`  ${k}:\n    ${v.join("\n    ")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
