# Architecture

[Русский](architecture.ru.md) · [README](../README.md)

Schema 12 also retains attachment snapshots for outgoing groups, verified incoming bytes and note attachment dependencies. New attachments and the saved note publish in one group; incoming files are verified before the referring text is published. See [attachment transfer boundaries](server-stage-7-1.md).

## Windows cloud files

Vault operations allow verified CLOUD-family reparse tags. The tag is read from the entry itself without following it; junctions, symlinks and unknown reparse tags remain rejected. Atomic writes stage a normal file and use MoveFileExW without tempfile persist resetting cloud attributes. Short sharing/access locks receive bounded retries with revision checks before each repeated replacement.

## Layers

React owns the workspace reducer, tab/session/draft state and UI. CodeMirror 6 owns source editing and Live Preview decorations/widgets. Reading mode renders the current buffer. `src/services/api.ts` is the public typed service facade; `contracts.ts` defines its interface and `desktop.ts` implements existing IPC calls. `environment.ts` selects immutable capabilities once; `runtime.ts` loads native services only on desktop. Window controls use `host.ts`, index subscriptions use `events.ts`, and browser preview rejects unavailable operations through `preview.ts`. The opt-in `?server=1` entry selects `BrowserApp` and the typed HTTPS client exposed as `server` by `api.ts`; the ordinary browser preview keeps rejecting native-only operations. See [browser workflows](browser-editor.md). The frontend does not receive a general filesystem or shell API.

`useWorkspace` coordinates shared state and serializes workspace commands. `workspaceRenames` owns frontend rename/move/undo orchestration and reconciles returned files through the workspace reducer. `useWorkspacePersistence` owns recovery-draft timers, recent-file persistence and window-close subscriptions. Both read the latest workspace snapshot rather than captured buffers. `CanvasDocument` assembles the board's file actions and note editors using the same shared editor registry as document panes. File validation and transactions remain in Rust.

Tauri commands in `src-tauri/src/lib.rs` validate the active vault, coordinate blocking work, show native dialogs, maintain index/watch lifecycle and emit `knowledge:changed`. The independent `aether-core` crate has no Tauri dependency: it implements scoped paths, files, settings, Markdown parsing, link resolution, attachments, indexing, watching and rename transactions. It has its own Cargo workspace and lockfile. Its package version follows the application release version; `npm run repo:check` checks both manifests and lockfiles.

The independent root Cargo workspace contains `crates/aether-protocol`, `crates/aether-sync` and `server` and has its own lockfile; it excludes both existing host/core workspaces. `src/protocol` validates the matching wire shapes using shared JSON fixtures. The browser transport uses these contracts for prepared writes and receipt validation; desktop connection and durable exchange state live in `aether-sync`, including explicit initial upload/download. See the [minimal synchronization protocol](sync-protocol.md) for identities, revisions, retries, and journal cursors.

`aether-server` uses core as a path dependency without Tauri. It owns owner bootstrap, versioned SQLite metadata, the data-directory writer lock, auditing, and health/readiness. `writes/` coordinates authorized file operations, receipts, immutable history, and journal pages under one store gate. Core owns inventory, destination preflight, scoped byte reads, flushed staging, checked removals, and exclusive publication. A SQLite intent retains recovery bytes before filesystem changes; startup completes it before serving. Metadata/history/event/result commit together after file verification; filesystem groups are not externally atomic. See [server writes and limits](server-writes.md). `access.rs` owns sessions/device authorization, `http/` owns the bounded authenticated API, and `transport.rs` caps TCP lifetime/concurrency independently of body polling. See [access and diagnostics](server-access.md). The root lockfile records core at the application version.

`src/app/browser/` owns the opt-in browser workspace and its session, vault, and note transitions. `src/services/browser/` validates bounded HTTPS responses, checks coherent note snapshots and prepares immutable writes. `src/workspace/browserDrafts.ts` encrypts recovery records scoped by origin, owner, vault, file, and editor-copy ID. `browserDraftStorage.ts` writes ciphertext to IndexedDB and reads older encrypted localStorage records. Cookie changes across tabs hide stale contents. The original owner unlocks recovery text with their password. Desktop uses its separate native adapter for explicit initial transfer and manual one-note exchange.

