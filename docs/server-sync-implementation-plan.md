# Aether: detailed server, web editor, and synchronization plan

[Русский](server-sync-implementation-plan.ru.md) · [Original concept](server-sync-plan.md) · [Architecture](architecture.md)

Status: implementation plan. Checkboxes track task completion: stages 1–7 and sections 8.1–8.2 are complete within their documented verification limits; section 8.3 remains future work. Development uses `codex/dev-server-sync`. This plan does not authorize commits, server publication, or an application release.

## 1. Intended outcome

One owner connects several computers to a private server and opens the same notes in a browser. Each desktop keeps a complete ordinary folder of Markdown and attachments and works without a connection. Explicitly saved changes transfer automatically when connected. Server connection remains optional; existing local vaults work independently.

The server holds the agreed published version, history, and change log. It must not overwrite independent local changes. Unsaved text remains a device draft. Real-time collaboration, public links, multiple users, end-to-end encryption, and offline web are outside the first version.

## 2. Sequence and milestones

| Stage | Scope                                | Verifiable result                                                     |
| ----- | ------------------------------------ | --------------------------------------------------------------------- |
| 1     | Contracts and environment separation | Desktop behavior remains intact; shared shell starts without Tauri    |
| 2     | Server, access, and durable writes   | Authorized save produces file, revision, history, and event           |
| 3     | Minimal web editor                   | Browser supports sign-in, opening, editing, and saving a note         |
| 4     | First desktop connection             | One note transfers both ways while local edits remain protected       |
| 5     | Offline operation and recovery       | Queue survives disconnection and restart without losing changes       |
| 6     | Multiple devices and conflicts       | Two desktops and web converge; independent versions remain selectable |
| 7     | Complete vault                       | Attachments, folders, deletion, renames, links, and Canvas work       |
| 8     | Deployment and operation             | Documented installation, upgrades, backup, and restoration work       |

Milestone I covers stages 1–3: minimal web editing. Milestone II covers stages 4–6: verified note synchronization. Milestone III covers stages 7–8: a candidate for regular use. Each requires completed verification, not merely visible controls.

Task order may change after code inspection. Conflict protection, journaling, and access control cannot wait for the final UI. Maintain a minimal server build and isolated test fixtures from stage 2; stage 8 completes operational readiness.

## 3. Shared rules and boundaries

- [ ] Original local Markdown changes through an explicit user save; applying an incoming saved version is a separate synchronization operation.
- [ ] Exclude drafts, window state, secrets, local indexes, queues, trash, and transaction journals from ordinary file transfer.
- [ ] Keep file IDs and exchange metadata outside Markdown; preserve exact bytes, BOM, and line endings.
- [ ] Distinguish local filesystem revisions, server revisions, content hashes, journal sequence, and server epoch.
- [ ] Route every server write through one mechanism shared by HTTP, web, and desktop operations.
- [ ] Validate paths and vault scope in Rust; HTTP provides no arbitrary filesystem access.
- [ ] Preserve current buffers, selection, undo, scrolling, and focus across incoming changes and editor modes.
- [ ] Maintain English/Russian strings, including accessible names and errors.
- [ ] Use temporary vaults and separate profiles only; keep personal vaults away from experimental servers.

## 4. Stage 1 — application preparation and protocol

### 1.1. Inspect existing boundaries

- [x] Inventory `src/services/api.ts`: read, save, tree, search, links, attachments, renames, settings, and system actions.
- [x] Find all static/dynamic Tauri imports, including events, window close, folder selection, external links, and platform checks.
- [x] Trace save through buffer snapshot, IPC, filesystem revision, acknowledgement, and workspace reconciliation.
- [x] Describe draft storage, recovery keys, vault identity, and stale-result handling.
- [x] Inspect core operations, rename journals, and concurrent filesystem access before designing server coordination.

Results: [existing boundaries investigation 1.1](server-sync-stage-1-1.md). This completes investigation, not adapter implementation.

### 1.2. Environment contract

