# Aether development plan: server, synchronization and web editor

[Русский](server-sync-plan.ru.md)

Status: implementation proposal. The server capabilities and synchronization listed here are not implemented. This plan does not change current note-saving rules or require existing vaults to move to a server.

## 1. Target model

The server stores the primary agreed vault version. Desktop clients retain complete local copies and work offline. The web editor accesses server vaults through a browser. Server connectivity remains optional for local Aether use.

- Notes and attachments remain ordinary files. Service identifiers are not inserted into Markdown.
- Users explicitly save documents; saved changes synchronize automatically.
- Unsaved text remains a device draft and is not replaced by incoming updates.
- The server validates each change's base revision. Server authority does not permit overwriting independent local edits.
- First version: one owner, multiple devices and vaults, and a web editor requiring connectivity.
- Real-time collaboration, public access, multiple-user permissions, end-to-end encryption and offline web use require separate design.

## 2. Monorepository structure

One Git repository contains independently built applications and shared packages. Desktop and web reuse the React interface. Moving the existing core out of its current directory is not a prerequisite.

| Path                            | Responsibility                                                    |
| ------------------------------- | ----------------------------------------------------------------- |
| `src/`                          | Shared React interface, editor, graph, Canvas and workspace state |
| `src/services/api.ts`           | Public typed frontend contract                                    |
| `src/services/desktop.ts`       | Tauri contract implementation                                     |
| `src/services/web.ts`           | HTTP contract implementation                                      |
| `src/services/events.ts`        | Change subscriptions through an environment adapter               |
| `src-tauri/src/`                | Desktop integration and background synchronization wiring         |
| `src-tauri/crates/aether-core/` | Shared file rules, Markdown, links, search and transactions       |
| `crates/aether-protocol/`       | Shared Rust synchronization types and protocol version            |
| `crates/aether-sync/`           | Exchange client, queue, reconciliation and conflicts              |
| `server/`                       | `aether-server`: HTTP, access, history and change journal         |
| `deploy/`                       | Dockerfile, Compose and configuration examples                    |

Dependency directions:

- The Tauri host uses `aether-core` and `aether-sync`.
- `aether-sync` uses `aether-protocol` and safe core file operations.
- The server uses `aether-core` and `aether-protocol`, without Tauri.
- The core does not depend on the server, HTTP, authentication or UI.
- Shared network types do not contain the server database or client queue.

New packages require explicit Cargo workspace, lockfile, CI and version-check configuration. Existing lockfiles and build commands remain until a separately verified migration.

## 3. Data storage

| Data                  | Location and properties                                                 |
| --------------------- | ----------------------------------------------------------------------- |
| Current server files  | Ordinary vault directories                                              |
| Server metadata       | SQLite: identifiers, revisions, devices, journal and sessions           |
| History               | Previous contents and deleted files                                     |
| Search index          | Separate rebuildable data                                               |
| Local files           | Ordinary desktop vault directory                                        |
| Local synchronization | Durable database of queued operations, base versions and journal cursor |
| Drafts and interface  | Separate local state using existing storage keys                        |

The synchronization database and history are not caches. Server backups must consistently include files, metadata and history.

Synchronization uses an explicit allowlist. Caches, secrets, local databases, drafts, window state, server transaction journals and trash stores are not copied as ordinary files. Selected `.obsidian/` and `.aether/` settings require explicit rules; neither directory is synchronized wholesale automatically.

## 4. Protocol invariants

- A file has a stable ID, path, server revision and hash of its exact bytes. BOM and line endings are preserved.
- Each change includes an operation ID and expected base revision. Repeating a request returns the same outcome without applying it twice.
- The journal has a monotonic sequence within each vault. Notifications are hints; the journal supplies missed changes.
- Deletions retain versioned records. An expired cursor triggers full reconciliation while preserving outgoing edits.
- Web and desktop changes use one server mutation mechanism for writing, history and journaling.
- Multi-file operations, including link updates during rename, publish as consistent groups.
- Durable intent records and repeatable completion recover file/database changes after crashes. A SQLite transaction alone cannot cover filesystem writes.
- Initial snapshots carry a journal position so changes during download are not lost.
- Watchers are supplemented by startup reconciliation and periodic scanning.
- External renames are inferred only with sufficient evidence; ambiguity does not permit arbitrary identity assignment.
- Restoring a server backup changes the journal epoch or explicitly invalidates old cursors by another mechanism.

## 5. Implementation phases

### Phase A. Contracts and environment separation

- [ ] Describe requests, responses, errors, events and the desktop/web capability matrix.
- [ ] Extract the desktop adapter from `api.ts`, preserving component imports.
- [ ] Isolate window functions, native dialogs and Tauri subscriptions.
- [ ] Define Cargo packages and independent builds.
- [ ] Add consistency checks for TypeScript contracts and Rust serialization.

Acceptance: desktop behavior is preserved; the shared interface does not require Tauri in browsers.

### Phase B. Server and shared mutation mechanism

