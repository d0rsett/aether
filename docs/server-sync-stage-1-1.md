# Server and synchronization: existing boundaries (1.1)

[Русский](server-sync-stage-1-1.ru.md) · [Implementation plan](server-sync-implementation-plan.md) · [Architecture](architecture.md)

Status: stage 1.1 investigation is complete on `codex/dev-server-sync`. This document describes existing code and the next extraction boundary. Server, HTTP adapter, and synchronization remain unimplemented. Investigation does not replace protocol or crash-recovery verification.

Snapshot before adapter extraction. [Section 1.2](server-sync-stage-1-2.md) describes current boundaries; earlier locations below record the investigation baseline.

## 1. API inventory

[api.ts](../src/services/api.ts) contains 44 `api` methods, shared TypeScript types, `desktop = isTauri()`, and `errorMessage`. Every method uses `invoke`; there is no HTTP implementation or explicit adapter interface. Some methods select several IPC commands by extension. Components, editor code, and workspace import this public module.

| Group                   | Methods                                                                          | Current contract and future adapter boundary                                                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Graph                   | `graph`                                                                          | `graph_snapshot`: path/title nodes and edge pairs; shared index query                                                                                           |
| Properties/templates    | `propertyTypes`, `templateFolder`, `propertyCatalog`, `setPropertyType`          | `property_types`, `template_folder`, `property_catalog`, `set_property_type`; preserve expected-type-map validation                                             |
| Attachment import/links | `importAttachments`, `attachmentLinks`, `resolveAttachment`                      | `import_attachments`, `attachment_links`, `resolve_attachment`; base64 uploads, origin, formats/preferences; path/link or resolved path results                 |
| Directories             | `renameDirectory`, `trashDirectory`, `mkdir`, `list`                             | `rename_directory`, `trash_directory`, `create_directory`, `list_directory`; link-aware folder rename and one-directory tree reads                              |
| System action           | `reveal`                                                                         | `reveal_in_explorer`; local file manager only, not a server endpoint                                                                                            |
| Parsing/navigation      | `anchorOptions`, `renderMarkdown`, `renderFragment`, `locateAnchor`              | `anchor_options`, `render_markdown`, `render_note_fragment`, `locate_anchor`; accept current text, not just a saved file path                                   |
| Attachment reads        | `readImage`, `readMedia`                                                         | `read_image` returns a string; `read_media` returns mime/data; preserve scoped validation and limits                                                            |
| External resources      | `readExternalMedia`, `openExternal`                                              | `read_external_media`, `open_external`; host transport and URL opening need distinct browser policy, not automatic server forwarding                            |
| Document links          | `documentLink`                                                                   | `document_link`: returns destination text relative to the originating document                                                                                  |
| Vault lifecycle         | `restore`, `choose`, `vaults`, `switchVault`, `chooseVaultParent`, `createVault` | `restore_vault`, `choose_vault`, `list_vaults`, `switch_vault`, `choose_vault_parent`, `create_vault`; currently local paths, host settings, and native dialogs |
| Documents               | `read`, `save`, `create`, `createCanvas`                                         | Read/save select `*_canvas` or `*_note`; save accepts content/revision and returns a revision string; creation never overwrites                                 |
| Rename                  | `previewRename`, `renamePage`, `applyRename`, `renameState`, `undoRename`        | `preview_rename`, `rename_preview_page`, `apply_rename`, `rename_state`, `undo_rename`; prepared-plan token currently belongs to the desktop host               |
| Deletion                | `assetRevision`, `trash`                                                         | `asset_revision`; trash selects `trash_note`, `trash_canvas`, or `trash_asset`, using expected revision and recoverable trash                                   |
| Search/relations        | `indexStatus`, `inspect`, `search`, `linkSuggestions`, `resolve`                 | `index_status`, `inspect_note`, `search_notes`, `link_suggestions`, `resolve_link`; resolution distinguishes resolved/missing/ambiguous                         |

Shared structures are `VaultInfo`, `FileEntry`, `Note`, `AppError`, `AnchorLocation`, `RenderNode`, `RenderDocument`, `RenameChange`, `RenamePreview`, `RenameState`, `RenameApplied`, `IndexStatus`, `SearchQuery`, `SearchHit`, `SearchPage`, `Resolution`, `WikiLink`, and `Inspection`. The API object is implementation-inferred; automatic Rust/TypeScript contract compatibility is absent.

