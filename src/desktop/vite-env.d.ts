/// <reference types="vite/client" />

import type { LanVaultDesktopApi } from '../electron/preload.js';

declare global {
  interface Window {
    lanvault?: LanVaultDesktopApi;
  }
}

export {};
