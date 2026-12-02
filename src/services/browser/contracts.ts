import {
  decodeCursor,
  decodeFileState,
  decodeIdentity,
  decodeRelativePath,
} from "../../protocol/codec";
import type {
  AnchorLocation,
  RenderDocument,
  RenderNode,
  Resolution,
} from "../contracts";
import type {
  Cursor,
  DeviceId,
  Epoch,
  FileState,
  OwnerId,
  VaultId,
} from "../../protocol/types";

export interface BrowserIdentity {
  ownerId: OwnerId;
  deviceId: DeviceId;
  expiresAt: number;
}
export interface ServerVault {
  id: VaultId;
  name: string;
  epoch: Epoch;
}
export interface FilePage {
  files: FileState[];
  cursor: Cursor;
  nextAfter: FileState["fileId"] | null;
  hasMore: boolean;
}
export class BrowserError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 0,
  ) {
    super(code);
    this.name = "BrowserError";
  }
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BrowserError("invalid_response");
  return Object.fromEntries(Object.entries(value));
}
export function identity(value: unknown): BrowserIdentity {
  const row = record(value);
  if (
    typeof row.expiresAt !== "number" ||
    !Number.isSafeInteger(row.expiresAt) ||
    row.expiresAt <= 0
  )
    throw new BrowserError("invalid_response");
  return {
    ownerId: decodeIdentity(row.ownerId, "own"),
    deviceId: decodeIdentity(row.deviceId, "dev"),
    expiresAt: row.expiresAt,
  };
}
export function vaultList(value: unknown): ServerVault[] {
  const rows = record(value).vaults;
  if (!Array.isArray(rows) || rows.length > 256)
    throw new BrowserError("invalid_response");
  const seen = new Set<string>();
  return rows.map((value) => {
    const row = record(value);
    const id = decodeIdentity(row.id, "vlt");
    if (typeof row.name !== "string" || row.name.length > 1024 || seen.has(id))
      throw new BrowserError("invalid_response");
    seen.add(id);
    return { id, name: row.name, epoch: decodeIdentity(row.epoch, "epc") };
  });
}
export function filePage(value: unknown): FilePage {
  const row = record(value);
  if (
    !Array.isArray(row.files) ||
    row.files.length > 128 ||
    typeof row.hasMore !== "boolean"
  )
    throw new BrowserError("invalid_response");
  const files = row.files.map(decodeFileState);
  const nextAfter =
    row.nextAfter === null ? null : decodeIdentity(row.nextAfter, "fil");
  if (
    files.some(
      (file, i) =>
        file.kind !== "live" || (i > 0 && file.fileId <= files[i - 1].fileId),
    ) ||
    (files.at(-1)?.fileId ?? null) !== nextAfter ||
    (row.hasMore && !nextAfter)
  )
    throw new BrowserError("invalid_response");
  return {
    files,
    cursor: decodeCursor(row.cursor),
    nextAfter,
    hasMore: row.hasMore,
  };
}

function integer(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 4294967295
  )
    throw new BrowserError("invalid_response");
  return value;
}
export function renderDocument(value: unknown): RenderDocument {
  const row = record(value);
  let count = 0;
  function node(value: unknown, depth: number): RenderNode {
    if (depth > 64 || ++count > 20000)
      throw new BrowserError("invalid_response");
    const n = record(value);
    if (
      !Array.isArray(n.children) ||
      typeof n.text !== "string" ||
      typeof n.target !== "string" ||
      typeof n.kind !== "string" ||
      typeof n.hasAlias !== "boolean"
    )
      throw new BrowserError("invalid_response");
    const from = integer(n.from),
      to = integer(n.to);
    if (from > to) throw new BrowserError("invalid_response");
    return {
      from,
      to,
      kind: n.kind,
      text: n.text,
      target: n.target,
      hasAlias: n.hasAlias,
      level: integer(n.level),
      line: integer(n.line),
      endLine: integer(n.endLine),
      children: n.children.map((v) => node(v, depth + 1)),
    };
  }
  if (
    !Array.isArray(row.nodes) ||
    (row.warning !== null && typeof row.warning !== "string")
  )
    throw new BrowserError("invalid_response");
  return { nodes: row.nodes.map((v) => node(v, 0)), warning: row.warning };
}
export function resolution(value: unknown): Resolution {
  const row = record(value);
  if (
    !["resolved", "missing", "ambiguous"].includes(String(row.status)) ||
    !Array.isArray(row.candidates) ||
    row.candidates.length > 101
  )
    throw new BrowserError("invalid_response");
  const path = row.path === null ? null : decodeRelativePath(row.path),
    createPath =
      row.createPath === null ? null : decodeRelativePath(row.createPath);
  const candidates = row.candidates.map(decodeRelativePath);
  if (row.status === "resolved" && path)
    return { status: "resolved", path, candidates, createPath };
  if (row.status === "missing" && !path)
    return { status: "missing", path, candidates, createPath };
  if (row.status === "ambiguous" && !path)
    return { status: "ambiguous", path, candidates, createPath };
  throw new BrowserError("invalid_response");
}
export function anchorLocation(value: unknown): AnchorLocation {
  const row = record(value);
  const from = integer(row.from),
    to = integer(row.to),
    line = integer(row.line);
  if (from > to || line < 1) throw new BrowserError("invalid_response");
  return { from, to, line };
}
