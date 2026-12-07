import type {
  Change,
  DirectoryChange,
  DirectoryState,
  CommittedGroup,
  Content,
  Cursor,
  Envelope,
  FileState,
  Limits,
  Message,
  OperationOutcome,
  ProtocolError,
} from "./types";

export const PROTOCOL_VERSION = 2;
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_INLINE_BYTES = 1024 * 1024;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_GROUP_CHANGES = 128;
export const MAX_PAGE_SIZE = 512;
export const MIN_OPERATION_RETENTION_SECONDS = 90 * 24 * 60 * 60;
const MAX_COUNTER = 9223372036854775807n;

export class ProtocolDecodeError extends Error {
  constructor(
    public readonly code: "invalid_message" | "unsupported_protocol",
    reason: string,
  ) {
    super(reason);
    this.name = "ProtocolDecodeError";
  }
}
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ProtocolDecodeError("invalid_message", reason);
}
function fields(
  value: unknown,
  required: string[],
  optional: string[] = [],
): Record<string, unknown> {
  check(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "Expected object",
  );
  const entries = Object.entries(value);
  check(
    entries.every(([key]) => required.includes(key) || optional.includes(key)),
    "Unknown field",
  );
  check(
    required.every((key) => Object.hasOwn(value, key)),
    "Missing field",
  );
  return Object.fromEntries<unknown>(entries);
}
function text(value: unknown): string {
  check(typeof value === "string", "Expected string");
  // Reject lone UTF-16 surrogates, matching Rust's UTF-8 JSON boundary.
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i);
      check(next >= 0xdc00 && next <= 0xdfff, "Invalid Unicode");
    } else check(c < 0xdc00 || c > 0xdfff, "Invalid Unicode");
  }
  return value;
}
function integer(value: unknown, minimum: number, maximum: number): number {
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= minimum &&
      value <= maximum,
    "Invalid integer",
  );
  return value;
}
function id<P extends string>(value: unknown, prefix: P): `${P}_${string}` {
  const v = text(value);
  check(v.startsWith(`${prefix}_`), "Invalid identity prefix");
  const suffix = v.slice(prefix.length + 1);
  check(/^[0-9a-f]{32}$/.test(suffix), "Invalid identity");
  return `${prefix}_${suffix}`;
}
function counter(value: unknown, positive = false): string {
  const v = text(value);
  check(/^(0|[1-9][0-9]{0,18})$/.test(v), "Invalid decimal counter");
  check(
    BigInt(v) <= MAX_COUNTER && (!positive || BigInt(v) > 0n),
    "Counter out of range",
  );
  return v;
}
function hash(value: unknown): string {
  const v = text(value);
  check(/^[0-9a-f]{64}$/.test(v), "Invalid SHA-256");
  return v;
}
function path(value: unknown): string {
  const v = text(value);
  const encoder = new TextEncoder();
  check(
    v.length > 0 && encoder.encode(v).length <= 1024 && !v.includes("\\"),
    "Invalid path",
  );
  for (const part of v.split("/")) {
    check(
      part.length > 0 &&
        encoder.encode(part).length <= 255 &&
        part !== "." &&
        part !== ".." &&
        !/[. ]$/.test(part) &&
        !/[\u0000-\u001f\u007f-\u009f<>:"|?*]/.test(part) &&
        ![".aether", ".obsidian", ".git"].includes(part.toLowerCase()) &&
        !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part),
      "Invalid path component",
    );
  }
  return v;
}
function list<T>(
  value: unknown,
  minimum: number,
  maximum: number,
  parse: (item: unknown) => T,
): T[] {
  check(
    Array.isArray(value) && value.length >= minimum && value.length <= maximum,
    "Invalid array size",
  );
  return value.map(parse);
}
function unique(values: string[]): void {
  check(new Set(values).size === values.length, "Duplicate identity or path");
}
function cursor(value: unknown): Cursor {
  const f = fields(value, ["epoch", "sequence"]);
  return { epoch: id(f.epoch, "epc"), sequence: counter(f.sequence) };
}
function limits(value: unknown): Limits {
  const f = fields(value, [
    "maxFileBytes",
    "maxInlineBytes",
    "maxGroupChanges",
    "maxPageSize",
  ]);
  const result = {
    maxFileBytes: integer(f.maxFileBytes, 1, MAX_FILE_BYTES),
    maxInlineBytes: integer(f.maxInlineBytes, 1, MAX_INLINE_BYTES),
    maxGroupChanges: integer(f.maxGroupChanges, 1, MAX_GROUP_CHANGES),
    maxPageSize: integer(f.maxPageSize, 1, MAX_PAGE_SIZE),
  };
  check(result.maxInlineBytes <= result.maxFileBytes, "Invalid inline limit");
  return result;
}
function content(value: unknown): Content {
  const tag = fields(
    value,
    ["kind", "sha256", "byteLength"],
    ["base64", "uploadId"],
  );
  switch (tag.kind) {
    case "inline": {
      const f = fields(value, ["kind", "base64", "sha256", "byteLength"]);
      const base64 = text(f.base64),
        byteLength = integer(f.byteLength, 0, MAX_INLINE_BYTES);
      check(
        base64.length <= Math.ceil(MAX_INLINE_BYTES / 3) * 4 &&
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            base64,
          ),
        "Invalid base64",
      );
      const bytes = atob(base64);
      check(
        bytes.length === byteLength && btoa(bytes) === base64,
        "Invalid inline byte length or encoding",
      );
      return { kind: "inline", base64, byteLength, sha256: hash(f.sha256) };
    }
    case "upload": {
      const f = fields(value, ["kind", "uploadId", "sha256", "byteLength"]);
      return {
        kind: "upload",
        uploadId: id(f.uploadId, "upl"),
        sha256: hash(f.sha256),
        byteLength: integer(f.byteLength, 0, MAX_FILE_BYTES),
      };
    }
    default:
      throw new ProtocolDecodeError("invalid_message", "Unknown content kind");
  }
}
function change(value: unknown): Change {
  const tag = fields(
    value,
    ["kind", "fileId"],
    ["path", "content", "expectedRevision"],
  );
  const fileId = id(tag.fileId, "fil");
  switch (tag.kind) {
    case "create": {
      const f = fields(value, ["kind", "fileId", "path", "content"]);
      return {
        kind: "create",
        fileId,
        path: path(f.path),
        content: content(f.content),
      };
    }
    case "update": {
      const f = fields(value, [
        "kind",
        "fileId",
        "expectedRevision",
        "content",
      ]);
      return {
        kind: "update",
        fileId,
        expectedRevision: counter(f.expectedRevision, true),
        content: content(f.content),
      };
    }
    case "delete": {
      const f = fields(value, ["kind", "fileId", "expectedRevision"]);
      return {
        kind: "delete",
        fileId,
        expectedRevision: counter(f.expectedRevision, true),
      };
    }
    case "rename": {
      const f = fields(
        value,
        ["kind", "fileId", "expectedRevision", "path"],
        ["content"],
      );
      return {
        kind: "rename",
        fileId,
        expectedRevision: counter(f.expectedRevision, true),
        path: path(f.path),
        ...(Object.hasOwn(f, "content") ? { content: content(f.content) } : {}),
      };
    }
    default:
      throw new ProtocolDecodeError("invalid_message", "Unknown change kind");
  }
}
function fileState(value: unknown): FileState {
  const tag = fields(
    value,
    ["kind", "fileId", "path", "revision"],
    ["sha256", "byteLength"],
  );
  const fileId = id(tag.fileId, "fil"),
    filePath = path(tag.path),
    revision = counter(tag.revision, true);
  if (tag.kind === "deleted") {
    fields(value, ["kind", "fileId", "path", "revision"]);
    return { kind: "deleted", fileId, path: filePath, revision };
  }
  check(tag.kind === "live", "Unknown file state");
  const f = fields(value, [
    "kind",
    "fileId",
    "path",
    "revision",
    "sha256",
    "byteLength",
  ]);
  return {
    kind: "live",
    fileId,
    path: filePath,
    revision,
    sha256: hash(f.sha256),
    byteLength: integer(f.byteLength, 0, MAX_FILE_BYTES),
  };
}
function directoryState(value: unknown): DirectoryState {
  const f = fields(value, ["path", "revision", "deleted"]);
  check(typeof f.deleted === "boolean", "Invalid directory deletion flag");
  return {
    path: path(f.path),
    revision: counter(f.revision, true),
    deleted: f.deleted,
  };
}
function directoryChange(value: unknown): DirectoryChange {
  const f = fields(value, ["path", "deleted"], ["expectedRevision"]);
  check(typeof f.deleted === "boolean", "Invalid directory deletion flag");
  check(
    !f.deleted || Object.hasOwn(f, "expectedRevision"),
    "Deletion requires directory revision",
  );
  return {
    path: path(f.path),
    deleted: f.deleted,
    ...(Object.hasOwn(f, "expectedRevision")
      ? { expectedRevision: counter(f.expectedRevision, true) }
      : {}),
  };
}
function group(value: unknown): CommittedGroup {
  const f = fields(
    value,
    ["groupId", "deviceId", "operationId", "cursor", "files"],
    ["directories"],
  );
  const directories = Object.hasOwn(f, "directories")
    ? list(f.directories, 0, MAX_GROUP_CHANGES, directoryState)
    : [];
  unique(directories.map((d) => d.path));
  const result = {
    groupId: id(f.groupId, "grp"),
    deviceId: id(f.deviceId, "dev"),
    operationId: id(f.operationId, "op"),
    cursor: cursor(f.cursor),
    files: list(f.files, 0, MAX_GROUP_CHANGES, fileState),
    ...(directories.length ? { directories } : {}),
  };
  check(
    result.files.length + directories.length > 0 &&
      result.files.length + directories.length <= MAX_GROUP_CHANGES,
    "Invalid group size",
  );
  check(
    BigInt(result.cursor.sequence) > 0n,
    "Committed sequence must be positive",
  );
  unique(result.files.map((file) => file.fileId));
  unique(
    result.files.flatMap((file) => (file.kind === "live" ? [file.path] : [])),
  );
  return result;
}
function protocolError(value: unknown): ProtocolError {
  const tag = fields(
    value,
    ["code"],
    [
      "fileId",
      "currentRevision",
      "supportedVersions",
      "minimumCursor",
      "currentEpoch",
      "uploadId",
      "limit",
      "retryAfterMs",
    ],
  );
  switch (tag.code) {
    case "invalid_request":
    case "unauthenticated":
    case "forbidden":
    case "not_found":
    case "operation_id_reused":
    case "operation_result_expired":
    case "quota_exceeded":
      fields(value, ["code"]);
      return { code: tag.code };
    case "conflict": {
      const f = fields(value, ["code", "fileId"], ["currentRevision"]);
      return {
        code: "conflict",
        fileId: id(f.fileId, "fil"),
        ...(Object.hasOwn(f, "currentRevision")
          ? { currentRevision: counter(f.currentRevision, true) }
          : {}),
      };
    }
    case "unsupported_protocol": {
      const f = fields(value, ["code", "supportedVersions"]);
      const supportedVersions = list(f.supportedVersions, 1, 8, (v) =>
        integer(v, 1, 4294967295),
      );
      unique(supportedVersions.map(String));
      return { code: "unsupported_protocol", supportedVersions };
    }
    case "cursor_expired": {
      const f = fields(value, ["code", "minimumCursor"]);
      return { code: "cursor_expired", minimumCursor: cursor(f.minimumCursor) };
    }
    case "epoch_mismatch": {
      const f = fields(value, ["code", "currentEpoch"]);
      return {
        code: "epoch_mismatch",
        currentEpoch: id(f.currentEpoch, "epc"),
      };
    }
    case "upload_not_ready": {
      const f = fields(value, ["code", "uploadId"]);
      return { code: "upload_not_ready", uploadId: id(f.uploadId, "upl") };
    }
    case "limit_exceeded": {
      const f = fields(value, ["code", "limit"]);
      switch (f.limit) {
        case "file_bytes":
        case "inline_bytes":
        case "group_changes":
        case "page_size":
        case "request_bytes":
          return { code: "limit_exceeded", limit: f.limit };
        default:
          throw new ProtocolDecodeError(
            "invalid_message",
            "Unknown limit kind",
          );
      }
    }
    case "rate_limited": {
      const f = fields(value, ["code", "retryAfterMs"]);
      return {
        code: "rate_limited",
        retryAfterMs: integer(f.retryAfterMs, 1, 86400000),
      };
    }
    case "temporarily_unavailable": {
      const f = fields(value, ["code"], ["retryAfterMs"]);
      return {
        code: "temporarily_unavailable",
        ...(Object.hasOwn(f, "retryAfterMs")
          ? { retryAfterMs: integer(f.retryAfterMs, 1, 86400000) }
          : {}),
      };
    }
    default:
      throw new ProtocolDecodeError("invalid_message", "Unknown error code");
  }
}
function outcome(value: unknown): OperationOutcome {
  const tag = fields(value, ["status"], ["group", "error"]);
  if (tag.status === "committed") {
    const f = fields(value, ["status", "group"]);
    return { status: "committed", group: group(f.group) };
  }
  check(tag.status === "rejected", "Unknown operation outcome");
  const f = fields(value, ["status", "error"]);
  return { status: "rejected", error: protocolError(f.error) };
}
function message(value: unknown): Message {
  check(
    typeof value === "object" && value !== null && "type" in value,
    "Missing message type",
  );
  switch (value.type) {
    case "hello": {
      const f = fields(value, [
        "type",
        "ownerId",
        "deviceId",
        "vaultId",
        "cursor",
        "limits",
        "operationResultRetentionSeconds",
      ]);
      return {
        type: "hello",
        ownerId: id(f.ownerId, "own"),
        deviceId: id(f.deviceId, "dev"),
        vaultId: id(f.vaultId, "vlt"),
        cursor: cursor(f.cursor),
        limits: limits(f.limits),
        operationResultRetentionSeconds: integer(
          f.operationResultRetentionSeconds,
          MIN_OPERATION_RETENTION_SECONDS,
          4294967295,
        ),
      };
    }
    case "operation": {
      const f = fields(
        value,
        [
          "type",
          "vaultId",
          "deviceId",
          "operationId",
          "groupId",
          "epoch",
          "changes",
        ],
        ["directories"],
      );
      const directories = Object.hasOwn(f, "directories")
        ? list(f.directories, 0, MAX_GROUP_CHANGES, directoryChange)
        : [];
      unique(directories.map((d) => d.path));
      const changes = list(f.changes, 0, MAX_GROUP_CHANGES, change);
      check(
        changes.length + directories.length > 0 &&
          changes.length + directories.length <= MAX_GROUP_CHANGES,
        "Invalid change count",
      );
      unique(changes.map((c) => c.fileId));
      unique(
        changes.flatMap((c) =>
          c.kind === "create" || c.kind === "rename" ? [c.path] : [],
        ),
      );
      return {
        type: "operation",
        vaultId: id(f.vaultId, "vlt"),
        deviceId: id(f.deviceId, "dev"),
        operationId: id(f.operationId, "op"),
        groupId: id(f.groupId, "grp"),
        epoch: id(f.epoch, "epc"),
        changes,
        ...(directories.length ? { directories } : {}),
      };
    }
    case "operation_result": {
      const f = fields(value, [
        "type",
        "vaultId",
        "deviceId",
        "operationId",
        "outcome",
      ]);
      const result = {
        type: "operation_result",
        vaultId: id(f.vaultId, "vlt"),
        deviceId: id(f.deviceId, "dev"),
        operationId: id(f.operationId, "op"),
        outcome: outcome(f.outcome),
      } satisfies Message;
      if (result.outcome.status === "committed")
        check(
          result.outcome.group.deviceId === result.deviceId &&
            result.outcome.group.operationId === result.operationId,
          "Mismatched operation result",
        );
      return result;
    }
    case "journal_request": {
      const f = fields(
        value,
        ["type", "vaultId", "after", "limit"],
        ["through"],
      );
      const after = cursor(f.after);
      const through = Object.hasOwn(f, "through")
        ? cursor(f.through)
        : undefined;
      if (through)
        check(
          after.epoch === through.epoch &&
            BigInt(after.sequence) <= BigInt(through.sequence),
          "Invalid journal fence",
        );
      return {
        type: "journal_request",
        vaultId: id(f.vaultId, "vlt"),
        after,
        limit: integer(f.limit, 1, MAX_PAGE_SIZE),
        ...(through ? { through } : {}),
      };
    }
    case "journal_page": {
      const f = fields(value, [
        "type",
        "vaultId",
        "after",
        "through",
        "next",
        "hasMore",
        "groups",
      ]);
      const after = cursor(f.after),
        through = cursor(f.through),
        next = cursor(f.next);
      const groups = list(f.groups, 0, MAX_PAGE_SIZE, group);
      check(
        after.epoch === through.epoch &&
          after.epoch === next.epoch &&
          BigInt(after.sequence) <= BigInt(through.sequence),
        "Invalid page cursors",
      );
      let sequence = BigInt(after.sequence);
      unique(groups.map((g) => g.groupId));
      for (const g of groups) {
        check(
          g.cursor.epoch === after.epoch &&
            BigInt(g.cursor.sequence) === sequence + 1n,
          "Invalid journal order",
        );
        sequence++;
      }
      check(
        typeof f.hasMore === "boolean" &&
          BigInt(next.sequence) === sequence &&
          sequence <= BigInt(through.sequence) &&
          f.hasMore === sequence < BigInt(through.sequence) &&
          (!f.hasMore || groups.length > 0),
        "Invalid page continuation",
      );
      return {
        type: "journal_page",
        vaultId: id(f.vaultId, "vlt"),
        after,
        through,
        next,
        hasMore: f.hasMore,
        groups,
      };
    }
    case "error": {
      const f = fields(value, ["type", "error"]);
      return { type: "error", error: protocolError(f.error) };
    }
    default:
      throw new ProtocolDecodeError("invalid_message", "Unknown message type");
  }
}

export function decodeProtocol(input: string): Envelope {
  check(
    new TextEncoder().encode(input).length <= MAX_JSON_BYTES,
    "Message too large",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new ProtocolDecodeError("invalid_message", "Invalid JSON");
  }
  check(
    typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "protocolVersion" in parsed,
    "Missing protocol version",
  );
  const version = integer(parsed.protocolVersion, 1, 4294967295);
  if (version !== PROTOCOL_VERSION)
    throw new ProtocolDecodeError(
      "unsupported_protocol",
      "Unsupported protocol version",
    );
  const f = fields(parsed, ["protocolVersion", "message"]);
  return { protocolVersion: PROTOCOL_VERSION, message: message(f.message) };
}

export function encodeProtocol(value: Envelope): string {
  // Revalidate at the transport boundary even when the caller is typed.
  const json = JSON.stringify(value);
  decodeProtocol(json);
  return json;
}

// Non-envelope navigation routes share the same identity/state validation.
export {
  id as decodeIdentity,
  cursor as decodeCursor,
  fileState as decodeFileState,
  path as decodeRelativePath,
  counter as decodeCounter,
};