`errorMessage` specially handles Conflict, AlreadyExists, and NoVault, then translates message/code. Core serializes errors with `#[serde(tag = "code", content = "message")]`. These local errors do not specify authentication, protocol compatibility, or unknown network write outcomes.

## 2. Environment dependencies

### Direct and dynamic Tauri imports

| File                                                                    | Dependency                       | Stage 1.2 extraction                                       |
| ----------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------- |
| [services/api.ts](../src/services/api.ts)                               | Static core `invoke`, `isTauri`  | IPC transport and environment detection                    |
| [hooks/useKnowledge.ts](../src/hooks/useKnowledge.ts)                   | Static event `listen`            | `knowledge:changed`, initial status, subscription disposal |
| [components/Titlebar.tsx](../src/components/Titlebar.tsx)               | Static window `getCurrentWindow` | Minimize/maximize/close, resize, state, native chrome      |
| [app/useWorkspacePersistence.ts](../src/app/useWorkspacePersistence.ts) | Dynamic window import            | Close guard, persist-before-destroy, cleanup               |

Search covers `src/` and `vite.config.ts`. Frontend does not directly import the dialog plugin: Rust commands use `tauri_plugin_dialog`.

### Indirect dependencies

- `useVaultSession` restores only on desktop and blocks browser vault choice/switch/creation together. Web requires a server-session lifecycle rather than removing a guard around the local picker.
- `workspaceFiles` polls the active Canvas every two seconds on desktop. This does not cover Markdown automatically or replace network events.
- `WorkspaceMain` displays the browser-preview banner with Tauri startup instructions. This is an interface preview, not a web editor.
- `Titlebar` uses `platform.macOS`; `services/platform.ts` reads Vite's `AETHER_MACOS`, derived from `TAURI_ENV_PLATFORM` or the build machine. Native browser chrome decisions cannot rely solely on the build host.
- `reveal` is used in App, CanvasDocument, KnowledgeGraph, ImageDocument, Inspector, NoteAttachments, WorkspaceChrome, media/renderNode, and editor actions. Hiding titlebar controls alone is insufficient; shared commands/menus need availability checks.
- Reading, HTML rendering, ExternalMedia, and CanvasCard use `openExternal`; ExternalMedia uses `readExternalMedia`. Preserve URL safety across environments.
- `CreateVaultDialog` calls `chooseVaultParent`; a system path is not a server vault identity.

## 3. Save flow

1. CodeMirror in [MarkdownEditor](../src/editor/MarkdownEditor.tsx) reports changes through `onChange`; [DocumentPanels](../src/app/DocumentPanels.tsx) dispatches edit/path/content. Shared editor views use JSON `[vaultId, path]` identity and `sharedViews`.
2. [workspace/model.ts](../src/workspace/model.ts) stores content, savedContent, and revision. Dirty detection compares text and excludes image tabs.
3. [useWorkspace](../src/app/useWorkspace.ts) maintains a latest-state ref. Its `task` gate serializes participating workspace commands, sets busy, and reports errors. It does not block editor typing.
4. `useWorkspaceFiles.save` passes the current tab snapshot to `saveSnapshot`, sending vault ID, path, content, and original revision.
5. `api.save` selects save_note/save_canvas. [Host lib.rs](../src-tauri/src/lib.rs) runs blocking work, holds the active-session mutex, and validates vault identity.
6. Host calls `renaming::assert_writable` before saving, blocking paths affected by incomplete rename recovery.
7. [files.rs](../src-tauri/crates/aether-core/src/files.rs) compares current-byte SHA-256 against expected; a missing note on save is Conflict. Writes stage in the same directory, sync the file, and replace it. Unix also syncs the parent; Windows bounds temporary-lock retries and rechecks revisions before repeated replacement.
8. Core returns the written-byte hash. [canvas.rs](../src-tauri/crates/aether-core/src/canvas.rs) additionally validates JSON shape and an 8 MiB limit.
9. Save acknowledgement dispatches submitted content and revision. The reducer changes savedContent/revision while preserving current content, keeping later typing dirty.
10. Failure retains text and base; Conflict offers copy/reload. Ordinary save updates indexing through the watcher, without a durable network change log.

