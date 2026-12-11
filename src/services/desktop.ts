import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getLocale } from "../i18n";
import type {
  ServiceApi,
  VaultInfo,
  FileEntry,
  Note,
  AnchorLocation,
  RenderDocument,
  RenameApplied,
  RenamePreview,
  RenameState,
  IndexStatus,
  Inspection,
  SearchQuery,
  SearchPage,
  Resolution,
} from "./contracts";
import type { KnowledgeEvent, WindowHost, SyncApi } from "./contracts";
export const desktopSync: SyncApi = {
  previewFolderMerge: (input) => invoke("preview_folder_merge", { ...input }),
  applyFolderMerge: (input) => invoke("apply_folder_merge", { ...input }),
  filesystem: (input) =>
    invoke("sync_filesystem", {
      ...input,
      retry: input.retry ?? null,
      cancel: input.cancel ?? null,
    }),
  conflicts: (vaultId, history = false) =>
    invoke("sync_conflicts", { vaultId, history }),
  mergeDraft: (input) => invoke("sync_merge_draft", { ...input }),
  saveMergeDraft: (input) => invoke("sync_save_merge_draft", { ...input }),
  reconcile: (input) => invoke("sync_reconcile", { ...input }),
  queueControl: (vaultId, action) =>
    invoke("sync_queue_control", { vaultId, action }),
  note: (input) => invoke("sync_note", { ...input }),
  protectDraft: (input) => invoke("sync_protect_draft", { ...input }),
  versions: (input) => invoke("sync_note_versions", { ...input }),
  resolveNote: ({ content, draft, ...input }) =>
    invoke("sync_resolve_note", { ...input, text: { content, draft } }),
  exportVersion: (input) => invoke("sync_export_version", { ...input }),
  initialUpload: (input) => invoke("sync_initial_upload", { ...input }),
  savedLogin: (server, username) =>
    invoke("sync_saved_login", { server, username }),
  forgetLogin: (server, username) =>
    invoke("sync_forget_login", { server, username }),
  initialDownload: (input) => invoke("sync_initial_download", { ...input }),
  initialRetry: (vaultId) => invoke("sync_initial_retry", { vaultId }),
  status: (vaultId) => invoke("sync_status", { vaultId }),
  vaults: (input) => invoke("sync_vaults", { ...input }),
  connect: (input) => invoke("sync_connect", { ...input }),
  disconnect: (vaultId) => invoke("sync_disconnect", { vaultId }),
};
export const desktopApi: ServiceApi = {
  portableSettings: (vaultId) => invoke("portable_settings", { vaultId }),
  savePortableSettings: (vaultId, settings, revision) =>
    invoke("save_portable_settings", { vaultId, settings, revision }),
  graph: (vaultId: string) =>
    invoke<{
      nodes: { path: string; title: string }[];
      edges: [string, string][];
    }>("graph_snapshot", { vaultId }),
  propertyTypes: (vaultId: string) =>
    invoke<Record<string, string>>("property_types", { vaultId }),
  templateFolder: (vaultId: string) =>
    invoke<string>("template_folder", { vaultId }),
  propertyCatalog: (vaultId: string) =>
    invoke<Record<string, string[]>>("property_catalog", { vaultId }),
  setPropertyType: (
    vaultId: string,
    name: string,
    kind: string,
    expected: Record<string, string>,
  ) =>
    invoke<Record<string, string>>("set_property_type", {
      vaultId,
      name,
      kind,
      expected,
    }),
  importAttachments: (
    vaultId: string,
    source: string,
    uploads: {
      name: string;
      data: string;
    }[],
    rootImages = false,
    preferences?: { folder?: string; format?: "wiki" | "markdown" },
  ) =>
    invoke<
      {
        path: string;
        link: string;
      }[]
    >("import_attachments", {
      vaultId,
      source,
      uploads,
      rootImages,
      preferences,
    }),
  attachmentLinks: (
    vaultId: string,
    source: string,
    paths: string[],
    preferences?: { format?: "wiki" | "markdown" },
  ) =>
    invoke<
      {
        path: string;
        link: string;
      }[]
    >("attachment_links", {
      vaultId,
      source,
      paths,
      preferences,
    }),
  resolveAttachment: (
    vaultId: string,
    source: string,
    target: string,
    wiki: boolean,
  ) => invoke<string>("resolve_attachment", { vaultId, source, target, wiki }),
  renameDirectory: (vaultId: string, path: string, name: string) =>
    invoke<RenameApplied>("rename_directory", { vaultId, path, name }),
  trashDirectory: (vaultId: string, path: string) =>
    invoke<{
      trash: string;
    }>("trash_directory", { vaultId, path }),
  reveal: (vaultId: string, path = "") =>
    invoke<void>("reveal_in_explorer", { vaultId, path }),
  anchorOptions: (vaultId: string, path: string, content: string) =>
    invoke<string[]>("anchor_options", { vaultId, path, content }),
  renderMarkdown: (vaultId: string, path: string, content: string) =>
    invoke<RenderDocument>("render_markdown", { vaultId, path, content }),
  renderFragment: (
    vaultId: string,
    path: string,
    content: string,
    anchor: string,
  ) =>
    invoke<RenderDocument>("render_note_fragment", {
      vaultId,
      path,
      content,
      anchor,
    }),
  readImage: (vaultId: string, source: string, target: string, wiki: boolean) =>
    invoke<string>("read_image", { vaultId, source, target, wiki }),
  readMedia: (vaultId: string, source: string, target: string, wiki: boolean) =>
    invoke<{
      mime: string;
      data: string;
    }>("read_media", {
      vaultId,
      source,
      target,
      wiki,
    }),
  readExternalMedia: (
    vaultId: string,
    target: string,
    kind: "image" | "audio" | "video" | "pdf",
  ) =>
    invoke<{
      mime: string;
      data: string;
    }>("read_external_media", {
      vaultId,
      target,
      kind,
    }),
  documentLink: (vaultId: string, source: string, target: string) =>
    invoke<string>("document_link", { vaultId, source, target }),
  openExternal: (url: string) => invoke<void>("open_external", { url }),
  restore: () => invoke<VaultInfo | null>("restore_vault"),
  choose: () =>
    invoke<VaultInfo | null>("choose_vault", { language: getLocale() }),
  vaults: () => invoke<VaultInfo[]>("list_vaults"),
  switchVault: (vaultId: string) =>
    invoke<VaultInfo>("switch_vault", { vaultId }),
  chooseVaultParent: () =>
    invoke<string | null>("choose_vault_parent", { language: getLocale() }),
  createVault: (name: string, parent: string) =>
    invoke<VaultInfo>("create_vault", { name, parent }),
  list: (vaultId: string, path: string) =>
    invoke<FileEntry[]>("list_directory", { vaultId, path }),
  read: (vaultId: string, path: string) =>
    invoke<Note>(/\.canvas$/i.test(path) ? "read_canvas" : "read_note", {
      vaultId,
      path,
    }),
  save: (vaultId: string, path: string, content: string, revision: string) =>
    invoke<string | { revision: string; syncWarning: boolean }>(
      /\.canvas$/i.test(path) ? "save_canvas" : "save_note",
      {
        vaultId,
        path,
        content,
        revision,
      },
    ),
  create: (vaultId: string, path: string, content = "") =>
    invoke<Note>("create_note", { vaultId, path, content }),
  createCanvas: (vaultId: string, path: string, content: string) =>
    invoke<Note>("create_canvas", { vaultId, path, content }),
  mkdir: (vaultId: string, path: string) =>
    invoke<void>("create_directory", { vaultId, path }),
  previewRename: (
    vaultId: string,
    path: string,
    newPath: string,
    revision: string,
    openPaths: string[],
  ) =>
    invoke<RenamePreview>("preview_rename", {
      vaultId,
      path,
      newPath,
      revision,
      openPaths,
    }),
  renamePage: (
    vaultId: string,
    token: string,
    offset: number,
    openPaths: string[],
  ) =>
    invoke<RenamePreview>("rename_preview_page", {
      vaultId,
      token,
      offset,
      openPaths,
    }),
  applyRename: (vaultId: string, token: string) =>
    invoke<RenameApplied>("apply_rename", { vaultId, token }),
  renameState: (vaultId: string, openPaths: string[]) =>
    invoke<RenameState | null>("rename_state", { vaultId, openPaths }),
  undoRename: (vaultId: string, id: string, recover: boolean) =>
    invoke<RenameApplied>("undo_rename", { vaultId, id, recover }),
  locateAnchor: (
    vaultId: string,
    path: string,
    content: string,
    anchor: string,
  ) =>
    invoke<AnchorLocation>("locate_anchor", { vaultId, path, content, anchor }),
  assetRevision: (vaultId: string, path: string) =>
    invoke<string>("asset_revision", { vaultId, path }),
  trash: (vaultId: string, path: string, revision: string) =>
    invoke<string>(
      /\.(md|markdown)$/i.test(path)
        ? "trash_note"
        : /\.canvas$/i.test(path)
          ? "trash_canvas"
          : "trash_asset",
      { vaultId, path, revision },
    ),
  indexStatus: (vaultId: string) =>
    invoke<IndexStatus>("index_status", { vaultId }),
  inspect: (vaultId: string, path: string) =>
    invoke<Inspection>("inspect_note", { vaultId, path }),
  search: (vaultId: string, query: SearchQuery) =>
    invoke<SearchPage>("search_notes", { vaultId, query }),
  linkSuggestions: (vaultId: string, text: string) =>
    invoke<
      {
        path: string;
        alias: string | null;
      }[]
    >("link_suggestions", {
      vaultId,
      text,
    }),
  resolve: (vaultId: string, source: string, target: string) =>
    invoke<Resolution>("resolve_link", { vaultId, source, target }),
};

export const desktopWindow: WindowHost = {
  minimize: () => getCurrentWindow().minimize(),
  toggleMaximize: () => getCurrentWindow().toggleMaximize(),
  isMaximized: () => getCurrentWindow().isMaximized(),
  close: () => getCurrentWindow().close(),
  destroy: () => getCurrentWindow().destroy(),
  onResized: (callback) => getCurrentWindow().onResized(callback),
  onCloseRequested: (callback) => getCurrentWindow().onCloseRequested(callback),
};

export function listenKnowledge(callback: (event: KnowledgeEvent) => void) {
  return listen<KnowledgeEvent>("knowledge:changed", (event) =>
    callback(event.payload),
  );
}
