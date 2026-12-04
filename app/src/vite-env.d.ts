/// <reference types="vite/client" />

/** package.json "version", injected by vite.config.ts. */
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly VITE_BRIDGE_URL?: string;
  readonly VITE_TRANSPORT?: string;
}
