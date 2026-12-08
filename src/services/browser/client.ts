import {
  decodeFileState,
  decodeIdentity,
  decodeProtocol,
  decodeRelativePath,
  encodeProtocol,
  MAX_INLINE_BYTES,
  MAX_JSON_BYTES,
} from "../../protocol/codec";
import type {
  Change,
  Cursor,
  FileId,
  FileState,
  Message,
  VaultId,
  UploadId,
  Sha256,
} from "../../protocol/types";
import {
  BrowserError,
  filePage,
  identity,
  record,
  vaultList,
  renderDocument,
  resolution,
  anchorLocation,
  type BrowserIdentity,
  type ServerVault,
} from "./contracts";
import { attachmentData, passiveType } from "./media";
import { AttachmentImports } from "./imports";
import { randomId, sha256 } from "./payloads";
import { graphSnapshot, relations, searchPage } from "./knowledge";
import type { SearchQuery } from "../contracts";
import type { PortableVaultSettings } from "../contracts";
import {
  portableSettings,
  portableSettingsPath,
  settingsSnapshot,
} from "./settings";
import { inlineContent } from "./payloads";
export { randomId, sha256, inlineContent, prepareUpload } from "./payloads";
import type {
  AttachmentLink,
  AttachmentUpload,
  ImportPreferences,
} from "../contracts";

export type LiveFile = Extract<FileState, { kind: "live" }>;
type WriteOperation = Extract<Message, { type: "operation" }>;
type BrowserChange = Extract<Change, { kind: "create" | "update" }>;
export interface PreparedWrite {
  readonly body: string;
}
export interface PreparedUpload {
  readonly uploadId: UploadId;
  readonly sha256: Sha256;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}
export interface ServerNote {
  state: LiveFile;
  text: string;
}

async function boundedBytes(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new BrowserError("invalid_response");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new BrowserError("response_too_large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new BrowserError("invalid_response");
  }
}
function csrfCookie(): string {
  const cookies = document.cookie
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("__Host-aether_csrf="));
  if (cookies.length !== 1) throw new BrowserError("missing_csrf");
  const value = cookies[0].slice("__Host-aether_csrf=".length);
  if (!/^[0-9a-f]{64}$/.test(value)) throw new BrowserError("missing_csrf");
  return value;
}

