# Changelog

[Русский](CHANGELOG.ru.md) · [README](README.md)

## Unreleased — server foundation and synchronization contracts

### Browser Markdown workspace

- Open the opt-in HTTPS browser editor with ?server=1: sign in, select a registered vault, create/read/save Markdown and follow note links in source or preview.
- Keep recovery copies encrypted by owner and server, preserve unsaved text on expiry/logout, and recover copies even after the server note is deleted.
- Switch between English and Russian, dark and light, or source and preview while keeping open editor buffers and undo history.
- Compare server revisions before resolving a conflict; keep typing after a sent save snapshot dirty. Attachments, graph and Canvas remain unavailable in this initial browser UI.

- The browser editor polls the journal and catches up after interrupted connections. Clean notes update while dirty buffers retain their text and offer comparison.

### Desktop server connection

- Exchange an existing tracked Markdown note manually: send explicit saves, receive verified updates and keep typing while the network waits. Select a conflict version or save a separate copy; retained alternatives, unknown outcomes and partial progress remain recoverable.

- Connect a local vault to a selected server and registered server vault from Settings, retain the device secret in system credential storage, and disconnect without changing local notes. Explicit initial upload creates a new server vault; verified snapshot download creates a separate local folder and catches up changes made during transfer. Interrupted operations can resume without merging existing folders. Automatic bidirectional exchange remains unavailable.

### Server access

- Enable the authenticated API explicitly with a selected HTTPS public origin and a loopback backend behind TLS. Preserve health-only local/LAN configurations by default.
- Sign in with the locally initialized owner, use secure browser cookies with CSRF and origin checks, expire idle/old sessions, and revoke them on logout.
- Issue and revoke independent device secrets from the owner's browser session; native bearer credentials cannot administer other credentials.
- Read owned vault/file metadata, exact current and historical content, submit revision-checked operations and retrieve journal pages through the existing durable coordinator.
- Bound requests, connections, workers, login attempts and authenticated request frequency. Close stalled connections, drain admitted writes, and correlate generic failures without logging credentials or note content.
- Vault provisioning/import, uploads, subscriptions and desktop synchronization remain future workflows.

### Server foundation

- Add coordinated server storage operations for revision-checked create, update, rename, and recoverable delete, preserving exact bytes and immutable history.
- Recover recorded writes after process interruption before serving; commit metadata, one journal event, and the saved outcome together. Return existing outcomes for identical retries and reject operation/group ID reuse.
- Serialize file/history/journal reads with writes, enforce owner/device/vault access, and reject occupied destinations and filesystem aliases before publication. Authenticated HTTP access is explicitly enabled through a configured HTTPS origin.

- Build aether-server independently of the desktop app. Choose a local computer, home server, or VPS with configurable IPv4/IPv6 bind and a dedicated data directory; no provider account is required.
- Initialize one owner locally before network startup, with hidden password confirmation and Argon2id password hashing. Refuse repeated bootstrap.
- Separate current files, history, staged uploads, and durable SQLite metadata; apply versioned, checksummed transactional migrations.
- Hold an operating-system writer lock for the data directory and refuse concurrent administrative/server processes.
- Expose health/readiness without serving the data directory. Drain health requests and finish storage checks during graceful shutdown.
- Detect changed, missing, renamed, unregistered, and unsafe server files. Persist an integrity block; explicit offline recovery clears it only after recorded content and paths match, preserving identities.
- Document deployment choices, configuration, local administration, recovery, and the session/device credential design for the next access stage. Add isolated server checks and Linux/macOS CI.

### Desktop and browser preview

- Start the browser shell without loading the desktop adapter, native subscriptions, or window management. Hide native window controls and clearly identify preview mode and desktop file access.
- Gate local folder selection, vault creation/switching, file-manager commands, external media loading, and Canvas polling through environment capabilities.
- Return a localized explanation for direct calls to unavailable browser operations; never simulate successful file reads or saves.
- Filter events from other vaults, stop delivery after subscription disposal, and clean up registrations that complete late.
- Ignore close confirmations that finish after their guard is disposed. Recheck running operations before closing and persist recovery drafts before destroying the window.
- Preserve explicit Markdown/Canvas saves, revisions, BOM/newlines, typing during Save, draft recovery, and existing storage keys across service extraction.

### Service architecture

- Define all 44 operations in an explicit shared ServiceApi while preserving public services/api imports and existing IPC contracts.
- Extract IPC into desktop.ts, shared models into contracts.ts, environment selection into environment.ts/runtime.ts, window actions into host.ts, subscriptions into events.ts, and unavailable-operation rejection into preview.ts.
- Select the environment once with immutable capabilities; never switch transport during an operation. Components/hooks no longer import Tauri window/event directly.
- Document subscription disposal and stale-result rules separately from future network cancellation. Stopping an IPC wait does not cancel an already-submitted filesystem write.

### Synchronization contract