`aether-sync` owns profile-scoped SQLite bindings, recovery records and immutable queued operations. Core supplies directory identity and scoped vault rules. `src-tauri/src/sync_connection/` owns bounded HTTP requests and Windows/macOS credential storage; `syncApi` exposes typed secret-free results. Settings offers explicit connection/disconnection and initial upload/download. Exchange schema 13 retains initial snapshots, explicit-save intents, immutable requests, per-note incoming positions and conflict/resolution records, with verified common-base bytes for comparison. Structural operations retain full before/after groups, directory revisions and recovery bytes; legacy connections hydrate directory baselines from version 2 snapshots before filesystem changes. See [filesystem exchange](server-stage-7-2.md). Missing bases use explicit two-way comparison; see [conflict rules](server-stage-6-1.md). Explicit-save and incoming intents precede original writes; final metadata commits follow verified file publication. A manual note command sends predecessors in order, applies verified incoming content or retains conflicts, and reports committed partial results. The UI preserves later typing and uses mapped editor transactions. Core publishes a completed download directory exclusively; host credentials and final binding/base/cursor commits remain outside note contents. Write receipts do not skip unread journal events. Queue controls retain pause, classified failures and retry deadlines. The host drops cancellable async HTTP futures on vault/server changes; local commit boundaries check cancellation under the active-vault guard. Schema 11 retains merge buffers and verifiable source links for displaced drafts; the [resolution interface](server-stage-6-2.md) provides conflict lists, history and explicit choices. See [desktop server connection](desktop-server.md).

## Frontend modules

The authenticated browser reuses `KnowledgeGraph`, `CanvasBoard`, `NoteEmbed` and the shared CodeMirror editor registry through narrow data and media callbacks. Its adapters resolve stable server file IDs, use current open buffers for transclusions, and discard late results on context changes. Graph view state stays in page memory. Browser external-media loading is an explicit, bounded HTTPS CORS request without credentials, redirects or a server proxy; native external-media validation remains separate.

`aether-core::portable_settings` validates the versioned allowlist in the ordinary root file `aether.settings.json`. The shared settings form reads the same snapshot on desktop and web. Desktop saves use the existing recoverable filesystem mutation path; browser saves use immutable file operations with expected revisions. Obsidian attachment preferences can be projected explicitly into this file without rewriting `.obsidian/app.json`. Internal metadata directories remain excluded from transfers.

`App` assembles the window and connects controllers. `WorkspaceLayout` owns root layout attributes; `WorkspaceMain` assembles tabs, graph and document areas. `DocumentPanels` retains vault/path/slot keys and stable editor mounts. Appearance, keyboard handling, command catalogs, pane layout and document commands have separate hooks.

`useWorkspace` owns the shared reducer and operation gate. Vault restoration/switching, navigation, file commands, rename commands and recovery persistence are separated by responsibility, using the current snapshot for asynchronous work. Canvas separates portable data validation, geometry, gestures, clipboard, cards, connections and controls. Graph rendering and controls live beside the existing layout/simulation modules. Settings sections reuse the same dialog and select controls. Property drafts remain shared across their row/list/type editors. Reading lifecycle is separate from render nodes and local images; editor configuration and context menus are separate from CodeMirror lifecycle.

```text
src/
  app/                 App, WorkspaceLayout, WorkspaceMain, DocumentPanels, CanvasDocument
    useAppearance.ts
    useAppCommands.ts
    useAppShortcuts.ts
    useDocumentCommands.ts
    useTabLayout.ts
    useWorkspace.ts
    useVaultSession.ts
    useWorkspacePersistence.ts
    workspaceNavigation.ts
    workspaceFiles.ts
    workspaceRenames.ts
    workspaceTypes.ts
  workspace/           model, groups, storage, preferences, shortcuts
  canvas/              CanvasBoard, CanvasCard, CanvasConnections, CanvasToolbar
                       model, geometry, gestures, clipboard, history, interaction
  graph/               KnowledgeGraph, GraphControls, GraphAccessibleNodes
                       model, simulation, canvas, labels, communities
  components/
    settings/          SettingsDialog, section components, SettingsControls, types
    properties/        InlineProperties, PropertyRow, PropertyList, PropertyTypePicker
  editor/              MarkdownEditor, configuration, contextMenu, sharedViews, extensions
  reading/             ReadingView, renderNode, LocalImage, types, media and embeds
  explorer/
  search/
  services/            api and shared loaders/resolvers
  i18n/
  styles/
```

## Sources of truth

Markdown files are authoritative. SQLite FTS5 is a disposable index outside the vault; failures do not make cached text authoritative. Watch events refresh affected entries and the tree. Open buffers are not silently replaced by disk changes. Sidebar relations use saved/indexed data, while Properties uses the current buffer; navigation can parse an open buffer for anchors.

Tabs keep current text, saved text and a revision. Save takes a snapshot; acknowledging it must not erase edits made while a request was pending. BOM/newline metadata is preserved. File revisions detect completed external changes; they are not an interprocess lock.

