/// <reference types="vite/client" />

/** package.json "version", injected by vite.config.ts. */
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly VITE_BRIDGE_URL?: string;
  readonly VITE_TRANSPORT?: string;
  /** "1" only in a Windows build CI signed for updates (windows-build.yml); else updates are off. */
  readonly VITE_UPDATER?: string;
}
