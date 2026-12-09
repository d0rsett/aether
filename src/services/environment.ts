import { isTauri } from "@tauri-apps/api/core";

// Select once. An in-flight operation must never change transports.
export const desktop = isTauri();
// Select once; a running editor never switches its transport.
export const browserServer =
  !desktop &&
  (import.meta.env.AETHER_BROWSER === "1" ||
    new URLSearchParams(location.search).get("server") === "1");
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