- [x] Define the service interface and desktop/web capability matrix; hide or explain unsupported actions.
- [x] Preserve public `api.ts` imports; extract IPC into `desktop.ts` and subscriptions into an event adapter; reserve `web.ts` for the HTTP implementation in stage 3.
- [x] Separate platform actions from document operations; web must not invoke native folder selection or window controls.
- [x] Choose the adapter once at startup rather than switching during an operation.
- [x] Define request/subscription cancellation on note, vault, account, and editor lifecycle changes.

Results: [environment contract and desktop adapter 1.2](server-sync-stage-1-2.md). The `web.ts` HTTP implementation belongs to web-editor integration in stage 3.

### 1.3. Minimal exchange specification

- [x] Define owner, vault, device, file, operation, and operation-group identities.
- [x] Specify create-if-absent, update-if-revision-matches, and delete-if-revision-matches.
- [x] Define request envelopes: protocol version, vault, operation ID, base revision, and content or verified upload reference.
- [x] Define save results, conflicts, access denial, incompatible versions, rescan requirements, limits, and transient errors.
- [x] Define operation-ID uniqueness and result retention. Reject the same ID with a different body; do not silently acknowledge an expired unknown outcome.
- [x] Define epoch/sequence cursors, event ordering, pagination, and expired journal behavior.
- [x] Select generated contracts or shared serialized fixtures checked by both Rust and TypeScript.
- [x] Introduce minimal `aether-protocol` now so server and client share types from the start.
- [x] Document new Cargo workspace boundaries, independent builds, and lockfiles; preserve existing core placement and workspaces unless a separate migration is necessary.

Results: [minimal exchange protocol v1](sync-protocol.md), Rust package `crates/aether-protocol`, TypeScript codec `src/protocol`, and shared `fixtures/protocol/v1.json`. This is a validated contract, not a running server or synchronization engine.

### 1.4. Verification and exit

- [x] Run frontend tests and production build after adapter extraction.
- [x] Start the shared browser shell without native Tauri APIs.
- [x] Verify desktop saves, draft restoration, and close handling with an isolated profile.
- [x] Test protocol fixtures for optional fields, unknown values, malformed revisions, and incompatible versions.

Exit: desktop behavior is preserved, browser startup requires no native API, and the contract supports stage 2.
Results: [stage 1 acceptance](server-sync-stage-1-4.md). Desktop, browser preview, and shared protocol fixtures are verified; stage 2 server work follows.

## 5. Stage 2 — server, authorization, and durable writes

### 2.1. Skeleton and storage

- [x] Add independently built `server/`, address/data-directory configuration, health endpoint, and graceful shutdown.
- [x] Implement first-owner bootstrap before network use; prevent reclaiming an initialized server.
- [x] Select maintained password hashing, browser sessions, and revocable device credentials; do not invent cryptography.
- [x] Separate current files, history, temporary uploads, and metadata; never expose the data directory as arbitrary static files.
- [x] Add versioned SQLite migrations for vaults, devices, files, revisions, tombstones, operations, groups, history, and events.
- [x] Enforce one active writer process per data directory. A second process fails startup; multiple server instances are outside v1.
- [x] For v1, prohibit direct editing of server files while running. Detect inconsistencies, block affected operations, and provide recovery rather than silently reassigning identity.

Results: [server administration and deployment choices](server.md), [section 2.1 verification](server-stage-2-1.md). Hosting is user-selected; network note APIs and synchronization remain future work.

### 2.2. Unified write mechanism

- [x] Use scoped `aether-core` reads/writes instead of duplicating file rules in handlers.
- [x] Coordinate concurrent vault changes and define multi-file lock ordering.
- [x] Validate authorization, request shape, operation ID, base revision, path, limits, and hash before publication.
- [x] Persist intent, staged files, and previous content before replacing current files.
- [x] Specify preparation, filesystem application, metadata/history/event commit, result publication, and cleanup.
- [x] Define visibility and recovery for every intermediate state; SQLite transactions alone do not make filesystem changes atomic.
- [x] Complete or safely roll back interrupted operations before accepting requests after startup.
- [x] Persist operation outcomes for retries, including lost HTTP acknowledgements.
- [x] Publish events only for completed writes; server readers see consistent state.
- [x] Keep disposable indexes separate from durable file identity, history, and synchronization metadata.