Current revision is a byte hash, not a save counter: returning to identical bytes returns the same revision. Reads do not normalize BOM/line endings; saves write the supplied UTF-8 string. This is not server ordering, history, or request deduplication.

## 4. Drafts, identity, and late responses

### Storage

| Data                | Key/location                                  | Behavior                                                                 |
| ------------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| Workspace/drafts    | localStorage `aether.workspace.v1:${vaultId}` | Paths, active, groups, dirty content/revision                            |
| Legacy split layout | `aether.split.v1:${vaultId}`                  | Fallback when new groups are absent                                      |
| Recent notes        | `aether.recent:${vaultId}`                    | Up to 20 paths; supplementary persistence may fail without blocking work |
| Startup note        | `aether.startup-note:${vaultId}`              | Scoped to local vault ID                                                 |
| File icons          | `aether.entry-icons.v1:${vaultId}`            | Local state remapped through the existing rename service                 |
| Preferences         | `aether.preferences.v1`                       | Profile settings                                                         |
| Recent/last vaults  | App-data `settings.json`                      | Host paths, atomic settings writes                                       |
| Index               | `indexes/<cache_name>` beside settings        | Rebuildable data, not a content backup                                   |

[Vault::info](../src-tauri/crates/aether-core/src/vault.rs) uses the canonical root path as both id and path. Files have no permanent server ID; frontend addresses relative paths. Forwarding the local ID over HTTP exposes paths and does not establish cross-device identity. Remote/local binding needs separate metadata without changing existing desktop keys.

### Draft persistence and restoration

- `useWorkspacePersistence` schedules persistence around 700 ms after changes while not busy; subsequent changes cancel the timer. Persistence reads the latest snapshot ref.
- `beforeunload` attempts persistence and warns for dirty tabs. Native close asks for confirmation, refuses while an operation runs, checks persistence success, then destroys the window.
- Vault changes confirm dirty state and require successful persistence; they do not save original Markdown automatically.
- `loadVault` reads saved paths and current files. For differing drafts, disk text becomes savedContent, draft.revision remains the expected base, and draft.content is applied as an edit.
- Missing/unreadable originals with drafts reopen recoverable buffers and report errors without automatically recreating files.
- Recovery-draft write failure is visible and blocks the corresponding close/switch. `readWorkspace` returns an empty structure on malformed/unavailable storage; arbitrary storage corruption is not guaranteed recoverable.

### Existing asynchronous safeguards and limits

| Area                  | Existing safeguard                                                         | Future limit                                                                                                |
| --------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Workspace commands    | Task gate and latest-state ref                                             | Not a server lock, request identity, or global cancellation                                                 |
| Save acknowledgement  | Snapshot and saved reducer                                                 | Action addresses path without vault/session epoch; currently relies on command serialization                |
| Navigation            | Vault checks after reads; anchor text/tab checks                           | Not a universal safeguard for every API method                                                              |
| Vault loading         | Task gate and initialized startup ref                                      | No universal AbortSignal/epoch at each loadVault await; independent background responses require protection |
| `useKnowledge`        | Disposed flag, vault filter, monotonic index status, late-listener cleanup | Index revision is not a synchronization cursor                                                              |
| Canvas polling        | Disposed, vault/tab identity, running/dirty checks                         | Only active desktop Canvas; read errors wait for Save/Reload                                                |
| Rename reconciliation | Vault check and dirty-content/old-revision preservation                    | Not a general incoming-update algorithm                                                                     |

These safeguards do not establish readiness for independent background network operations. Stage 1.2 preserves existing guarantees; protocol epoch/cancellation design belongs to 1.3 and later stages.

## 5. Core, transactions, and concurrency

