# Aether minimal exchange protocol, version 2

[Русский](sync-protocol.ru.md) · [Implementation plan](server-sync-implementation-plan.md) · [Environment boundaries](server-sync-stage-1-2.md)

The `aether-protocol` Rust package and TypeScript codec validate protocol v2 messages. The server uses this contract for [coordinated storage](server-writes.md) and [authenticated HTTP operations and journal pages](server-access.md). The [browser editor](browser-editor.md) uses v2 envelopes for explicit note creation and saving. Bounded attachment uploads and explicit desktop filesystem exchange use the same contract; background synchronization remains a later workflow.

## 1. Encoding and compatibility

Each UTF-8 JSON envelope has required protocolVersion: 2 and message fields. message.type selects hello, operation, operation_result, journal_request, journal_page, or error. Canonical examples are in the [shared fixtures](../fixtures/protocol/v2.json).

- Maximum serialized body size is 2 MiB. Future HTTP handlers must bound bodies before parsing; codecs also enforce this ceiling.
- Unsupported versions are identified before interpreting their fields. Zero, strings, fractional versions, and values outside u32 are invalid.
- Unknown fields, operation variants, and error codes for the current version are rejected. Contract evolution needs an explicit compatibility decision; incompatible emitted shapes get another wire version.
- Optional fields may be absent; explicit null is invalid. JSON member order/whitespace do not define request identity. Senders must not emit duplicate members; JSON parsers retain the last value before typed validation.
- Size/limit fields are JSON numbers. Integral spellings such as 1.0 and 1e0 are accepted as 1; all numeric fields are exactly representable in JavaScript.
- Revisions/journal counters are always strings and must never become JavaScript Number.
- Messages contain no tokens, passwords, absolute local paths, or Markdown-body metadata.

Codecs: [Rust](../crates/aether-protocol/src/lib.rs), [TypeScript](../src/protocol/codec.ts), [TS types](../src/protocol/types.ts). Use decode_json/decodeProtocol for input and encode_json/encodeProtocol for output. Plain serde_json deserialization alone does not perform Envelope semantic validation.

## 2. Identity

| Identity  | Format                  | Purpose                                                    |
| --------- | ----------------------- | ---------------------------------------------------------- |
| Owner     | own_ + 32 lowercase hex | Server-bootstrap identity confirmed through authentication |
| Vault     | vlt_ + 32 lowercase hex | Stable server identity, not a local path                   |
| Device    | dev_ + 32 lowercase hex | Registered device identity, not an access secret           |
| File      | fil_ + 32 lowercase hex | Stable note/attachment identity outside Markdown           |
| Operation | op_ + 32 lowercase hex  | Durable mutation attempt identity assigned before sending  |
| Group     | grp_ + 32 lowercase hex | Atomic change set for one operation                        |
| Epoch     | epc_ + 32 lowercase hex | Vault revision/journal namespace                           |
| Upload    | upl_ + 32 lowercase hex | Staged content scoped to authorization, vault, and device  |

The responsible endpoint generates IDs from 128 cryptographically random bits, not names, timestamps, or file hashes. This package validates format but does not generate IDs. Possessing an ID grants no access; server checks owner/device/vault against authenticated context on every request and result/content retrieval.

File identity survives rename. Create requires a never-used ID and absent destination; recreating a deleted path gets a new ID. Tombstones do not authorize identity reuse. Restoring an existing live file uses update; the minimal deleted-file restoration uses create with a new ID until a dedicated restore operation is defined.

Local VaultInfo.id remains a path and local revision remains a byte hash. They are not automatically replaced by wire IDs/revisions; remote/local bindings belong to desktop connection work.

## 3. Revisions, content, and paths

revision/expectedRevision are canonical positive decimal strings from 1 through 9223372036854775807. sequence also permits 0. Signs, whitespace, leading zeroes, fractions, and numeric JSON values are invalid. Compare counters numerically, not lexicographically.