Results: [storage operations, commit/restart states, and limitations](server-writes.md), [section 2.2 verification](server-stage-2-2.md). Real process-kill checks cover each write boundary. This completes the Rust storage mechanism; HTTP access/credential issuance is section 2.3. Section 2.4 adds authenticated HTTP acceptance and bounded Linux ENOSPC checks; physical power-loss and Windows/NTFS full-disk certification remain operational verification.

### 2.3. Access and diagnostics

- [x] Authorize every endpoint, including files, history, attachments, and subscriptions.
- [x] Implement secure browser cookies, CSRF/origin checks, login limits, and documented session expiry.
- [x] Bound request size, concurrency, duration, and rate; errors must not disclose another vault's existence.
- [x] Redact credentials, authorization headers, and note contents from logs; correlate failures by request ID.
- [x] Use an isolated test deployment first; external deployment requires HTTPS and stage 8 controls.

Results: [authenticated routes, session policy, limits, and diagnostics](server-access.md), [section 2.3 verification](server-stage-2-3.md). Tests run only on isolated loopback servers. External deployment, web editing, vault provisioning/import, uploads, subscriptions, and desktop synchronization are not claimed.

### 2.4. Verification and exit

- [x] Test save, stale-revision rejection, and identical operation retry.
- [x] Kill the process at each commit boundary and compare file, revision, history, and journal after restart.
- [x] Test disk-full, permission denial, and retries after lost responses.
- [x] Test traversal, symlinks, foreign vault IDs, revoked devices, and malformed bodies.

Exit: an authorized client durably saves one note; crashes and retries neither lose content nor duplicate events.

Results: [section 2.4 acceptance and reproduction](server-stage-2-4.md). Full-filesystem checks use actual ENOSPC on a separate 32 MiB Linux tmpfs; access denial uses a real Windows sharing lock. This does not certify physical Windows/NTFS disk exhaustion or power loss. Web editing, synchronization, and external deployment remain later stages.

## 6. Stage 3 — minimal web editor

### 3.1. Access and navigation

- [x] Add sign-in/out, session expiry handling, and vault selection.
- [x] Implement HTTP tree, read, create, save, and minimal rendering/link-resolution support.
- [x] Scope browser state and drafts by server, owner, vault, and file; keep desktop keys intact.
- [x] Define safe retention of unsaved text on logout and recovery only for its original owner.
- [x] Initially expose note navigation and editing; unsupported attachments, graph, and Canvas must not appear functional.

Results: [section 3.1 verification](server-stage-3-1.md) and [browser editor guide](browser-editor.md). Browser access requires a registered vault and frontend hosting at the same HTTPS origin as the API. Saves and incoming updates are covered in section 3.2; desktop synchronization remains later work.

### 3.2. Saves and incoming changes

- [x] Save only on explicit command, sending a buffer snapshot and expected server revision.
- [x] Acknowledge only the submitted snapshot; text entered during the request remains modified.
- [x] Preserve local content on conflict and offer server-version retrieval/comparison.
- [x] Add change notifications and journal catch-up on reconnect; notifications are hints, not the durable source.
- [x] Protect dirty buffers; apply clean-buffer updates through existing editor lifecycle rules.
- [x] Restore drafts after network errors, session expiry, and reload; report browser storage failures.
- [x] Preserve HTML, SVG, Mermaid, external-resource, and CSP restrictions; arbitrary server URL fetching is excluded here.

Results: [section 3.2 verification](server-stage-3-2.md). Change detection uses periodic HTTPS journal polling; push subscriptions are not implemented. Overall exit acceptance in 3.3 remains separate.

### 3.3. Verification and exit

- [x] Test sign-in, vault selection, open, edit, save, and reopen.
- [x] Test two tabs, stale responses after note switching, and session expiry during save.
- [x] Verify text recovery, keyboard use, narrow layouts, themes, and localization.

Results: [section 3.3 verification](server-stage-3-3.md). Stage 3 exit acceptance is complete; desktop connection remains stage 4.

Exit: real-server browser editing works and failures preserve typed text. This is milestone I.

