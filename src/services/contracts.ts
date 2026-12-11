export interface VaultInfo {
  id: string;
  name: string;
  path: string;
}
export interface FileEntry {
  path: string;
  name: string;
  isDirectory: boolean;
}
export interface Note {
  path: string;
  content: string;
  revision: string;
}
export interface AppError {
  code: string;
  message?: string;
}
export interface AnchorLocation {
  from: number;
  to: number;
  line: number;
}
export interface RenderNode {
  from: number;
  to: number;
  kind: string;
  text: string;
  target: string;
  hasAlias?: boolean;
  level: number;
  line: number;
  endLine: number;
  children: RenderNode[];
}
export interface RenderDocument {
  nodes: RenderNode[];
  warning: string | null;
}
export interface RenameChange {
  path: string;
  line: number;
  before: string;
  after: string;
}
export interface RenamePreview {
  token: string;
  from: string;
  to: string;
  files: number;
  links: number;
  unresolved: number;
  changes: RenameChange[];
  hasMore: boolean;
  affectedOpenPaths: string[];
}
export interface RenameState {
  id: string;
  from: string;
  to: string;
  pending: boolean;
  affectedOpenPaths: string[];
}
export interface RenameApplied {
  from: string;
  note: Note;
  directory?: boolean;
}
export interface IndexStatus {
  running: boolean;
  indexed: number;
  errors: number;
  revision: number;
  message: string | null;
}
export interface SearchQuery {
  text: string;
  path: string;
  tag: string;
  property: string;
  value: string;
  offset: number;
}
export interface SearchHit {
  path: string;
  title: string;
  snippet: string;
}
export interface SearchPage {
  hits: SearchHit[];
  hasMore: boolean;
}
export interface Resolution {
  status: "resolved" | "missing" | "ambiguous";
  path: string | null;
  candidates: string[];
  createPath: string | null;
}
export interface WikiLink {
  target: string;
  alias: string | null;
  anchor: string | null;
  embedded: boolean;
  line: number;
}
export interface Inspection {
  metadata: {
    title: string;
    tags: string[];
    properties: Record<string, unknown>;
    warning: string | null;
    headings: {
      title: string;
      level: number;
      line: number;
    }[];
  };
  backlinks: {
    path: string;
    title: string;
    line: number;
    mentions?: number;
  }[];
  outgoing: (WikiLink & {
    resolution: Resolution;
  })[];
}

export interface GraphSnapshot {
  nodes: { path: string; title: string }[];
  edges: [string, string][];
}
export interface AttachmentUpload {
  name: string;
  data: string;
}
export interface AttachmentLink {
  path: string;
  link: string;
}
export interface ImportPreferences {
  folder?: string;
  format?: "wiki" | "markdown";
}
export interface PortableVaultSettings {
  schemaVersion: 1;
  attachmentFolderPath: string;
  useMarkdownLinks: boolean;
  newLinkFormat: "absolute" | "relative" | "shortest";
}
export interface PortableSettingsSnapshot {
  settings: PortableVaultSettings;
  revision: string | null;
  source: "portable" | "obsidian" | "default";
}
export interface MediaData {
  mime: string;
  data: string;
}
export type MediaKind = "image" | "audio" | "video" | "pdf";