Server revision increases per file ID within an epoch on update, rename, and delete; create starts at 1. Hashes are independent: writing identical bytes does not rewind revision. Exhausted counters must refuse writes, never wrap. Backup restoration changes epoch before admitting clients.

sha256 is 64 lowercase hex characters over exact bytes, including BOM/newlines. byteLength counts bytes, not characters.

| content.kind | Fields                       | Guarantees and limits                                                                        |
| ------------ | ---------------------------- | -------------------------------------------------------------------------------------------- |
| inline       | base64, sha256, byteLength   | Canonical standard base64, no whitespace/URL alphabet, at most 1 MiB; decoded length checked |
| upload       | uploadId, sha256, byteLength | Completed staged-upload reference, at most 64 MiB; never a URL/filesystem path               |

Codecs validate hash syntax but do not compute content SHA-256. Server storage operations verify actual inline digest/length before applying; future uploads also require ownership, readiness, limits, and lifetime checks. TS fixture tests recompute hashes of golden inline examples.

64 MiB is a wire ceiling, not an increase to existing desktop attachment limits. hello.limits can advertise smaller values; apply the minimum of protocol, server, file-type, and client constraints. Inline limit cannot exceed file limit. Empty files are valid.

Wire paths are relative UTF-8 strings using /, at most 1024 bytes total and 255 bytes/component. Empty components, dot/dot-dot, backslashes, control characters, `< > : " | ? *`, trailing dots/spaces, Windows reserved names, and .aether/.obsidian/.git components are rejected. Unicode is not normalized; lone surrogates are invalid. These are portable syntax checks, not filesystem authorization: core still validates actual vault scope, symlinks/reparse points, case collisions, permissions, and platform limits. Selected metadata settings need a separate contract rather than bypassing exclusions.

## 4. Hello and operations

hello describes an already authenticated selected-vault context: ownerId, deviceId, vaultId, cursor, limits, operationResultRetentionSeconds. Full results are retained for at least 90 days. hello neither registers nor authenticates a device using supplied identities.

operation includes vaultId, deviceId, operationId, groupId, epoch, changes. Groups contain 1–128 changes with distinct file IDs and distinct exact create/rename destinations. Core/server additionally enforce actual case/path collisions.

| change.kind | Required fields                                  | Precondition                                                             |
| ----------- | ------------------------------------------------ | ------------------------------------------------------------------------ |
| create      | fileId, path, content                            | ID never used; path absent; no expectedRevision                          |
| update      | fileId, expectedRevision, content                | Live file exists and revision matches                                    |
| delete      | fileId, expectedRevision                         | Live file exists and revision matches; produces a new-revision tombstone |
| rename      | fileId, expectedRevision, path; optional content | Live file exists, revision matches, destination absent under core rules  |

All preconditions refer to initial state and are checked before group publication. Multiple changes to one file in a request are forbidden. Occupied-path swaps/cycles require another extension, not partial application. Rename may carry optional content to repair the moved file’s own links with one revision increment. Link updates to other files belong in the same group.

Operation publishes fully or remains recoverable without a visible partial commit. Durable storage/SQLite coordination belongs to stage 2. Oversized groups must be rejected, never silently split and stripped of atomicity.

operation_result repeats vaultId/deviceId/operationId and carries outcome:

- committed: a group with groupId/deviceId/operationId/cursor/files. Device/operation identities match the outer result. Client additionally matches the reply against its request, expected groupId, and complete changed-file identity set.
- rejected: typed error; retain buffers and pending local content.

files contains 1–128 unique file IDs. live carries fileId/path/revision/sha256/byteLength; deleted carries fileId/path/revision. Live paths are unique. Rejection consumes no journal sequence.

An acknowledgement cursor locates that operation but does not advance the journal-read checkpoint past unseen groups from other devices. Conflict currentRevision refers only to its stated file ID, never another file occupying the target path.