## 7. Stage 4 — first desktop connection

### 4.1. Connection and local exchange state

- [x] Add `aether-sync` using the protocol and safe core operations; keep HTTP/authentication out of the core.
- [x] Add server address, device registration, vault selection, and disconnect controls.
- [x] Store device secrets in the OS credential store, not plain configuration.
- [x] Scope the local exchange database to device, server, and vault; define moved/copied-folder behavior.
- [x] Persist base versions, outbound queue, downloads, conflicts, and inbound application records with migrations.
- [x] Introduce a minimal durable queue now; stage 5 expands offline and recovery behavior.

Results: [section 4.1 verification](server-stage-4-1.md). Connection and local state are ready; file transfer remains in 4.2–4.3.

### 4.2. Initial transfer

- [x] Offer explicit upload into a new server vault and download into a new local folder.
- [x] Use a fixed-cursor snapshot and manifest; retain its required data until completion or explicitly expire the snapshot.
- [x] Validate lengths/hashes, stage downloads, and publish only verified files.
- [x] Catch up from the snapshot cursor so changes during download are retained.
- [x] Initially reject implicit merging of populated folders; preserve existing files and offer another folder.

> Results: [section 4.2 verification](server-stage-4-2.md). Initial transfer is ready; bidirectional exchange belongs to 4.3.

### 4.3. One-note bidirectional exchange

- [x] Durably enqueue explicit local saves and recover the gap between file write and queue insertion.
- [x] Send the server base revision, not the local filesystem revision.
- [x] Check current local file and pending edits before applying an incoming version.
- [x] Preserve both independently changed versions immediately, even with a basic conflict UI.
- [x] Never replace dirty buffers or acknowledge text typed after the saved snapshot.
- [x] Avoid echoing inbound changes using provenance and verified state, not just watcher suppression.
- [x] Advance the cursor only after durable file application or durable conflict preservation with its content.

> Results: [section 4.3 verification](server-stage-4-3.md). Manual one-note exchange is ready; exit acceptance remains in 4.4.

### 4.4. Verification and exit

- [x] Exercise desktop A → server → browser → desktop A with one Markdown note.
- [x] Type during sending and receiving; verify buffer, undo, and subsequent save behavior.
- [x] Restart between local write, enqueue, and incoming file application.

Exit: one note transfers both ways; conflicts and restart never cause unconditional overwrite.

Results: [section 4.4 verification](server-stage-4-4.md).

## 8. Stage 5 — offline queue and recovery

### 5.1. Queue state machine

- [x] Define prepared, queued, sending, outcome-unknown, acknowledged, conflict, and permanent-error transitions.
- [x] Retry unknown outcomes using the original operation ID; later edits receive new IDs and correct dependencies.
- [x] Order dependent file changes; define parallelism for independent files.
- [x] Coalesce edits only when safe; never replace the body of an operation with an unknown server outcome.
- [x] Add backoff/jitter, pause, manual retry, and request cancellation on server/vault changes.
- [x] Distinguish transient failure, invalid credentials, conflict, incompatible version, and quota; avoid endless retries of permanent errors.

Results and policy: [queue states and recovery](server-stage-5-1.md). FIFO is serialized across files; compaction and parallel workers are disabled. Exchange remains manual.

### 5.2. Reconciliation and external edits

Completed: [reconciliation and external edits](server-stage-5-2.md). Saved-file observation, resumable snapshot reconciliation, epoch changes and device-revocation handling are implemented and verified.

- [x] Scan at startup and periodically; watcher events accelerate detection but are not authoritative.
- [x] Handle partial external writes and recheck stability before enqueueing; do not immediately upload a truncated intermediate file.
- [x] Queue externally saved changes without introducing implicit saving of Aether buffers.
- [x] On expired cursor, reconcile a fresh snapshot against bases and queue without dropping pending operations.
- [x] On restored-server epoch changes, reconcile while preserving newer local versions.
- [x] Resume interrupted transfers; clean temporary data only after checking active references.
- [x] Show local, connecting, syncing, offline, paused, conflict, and error states with pending counts and useful explanations.
- [x] Device revocation stops exchange without deleting local files or drafts.