/** One server origin per instance. Credentials remain cookies/in memory; no browser storage. */
export class BrowserClient {
  private readonly settingsWrites = new Map<string, PreparedWrite>();
  private readonly imports = new AttachmentImports(this);
  private generation = 0;
  private csrf: string | null = null;
  private current: BrowserIdentity | null = null;
  private authentication: Promise<void> = Promise.resolve();
  onExpired: (() => void) | null = null;
  onAuthChanged: (() => void) | null = null;
  constructor(
    public readonly origin: string,
    private readonly transport: typeof fetch = (...args) => fetch(...args),
    private readonly readCookie: () => string = csrfCookie,
  ) {}
  get session() {
    return this.current;
  }
  private clear() {
    this.generation++;
    this.csrf = null;
    this.current = null;
    this.imports.clear();
    this.settingsWrites.clear();
  }
  private requireGeneration(generation: number) {
    if (generation !== this.generation) throw new BrowserError("stale_session");
  }
  private authenticate<T>(action: () => Promise<T>): Promise<T> {
    // Browser Set-Cookie is processed before JS can ignore a stale result.
    // Serialize all cookie transitions, including logout requested during login.
    const run = () => this.cookieLock("exclusive", action);
    const pending = this.authentication.then(run, run);
    this.authentication = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  private async cookieLock<T>(
    mode: LockMode,
    action: () => Promise<T>,
  ): Promise<T> {
    return navigator.locks
      ? await navigator.locks.request(
          `aether.browser.auth:${this.origin}`,
          { mode },
          action,
        )
      : action();
  }
  checkCookie(): boolean {
    if (!this.current) return false;
    let token: string | null = null;
    try {
      token = this.readCookie();
    } catch {
      /* Missing cookie is a changed session. */
    }
    if (token === this.csrf) return true;
    this.clear();
    this.onExpired?.();
    return false;
  }
  private request(
    path: string,
    body?: unknown,
    limit = MAX_JSON_BYTES,
    upload?: PreparedUpload,
  ): Promise<Uint8Array> {
    return this.cookieLock("shared", async () => {
      if (!this.checkCookie()) throw new BrowserError("session_changed");
      const bytes = await this.exchange(path, body, limit, upload);
      if (!this.checkCookie()) throw new BrowserError("session_changed");
      return bytes;
    });
  }

  private async exchange(
    path: string,
    body?: unknown,
    limit = MAX_JSON_BYTES,
    upload?: PreparedUpload,
  ): Promise<Uint8Array> {
    const server = new URL(this.origin);
    if (
      server.protocol !== "https:" ||
      server.origin !== this.origin ||
      server.username ||
      server.password
    )
      throw new BrowserError("https_required");
    if (!path.startsWith("/api/") || path.includes("?") || path.includes("#"))
      throw new BrowserError("invalid_request");
    const generation = this.generation;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      const mutating = body !== undefined || upload !== undefined;
      if (mutating) {
        headers["Content-Type"] = upload
          ? "application/octet-stream"
          : "application/json";
        if (upload) headers["X-Content-Sha256"] = upload.sha256;
        if (path !== "/api/auth/login") {
          if (!this.csrf) throw new BrowserError("missing_csrf");
          headers["X-CSRF-Token"] = this.csrf;
        }
      }
      const response = await this.transport(new URL(path, server), {
        method: upload ? "PUT" : mutating ? "POST" : "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        body: upload
          ? new Uint8Array(upload.bytes).buffer
          : mutating
            ? JSON.stringify(body)
            : undefined,
        signal: controller.signal,
      });
      const bytes =
        response.status === 204
          ? new Uint8Array()
          : await boundedBytes(response, response.ok ? limit : MAX_JSON_BYTES);
      if (generation !== this.generation)
        throw new BrowserError("stale_session");
      if (!response.ok) {
        const detail = record(parseJson(bytes));
        const error = record(detail.error);
        const code =
          typeof error.code === "string" ? error.code : "request_failed";
        if (
          (response.status === 401 || response.status === 403) &&
          path !== "/api/auth/login"
        ) {
          this.clear();
          this.onExpired?.();
        }
        throw new BrowserError(code, response.status);
      }
      return bytes;
    } finally {
      clearTimeout(timeout);
    }
  }
  login(username: string, password: string): Promise<BrowserIdentity> {
    return this.authenticate(async () => {
      this.clear();
      const generation = this.generation;
      const row = record(
        parseJson(
          await this.exchange("/api/auth/login", { username, password }),
        ),
      );
      this.requireGeneration(generation);
      const session = identity(row.identity);
      if (
        typeof row.csrfToken !== "string" ||
        !/^[0-9a-f]{64}$/.test(row.csrfToken)
      )
        throw new BrowserError("invalid_response");
      this.csrf = row.csrfToken;
      if (this.readCookie() !== this.csrf)
        throw new BrowserError("missing_csrf");
      this.current = session;
      this.onAuthChanged?.();
      return session;
    });
  }
  restore(): Promise<BrowserIdentity> {
    return this.authenticate(() => this.restoreSession());
  }
  private async restoreSession(): Promise<BrowserIdentity> {
    this.clear();
    const generation = this.generation;
    const session = identity(
      parseJson(await this.exchange("/api/auth/session")),
    );
    this.requireGeneration(generation);
    this.csrf = this.readCookie();
    this.current = session;
    return session;
  }
  logout(): Promise<void> {
    return this.authenticate(async () => {
      const owner = this.current?.ownerId;
      let cookie: string | null = null;
      try {
        cookie = this.readCookie();
      } catch {
        /* Restore determines whether the session still exists. */
      }
      if (this.current && cookie !== this.csrf) {
        await this.restoreSession();
        if (this.current?.ownerId !== owner) {
          this.clear();
          this.onExpired?.();
          throw new BrowserError("session_changed");
        }
      }
      if (!this.current) {
        try {
          await this.restoreSession();
        } catch (error) {
          if (error instanceof BrowserError && error.status === 401) return;
          throw error;
        }
      }
      await this.exchange("/api/auth/logout", {});
      this.clear();
      this.onAuthChanged?.();
    });
  }
  async vaults(): Promise<ServerVault[]> {
    return vaultList(parseJson(await this.request("/api/vaults")));
  }
  async files(vault: ServerVault): Promise<LiveFile[]> {
    return (await this.catalog(vault)).files;
  }
  async catalog(
    vault: ServerVault,
  ): Promise<{ files: LiveFile[]; cursor: Cursor }> {
    const generation = this.generation;
    decodeIdentity(vault.id, "vlt");
    const files: LiveFile[] = [];
    let after: FileId | null = null;
    let through: ReturnType<typeof filePage>["cursor"] | undefined;
    for (let pages = 0; pages < 128; pages++) {
      const page = filePage(
        parseJson(
          await this.request(
            `/api/vaults/${vault.id}/tree`,
            after ? { after, through } : {},
          ),
        ),
      );
      this.requireGeneration(generation);
      if (
        page.cursor.epoch !== vault.epoch ||
        (through &&
          (page.cursor.epoch !== through.epoch ||
            page.cursor.sequence !== through.sequence))
      )
        throw new BrowserError("catalog_changed");
      const previous = after;
      if (previous && page.files.some((file) => file.fileId <= previous))
        throw new BrowserError("invalid_response");
      for (const file of page.files) if (file.kind === "live") files.push(file);
      if (!page.hasMore) return { files, cursor: page.cursor };
      after = page.nextAfter;
      through = page.cursor;
    }
    throw new BrowserError("catalog_too_large");
  }
  async journal(vault: ServerVault, after: Cursor, through?: Cursor) {
    const request: Message = {
      type: "journal_request",
      vaultId: vault.id,
      after,
      limit: 100,
      ...(through ? { through } : {}),
    };
    const bytes = await this.request(
      "/api/journal",
      JSON.parse(encodeProtocol({ protocolVersion: 2, message: request })),
    );
    const page = decodeProtocol(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ).message;
    if (page.type === "error") throw new BrowserError(page.error.code);
    if (
      page.type !== "journal_page" ||
      page.vaultId !== vault.id ||
      page.after.epoch !== after.epoch ||
      page.after.sequence !== after.sequence ||
      (through &&
        (page.through.epoch !== through.epoch ||
          page.through.sequence !== through.sequence))
    )
      throw new BrowserError("invalid_response");
    return page;
  }
  async read(vault: VaultId, file: FileId): Promise<ServerNote> {
    const generation = this.generation;
    decodeIdentity(vault, "vlt");
    decodeIdentity(file, "fil");
    const snapshot = record(
      parseJson(await this.request(`/api/vaults/${vault}/files/${file}/note`)),
    );
    const state = decodeFileState(snapshot.state);
    if (state.kind !== "live" || state.fileId !== file)
      throw new BrowserError("invalid_response");
    if (
      !/\.(md|markdown|canvas)$/i.test(state.path) ||
      state.byteLength > MAX_INLINE_BYTES
    )
      throw new BrowserError("unsupported_note");
    // Both values are read under one server gate, including legacy revisions without history objects.
    if (typeof snapshot.base64 !== "string")
      throw new BrowserError("invalid_response");
    let bytes: Uint8Array;
    try {
      const binary = atob(snapshot.base64);
      if (btoa(binary) !== snapshot.base64)
        throw new BrowserError("invalid_response");
      bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    } catch {
      throw new BrowserError("invalid_response");
    }
    if (
      bytes.length !== state.byteLength ||
      (await sha256(bytes)) !== state.sha256
    )
      throw new BrowserError("invalid_response");
    this.requireGeneration(generation);
    try {
      return {
        state,
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          bytes,
        ),
      };
    } catch {
      throw new BrowserError("unsupported_note");
    }
  }
  private endpoint(vault: VaultId): string {
    decodeIdentity(vault, "vlt");
    return `/api/vaults/${vault}`;
  }
  async portableSettings(vault: VaultId) {
    return settingsSnapshot(
      parseJson(await this.request(`${this.endpoint(vault)}/settings`)),
    );
  }
  async savePortableSettings(
    vault: VaultId,
    settings: PortableVaultSettings,
    expected: string | null,
  ) {
    const generation = this.generation;
    const value = portableSettings(settings);
    const key = JSON.stringify([vault, expected, value]);
    let prepared = this.settingsWrites.get(key);
    if (!prepared) {
      if (this.settingsWrites.size >= 8)
        throw new BrowserError("limit_exceeded");
      const current = await this.portableSettings(vault);
      if (current.revision !== expected) throw new BrowserError("conflict");
      const content = await inlineContent(JSON.stringify(value, null, 2));
      this.requireGeneration(generation);
      const file = current.file;
      if (file && file.kind !== "live")
        throw new BrowserError("invalid_response");
      const selected = (await this.vaults()).find((row) => row.id === vault);
      if (!selected) throw new BrowserError("not_found");
      this.requireGeneration(generation);
      prepared = this.prepare(
        selected,
        file
          ? {
              kind: "update",
              fileId: file.fileId,
              expectedRevision: file.revision,
              content,
            }
          : {
              kind: "create",
              fileId: randomId("fil"),
              path: portableSettingsPath,
              content,
            },
      );
      this.requireGeneration(generation);
      this.settingsWrites.set(key, prepared);
    }
    let saved: LiveFile;
    try {
      saved = await this.write(prepared);
    } catch (error) {
      if (
        error instanceof BrowserError &&
        [
          "conflict",
          "invalid_request",
          "epoch_mismatch",
          "operation_result_expired",
          "operation_id_reused",
        ].includes(error.code)
      )
        this.settingsWrites.delete(key);
      throw error;
    }
    this.requireGeneration(generation);
    this.settingsWrites.delete(key);
    return saved.sha256;
  }
  async search(vault: VaultId, query: SearchQuery) {
    return searchPage(
      parseJson(
        await this.request(`${this.endpoint(vault)}/knowledge`, {
          kind: "search",
          query,
        }),
      ),
    );
  }
  async graph(vault: VaultId) {
    return graphSnapshot(
      parseJson(
        await this.request(`${this.endpoint(vault)}/knowledge`, {
          kind: "graph",
        }),
      ),
    );
  }
  async relations(vault: VaultId, file: FileId) {
    decodeIdentity(file, "fil");
    return relations(
      parseJson(
        await this.request(`${this.endpoint(vault)}/knowledge`, {
          kind: "inspect",
          file_id: file,
        }),
      ),
    );
  }
  async render(vault: VaultId, file: FileId, content: string, anchor?: string) {
    decodeIdentity(file, "fil");
    return renderDocument(
      parseJson(
        await this.request(`${this.endpoint(vault)}/render`, {
          fileId: file,
          content,
          ...(anchor === undefined ? {} : { anchor }),
        }),
      ),
    );
  }
  async resolve(vault: VaultId, file: FileId, target: string, wiki = true) {
    decodeIdentity(file, "fil");
    return resolution(
      parseJson(
        await this.request(`${this.endpoint(vault)}/resolve`, {
          fileId: file,
          target,
          wiki,
        }),
      ),
    );
  }
  async anchor(vault: VaultId, file: FileId, content: string, anchor: string) {
    decodeIdentity(file, "fil");
    return anchorLocation(
      parseJson(
        await this.request(`${this.endpoint(vault)}/anchor`, {
          fileId: file,
          content,
          anchor,
        }),
      ),
    );
  }
  async planAttachment(
    vault: VaultId,
    source: FileId,
    name: string,
    content: Extract<Change, { kind: "create" }>["content"],
    rootImages: boolean,
    preferences: ImportPreferences,
  ): Promise<AttachmentLink> {
    decodeIdentity(source, "fil");
    const planned = record(
      parseJson(
        await this.request(`${this.endpoint(vault)}/attachment-plan`, {
          fileId: source,
          name,
          content,
          rootImages,
          preferences,
        }),
      ),
    );
    const path = decodeRelativePath(planned.path);
    if (typeof planned.link !== "string" || planned.link.length > 16384)
      throw new BrowserError("invalid_response");
    return { path, link: planned.link };
  }
  async upload(vault: VaultId, prepared: PreparedUpload): Promise<void> {
    const generation = this.generation;
    const { uploadId, sha256: expectedHash, byteLength } = prepared;
    decodeIdentity(vault, "vlt");
    decodeIdentity(uploadId, "upl");
    const bytes = new Uint8Array(prepared.bytes);
    if (
      bytes.length > 25 * 1024 * 1024 ||
      bytes.length !== byteLength ||
      (await sha256(bytes)) !== expectedHash
    )
      throw new BrowserError("invalid_request");
    this.requireGeneration(generation);
    await this.request(
      `/api/uploads/${vault}/${uploadId}`,
      undefined,
      MAX_JSON_BYTES,
      { uploadId, sha256: expectedHash, byteLength, bytes },
    );
  }
  async importAttachments(
    vault: ServerVault,
    source: FileId,
    uploads: readonly AttachmentUpload[],
    rootImages: boolean,
    preferences: ImportPreferences = {},
  ): Promise<AttachmentLink[]> {
    return this.imports.importAttachments(
      vault,
      source,
      uploads,
      rootImages,
      preferences,
    );
  }
  cancelAttachmentImports() {
    this.imports.clear();
  }
  async media(vault: VaultId, source: FileId, target: string, wiki: boolean) {
    const generation = this.generation;
    decodeIdentity(source, "fil");
    if (target.length > 4096) throw new BrowserError("invalid_request");
    const state = decodeFileState(
      parseJson(
        await this.request(`${this.endpoint(vault)}/attachment`, {
          fileId: source,
          target,
          wiki,
        }),
      ),
    );
    if (state.kind !== "live") throw new BrowserError("invalid_response");
    const mime = passiveType(state.path);
    const limit = (mime.startsWith("image/") ? 8 : 64) * 1024 * 1024;
    if (state.byteLength > limit)
      throw new BrowserError("attachment_too_large");
    const bytes = await this.request(
      `${this.endpoint(vault)}/files/${state.fileId}/media`,
      undefined,
      limit,
    );
    if (
      bytes.length !== state.byteLength ||
      (await sha256(bytes)) !== state.sha256
    )
      throw new BrowserError("invalid_response");
    this.requireGeneration(generation);
    return { mime, data: attachmentData(bytes) };
  }
  async image(vault: VaultId, source: FileId, target: string, wiki: boolean) {
    const result = await this.media(vault, source, target, wiki);
    if (!result.mime.startsWith("image/"))
      throw new BrowserError("unsupported_attachment");
    return `data:${result.mime};base64,${result.data}`;
  }
  prepareFiles(
    vault: ServerVault,
    changes: readonly BrowserChange[],
  ): PreparedWrite {
    if (!this.current) throw new BrowserError("unauthenticated");
    if (
      !changes.length ||
      changes.some((change) => !["create", "update"].includes(change.kind))
    )
      throw new BrowserError("invalid_request");
    const operation: WriteOperation = {
      type: "operation",
      vaultId: vault.id,
      deviceId: this.current.deviceId,
      operationId: randomId("op"),
      groupId: randomId("grp"),
      epoch: vault.epoch,
      changes: [...changes],
    };
    try {
      return Object.freeze({
        body: encodeProtocol({ protocolVersion: 2, message: operation }),
      });
    } catch {
      throw new BrowserError("invalid_request");
    }
  }
  prepare(vault: ServerVault, change: BrowserChange): PreparedWrite {
    if (!this.current) throw new BrowserError("unauthenticated");
    if (
      !["create", "update"].includes(change.kind) ||
      change.content.kind !== "inline"
    )
      throw new BrowserError("invalid_request");
    return this.prepareFiles(vault, [change]);
  }
  async write(prepared: PreparedWrite): Promise<LiveFile> {
    const operation = decodeProtocol(prepared.body).message;
    if (operation.type !== "operation" || operation.changes.length !== 1)
      throw new BrowserError("invalid_request");
    const files = await this.writeFiles(prepared);
    if (files.length !== 1) throw new BrowserError("invalid_response");
    return files[0];
  }
  async writeFiles(prepared: PreparedWrite): Promise<LiveFile[]> {
    const operation = decodeProtocol(prepared.body).message;
    if (
      operation.type !== "operation" ||
      !operation.changes.length ||
      operation.changes.some(
        (change) => !["create", "update"].includes(change.kind),
      )
    )
      throw new BrowserError("invalid_request");
    if (!this.current || operation.deviceId !== this.current.deviceId)
      throw new BrowserError("operation_session_changed");
    const bytes = await this.request(
      "/api/operations",
      parseJson(new TextEncoder().encode(prepared.body)),
    );
    const message = decodeProtocol(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ).message;
    if (
      message.type !== "operation_result" ||
      message.vaultId !== operation.vaultId ||
      message.deviceId !== operation.deviceId ||
      message.operationId !== operation.operationId
    )
      throw new BrowserError("invalid_response");
    if (message.outcome.status === "rejected")
      throw new BrowserError(message.outcome.error.code);
    const group = message.outcome.group;
    if (
      group.operationId !== operation.operationId ||
      group.groupId !== operation.groupId ||
      group.deviceId !== operation.deviceId ||
      group.cursor.epoch !== operation.epoch ||
      group.files.length !== operation.changes.length
    )
      throw new BrowserError("invalid_response");
    return operation.changes.map((change) => {
      const file = group.files.find((file) => file.fileId === change.fileId);
      if (
        !file ||
        file.kind !== "live" ||
        (change.kind !== "create" && change.kind !== "update") ||
        file.sha256 !== change.content.sha256 ||
        file.byteLength !== change.content.byteLength ||
        (change.kind === "create" &&
          (file.path !== change.path || file.revision !== "1")) ||
        (change.kind === "update" &&
          BigInt(file.revision) !== BigInt(change.expectedRevision) + 1n)
      )
        throw new BrowserError("invalid_response");
      return file;
    });
  }
}