## 5. Retries and result retention

Operation identity scope is authenticated owner + vault + device + operationId. Persist ID/body before first transmission. Retry timeouts/disconnections with identical IDs/body; later edits get a new operation dependent on the previous one. Never replace an already-sent operation body.

Server processing order:

1. Bound/decode input, negotiate version, authenticate and authorize. Never open a path before authorization and core scope checks.
2. Check epoch. Restored-server requests receive epoch_mismatch and reconcile; matching numeric revision does not permit cross-epoch writes.
3. Find a durable receipt by identity scope. Compare the entire validated typed request including epoch, groupId, and content, independent of JSON member order/whitespace. Different content yields operation_id_reused without altering the original result.
4. Return existing full outcomes without rechecking changing files or reapplying mutations.
5. If only a retained receipt remains, return operation_result_expired. Do not reapply or silently acknowledge; reconcile files/history while preserving local content.
6. For a new request, check group identity, staged uploads, actual hashes, sizes, and filesystem preconditions, then commit receipt consistently with files/journal.

Persist success and terminal filesystem rejections such as conflict for repeatable answers. Pre-admission/auth failures and transient rate/unavailability failures must not become permanent negative receipts: the same ID may progress after recovery. Retention does not bypass authorization on result retrieval.

Keep full outcomes for at least the advertised period, with a 90-day minimum. Afterwards retain operation/device/group ID, canonical request or verifiable digest, and outcome marker until vault destruction or epoch replacement. Never erase evidence and later treat an old ID as new. New epochs require reconciliation, not dropping client queues. Offline periods beyond result retention are supported through reconciliation, not infinite full-response retention.

groupId is unique per vault/epoch and belongs to one deviceId/operationId pair; another operation reusing it receives invalid_request. Retain this binding with the receipt even when journal data is collected.

The server stores receipts and durable group bindings for the HTTP routes. The browser editor retries the same prepared request within its original session. After reauthentication, it keeps local text available for comparison with the current server revision. [Server acceptance](server-stage-2-4.md) exercises receipt replay across actual process termination and recovery.

## 6. Journal and cursors

Cursor is epoch plus sequence. Each published group receives the next contiguous sequence per vault/epoch, starting at 1; zero means no applied groups. Unfinished writes are absent from the journal; notifications merely prompt journal reads.

journal_request contains vaultId, after, limit (1–512), and optional through. The first request omits through so the server freezes the current upper fence. Subsequent requests reuse that through and previous next as after. Newer changes wait for a fresh cycle instead of extending the current pagination indefinitely.

journal_page returns vaultId, after, through, next, hasMore, groups:

- Every cursor uses the same epoch; through is at least after.
- Groups are contiguous after+1, after+2, …; groupId is unique within a page. Server receipt/unique constraints prevent republishing an operation under a different groupId; shape validation alone does not.
- next is the last returned group sequence, or after on an empty page.
- hasMore equals next < through; a continuing page is nonempty; a final page has next=through.
- Bound pages by group count and the 2 MiB JSON ceiling; limit is a maximum, not a required count. Never split a group across pages.
- Advance client progress only after durable application or durable preservation of conflicts/content for all received groups.
- Live metadata references immutable content at that revision. Future reads must retain access under journal/snapshot retention, not always return the latest file.

If after predates the available floor, return cursor_expired/minimumCursor. Do not jump over unknown changes: obtain a snapshot and fully reconcile while preserving the outbound queue. A different epoch yields epoch_mismatch/currentEpoch. Snapshot pinning and resumable bootstrap belong to stage 4; their HTTP contract is not yet defined.

## 7. Errors and client recovery