- [ ] Create `aether-server`, configuration, data directory, health endpoint and graceful shutdown.
- [ ] Integrate `aether-core`; do not duplicate filesystem logic in HTTP handlers.
- [ ] Add SQLite migrations, revisions, history and a durable operation journal.
- [ ] Coordinate concurrent operations within each vault.
- [ ] Implement authorized note reads and revision-checked saves.
- [ ] Verify recovery between file writes and metadata commits.

Acceptance: saving produces consistent file contents, revision, history and journal entry; request retries are safe.

### Phase C. Access and web editor

- [ ] Add secure owner bootstrap and password hashing.
- [ ] Implement browser sessions, secure cookies, CSRF protection and login limits.
- [ ] Add revocable device credentials; store desktop secrets in the OS credential store.
- [ ] Authorize every request, attachment and subscription; limit request sizes and rates.
- [ ] Connect the web adapter, login, vault selection and draft recovery.
- [ ] Extend the API with file trees, search, links, rendering, Canvas and attachments.
- [ ] Preserve HTML, SVG, Mermaid and external-resource restrictions; server URL fetching requires separate SSRF protection.
- [ ] Add server events and handling for disconnections and expired sessions.

Acceptance: web opens and saves server notes; connectivity and authentication failures preserve entered text.

### Phase D. Protocol and initial transfer

- [ ] Create `aether-protocol`: operations, revisions, cursors, errors and version compatibility.
- [ ] Implement device registration, snapshot retrieval and journal reads by cursor.
- [ ] Support uploading a local vault into a new server vault and downloading into a new directory.
- [ ] Preview reconciliation of existing directories; do not overwrite differing files.
- [ ] Handle case collisions, incompatible names, empty directories and OS constraints.
- [ ] Resume interrupted transfers and verify attachment hashes.

Acceptance: the local copy matches the snapshot and subsequent events, including changes made during transfer.

### Phase E. Desktop synchronization

- [ ] Create `aether-sync` with durable queues and base versions.
- [ ] Connect local saves to queue insertion and recover missed operations after crashes.
- [ ] Add push, pull, request retries and retry backoff.
- [ ] Acknowledge cursors after durable local application.
- [ ] Prevent incoming changes from being sent back as new edits.
- [ ] Detect external changes, partial writes and missed watcher events.
- [ ] Support atomic groups for renames and link updates.
- [ ] Add connection settings, status, pause, retry and device revocation.

Acceptance: two desktop clients and web converge after disconnections and restarts.

### Phase F. Conflicts and recovery

- [ ] Acknowledge identical contents without unnecessary conflicts.
- [ ] Preserve both independently modified versions.
- [ ] Add comparison, manual merging and explicit version selection.
- [ ] Handle edit/delete conflicts, competing renames and occupied destination paths.
- [ ] Never replace an unsaved open buffer with incoming file contents.
- [ ] Restore historical versions as new synchronized changes.
- [ ] Define retention for history and deletions, and clean up abandoned uploads.

Acceptance: every conflict preserves user contents and has a complete resolution workflow.

### Phase G. Deployment and release

- [ ] Prepare independent desktop, web and server builds.
- [ ] Add a non-root container, Compose with persistent volumes and an HTTPS reverse-proxy example.
- [ ] Configure CI for existing checks and new server/protocol tests.
- [ ] Document configuration, upgrades, version compatibility and migrations.
- [ ] Implement backups and verify restoration with reconnecting old clients.
- [ ] Update English and Russian documentation; explicitly version new packages while preserving application/core version rules.

Acceptance: documented deployment works, survives restarts and recovers from backup without losing pending client edits.

## 6. Verification

All scenarios use isolated temporary vaults and separate profiles.

- [ ] Regression coverage for local saves, drafts, selection/undo, links and renames.
- [ ] Concurrent edits on two devices and in a browser.
- [ ] Extended offline use, expired cursors, retries and reordered requests.
- [ ] Interrupted uploads, crashes at operation boundaries, disk exhaustion and write failures.
- [ ] Folder renames involving attachments and links; cross-platform case/name differences.
- [ ] Third-party editor changes and direct server-folder edits: either journal through reconciliation or explicitly disallow this mode.
- [ ] Path traversal, symlinks, unauthorized vaults, revoked sessions and invalid attachments.
- [ ] Restoring an old server backup while newer local edits exist.

Frontend checks use `npm test` and `npm run build`; core checks use its own Cargo manifest; desktop integration uses a matching test build and `npm run test:e2e`. New packages receive separate Cargo checks. Documentation receives formatting and link review.

## 7. Delivery order

1. A–B: contracts and server saves with history and journal.
2. C: a working web editor for server vaults.
3. D–F: desktop exchange, offline queues and conflict resolution.
4. G: verified deployment and operation.

The first end-to-end scenario saves one note on desktop, receives it in web, edits it in web, receives the update on a second desktop and preserves both versions after independent edits. File and operation coverage expands afterward; renames and deletions must be validated before declaring synchronization ready.
