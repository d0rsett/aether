import {
  decodeCounter,
  decodeIdentity,
  decodeRelativePath,
} from "../protocol/codec";
import type { Epoch, FileId, OwnerId, VaultId } from "../protocol/types";
import type { PreparedWrite } from "../services/browser/client";
import { randomId } from "../services/browser/client";
import { BrowserError, record } from "../services/browser/contracts";
import {
  browserDraftStorage,
  legacyDraftStorage,
  type DraftStorage,
} from "./browserDraftStorage";
import { browserSessionKey } from "./browserSessionKey";
import type { BrowserIdentity } from "../services/browser/contracts";

export interface BrowserDraft {
  purpose?: "merge" | "version";
  vaultId: VaultId;
  fileId: FileId;
  epoch: Epoch;
  path: string;
  text: string;
  savedText: string;
  revision: string;
  pending: PreparedWrite | null;
}
export interface StoredBrowserDraft {
  id: string;
  readonly version: string;
  updatedAt: number;
  draft: BrowserDraft;
}
export interface BrowserDraftListing {
  drafts: StoredBrowserDraft[];
  unreadable: string[];
}
const namespace = "aether.browser.drafts.v1:";
// Two escaped 1 MiB UTF-8 snapshots plus a prepared inline operation fit this bound.
const MAX_DRAFT_BYTES = 16 * 1024 * 1024;
function binary(bytes: Uint8Array): string {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}
function bytes(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length > MAX_DRAFT_BYTES * 2)
    throw new BrowserError("invalid_draft");
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    throw new BrowserError("invalid_draft");
  }
}
function draft(value: unknown): BrowserDraft {
  const row = record(value);
  if (typeof row.text !== "string" || typeof row.savedText !== "string")
    throw new BrowserError("invalid_draft");
  if (
    row.purpose !== undefined &&
    row.purpose !== "merge" &&
    row.purpose !== "version"
  )
    throw new BrowserError("invalid_draft");
  let pending: PreparedWrite | null = null;
  if (row.pending !== null) {
    const operation = record(row.pending);
    if (typeof operation.body !== "string")
      throw new BrowserError("invalid_draft");
    pending = { body: operation.body };
  }
  return {
    ...(row.purpose === undefined ? {} : { purpose: row.purpose }),
    vaultId: decodeIdentity(row.vaultId, "vlt"),
    fileId: decodeIdentity(row.fileId, "fil"),
    epoch: decodeIdentity(row.epoch, "epc"),
    path: decodeRelativePath(row.path),
    revision: decodeCounter(row.revision, true),
    text: row.text,
    savedText: row.savedText,
    pending,
  };
}

/** Encrypted recovery copies, independent of all desktop keys and original Markdown files.
 * A fresh write ID per editor instance prevents different browser tabs overwriting drafts.
 * The owner re-enters their password after a reload; cookies never serve as decryption keys.
 */