/** Public application operations; transport implementations must preserve these shapes. */
export interface ServiceApi {
  portableSettings(vaultId: string): Promise<PortableSettingsSnapshot>;
  savePortableSettings(
    vaultId: string,
    settings: PortableVaultSettings,
    revision: string | null,
  ): Promise<string>;
  graph(vaultId: string): Promise<GraphSnapshot>;
  propertyTypes(vaultId: string): Promise<Record<string, string>>;
  templateFolder(vaultId: string): Promise<string>;
  propertyCatalog(vaultId: string): Promise<Record<string, string[]>>;
  setPropertyType(
    vaultId: string,
    name: string,
    kind: string,
    expected: Record<string, string>,
  ): Promise<Record<string, string>>;
  importAttachments(
    vaultId: string,
    source: string,
    uploads: AttachmentUpload[],
    rootImages?: boolean,
    preferences?: ImportPreferences,
  ): Promise<AttachmentLink[]>;
  attachmentLinks(
    vaultId: string,
    source: string,
    paths: string[],
    preferences?: Pick<ImportPreferences, "format">,
  ): Promise<AttachmentLink[]>;
  resolveAttachment(
    vaultId: string,
    source: string,
    target: string,
    wiki: boolean,
  ): Promise<string>;
  renameDirectory(
    vaultId: string,
    path: string,
    name: string,
  ): Promise<RenameApplied>;
  trashDirectory(vaultId: string, path: string): Promise<{ trash: string }>;
  reveal(vaultId: string, path?: string): Promise<void>;
  anchorOptions(
    vaultId: string,
    path: string,
    content: string,
  ): Promise<string[]>;
  renderMarkdown(
    vaultId: string,
    path: string,
    content: string,
  ): Promise<RenderDocument>;
  renderFragment(
    vaultId: string,
    path: string,
    content: string,
    anchor: string,
  ): Promise<RenderDocument>;
  readImage(
    vaultId: string,
    source: string,
    target: string,
    wiki: boolean,
  ): Promise<string>;
  readMedia(
    vaultId: string,
    source: string,
    target: string,
    wiki: boolean,
  ): Promise<MediaData>;
  readExternalMedia(
    vaultId: string,
    target: string,
    kind: MediaKind,
  ): Promise<MediaData>;
  documentLink(
    vaultId: string,
    source: string,
    target: string,
  ): Promise<string>;
  openExternal(url: string): Promise<void>;
  restore(): Promise<VaultInfo | null>;
  choose(): Promise<VaultInfo | null>;
  vaults(): Promise<VaultInfo[]>;
  switchVault(vaultId: string): Promise<VaultInfo>;
  chooseVaultParent(): Promise<string | null>;
  createVault(name: string, parent: string): Promise<VaultInfo>;
  list(vaultId: string, path: string): Promise<FileEntry[]>;
  read(vaultId: string, path: string): Promise<Note>;
  save(
    vaultId: string,
    path: string,
    content: string,
    revision: string,
  ): Promise<string | { revision: string; syncWarning: boolean }>;
  create(vaultId: string, path: string, content?: string): Promise<Note>;
  createCanvas(vaultId: string, path: string, content: string): Promise<Note>;
  mkdir(vaultId: string, path: string): Promise<void>;
  previewRename(
    vaultId: string,
    path: string,
    newPath: string,
    revision: string,
    openPaths: string[],
  ): Promise<RenamePreview>;
  renamePage(
    vaultId: string,
    token: string,
    offset: number,
    openPaths: string[],
  ): Promise<RenamePreview>;
  applyRename(vaultId: string, token: string): Promise<RenameApplied>;
  renameState(
    vaultId: string,
    openPaths: string[],
  ): Promise<RenameState | null>;
  undoRename(
    vaultId: string,
    id: string,
    recover: boolean,
  ): Promise<RenameApplied>;
  locateAnchor(
    vaultId: string,
    path: string,
    content: string,
    anchor: string,
  ): Promise<AnchorLocation>;
  assetRevision(vaultId: string, path: string): Promise<string>;
  trash(vaultId: string, path: string, revision: string): Promise<string>;
  indexStatus(vaultId: string): Promise<IndexStatus>;
  inspect(vaultId: string, path: string): Promise<Inspection>;
  search(vaultId: string, query: SearchQuery): Promise<SearchPage>;
  linkSuggestions(
    vaultId: string,
    text: string,
  ): Promise<{ path: string; alias: string | null }[]>;
  resolve(vaultId: string, source: string, target: string): Promise<Resolution>;
}

export type Unsubscribe = () => void;
export interface SyncBinding {
  id: string;
  localPath: string;
  folderIdentity: string;
  server: string;
  ownerId: string;
  deviceId: string;
  vaultId: string;
  epoch: string;
  name: string;
  connected: boolean;
}
export type SyncFailure =
  | "temporary"
  | "authentication"
  | "conflict"
  | "incompatible"
  | "quota"
  | "permanent"
  | "cancelled";
