// Wire identities are unrelated to local filesystem paths and SHA-256 revisions.
export type OwnerId = `own_${string}`;
export type VaultId = `vlt_${string}`;
export type DeviceId = `dev_${string}`;
export type FileId = `fil_${string}`;
export type OperationId = `op_${string}`;
export type GroupId = `grp_${string}`;
export type Epoch = `epc_${string}`;
export type UploadId = `upl_${string}`;
/** Canonical decimal strings, bounded by signed 64-bit storage. */
export type Revision = string;
export type Sequence = string;
export type Sha256 = string;
export type RelativePath = string;
export interface Cursor {
  epoch: Epoch;
  sequence: Sequence;
}
export interface Limits {
  maxFileBytes: number;
  maxInlineBytes: number;
  maxGroupChanges: number;
  maxPageSize: number;
}
export type Content =
  | { kind: "inline"; base64: string; sha256: Sha256; byteLength: number }
  | { kind: "upload"; uploadId: UploadId; sha256: Sha256; byteLength: number };
export type Change =
  | { kind: "create"; fileId: FileId; path: RelativePath; content: Content }
  | {
      kind: "update";
      fileId: FileId;
      expectedRevision: Revision;
      content: Content;
    }
  | { kind: "delete"; fileId: FileId; expectedRevision: Revision }
  | {
      kind: "rename";
      fileId: FileId;
      expectedRevision: Revision;
      path: RelativePath;
      content?: Content;
    };
export type FileState =
  | {
      kind: "live";
      fileId: FileId;
      path: RelativePath;
      revision: Revision;
      sha256: Sha256;
      byteLength: number;
    }
  | { kind: "deleted"; fileId: FileId; path: RelativePath; revision: Revision };
export interface DirectoryChange {
  path: RelativePath;
  expectedRevision?: Revision;
  deleted: boolean;
}
export interface DirectoryState {
  path: RelativePath;
  revision: Revision;
  deleted: boolean;
}
export interface CommittedGroup {
  directories?: DirectoryState[];
  groupId: GroupId;
  deviceId: DeviceId;
  operationId: OperationId;
  cursor: Cursor;
  files: FileState[];
}
export type LimitKind =
  | "file_bytes"
  | "inline_bytes"
  | "group_changes"
  | "page_size"
  | "request_bytes";
export type ProtocolError =
  | {
      code:
        | "invalid_request"
        | "unauthenticated"
        | "forbidden"
        | "not_found"
        | "operation_id_reused"
        | "operation_result_expired"
        | "quota_exceeded";
    }
  | { code: "conflict"; fileId: FileId; currentRevision?: Revision }
  | { code: "unsupported_protocol"; supportedVersions: number[] }
  | { code: "cursor_expired"; minimumCursor: Cursor }
  | { code: "epoch_mismatch"; currentEpoch: Epoch }
  | { code: "upload_not_ready"; uploadId: UploadId }
  | { code: "limit_exceeded"; limit: LimitKind }
  | { code: "rate_limited"; retryAfterMs: number }
  | { code: "temporarily_unavailable"; retryAfterMs?: number };
export type OperationOutcome =
  | { status: "committed"; group: CommittedGroup }
  | { status: "rejected"; error: ProtocolError };
export type Message =
  | {
      type: "hello";
      ownerId: OwnerId;
      deviceId: DeviceId;
      vaultId: VaultId;
      cursor: Cursor;
      limits: Limits;
      operationResultRetentionSeconds: number;
    }
  | {
      type: "operation";
      vaultId: VaultId;
      deviceId: DeviceId;
      operationId: OperationId;
      groupId: GroupId;
      epoch: Epoch;
      changes: Change[];
      directories?: DirectoryChange[];
    }
  | {
      type: "operation_result";
      vaultId: VaultId;
      deviceId: DeviceId;
      operationId: OperationId;
      outcome: OperationOutcome;
    }
  | {
      type: "journal_request";
      vaultId: VaultId;
      after: Cursor;
      limit: number;
      through?: Cursor;
    }
  | {
      type: "journal_page";
      vaultId: VaultId;
      after: Cursor;
      through: Cursor;
      next: Cursor;
      hasMore: boolean;
      groups: CommittedGroup[];
    }
  | { type: "error"; error: ProtocolError };
export interface Envelope {
  protocolVersion: 2;
  message: Message;
}