export class BrowserDrafts {
  private key: CryptoKey | null;
  private tail: Promise<void> = Promise.resolve();
  private failures = new Map<string, unknown>();
  private owned = new Set<string>();
  private verified = false;
  private constructor(
    private readonly prefix: string,
    key: CryptoKey,
    private readonly storage: DraftStorage,
  ) {
    this.key = key;
  }
  static async unlock(
    origin: string,
    owner: OwnerId,
    password: string,
    storage?: Storage,
  ): Promise<BrowserDrafts> {
    if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
      throw new BrowserError("https_required");
    decodeIdentity(owner, "own");
    const prefix = namespace + JSON.stringify([origin, owner]) + ":";
    const material = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    // The random server owner ID makes this salt unique; the origin and namespace
    // separate keys between servers and future formats without mutable salt metadata.
    const key = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        iterations: 310000,
        salt: new TextEncoder().encode(prefix),
      },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    return this.openKey(prefix, key, storage);
  }
  private static async openKey(
    prefix: string,
    key: CryptoKey,
    storage?: Storage,
  ): Promise<BrowserDrafts> {
    const store = new BrowserDrafts(
      prefix,
      key,
      storage ? legacyDraftStorage(storage) : browserDraftStorage(),
    );
    const addresses = await store.addresses();
    store.verified = addresses.length === 0;
    for (const address of addresses) {
      try {
        await store.decrypt(address, key);
        store.verified = true;
        break;
      } catch {
        /* Preserve unreadable records; list reports each one separately. */
      }
    }
    return store;
  }
  async remember(origin: string, identity: BrowserIdentity): Promise<boolean> {
    if (
      !this.key ||
      this.prefix !==
        namespace + JSON.stringify([origin, identity.ownerId]) + ":"
    )
      throw new BrowserError("drafts_locked");
    return browserSessionKey.put(origin, identity, this.key);
  }
  static async resume(
    origin: string,
    identity: BrowserIdentity,
  ): Promise<BrowserDrafts | null> {
    const key = await browserSessionKey.get(origin, identity);
    if (!key) return null;
    return this.openKey(
      namespace + JSON.stringify([origin, identity.ownerId]) + ":",
      key,
    );
  }
  static forgetSession(
    origin: string,
    identity: BrowserIdentity,
  ): Promise<void> {
    return browserSessionKey.remove(origin, identity);
  }
  private async addresses(): Promise<string[]> {
    return (await this.storage.keys()).filter((key) =>
      key.startsWith(this.prefix),
    );
  }
  private async decrypt(
    address: string,
    key: CryptoKey,
  ): Promise<{ saved: Record<string, unknown>; raw: string }> {
    const raw = await this.storage.getItem(address);
    if (raw === null) throw new BrowserError("draft_changed");
    const row = record(JSON.parse(raw));
    if (row.version !== 1) throw new BrowserError("invalid_draft");
    const iv = bytes(row.iv);
    if (iv.byteLength !== 12) throw new BrowserError("invalid_draft");
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(address),
      },
      key,
      bytes(row.data),
    );
    return {
      saved: record(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)),
      ),
      raw,
    };
  }
  private async exclusive<T>(
    address: string,
    action: () => Promise<T>,
  ): Promise<T> {
    if (navigator.locks) return await navigator.locks.request(address, action);
    return action();
  }
  newId(): string {
    const id = randomId("drf");
    this.owned.add(id);
    return id;
  }
  private address(vault: VaultId, file: FileId, id: string): string {
    decodeIdentity(vault, "vlt");
    decodeIdentity(file, "fil");
    decodeIdentity(id, "drf");
    return this.prefix + JSON.stringify([vault, file, id]);
  }
  async put(id: string, value: BrowserDraft): Promise<StoredBrowserDraft> {
    if (!this.verified) throw new BrowserError("draft_key_unverified");
    if (!this.owned.has(id))
      return Promise.reject(new BrowserError("draft_not_owned"));
    const updatedAt = Date.now(),
      captured = draft(value);
    const snapshot = JSON.stringify({ updatedAt, draft: captured });
    const address = this.address(value.vaultId, value.fileId, id);
    const key = this.key;
    if (!key) return Promise.reject(new BrowserError("drafts_locked"));
    const pending = this.tail.then(async () => {
      const plaintext = new TextEncoder().encode(snapshot);
      if (plaintext.length > MAX_DRAFT_BYTES)
        throw new BrowserError("draft_too_large");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: new TextEncoder().encode(address),
        },
        key,
        plaintext,
      );
      if (this.key !== key) throw new BrowserError("drafts_locked");
      const raw = JSON.stringify({
        version: 1,
        iv: binary(iv),
        data: binary(new Uint8Array(ciphertext)),
      });
      await this.exclusive(address, async () => {
        if (this.key !== key) throw new BrowserError("drafts_locked");
        await this.storage.setItem(address, raw);
      });
      return { id, version: raw, updatedAt, draft: captured };
    });
    // A failed write is reported to its caller, while subsequent recovery attempts remain possible.
    this.tail = pending.then(
      () => {
        this.failures.delete(id);
      },
      (error) => {
        this.failures.set(id, error);
      },
    );
    return pending;
  }
  async list(vault: VaultId, file?: FileId): Promise<BrowserDraftListing> {
    decodeIdentity(vault, "vlt");
    if (file) decodeIdentity(file, "fil");
    const key = this.key;
    if (!key) throw new BrowserError("drafts_locked");
    await this.tail;
    const addresses = await this.addresses();
    const found: StoredBrowserDraft[] = [];
    const unreadable: string[] = [];
    for (const address of addresses) {
      try {
        const scope: unknown = JSON.parse(address.slice(this.prefix.length));
        if (
          !Array.isArray(scope) ||
          scope.length !== 3 ||
          scope[0] !== vault ||
          (file && scope[1] !== file)
        )
          continue;
        const fileId = decodeIdentity(scope[1], "fil");
        const id = decodeIdentity(scope[2], "drf");
        const { saved, raw } = await this.decrypt(address, key);
        if (this.key !== key) throw new BrowserError("drafts_locked");
        const value = draft(saved.draft);
        if (
          value.vaultId !== vault ||
          value.fileId !== fileId ||
          typeof saved.updatedAt !== "number" ||
          !Number.isSafeInteger(saved.updatedAt)
        )
          throw new BrowserError("invalid_draft");
        found.push({
          id,
          version: raw,
          updatedAt: saved.updatedAt,
          draft: value,
        });
      } catch {
        if (this.key !== key) throw new BrowserError("drafts_locked");
        unreadable.push(address);
      }
    }
    return {
      drafts: found.sort((a, b) => b.updatedAt - a.updatedAt),
      unreadable,
    };
  }
  async remove(id: string, value: BrowserDraft): Promise<void> {
    await this.tail;
    const address = this.address(value.vaultId, value.fileId, id);
    if (!this.key || !this.owned.has(id))
      throw new BrowserError("draft_not_owned");
    await this.exclusive(address, async () => {
      if (!this.key) throw new BrowserError("drafts_locked");
      await this.storage.removeItem(address);
    });
    this.failures.delete(id);
  }
  async consume(copy: StoredBrowserDraft): Promise<void> {
    await this.tail;
    if (!this.key) throw new BrowserError("drafts_locked");
    if (!navigator.locks) throw new BrowserError("draft_lock_unavailable");
    const address = this.address(
      copy.draft.vaultId,
      copy.draft.fileId,
      copy.id,
    );
    await this.exclusive(address, async () => {
      if (!this.key) throw new BrowserError("drafts_locked");
      const current = await this.storage.getItem(address);
      if (current === null) return;
      if (current !== copy.version) throw new BrowserError("draft_changed");
      await this.storage.removeItem(address);
    });
  }
  async discardClean(copy: StoredBrowserDraft): Promise<void> {
    if (copy.draft.text !== copy.draft.savedText || copy.draft.pending)
      throw new BrowserError("invalid_draft");
    if (!navigator.locks && this.owned.has(copy.id)) {
      // Other instances cannot write this random ID. Serialize our own writer
      // with cleanup and still compare the exact ciphertext before removal.
      const cleanup = this.tail.then(async () => {
        if (!this.key) throw new BrowserError("drafts_locked");
        const address = this.address(
          copy.draft.vaultId,
          copy.draft.fileId,
          copy.id,
        );
        if ((await this.storage.getItem(address)) === copy.version)
          await this.storage.removeItem(address);
      });
      this.tail = cleanup.catch((error) => {
        this.failures.set(copy.id, error);
      });
      return cleanup;
    }
    try {
      await this.consume(copy);
    } catch (error) {
      if (!(error instanceof BrowserError && error.code === "draft_changed"))
        throw error;
    }
  }
  async flush(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
    if (this.failures.size) throw new BrowserError("draft_persistence_failed");
  }
  async flushAndLock(): Promise<void> {
    // Keep checking the queue until no accepted write can fall between flush and lock.
    let tail: Promise<void>;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
    if (this.failures.size) throw new BrowserError("draft_persistence_failed");
    this.lock();
  }
  lock() {
    this.key = null;
    this.owned.clear();
  }
}