- Add the independent aether-protocol Rust package at 0.1.0, TypeScript types, and validating codecs for minimal wire version 1, without connecting them to the running app yet.
- Define owner, vault, device, file, operation, atomic-group, epoch, and upload identities. Server IDs neither automatically replace local paths nor grant access.
- Represent server revisions/journal positions as exact signed-64-bit decimal strings. Separate hashes from revisions and represent exact content through inline base64 or a staged-upload reference.
- Specify collision-safe create, revision-checked update/delete, and rename with optional content to repair the moved file's own links. Atomic groups combine changes to different files.
- Define committed/rejected outcomes, live/tombstone states, body/group limits, portable path syntax, and validation of unknown fields, optional fields, Unicode, and incompatible versions.
- Enforce retries with unchanged operation identity/body, reject ID reuse with different content, retain full results for at least 90 days from commit, and require reconciliation after result expiry in server storage. Client transport and synchronization remain future work.
- Specify contiguous atomic-group journals, epochs, fixed pagination fences, and expired-cursor recovery. Acknowledging one's own write does not skip unseen changes from other devices.
- Define typed access, conflict, version, cursor, epoch, limit, quota, upload, retry, and availability errors with client recovery rules.

### Tooling and documentation

- Add an independent root Cargo workspace/lockfile while retaining existing Tauri host/core workspaces, lockfiles, and core location. Protocol package versions are independent of application versions.
- Share JSON fixtures across Rust/TypeScript serialization and validation, covering valid messages and malformed fields, revisions, paths, versions, content, and journal pages.
- Add CI checks for the new Rust workspace and npm run test:protocol. Include fixtures in formatting; audit protocol package/root-lock version consistency and generated-target exclusion.
- Add a detailed bilingual staged plan, existing-boundary investigation, capability matrix, lifecycle rules, protocol specification, and stage 1 acceptance record; update architecture and contributor guidance.

Network login, note HTTP APIs, the HTTP service adapter, cross-device synchronization, and server-backed web editing remain unimplemented. The server currently exposes health/readiness only; standalone local use remains available.

## 1.3.0 - 2026-11-30

- Add quoted phrases, Boolean groups, exclusions, path/file/tag/property conditions, line/block/section scopes, task queries and bounded regular expressions to vault search. Migrate the disposable index without rewriting notes.
- Reset search pagination on vault/index changes, clear unrelated results after query errors and show matching-line excerpts for advanced queries.
- Speed up graph pointer picking with a spatial index and yield during initial layout preparation.
- Preserve exact large YAML integers during template merging, validate unfinished/oversized metadata and support .markdown template files and titles.
- Ignore stale template and anchor-navigation results after context changes, and preserve newer drafts while close confirmation is pending.
- Align line numbers with editor text and synchronize the application and aether-core release versions.

## 1.2.3 - 2026-11-29

- Split workspace, canvas, graph, settings, properties, editor configuration and reading rendering into focused modules while preserving portable vault files and recovery drafts.
- Save canvas files only on explicit commands. Add a canvas context menu for saving, reloading, undo and redo; create canvases with collision-safe default names and inline explorer renaming.
- Edit connection labels directly on the line and toggle start/end arrows independently. Fix endpoint reconnection and remove rectangular SVG focus outlines.
- Preserve Windows cloud-file attributes during atomic saves, recognize verified cloud placeholders without allowing junction escapes, and retry temporary file locks with revision checks.
- Restore the real note title after a rejected rename and open context menus without automatically highlighting the first item.

## 1.2.2 - 2026-11-26

- Use the Constellation icon for the Windows installer and uninstaller, and notify Windows Shell to refresh application icons after installation or upgrade without deleting icon caches or restarting Explorer.
- Include a versioned portable Windows executable in release build artifacts alongside the installer; retain universal macOS DMG and portable application archives.
- Document Conventional Commits and a fixed English-then-Russian release template, requiring all four distributions and verified SHA-256 checksums.

## 1.2.1 - 2026-11-26

- Replace the default green-tinted workspace with graphite light and dark themes, including matching code colors, selections and appearance previews.
- Add the Constellation logo and a frosted glass desktop icon with a blurred knowledge graph inside the tile. Update Windows, macOS and browser icon assets.
- Keep custom appearance choices and recognize the previous graphite preset when matching code colors. Resetting the palette restores the new graphite default.
- Refresh the English and Russian documentation and screenshots using isolated synthetic vaults, with checks for personal paths and account names.

## 1.2.0 - 2026-11-25

- Add syntax highlighting and tinted code blocks in Source, Live Preview, and Reading. Supported languages include JavaScript, TypeScript, JSON, HTML, CSS, and Python.
- Configure syntax-aware indentation and choose an indent size of 2, 4, or 8 spaces.
- Offer 19 named presets for both workspace appearance and code blocks, with a live Python code preview and options to match the workspace or the syntax palette.
- Match selected text and highlighted occurrences to the current workspace palette.

## 1.1.0 - 2026-11-24

