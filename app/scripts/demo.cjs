#!/usr/bin/env node
/**
 * The browser demo behind Sam's link: the real app UI on the fake engine, which starts from
 * VOD #1's real engine replies (src/engine/fixtures/vod1_samples.json). No install, no GPU, no
 * real video: the pictures are our own neutral art (public/mock/).
 *
 *   node scripts/demo.cjs        (npm run build:demo)
 *
 * Builds with VITE_TRANSPORT=mock and relative paths into dist-demo/, then writes
 * dist-demo/clipforge-demo.html, the page published as a claude.ai artifact. It is content only:
 * the artifact service wraps it in a document. It loads the built CSS and JS and scales the
 * 1280-px window down to fit a narrower screen (components/menuPosition.ts copes with that zoom).
 * Publish it with every file under dist-demo/assets and dist-demo/mock, at those same relative
 * paths, to the same artifact URL (HANDOFF_LATEST.md §2). Never publish dist-demo/index.html.
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const APP = path.resolve(__dirname, "..");
const OUT = path.join(APP, "dist-demo");

// `npm run build` = typecheck + `vite build`; the extra arguments go to vite build.
const r = spawnSync("npm", ["run", "build", "--", "--base", "./", "--outDir", "dist-demo"], {
  cwd: APP,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, VITE_TRANSPORT: "mock" },
});
if (r.status !== 0) process.exit(r.status ?? 1);

const built = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
const js = /<script type="module"[^>]*\ssrc="\.\/([^"]+)"/.exec(built)?.[1];
const css = /<link rel="stylesheet"[^>]*\shref="\.\/([^"]+)"/.exec(built)?.[1];
if (!js || !css) {
  console.error("demo: the built JS or CSS is missing from dist-demo/index.html");
  process.exit(1);
}

const page = `<title>ClipForge Demo</title>
<meta name="description" content="Clickable demo of the ClipForge v0.1 desktop app on sample results from VOD #1, in English and Arabic.">
<style>
/* VOICE work: a product demo, not a page about the product
   IDEA the real ClipForge desktop app, running on a demo engine
   PICTURE the app itself, at its real 1280-px layout
   COLOUR the app's own dark editor palette (ground #141517)
   TYPE the app's Inter (EN) and Cairo (AR)
   LAYOUT 1280 px and wider: the app as on Windows; narrower: the whole window scales to fit */
:root{color-scheme:dark}
html,body{background:#141517}
</style>
<link rel="stylesheet" href="${css}">
<script>
{
  // ClipForge is a desktop app laid out for 1280 px and wider. On a narrower screen the whole
  // window scales down to fit, so every screen stays whole (pinch to zoom in on a phone).
  const fit = () => {
    const s = Math.min(1, window.innerWidth / 1280);
    document.documentElement.style.zoom = s < 1 ? String(s) : "";
  };
  fit();
  window.addEventListener("resize", fit);
}
</script>
<script type="module" src="${js}"></script>
<div id="root"></div>
`;
fs.writeFileSync(path.join(OUT, "clipforge-demo.html"), page);

const files = ["assets", "mock"].flatMap((dir) => fs.readdirSync(path.join(OUT, dir)).map((f) => `${dir}/${f}`));
console.log(`\ndemo: wrote dist-demo/clipforge-demo.html; publish it with these ${files.length} files:`);
for (const f of files.sort()) console.log(`  ${f}`);