export interface SyncStatus {
  connectionFailure: SyncFailure | null;
  phase:
    | "local"
    | "connecting"
    | "syncing"
    | "ready"
    | "offline"
    | "paused"
    | "conflict"
    | "error";
  reconciliation: {
    runId: string;
    epochChanged: boolean;
    complete: boolean;
    remaining: number;
    issues: { path: string; reason: string }[];
  } | null;
  scan: {
    captured: number;
    settling: number;
    issues: {
      path: string;
      kind:
        "missing" | "unreadable" | "untracked" | "unsupported" | "ambiguous";
    }[];
  } | null;
  scanError: boolean;
  queue: SyncQueueStatus | null;
  binding: SyncBinding | null;
  pending: number;
  credentialAvailable: boolean;
  initialUploadPending: boolean;
}
export interface SyncQueueStatus {
  held: number;
  paused: boolean;
  prepared: number;
  pending: number;
  head: {
    operationId: string;
    phase:
      "waiting" | "sending" | "unknown" | "confirmed" | "conflict" | "failed";
    attempts: number;
    nextAttemptAt: number | null;
    failure: SyncFailure | null;
  } | null;
}
export interface RemoteVault {
  id: string;
  name: string;
  epoch: string;
}
export interface SyncCredentials {
  server: string;
  username: string;
  password: string;
  rememberPassword?: boolean;
}
export interface SyncApi {
  savedLogin(server: string, username: string): Promise<boolean>;
  forgetLogin(server: string, username: string): Promise<void>;
  previewFolderMerge(input: {
    vaultId: string;
    from: string;
    to: string;
  }): Promise<FolderMergePreview>;
  applyFolderMerge(input: {
    vaultId: string;
    token: string;
    choices: { source: string; takeSource: boolean }[];
    dirtyPaths: string[];
  }): Promise<{ changes: { from: string; to: string | null }[] }>;
  filesystem(input: {
    vaultId: string;
    drafts: { path: string; content: string }[];
    retry?: string;
    cancel?: string;
  }): Promise<{
    changes: { from: string; to: string | null }[];
    issues: { id: string; direction: string; paths: string[]; phase: string }[];
    complete: boolean;
  }>;
  conflicts(vaultId: string, history?: boolean): Promise<NoteConflict[]>;
  mergeDraft(input: {
    vaultId: string;
    id: string;
  }): Promise<MergeDraft | null>;
  saveMergeDraft(input: {
    vaultId: string;
    id: string;
    content: string;
    version: number;
  }): Promise<MergeDraft>;
  reconcile(input: {
    vaultId: string;
    drafts: { path: string; content: string }[];
    force: boolean;
  }): Promise<{
    changes: { path: string; revision: string; applied: string[] }[];
    complete: boolean;
    warning: string | null;
  }>;
  queueControl(
    vaultId: string,
    action: "pause" | "resume" | "retry",
  ): Promise<void>;
  note(input: {
    vaultId: string;
    path: string;
    draft: string | null;
  }): Promise<NoteExchange>;
  protectDraft(input: {
    vaultId: string;
    path: string;
    id: string;
    draft: string;
  }): Promise<NoteExchange>;
  versions(input: {
    vaultId: string;
    path: string;
    id: string;
  }): Promise<NoteVersions>;
  resolveNote(input: {
    vaultId: string;
    path: string;
    id: string;
    choice: "local" | "server";
    content: string;
    draft?: string;
    revision: string;
  }): Promise<NoteExchange>;
  exportVersion(input: {
    vaultId: string;
    id: string;
    version: "base" | "server" | "local" | "draft" | "observed";
    destination: string;
  }): Promise<Note>;
  initialUpload(
    input: SyncCredentials & { vaultId: string; label: string; name: string },
  ): Promise<InitialResult>;
  initialDownload(input: {
    vaultId: string;
    parent: string;
    name: string;
  }): Promise<InitialResult>;
  initialRetry(vaultId: string): Promise<InitialResult>;
  status(vaultId: string): Promise<SyncStatus>;
  vaults(input: SyncCredentials): Promise<RemoteVault[]>;
  connect(
    input: SyncCredentials & {
      vaultId: string;
      remoteVault: string;
      label: string;
    },
  ): Promise<{ warning: string | null }>;
  disconnect(vaultId: string): Promise<void>;
}
export interface FolderMergePreview {
  token: string;
  from: string;
  to: string;
  entries: {
    source: string;
    target: string;
    kind:
      | "new"
      | "identical"
      | "different"
      | "incompatible"
      | "potentially_deleted";
  }[];
}
export interface NoteConflict {
  id: string;
  path: string;
  server: import("../protocol/types").FileState;
  hasDraft: boolean;
}
export interface MergeDraft {
  sourceId: string;
  content: string;
  version: number;
}
export interface NoteExchange {
  note: Note;
  conflicts: NoteConflict[];
  applied: string[];
  warning: string | null;
}
export interface NoteVersions {
  retained: NoteConflict[];
  baseText: string | null;
  commonBase: boolean;
  baseIssue: "missing" | "corrupt" | "unreadable" | "different_epoch" | null;
  baseState: import("../protocol/types").FileState;
  baseEpoch: string;
  serverState: import("../protocol/types").FileState;
  serverEpoch: string;
  localRevision: string | null;
  draftRevision: string | null;
  observedRevision: string | null;
  serverText: string | null;
  localText: string | null;
  draftText: string | null;
  observedText: string | null;
  canResolve: boolean;
}
export interface InitialResult {
  files: number;
  path: string | null;
  warning: string | null;
}
export interface KnowledgeEvent {
  vaultId: string;
  status: IndexStatus;
}
export interface CloseRequest {
  preventDefault(): void;
}
export interface WindowHost {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  isMaximized(): Promise<boolean>;
  close(): Promise<void>;
  destroy(): Promise<void>;
  onResized(callback: () => void): Promise<Unsubscribe>;
  onCloseRequested(
    callback: (event: CloseRequest) => void,
  ): Promise<Unsubscribe>;
}