- Split the editor into two tab groups by dragging a tab onto either half, move tabs between strips, and resize or merge the groups.
- Restore group membership, tab order, selected files, focus, width and recovery drafts with each vault session.
- Open the same Markdown note in both panes with a shared draft and undo history, independent cursors, scrolling and modes.
- Add arrow-key, Home and End tab navigation, continuous drag-edge scrolling, clearer focus and valid-drop feedback, and double-click equal pane widths.
- Keep property commands bound to their originating pane and transfer graph focus through keyboard navigation.

## 1.0.2 - 2026-11-24

- Fit Mermaid diagrams to the note width and show their full height without internal scrolling in Live Preview and Reading mode.
- Remove the diagram frame and use the note background in both themes.
- Refine flowchart nodes and connectors and update their colors when the application palette changes.

## 1.0.1 - 2026-11-08

- Keep Live Preview blocks within the visible editor width when line wrapping is disabled, instead of centering them relative to the longest source line.
- Fix Windows note and attachment renames in iCloud folders by using native exclusive moves instead of hard links, preserving collision protection and journaled recovery.

## 1.0.0 - 2026-11-07

- Add portable JSON Canvas boards with text, note and media cards, connections and groups.
- Edit shared note drafts on the board; convert text cards to Markdown notes and import dropped files.
- Autosave boards with revision checks and recovery drafts. Update canvas file and group background references through journaled renames.
- Add selection rectangles, snapping, clipboard operations, resizing and undo/redo.
- Unify file menus and support per-vault custom file and folder icons.
- Display default file/folder icons, adapt text selection to the palette, and use custom settings dropdowns.

## 0.4.0 — 2026-11-05

- Add a settings window with editor typography, default note mode, and startup choices for the last note, a selected note, or recent files.
- Add system appearance, theme previews, custom accent colors, palette presets, interface density, and adjustable dividers.
- Reorder note, image, and graph tabs by dragging or with the keyboard. Restore their order and use an optional overflow list.
- Open links in the current or a new tab while keeping tabs with unsaved drafts open.
- Choose an attachment folder and link format or follow the vault's Obsidian settings.
- Reassign shortcuts, check conflicts, cancel recording, and restore defaults for one or all commands.
- Improve narrow dialogs, search results, note properties, and the links panel. Keep horizontal scrolling within reach on long unwrapped notes.

## 0.3.0 — 2026-11-01

### Graph and navigation

- Explore connected notes in graph tabs, with search, filters, communities and saved graph settings.
- Improve node dragging, layout, zoom-dependent labels and graph interaction.
- Fix immediate note creation and preserve graph tabs during workspace restoration.
- Add native macOS window controls and rounded window corners.
- Include a portable synthetic demonstration vault with 500 English Markdown notes and sample attachments.

### Downloads

- Add release builds for Windows x64 and universal macOS (Apple Silicon and Intel).
- Builds are unsigned; macOS releases are provided for testing and are not notarized.

## 0.2.0 — 2026-10-30

### Writing and connected notes

- Edit Markdown tables inside the note, with row/column plus controls, right-click actions, formatted cell previews and wrapping. Supported tables inside callouts and lists retain their prefixes.
- Edit YAML properties inline: choose a type from its icon, rename fields, use value suggestions and edit lists as chips. Explicit vault-wide type changes preserve unrelated Obsidian settings.
- Insert templates using the configured Obsidian template folder, title/date/time variables and a single undo step. Existing property values are preserved.
- Fold headings and lists. Preview linked notes and heading/block fragments, including unsaved open buffers; embed notes with relative attachments and bounded recursion.
- Support aliases, comments, highlights, callouts, named and inline footnotes, and undoable tasks in supported editing contexts.

### Attachments and rendering

- Import dropped files and pasted images while respecting supported Obsidian attachment preferences and collision-safe naming.
- Show images, audio, video and PDF directly in the note. PDF includes search, text selection, password entry and read-only annotation text.
- Load supported external images/direct media explicitly. Render passive HTML through an allowlist while keeping executable content restricted.

### Interface

- Switch between English and Russian without replacing note buffers or resetting editing history; the preference persists locally.
- Use a compact search/replace panel with navigation icons, case/whole-word/regex toggles, equally sized fields and responsive layouts.
- Scroll the editable filename with the note in Source, Live Preview and Reading.
- Refresh English/Russian documentation with matching interface screenshots and technology-version badges.

### Compatibility and downloads

Notes and attachments remain ordinary vault files. The existing application identifier and storage keys are retained. Saving original Markdown remains explicit; drafts and vault-local trash are separate recovery mechanisms.

The release targets Windows x64 and requires Microsoft Edge WebView2 Runtime. Downloads include a standalone executable, an NSIS installer and SHA-256 checksums. Binaries are unsigned. No automatic updater, synchronization service or Obsidian plugin runtime is included; macOS/Linux are unvalidated.

## 0.1.0 — 2026-10-25

First public preview: local vaults, three writing modes, links, search, attachments, math/diagrams, tabs, themes, draft recovery and recoverable file operations.
