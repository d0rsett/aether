import {
  decodeFileState,
  decodeIdentity,
  decodeProtocol,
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

export type LiveFile = Extract<FileState, { kind: "live" }>;
type WriteOperation = Extract<Message, { type: "operation" }>;
type BrowserChange = Extract<Change, { kind: "create" | "update" }>;
export interface PreparedWrite {
  readonly body: string;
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
  ): Promise<Uint8Array> {
    return this.cookieLock("shared", async () => {
      if (!this.checkCookie()) throw new BrowserError("session_changed");
      const bytes = await this.exchange(path, body, limit);
      if (!this.checkCookie()) throw new BrowserError("session_changed");
      return bytes;
    });
  }

  private async exchange(
    path: string,
    body?: unknown,
    limit = MAX_JSON_BYTES,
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
      const mutating = body !== undefined;
      if (mutating) {
        headers["Content-Type"] = "application/json";
        if (path !== "/api/auth/login") {
          if (!this.csrf) throw new BrowserError("missing_csrf");
          headers["X-CSRF-Token"] = this.csrf;
        }
      }
      const response = await this.transport(new URL(path, server), {
        method: mutating ? "POST" : "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        body: mutating ? JSON.stringify(body) : undefined,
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
      JSON.parse(encodeProtocol({ protocolVersion: 1, message: request })),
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
      !/\.(md|markdown)$/i.test(state.path) ||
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
  async render(vault: VaultId, file: FileId, content: string) {
    decodeIdentity(file, "fil");
    return renderDocument(
      parseJson(
        await this.request(`${this.endpoint(vault)}/render`, {
          fileId: file,
          content,
        }),
      ),
    );
  }
  async resolve(vault: VaultId, file: FileId, target: string) {
    decodeIdentity(file, "fil");
    return resolution(
      parseJson(
        await this.request(`${this.endpoint(vault)}/resolve`, {
          fileId: file,
          target,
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
  prepare(vault: ServerVault, change: BrowserChange): PreparedWrite {
    if (!this.current) throw new BrowserError("unauthenticated");
    const operation: WriteOperation = {
      type: "operation",
      vaultId: vault.id,
      deviceId: this.current.deviceId,
      operationId: randomId("op"),
      groupId: randomId("grp"),
      epoch: vault.epoch,
      changes: [change],
    };
    if (change.kind !== "create" && change.kind !== "update")
      throw new BrowserError("invalid_request");
    if (change.content.kind !== "inline")
      throw new BrowserError("invalid_request");
    let body: string;
    try {
      body = encodeProtocol({ protocolVersion: 1, message: operation });
    } catch {
      throw new BrowserError("invalid_request");
    }
    return Object.freeze({ body });
  }
  async write(prepared: PreparedWrite): Promise<LiveFile> {
    const operation = decodeProtocol(prepared.body).message;
    if (
      operation.type !== "operation" ||
      operation.changes.length !== 1 ||
      !["create", "update"].includes(operation.changes[0].kind)
    )
      throw new BrowserError("invalid_request");
    const change = operation.changes[0];
    if (
      (change.kind !== "create" && change.kind !== "update") ||
      change.content.kind !== "inline"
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
    const file = group.files[0];
    if (
      group.operationId !== operation.operationId ||
      group.groupId !== operation.groupId ||
      group.deviceId !== operation.deviceId ||
      group.cursor.epoch !== operation.epoch ||
      group.files.length !== 1 ||
      file.kind !== "live" ||
      file.fileId !== operation.changes[0].fileId
    )
      throw new BrowserError("invalid_response");
    if (
      (change.kind !== "create" && change.kind !== "update") ||
      file.sha256 !== change.content.sha256 ||
      file.byteLength !== change.content.byteLength ||
      (change.kind === "create" && file.path !== change.path)
    )
      throw new BrowserError("invalid_response");
    return file;
  }
}
export function randomId<P extends string>(prefix: P): `${P}_${string}` {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const buffer = new Uint8Array(bytes).buffer;
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function inlineContent(text: string) {
  const bytes = new TextEncoder().encode(text);
  if (
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !==
    text
  )
    throw new BrowserError("unsupported_note");
  if (bytes.length > MAX_INLINE_BYTES) throw new BrowserError("note_too_large");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    kind: "inline" as const,
    base64: btoa(binary),
    sha256: await sha256(bytes),
    byteLength: bytes.length,
  };
}
