/** Browser-only encrypted-record storage; no credentials or plaintext are written here. */
export interface DraftStorage {
  keys(): Promise<string[]>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}
export function legacyDraftStorage(storage: Storage): DraftStorage {
  return {
    keys: async () =>
      Array.from({ length: storage.length }, (_, index) =>
        storage.key(index),
      ).filter((key): key is string => key !== null),
    getItem: async (key) => storage.getItem(key),
    setItem: async (key, value) => {
      storage.setItem(key, value);
    },
    removeItem: async (key) => {
      storage.removeItem(key);
    },
  };
}
let database: Promise<IDBDatabase> | null = null;
function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("aether.browser.recovery.v1", 1);
    let failed = false;
    const failure = (error: unknown) => {
      failed = true;
      reject(error);
    };
    request.onupgradeneeded = () => {
      request.result.createObjectStore("records");
    };
    request.onerror = () => failure(request.error);
    request.onblocked = () =>
      failure(
        new DOMException("Recovery storage is blocked", "InvalidStateError"),
      );
    request.onsuccess = () => {
      const db = request.result;
      if (failed) {
        db.close();
        return;
      }
      const reset = () => {
        if (database === opening) database = null;
      };
      db.onclose = reset;
      db.onversionchange = () => {
        db.close();
        reset();
      };
      resolve(db);
    };
  });
  database = opening;
  void opening.catch(() => {
    if (database === opening) database = null;
  });
  return opening;
}
async function transaction<T>(
  mode: IDBTransactionMode,
  issue: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction | undefined;
    try {
      tx = db.transaction(
        "records",
        mode,
        mode === "readwrite" ? { durability: "strict" } : undefined,
      );
      const request = issue(tx.objectStore("records"));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx?.error ?? request.error);
      tx.onabort = () =>
        reject(
          tx?.error ??
            request.error ??
            new DOMException("Recovery write aborted", "AbortError"),
        );
    } catch (error) {
      tx?.abort();
      reject(error);
    }
  });
}

/** Keep legacy encrypted rows readable without silently moving/deleting user data. */
export function browserDraftStorage(): DraftStorage {
  const legacy = legacyDraftStorage(localStorage);
  if (typeof indexedDB === "undefined") return legacy;
  return {
    keys: async () => {
      const values = await transaction("readonly", (store) =>
        store.getAllKeys(),
      );
      if (!Array.isArray(values))
        throw new DOMException("Invalid recovery catalog", "DataError");
      return [
        ...new Set([
          ...values.filter(
            (value): value is string => typeof value === "string",
          ),
          ...(await legacy.keys()),
        ]),
      ];
    },
    getItem: async (key) => {
      const value: unknown = await transaction("readonly", (store) =>
        store.get(key),
      );
      if (value === undefined) return legacy.getItem(key);
      if (typeof value !== "string")
        throw new DOMException(
          "Invalid encrypted recovery record",
          "DataError",
        );
      return value;
    },
    setItem: async (key, value) => {
      await transaction("readwrite", (store) => store.put(value, key));
    },
    removeItem: async (key) => {
      await transaction("readwrite", (store) => store.delete(key));
      await legacy.removeItem(key);
    },
  };
}