### 5.3. Verification and exit

Verified: [queue and reconciliation acceptance](server-stage-5-3.md). The matrix records offline recovery, duplicate and interrupted exchange, client storage failures and older-server restoration, including the limits of capacity testing.

- [x] Test long offline periods, repeated saves, restart, and reconnection.
- [x] Test lost responses, retried requests, duplicate events, missing notifications, and interrupted journal pagination.
- [x] Test client disk-full, read-only files, Windows sharing locks, and local database failures.
- [x] Restore an older server backup while local changes remain pending.

Exit: queue and reconciliation survive outages and crashes; errors remain visible and saved content is recoverable.

## 9. Stage 6 — multiple devices and conflicts

### 6.1. Conflict rules

- [x] Define decisions for equal content, independent edits, edit/delete, rename/edit, and competing target paths.
- [x] Acknowledge identical bytes without unnecessary conflict copies; a matching name does not establish identity.
- [x] Preserve base, local, and server content with revisions/provenance beyond notification dismissal.
- [x] Offer two-way comparison when no common base exists; do not claim three-way merging without one.
- [x] Resolve through a new operation against the current revision; preserve prepared output if the server changes again.
- [x] Restore historical versions as new changes rather than rolling revision numbers backwards.

See [stage 6.1 rules and verification boundaries](server-stage-6-1.md).

### 6.2. Resolution interface

- [x] Add a conflict list, note navigation, comparison, and clear version origins.
- [x] Offer keep-local, keep-server, keep-both, and manual merge actions.
- [x] Preserve displaced content in history/conflict storage before replacement; editor undo is insufficient backup.
- [x] Open manual merges in a recoverable buffer and require explicit save.
- [x] Reconcile queue, base, file, tabs, and cursor after resolution; remove causes of repeated identical conflicts.
- [x] Allow unrelated notes to synchronize; define blocking behavior for dependent groups.

See [stage 6.2 workflows and verification boundaries](server-stage-6-2.md).

### 6.3. Verification and exit

- [x] Test sequential and simultaneous edits on two desktops and web.
- [x] Test resolution after restart, a new conflict during selection, and revocation during exchange.
- [x] Exercise A offline → A/B edit → web edits again → A reconnects → all versions remain accessible → resolution reaches everyone.
- [x] Vary reconnection order; after editing stops, compare manifests and verify queue termination.

Exit: two desktops and web converge after resolution, with displaced text recoverable. This is milestone II.

See [stage 6.3 acceptance matrix and evidence boundaries](server-stage-6-3.md).

## 10. Stage 7 — attachments, folders, and complete web

### 7.1. Attachments

- [x] Add bounded uploads with IDs, temporary storage, size/hash checks, and resumability or a documented safe retry.
- [x] Publish files/referencing operations only when required content is ready; interrupted uploads leave no visible broken entry.
- [x] Preserve current import limits; server limits do not silently override desktop constraints.
- [x] Resolve name collisions safely or report conflicts; never overwrite another attachment.
- [x] Authorize image/PDF/audio/video delivery, validate MIME, use safe headers, and support necessary range reads.
- [x] Preserve active HTML/SVG and PDF-action restrictions; public file URLs must not bypass authentication.
- [x] Undoing markup insertion does not delete attachments; only proven abandoned staged uploads are collected separately.

### 7.2. Filesystem operations

- [x] Synchronize folder creation/deletion, empty folders, and file tombstones; define directory identity.
- [x] Keep file IDs for confirmed renames; ambiguous external renames require explicit handling rather than arbitrary identity assignment.
- [x] Group rename and link updates with base-revision checks for every affected file.
- [x] Publish whole groups on the server; stage/validate incoming groups and recover interrupted client application.
- [x] A local edit in one member blocks silent partial application; persist a group conflict with completion/retry actions.
- [x] Handle case collisions, case-only renames, Unicode, Windows reserved names, trailing dots/spaces, and path-length limits.
- [x] Test folder renames with assets, empty folders, open notes, wiki/Markdown links, aliases, headings, and block references.
- [x] Align deletion with recoverable local trash and server history; tombstone collection accounts for old devices and full reconciliation.
- [x] Add explicit populated-folder merge previews: new, equal, differing, incompatible, and potentially deleted files; apply only after selection.

