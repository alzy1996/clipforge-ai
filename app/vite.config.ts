import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import pkg from "./package.json" with { type: "json" };

// Tauri v2 + Vite: fixed dev port (the Rust side points devUrl at it), no screen clearing,
// TAURI_ENV_* exposed to the app, WebView2 is evergreen Chromium.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  clearScreen: false,
  envPrefix: ["VITE_", "TAURI_ENV_"],
  server: {
    port: 5173,
    strictPort: true,
    host: "127.0.0.1",
    // The catalog (docs/05 §8.2) is one file for app and engine: model/catalog.ts imports
    // engine/clipforge_engine/data/catalog.json from outside app/, so the dev server may serve the repo.
    fs: { allow: [".."] },
  },
  build: {
    target: "chrome111",
    outDir: "dist",
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
