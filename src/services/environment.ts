import { isTauri } from "@tauri-apps/api/core";

// Select once. An in-flight operation must never change transports.
export const desktop = isTauri();
export const capabilities = Object.freeze({
  vaultAccess: desktop,
  localVaultPicker: desktop,
  nativeWindow: desktop,
  revealInExplorer: desktop,
  externalOpening: desktop,
  externalMedia: desktop,
  knowledgeEvents: desktop,
  localFilePolling: desktop,
});