## Transactions and trash

On Windows, exclusive note and attachment moves use `MoveFileExW` without replacement or cross-volume copying. This preserves collision protection without hard links, which cloud folders such as iCloud may reject. Other platforms retain the hard-link-based move. Cloud synchronization remains the provider's responsibility.

Writes use temporary files and revision checks; creation does not overwrite existing targets. Rename/move builds a plan from actual vault files, maps supported wiki/Markdown/image/reference links, checks snapshots and writes a journal/backups under `.aether/` before applying. Normal UI applies directly; the explicit preview command exposes the same planning boundary. The backend accepts an operation token rather than arbitrary client-supplied replacement content.

Directory transactions record tree inventory/file hashes, include assets and empty directories, remap descendant notes and tabs, and support the same Undo/recovery flow. Recovery validates current paths/contents before writing. Conflicts preserve the journal for explicit recovery rather than overwriting unrelated changes. Older note journals remain readable.

Trash is separate from rename Undo. Confirmed deletion preserves contents under `.aether/trash/`; folder deletion moves the whole folder. Restoration is manual. The application never treats the OS recycle bin as its trash store.

## Rendering boundary

The Properties block appears inside the editor in Live Preview and at the start of Reading. It parses the current buffer using the YAML document model without resolving aliases. A bounded, vault-scoped read loads `.obsidian/types.json`; unknown or mismatched types remain source-only. The read never modifies the settings. Simple top-level fields are patched by source range; flow maps use document serialization within the header. Unsupported structures remain under source control. Property transactions carry the expected header and are applied to the current CodeMirror document in isolated history transactions, preserving intervening body edits and mapped selections.

Rust parses Markdown into an inert render model. Adjacent raw HTML events are grouped; the frontend parses fragments in an inert template and reconstructs an allowlist of passive React elements, never mounting source DOM or arbitrary attributes. Links/images use existing explicit navigation and vault APIs. Source and Live Preview share a CodeMirror state; mode changes preserve editing history. Inline syntax is revealed at the active fragment; rich blocks reveal their source when selected/edited. Rendering is delayed after edits; stale widgets are removed/mapped rather than applied to unrelated offsets.

Live Preview table cells edit the current buffer through mapped CodeMirror transactions, checking the current source and preserving line separators and history. Cell Markdown is previewed outside focus, and long text wraps. Supported quote and consistently indented list prefixes are preserved; ambiguous structures remain in source. Table alignment travels through the shared render model. Named footnotes navigate within their originating note; Reading remembers the clicked reference and Live Preview maps the return position through edits. Inline footnotes are parsed as structured Markdown and exposed in Reading; their source remains visible in Live Preview. Embedded notes clear editing callbacks and keep an independent navigation scope.

Media reads validate the active vault, attachment resolution, extension/signature and a 64 MiB bounded read. Visible audio/video load lazily and use revoked-on-cleanup Blob URLs. PDF.js is lazy loaded with its worker and font/CMap assets bundled locally; canvas rendering does not mount PDF scripts, annotations or forms. Loading/render tasks cancel on disposal. CSP allows local workers/resources and Blob media while retaining script, frame, object and network restrictions.

Note embeds resolve through the shared link resolver. Rust selects heading/block fragments using navigation ranges after parsing the full document, preserving reference definitions. `NotePreviews` shares current open buffers and index revisions with Reading and the independent Live Preview React roots; embedded content never writes files or edits its host buffer. Nested contexts preserve each note's link/attachment origin. Requests cancel on context/buffer changes; resolved path/anchor chains and depth/count limits bound recursion. Embedded task markers are read-only, with navigation to the original note for edits.

Local image reads are scoped to the vault and capped at 8 MiB. External images and direct media are fetched only on request through a bounded Windows transport, with public addresses checked and redirects revalidated; web pages open in the browser. Mermaid output is displayed in an iframe without scripts, same-origin privileges or network access. KaTeX uses restricted untrusted input. CSP and narrowly scoped Tauri window capabilities limit the frontend; external HTTP(S) opening is an explicit native command.

## Persistence and compatibility

YAML aliases live in a separate indexed table in the disposable cache. Cache schema version 3 rebuilds older note rows and stores Markdown source for scoped search without modifying Markdown. Shared link resolution checks real paths/names before aliases; completion returns actual paths and optional aliases so insertion uses canonical wiki destinations with display labels. Index updates refresh link resolutions when aliases change or disappear. Rename planning populates aliases from actual vault contents in both before/after catalogs, preserving alias links and repairing filename shadowing independently of the application index.