Implemented behavior, limits and recovery: [filesystem exchange](server-stage-7-2.md).

### 7.3. Complete web features

- [x] Connect search, backlinks, links, anchors, and embeds through shared core rules and authorized APIs.
- [x] Add graph after index/event support; indexes remain rebuildable and never replace files.
- [x] Add Canvas and embedded note editing using the shared editor registry and save rules.
- [x] Synchronize only explicitly allowed attachment settings and `.obsidian/`/`.aether/` settings, never entire metadata directories.
- [x] Separately choose client fetching or a server proxy for external resources; proxies require SSRF, redirect, DNS, and limit design first.
- [x] Share file formats/link rules across desktop/web while retaining platform-specific system actions.

Behavior, portable-setting allowlist, bounds and external-resource policy: [browser workspace](browser-editor.md).

### 7.4. Verification and exit

- [x] Test interrupted/duplicate uploads, bad hashes, limits, and revoked access during download.
- [x] Test concurrent rename/delete/edit, occupied paths, and interrupted group application.
- [x] Measure initial transfer, memory, queue latency, and journal size using a documented large-vault fixture.
- [x] Verify portable vaults on Windows/macOS; do not claim Linux validation without checks.

Evidence, reproducible fixture, measured results and platform limits: [complete-vault validation](server-sync-validation.md).

Exit: supported file types and operations converge, with explicit limitations.

## 11. Stage 8 — deployment, backups, and release readiness

### 8.1. Installation and operational security

- [x] Provide independent server/web builds, a non-root container, persistent volumes, and Compose.
- [x] Document HTTPS reverse proxy, origins, upload limits, subscription timeouts, and secrets outside repository/images.
- [x] Document owner bootstrap, device registration/revocation, access recovery, and server-address changes.
- [x] State supported filesystem/SQLite placement; do not promise network-volume safety without verification.
- [x] Add health/readiness, disk usage, queue age, unfinished-operation diagnostics, and controlled logs without note contents.
- [x] Set quotas and retention for history, operation IDs, tombstones, and uploads, respecting active snapshots/conflicts.

Setup, recovery, retention and actual verification boundaries: [installation and operations](server-deployment.md). Server pending age covers prepared durable operations; client offline queue age remains client-local.

### 8.2. Backups and upgrades

- [x] Implement consistent file/SQLite/history backup using suspended writes or a coordinated snapshot, with manifest and integrity checks.
- [x] Do not copy a live SQLite database as one file while ignoring WAL and related state.
- [x] Document restoration into a clean directory and validate integrity/permissions before serving.
- [x] Change journal epoch on restore; reconcile older clients without discarding newer or pending local content.
- [x] Document migrations, pre-upgrade backup, and previous-version recovery; binary rollback does not undo a schema migration.
- [x] Define desktop/server/protocol compatibility and actionable rejection of incompatible clients.
- [x] Verify access to exported ordinary files without Aether; metadata must not be the sole copy of note text.

Commands, credential review, client reconciliation, compatibility and platform limits: [backup and upgrades](server-backup.md). Windows and Linux backup/restore are exercised; the new macOS workflow remains unverified.

### 8.3. CI and release candidate

- [x] Add protocol, sync, server, migration, and crash-recovery checks while preserving desktop checks.
- [x] Build browser separately from Tauri; run integration checks against a real server with temporary directories.
- [x] Record actual acceptance results and CI references; do not mark unexecuted scenarios complete.
- [x] Maintain matching English/Russian installation, connection, conflict, backup, and upgrade instructions.
- [x] Keep application/core versions synchronized; define separate new-package and protocol version policies.
- [x] Release only with separate authorization, from `main`, under `docs/git-workflow.md`; never release from this development branch.

Local implementation and verification: [acceptance matrix and CI gates](server-release-readiness.md). The updated workflow has not run on GitHub yet. These checkboxes record implemented checks/documentation, not acceptance of milestone III or publication; current macOS backup/restore and Linux browser CI remain pending an authorized push and successful run.

