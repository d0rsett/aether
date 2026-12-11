import type { BrowserIdentity } from "../services/browser/contracts";

// Non-extractable recovery keys are retained only when the user requests it.
// The server must validate the matching HttpOnly session before any key is read.
interface SessionKey {
  key: CryptoKey;
  expiresAt: number;
}
const databaseName = "aether.browser.session.v1";
async function transaction<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    let failed = false;
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      failed = true;
      reject(new DOMException("Session storage blocked", "InvalidStateError"));
    };
    request.onsuccess = () => {
      if (failed) request.result.close();
      else resolve(request.result);
    };
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(
        "keys",
        mode,
        mode === "readwrite" ? { durability: "strict" } : undefined,
      );
      const request = action(tx.objectStore("keys"));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () =>
        reject(
          tx.error ??
            request.error ??
            new DOMException("Session storage failed", "AbortError"),
        );
    });
  } finally {
    db.close();
  }
}
function address(origin: string, identity: BrowserIdentity): string {
  return JSON.stringify([origin, identity.ownerId, identity.deviceId]);
}
function usable(value: unknown): value is SessionKey {
  if (
    !value ||
    typeof value !== "object" ||
    !("key" in value) ||
    !("expiresAt" in value)
  )
    return false;
  const key = value.key;
  return (
    typeof value.expiresAt === "number" &&
    Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt > Date.now() / 1000 &&
    key instanceof CryptoKey &&
    key.type === "secret" &&
    !key.extractable &&
    key.algorithm.name === "AES-GCM" &&
    key.usages.includes("encrypt") &&
    key.usages.includes("decrypt")
  );
}
export const browserSessionKey = {
  async put(
    origin: string,
    identity: BrowserIdentity,
    key: CryptoKey,
  ): Promise<boolean> {
    if (typeof indexedDB === "undefined") return false;
    const row: SessionKey = { key, expiresAt: identity.expiresAt };
    if (!usable(row)) return false;
    await transaction("readwrite", (store) =>
      store.put(row, address(origin, identity)),
    );
    return true;
  },
  async get(
    origin: string,
    identity: BrowserIdentity,
  ): Promise<CryptoKey | null> {
    if (typeof indexedDB === "undefined") return null;
    const row: unknown = await transaction("readonly", (store) =>
      store.get(address(origin, identity)),
    );
    if (!usable(row)) {
      await this.remove(origin, identity);
      return null;
    }
    return row.key;
  },
  async remove(origin: string, identity: BrowserIdentity): Promise<void> {
    if (typeof indexedDB !== "undefined")
      await transaction("readwrite", (store) =>
        store.delete(address(origin, identity)),
      );
  },
};
