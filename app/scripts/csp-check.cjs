#!/usr/bin/env node
/**
 * CSP check (docs/05 §8.2, T3 package A): the page may fetch() the engine's files through the asset
 * protocol (thumbs, posters, wave.json for the transition tiles and the timeline), under the exact
 * policy src-tauri/tauri.conf.json ships, and nothing else.
 *
 *   node scripts/csp-check.cjs
 *
 * Chromium (Playwright, taken from the machine like scripts/shots.cjs, never added to package.json)
 * loads a page at the app's origin with the CSP header Tauri builds from `app.security.csp`
 * (`<directive> <sources>` joined by "; "), every request answered by Playwright routes (no server, no
 * media: the asset "file" is a few bytes of JSON made here). For the production policy
 * (http://tauri.localhost, WebView2's origin for the app) and the dev policy (http://localhost:5173):
 *   1. fetch("http://asset.localhost/…") succeeds (the asset protocol answers with
 *      Access-Control-Allow-Origin, as Tauri's does);
 *   2. a control fetch to another host is refused by the policy (a securitypolicyviolation for
 *      connect-src), so the check would notice a policy that lets everything through;
 *   3. the same asset fetch under the policy as it was before T3 (no asset: in connect-src) is
 *      refused, so the check would notice the entry going missing.
 * Prints one line per case and exits 1 when any case is not as expected.
 */
const fs = require("node:fs");
const path = require("node:path");

const CONF = path.join(__dirname, "..", "src-tauri", "tauri.conf.json");
const ASSET_URL = "http://asset.localhost/C%3A%5CUsers%5Cdemo%5CAppData%5CLocal%5Cclipforge%5Ccache%5Cpreviews%5Cc_1%5Cwave.json";
const OTHER_URL = "http://elsewhere.localhost/x.json";
const ASSET_BODY = JSON.stringify({ peaks: [0, 0.5, 1] });

/** The header Tauri sends for a CSP object: each directive with its sources, joined by "; ". */
function policyOf(csp) {
  if (typeof csp === "string") return csp;
  return Object.entries(csp)
    .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(" ") : v}`)
    .join("; ");
}

/** The policy without `asset: http://asset.localhost` in connect-src (as it was before T3). */
function withoutAssetConnect(policy) {
  return policy
    .split(";")
    .map((d) => {
      const t = d.trim();
      if (!t.startsWith("connect-src")) return t;
      return t.replace(/\s+asset:/g, "").replace(/\s+http:\/\/asset\.localhost/g, "");
    })
    .join("; ");
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>csp</title></head><body><script src="/check.js"></script></body></html>`;
const SCRIPT = `
window.__violations = [];
document.addEventListener("securitypolicyviolation", (e) => {
  window.__violations.push({ uri: e.blockedURI, directive: e.effectiveDirective });
});
window.__try = async (url) => {
  try {
    const r = await fetch(url);
    const body = await r.text();
    return { ok: r.ok, status: r.status, body };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
};
window.__ready = true;
`;

async function runCase(browser, { name, origin, policy, url, expectOk }) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.origin === origin && u.pathname === "/") {
      return route.fulfill({ status: 200, contentType: "text/html", headers: { "content-security-policy": policy }, body: PAGE });
    }
    if (u.origin === origin && u.pathname === "/check.js") {
      return route.fulfill({ status: 200, contentType: "text/javascript", body: SCRIPT });
    }
    if (u.origin === "http://asset.localhost" || u.origin === "http://elsewhere.localhost") {
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: ASSET_BODY });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 5000 });
  const res = await page.evaluate((u) => window.__try(u), url);
  await page.waitForTimeout(50);
  const violations = await page.evaluate(() => window.__violations);
  await context.close();
  const blockedByCsp = violations.some((v) => v.directive === "connect-src" && url.startsWith(v.uri));
  const ok = expectOk ? res.ok && res.body === ASSET_BODY && violations.length === 0 : !res.ok && blockedByCsp;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: fetch ${expectOk ? "allowed" : "refused"} as expected? ${ok} ` + JSON.stringify({ res, violations }));
  return ok;
}

async function main() {
  const conf = JSON.parse(fs.readFileSync(CONF, "utf8"));
  const security = conf.app && conf.app.security;
  if (!security || !security.csp || !security.devCsp) throw new Error("tauri.conf.json has no app.security.csp / devCsp");
  const prod = policyOf(security.csp);
  const dev = policyOf(security.devCsp);
  console.log(`production CSP: ${prod}`);
  console.log(`dev CSP:        ${dev}`);

  let chromium;
  try {
    ({ chromium } = require("playwright"));
  } catch {
    console.error("csp-check needs Playwright on this machine (NODE_PATH=…/node_modules); it is never a dependency of the app.");
    process.exit(2);
  }
  const browser = await chromium.launch();
  const cases = [
    { name: "production policy, asset fetch", origin: "http://tauri.localhost", policy: prod, url: ASSET_URL, expectOk: true },
    { name: "production policy, another host (control)", origin: "http://tauri.localhost", policy: prod, url: OTHER_URL, expectOk: false },
    { name: "pre-T3 production policy, asset fetch (control)", origin: "http://tauri.localhost", policy: withoutAssetConnect(prod), url: ASSET_URL, expectOk: false },
    { name: "dev policy, asset fetch", origin: "http://localhost:5173", policy: dev, url: ASSET_URL, expectOk: true },
    { name: "dev policy, another host (control)", origin: "http://localhost:5173", policy: dev, url: OTHER_URL, expectOk: false },
  ];
  let all = true;
  try {
    for (const c of cases) all = (await runCase(browser, c)) && all;
  } finally {
    await browser.close();
  }
  console.log(all ? "csp-check: all cases as expected" : "csp-check: FAILED");
  process.exit(all ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