| Code                     | Fields                                                                | Action                                                                             |
| ------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| invalid_request          | None                                                                  | Fix request; avoid endless retries                                                 |
| unauthenticated          | None                                                                  | Sign in again while retaining text                                                 |
| forbidden / not_found    | None                                                                  | Check access/existence; never expose another owner's data                          |
| conflict                 | fileId, optional currentRevision                                      | Preserve versions, obtain current data; absent revision means no known server base |
| unsupported_protocol     | supportedVersions: 1–8 distinct positive u32                          | Negotiate supported encoding before interpretation                                 |
| cursor_expired           | minimumCursor                                                         | Full reconciliation retaining pending changes                                      |
| epoch_mismatch           | currentEpoch                                                          | Reconcile restore/rebinding before resubmitting into a new epoch                   |
| operation_id_reused      | None                                                                  | Stop this operation; retain original and new edits for diagnosis                   |
| operation_result_expired | None                                                                  | Reconcile, never blindly resend with another ID                                    |
| quota_exceeded           | None                                                                  | Resolve quota/capacity exhaustion while retaining queue                            |
| upload_not_ready         | uploadId                                                              | Complete/check upload in authorized scope                                          |
| limit_exceeded           | file_bytes / inline_bytes / group_changes / page_size / request_bytes | Reduce an allowable transfer unit while preserving atomicity                       |
| rate_limited             | retryAfterMs                                                          | Retry the same request after delay                                                 |
| temporarily_unavailable  | Optional retryAfterMs                                                 | Bounded backoff/jitter retries                                                     |

retryAfterMs is an integer from 1 through 86400000. Generic error messages carry error only; operation_result correlates file outcomes with operation identity. HTTP status codes, cookies, CSRF, and device secrets belong to server implementation. Decoder errors are technical invalid_request/unsupported_protocol inputs, not user-facing text.

## 8. Cargo, versions, and verification

| Workspace               | Manifest/lockfile                                  | Scope                                                          |
| ----------------------- | -------------------------------------------------- | -------------------------------------------------------------- |
| Shared network packages | Root Cargo.toml/Cargo.lock                         | crates/aether-protocol and server; sync added explicitly later |
| Tauri host              | src-tauri/Cargo.toml/Cargo.lock                    | Existing desktop build                                         |
| Core                    | src-tauri/crates/aether-core/Cargo.toml/Cargo.lock | Existing independent core                                      |

Root workspace explicitly excludes host/core without migrating their manifests, lockfiles, or core location. aether-protocol package version is independently 0.1.0 and wire version is 1, neither implicitly tied to Aether 1.3.0. repo:check compares package/root-lock versions; fixtures pin the wire version. Protocol depends only on serde, serde_json, and base64, not Tauri, HTTP, SQLite, or core. Cargo generates its lockfile instead of copying another workspace's lockfile manually.

Commands:

```powershell
npm test -- tests/protocol.test.ts
npm run test:protocol
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
```

CI runs TS fixtures with frontend tests and independent Rust tests/fmt/clippy for the root workspace. Existing host/core commands remain. Formatting includes fixtures; target output remains ignored. Building the new workspace neither launches the app nor changes vaults.

Fixtures cover all message/error shapes, Unicode/BOM/CRLF/empty content, upload references, exact large counters, optional fields, malformed identities/revisions/paths, version negotiation, unknown fields, duplicate group members, journal ordering, pagination, and limits. They verify both encoders/decoders, not actual authentication, receipts, disk durability, atomic application, or networking, which belong to later stages.

## Directories and complete snapshots

Version 2 adds an optional `directories` array to operations and committed groups. A directory change contains `path`, `deleted` and `expectedRevision` (required for deletion). Directory revisions belong to paths; a folder rename deletes old directory paths and creates new ones while preserving file IDs. The combined limit is 128 file and directory changes.

Complete snapshots include `protocolVersion`, `fileCount` and `directoryCount`; pages combine files, file tombstones, directories and directory tombstones. An older snapshot without a version is version 1 and cannot prove directory completeness. Clients establish structural baselines only from a new version 2 snapshot with retained acquisition provenance. See [filesystem exchange](server-stage-7-2.md).