- [vault.rs](../src-tauri/crates/aether-core/src/vault.rs) owns scoped paths, traversal/ADS/unsafe-name rejection, symlink/junction and unknown reparse restrictions, with existing Windows CLOUD exceptions. Ordinary resolve excludes `.aether`. Tree listing hides `.aether`, `.obsidian`, `.git` and filters file types; it is not a full sync manifest.
- [files.rs](../src-tauri/crates/aether-core/src/files.rs) provides reads, SHA-256 revisions, checked atomic writes, collision-safe creation, and recoverable trash. [canvas.rs](../src-tauri/crates/aether-core/src/canvas.rs) reuses primitives with additional validation.
- [attachment_import.rs](../src-tauri/crates/aether-core/src/attachment_import.rs) validates batches, formats, sizes, placement, and collisions before publishing. Limits are 20 files, 25 MiB/file, 50 MiB total, and 8 MiB/image. Error rollback removes created files only while their hashes match; markup undo must not infer permission to delete attachments.
- Links, navigation, Markdown, rendering, and Obsidian modules already own shared parsing/resolution/settings rules; HTTP must reuse them.
- [renaming.rs](../src-tauri/crates/aether-core/src/renaming.rs) prepares plans from actual Markdown/Canvas catalogs and checks revisions/folder inventory before apply. Host retains one prepared plan/token with vault ownership checks.
- Rename stores before/after backups, `.aether/renames/<id>/manifest.json`, and `.aether/rename.json`. States include prepared, committed, undoing, rolledBack, undone; pointers link operations. Apply failures attempt rollback; recovery/undo preflight current content and backups rather than overwriting conflicts.
- `rename_state` exposes incomplete operations; explicit `undoRename(..., recover)` performs recovery. Opening a vault does not automatically complete a server transaction.
- `AppState.vault` mutex spans closures in with_vault/with_changes, serializing participating host operations for one active session. It is not an interprocess lock. Cloneable `Vault` wraps a root path without a global writer coordinator; direct core callers do not acquire the host lock.
- Watcher owns another Vault clone, initial scan, event batching, and cancellation. It updates the index and emits knowledge:changed, without a durable queue, complete operation log, or periodic full sync reconciliation.
- Activation generation prevents an old watcher publishing into a new session. with_changes updates affected index paths and publishes status; cache failure does not undo a committed file transaction.
- SHA-256 check followed by replacement is not interprocess compare-and-swap; another application can modify between them. Architecture explicitly excludes adversarial TOCTOU guarantees. Server needs its own writer coordinator, durable log, and SQLite reconciliation; the rename journal is not a ready server transaction.

## 6. Concrete stage 1.2 scope

1. Define an explicit service contract covering all 44 methods; retain public types, api, and errorMessage exports in api.ts.
2. Extract invoke implementations into desktop.ts without changing IPC names, payloads, revisions, storage keys, or save behavior.
3. Separate environment detection and native-window, local-picker, reveal, external-opening, and vault-access capabilities. Absence of Tauri does not imply absence of every file service.
4. Extract knowledge:changed into events.ts with existing cleanup/disposed guarantees; do not implement HTTP events yet.
5. Isolate native titlebar/close guards while preserving draft-protected desktop close; retain browser beforeunload separately.
6. Review all listed reveal menus, CreateVaultDialog, preview banner, and Canvas polling by capability. Preserve an honest preview until a server adapter exists.
7. Retain service substitution in tests; do not silently mock successful browser filesystem operations.
8. Verify extraction through frontend tests, production build, and relevant desktop scenarios. Implement protocol/server under separate plan tasks.

## 7. Investigation verification

The listed modules, contracts, call sites, and regression tests were inspected. Inventory covers all 44 current API methods and four direct-import files; indirect dependencies are listed separately.

Executed `npm test -- tests/workspace.test.ts tests/workspace.integration.test.tsx tests/storage.test.ts tests/titlebar.test.tsx tests/vault-switcher.test.tsx`: 5 files and 50 tests passed. These verify current frontend behavior with mocked APIs, not real IPC, Rust durability, or networking. Coverage includes original save revisions, preserved text on Conflict, missing-file drafts, close/vault switching, late rename edits, and stale anchors.

Application source is unchanged. Native E2E, Rust tests, and browser validation of the new adapter were not run because extraction has not happened. Filesystem findings derive from source inspection and documented architectural limits, not new synchronization guarantees.