`settings.json` stores recent/last vaults under Tauri app data; indexes are alongside it. WebView storage holds UI state, per-vault sessions and drafts. Draft backup runs roughly 700 ms after edits and immediately on normal close/switch; storage failure is reported. Draft restoration never implicitly writes original files.

The Aether rename changes product/title/package/binary names. The stable identifier `app.aether.notes`, `.aether/` metadata and session keys intentionally remain unchanged. Native test builds use a separate identifier, explicit data-directory override and separate WebView profile; ordinary builds do not enable that override.

## Limits and validation

No interprocess lock, adversarial filesystem-race hardening, plugin runtime, encryption or automatic updater is implemented. Desktop exchange is limited to explicit initial transfer and a manually selected existing Markdown note. Symlinks and unrecognized reparse paths are rejected by supported operations, but path validation does not claim descriptor-relative TOCTOU protection. Filesystem durability also depends on the OS/storage; local drafts are not backups.

Vitest checks state/editor/components and mock IPC orchestration. Rust tests use real temporary files for revisions, traversal, links, transactions/recovery/trash. Windows native E2E uses real Tauri IPC through isolated hidden WebView2/CDP; it is not a performance or native window-drag benchmark. The ordinary release is built separately without the test feature.

Earlier implementation records linked in the README are historical and may describe superseded stage limitations.

Property type assignments can be changed explicitly through `set_property_type`, preserving unrelated JSON fields and rejecting stale type maps and file revisions. Original notes still require explicit save. PDF text layers use PDF.js; password callbacks remain in memory, and annotations are rendered as plain React text without mounting actions or forms.

Writing tools use CodeMirror fold services and mapped editor transactions. Link hover tooltips use the shared Markdown parser, note resolver, and current-buffer preview store; they never fetch arbitrary external pages. Callout widgets retain nested table ranges through document mappings and preserve their React roots and focused cell during edits and undo. Template insertion merges missing YAML fields and inserts the body as one isolated history transaction; YAML aliases in template frontmatter require source simplification. The template picker reads Obsidian folder settings without modifying them and creates new templates through collision-safe vault APIs. Property catalogs are bounded reads and cached briefly in memory; renaming patches only the selected YAML key and checks duplicate and assigned types before changing metadata.

## Interface localization

The locale store in `src/i18n` provides English/Russian translations and a persistent per-profile preference. Components subscribe without replacing editor buffers; CodeMirror phrases are reconfigured through a Compartment. User text and filenames remain untouched. Native folder-picker calls accept an optional language, and supported structured host errors are translated at the UI boundary. Independent widget roots release locale subscriptions when destroyed.

## macOS window chrome

`tauri.macos.conf.json` enables an overlay title bar with native traffic lights and AppKit window corners. The frontend reserves space before the logo and omits Windows controls on macOS; the target flag is supplied by Vite from Tauri’s build environment. The traffic-light Y inset is 23 logical points: Tao measures the native title-bar container rather than the buttons’ top edge, centering the controls in the 40-point frontend header. Native close requests still use the workspace draft guard. macOS bundles use the generated ICNS icon family and app/DMG targets; see [visual identity](branding.md) for source assets and generation.

## Graph layout

The frontend seeds an equal-area disc, using Graphology/Louvain connectivity to choose local hubs. D3 Force balances link attraction, Barnes–Hut repulsion, minimum node clearance and a soft circular envelope. SVG and Canvas share a binary label threshold based on projected screen scale; above it all captions use a constant screen font size, without collision filtering. IPC edge tuples are never passed to D3 for mutation; geometry uses a separate deduplicated undirected edge list. The D3 timer is stopped: the component advances ticks through an explicitly managed animation frame loop, cancels it when hidden/unmounted, and reheats on interaction or parameter changes. Initial preparation yields between small batches and discards stale revisions. Physics currently runs on the UI thread; a 10,000-node finite-coordinate test is not a frame-rate guarantee. Saved graph state keeps its existing format; temporary drag coordinates are not persisted as pins.

## Tab groups

The workspace reducer owns group membership, selection, focus and width alongside shared note buffers. Group layouts and drafts use the existing vault session key; malformed layouts are ignored and missing files are reconciled on restoration. Editor slots remain stable during tab moves and group merging to preserve selection, scrolling and history. Two views of a Markdown note share transactions and undo history while retaining independent selections and modes. Property commands carry the originating path and editor slot so focus changes cannot redirect an edit into another pane. Drag scrolling cancels on completion, cancellation, vault changes and unmount.
