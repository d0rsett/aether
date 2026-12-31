export interface NoteVersion {
  time: number;
  content: string;
}
function openHistory() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("aether-note-history", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("versions");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
// Serialize reads with writes so opening history immediately after Ctrl+S sees the new version.
let pending = Promise.resolve();
export function flushHistory() {
  return pending;
}
function enqueue<T>(operation: () => Promise<T>) {
  const result = pending.then(operation);
  pending = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
export function noteHistory(vault: string, path: string, previous?: string) {
  return enqueue(() => accessHistory(vault, path, previous));
}
async function accessHistory(vault: string, path: string, previous?: string) {
  const db = await openHistory();
  try {
    return await new Promise<NoteVersion[]>((resolve, reject) => {
      const tx = db.transaction(
        "versions",
        previous === undefined ? "readonly" : "readwrite",
      );
      const store = tx.objectStore("versions");
      const key = [vault, path];
      const request = store.get(key);
      let versions: NoteVersion[] = [];
      tx.oncomplete = () => resolve(versions);
      tx.onabort = () => reject(tx.error);
      request.onsuccess = () => {
        versions = request.result ?? [];
        if (previous === undefined || versions[0]?.content === previous) return;
        versions.unshift({ time: Date.now(), content: previous });
        versions = versions.slice(0, 30);
        store.put(versions, key);
      };
    });
  } finally {
    db.close();
  }
}