Exit: clean installation, upgrade, and recovery are verified; old clients reconnect without losing local changes. This is milestone III.

## 12. Acceptance matrix

Actual results, platform limitations and pending CI: [current acceptance matrix](server-release-readiness.md#acceptance-matrix). The table below defines required outcomes rather than claiming they have all passed on every platform.

| Scenario                                   | Required outcome                               | First checked |
| ------------------------------------------ | ---------------------------------------------- | ------------- |
| Local note without a server                | Existing save, drafts, and undo remain intact  | 1             |
| Save retry after lost response             | One operation and resulting revision           | 2             |
| Crash between file and SQLite              | Consistent recovery or safe refusal            | 2             |
| Foreign vault, traversal, symlink          | No disclosure or out-of-vault write            | 2             |
| Web session expires during save            | Text survives reauthentication                 | 3             |
| Typing after submitted snapshot            | Later input remains modified                   | 3–4           |
| Change during initial download             | Snapshot plus journal yields current state     | 4             |
| Incoming update with dirty buffer          | Buffer preserved and conflict visible          | 4             |
| Offline, restart, reconnect                | Queue recovered without data loss              | 5             |
| Old cursor/new epoch                       | Reconciliation retains pending versions        | 5             |
| Two desktops and web edit one note         | All versions accessible; resolution converges  | 6             |
| New server edit during resolution          | Prepared merge remains available               | 6             |
| Delete/edit, rename/rename, path collision | No silent winner                               | 6–7           |
| Interrupted rename/link group              | No partial published group; recovery available | 7             |
| Interrupted/bad/oversized attachment       | No broken published file                       | 7             |
| Windows/macOS naming collisions            | Predictable refusal or explicit resolution     | 7             |
| Restoring an older backup                  | Newer local content survives                   | 8             |
| Device revocation                          | Transfer stops; local files remain             | 4–8           |

## 13. Verification order and change size

1. Implement a coherent scenario in small changes: types, backend, adapter, workspace/UI, error handling, and verification.
2. Use `npm test` and `npm run build` for frontend behavior; documentation requires formatting and link review.
3. Run core checks with `cargo test --locked --manifest-path src-tauri/crates/aether-core/Cargo.toml`; add explicit workspace commands for new packages.
4. For desktop integration, prepare the matching isolated test build and relevant `npm run test:e2e` scenarios under `native-testing.md`.
5. Inspect real UI for visual changes, long names, narrow windows, keyboard navigation, themes, and both locales.
6. Use `npm run format:check` and `npm run repo:check` when relevant; a successful build does not prove data preservation.
7. Move forward after relevant checks pass; repeat broader suites for new changes or unresolved risks.

Close each stage with implemented behavior, actual verification, and remaining limits. Commits, pushes, integration into `main`, and releases require the corresponding user request.

## 14. Decisions to settle before implementation

| Decision                            | Deadline                               | Selection condition                                           |
| ----------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| HTTP runtime, errors, subscriptions | 1–2                                    | Current Rust compatibility, cancellation, limits, testability |
| Rust/TypeScript contract checking   | 1                                      | Automatic drift detection in CI                               |
| New workspaces and lockfiles        | 1                                      | Independent builds preserving existing commands               |
| Write/recovery guarantees           | 2                                      | Failure behavior at every boundary                            |
| Sessions, credentials, bootstrap    | 2                                      | Revocation, login limits, secret-free logs                    |
| Browser draft storage               | 3                                      | Recovery and owner/server separation                          |
| Initial file identity               | 4                                      | IDs outside Markdown, no arbitrary ambiguity resolution       |
| Deduplication/base retention        | Before long offline in 5               | Safe handling beyond retention windows                        |
| Deletions and atomic groups         | Protocol in 1, implementation before 7 | Compatibility with conflicts, recovery, and links             |
| Quotas, retention, operating limits | Before each feature; finalize in 8     | Fixture measurements and safe collection                      |

Estimate schedules after stage 1 investigation and measurement of the first server save. Readiness criteria, rather than calendar dates, determine stage completion.
