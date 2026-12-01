# Server file operations and recovery

[Русский](server-writes.ru.md) · [Administration](server.md) · [Protocol](sync-protocol.md) · [Implementation plan](server-sync-implementation-plan.md)

Section 2.2 implements the storage use cases in `server/src/writes/`. The public Rust API provides `device_actor`, `apply_json`/`apply`, `read_file`, `read_revision`, and fenced `journal` pages. Network routes still provide only health/readiness. Device issuance, vault provisioning, browser sessions, HTTP note routes, and frontend connection are later stages. Tests provision synthetic metadata; editing production SQLite is unsupported.

## Access and validation

`device_actor` checks the SHA-256 of an existing device credential: 256 bits encoded as 64 lowercase hexadecimal characters. `Actor` has private fields. Every operation and read rechecks device ownership, revocation, and the selected vault in SQLite. An identity supplied inside an operation does not authorize it. Network credential issuance and transport protection remain part of section 2.3.

The protocol codec bounds messages to 2 MiB and validates the version, fields, identities, counters, group size, portable paths, and content encoding. Actual inline bytes must match both byte length and SHA-256. Inline content is at most 1 MiB per file; existing files and history reads are bounded to 64 MiB. A transaction admits at most 128 MiB of distinct old/new recovery bytes. Capacity and upload-unavailability responses do not consume operation identity. Upload references return `upload_not_ready`; upload finalization belongs to stage 7.

Create requires a never-used file ID and an initially absent path. Update, delete, and rename require the current live revision. Rename destinations must be initially absent, including when another change deletes or moves their occupant. Occupied-path swaps/cycles and case-only renames are outside v1. Collision errors identify the affected file and its own revision. Directory/file collisions and inconsistent directory spelling are rejected before intent preparation.

Core verifies actual destination occupancy and probes new names in a private, empty scratch tree on the data filesystem, reserving parents before files in publication order. This detects filesystem aliases beyond portable case checks without changing original files. Current files, history, and staging must use one filesystem; mounted subtrees on another Unix device fail preflight. Per-directory changes to filesystem alias rules are unsupported. Scratch trees are removed on normal/error return. Killing a process during preflight can leave empty `metadata/names-*` trees; they are not vault data or committed content. Path/link protections remain in core; hostile administrator races are outside the current filesystem guarantees.

## Coordination and visibility

Lock order is the data-directory OS writer lock, then the store gate, then SQLite. A single gate serializes whole groups across all vaults, current-file/history/journal reads, recovery, and inventory auditing. There are no per-file locks to order. Future HTTP handlers must call these use cases on blocking workers rather than implement their own filesystem paths or read SQLite/files directly.

Server readers wait for the complete operation and see consistent metadata/content. The logical commit point is the SQLite transaction that records the result and journal event after filesystem verification. The writer releases the gate after cleanup or an error. If cleanup is interrupted, the committed receipt remains valid and subsequent recovery finishes cleanup without emitting another event.

Direct filesystem readers can observe intermediate removals/publications. SQLite transactions do not make a group of filesystem changes atomic. Server files must not be edited or consumed as a concurrently writable local vault.

New operations and file/history/journal reads currently perform a full integrity scan while holding the gate. This conservative implementation hashes current files and retained history across the data directory; it is not a scalability guarantee. Existing terminal receipts are returned without rescanning changing files. Search indexes remain independent and disposable; file IDs, revisions, history, receipts, and events are mandatory metadata.

## Commit and restart sequence

| State      | Persisted work                                                                                                            | Restart behavior                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Validation | Authorization, epoch, receipt lookup, hashes, revisions, destination preflight                                            | No original changes. Terminal rejections retain their result and group binding atomically.                                                           |
| Prepared   | One SQLite transaction records the prepared receipt, group binding, plan, and old/new recovery BLOBs                      | Rebuild private staging from recorded bytes. Failure before commit leaves no admitted operation.                                                     |
| Staged     | All historical objects and future current files have flushed staging files                                                | Partial stages can be rebuilt. Unlink a stage before rebuilding so an interrupted Unix hard-link move cannot truncate a published inode.             |
| History    | Publish immutable SHA-256 objects for old and new contents                                                                | Verify existing objects or publish missing ones. Never replace unknown contents.                                                                     |
| Applying   | Verify all affected entries against known before/after hashes; remove current names; create parents; publish staged files | Complete the same plan. Missing entries can represent interrupted removals. Unknown contents or unsafe paths stop recovery without overwriting them. |
| Applied    | Verify resulting bytes, deleted/old names, and history; repeat Unix directory barriers, including already-applied names   | Commit the same metadata transaction. No event exists yet.                                                                                           |
| Committed  | Atomically record history metadata, directories, files, revisions, tombstones, sequence, one group/event, and full result | Verify committed state and finish cleanup. Do not increment revisions/sequence again.                                                                |
| Cleaned    | Remove known staging entries, then transactionally discard the active intent and recovery BLOBs                           | Retain history, identities, group binding, and receipt for replay.                                                                                   |

`Store::open` completes active intents before serving requests or starting inventory checks. An I/O error leaves the intent available. A later storage use case retries recovery before new reads/writes; the inventory route reports storage unavailable while an intent remains. An unknown external edit stops startup/recovery. Preserve that edit separately and restore the recorded before/after version or a consistent backup before retrying. Do not delete the intent or change IDs to bypass it.

The CLI `recover` command also opens the store and therefore finishes known intents first. Its separate integrity-unblocking step still requires a complete match and never adopts independent edits. A stored integrity quarantine requires explicit recovery even after the recorded bytes return.

Recovery copies are flushed files plus SQLite WAL with `synchronous=FULL`; Unix namespace barriers are repeated before commit and cleanup. Automated crash checks kill real processes at preparation, staging, history, each removal/publication, filesystem completion, commit, and cleanup. These establish process-crash/retry behavior on tested Windows storage. Abrupt power loss, storage-controller failures, physical disk exhaustion, Windows directory-entry persistence, and adversarial filesystem races are not certified by these tests. Windows has no equivalent directory flush in this implementation. Keep independent, consistent backups; do not infer power-loss atomicity from a successful SQLite commit.

## Receipts, history, and journal

Order is authorization, epoch, canonical typed-request digest, existing receipt, then new-work validation. An old-epoch retry returns `epoch_mismatch` before looking up its former result. A same-epoch terminal receipt remains retrievable during an integrity quarantine, subject to current authorization. JSON whitespace/member ordering does not change request identity. Different content under the same operation ID returns `operation_id_reused`.

Successful and terminally rejected operations bind `(vault, epoch, group)` to their device/operation pair. A different operation cannot reuse the group even after rejection. Migration 003 preserves prior group/event rows while aligning their keys and foreign keys with the epoch scope. Epoch restoration itself remains a later administrative workflow. Unavailable uploads, capacity failures, I/O errors, and pre-admission authentication/version failures do not become permanent negative outcomes.

Full committed outcomes are available for at least 90 days **from commit**, including a long recovery delay; rejected outcomes use their rejection time. Expired outcomes return `operation_result_expired`, and retained identity/digest/group evidence prevents re-execution. No receipt or history garbage collector is implemented yet.

Content-addressed history preserves exact bytes, including BOM, CRLF, and binary data. Updating, renaming, or deleting a file retains its previous revision; deleting creates a tombstone without reusing the file ID. Identical bytes still advance the revision and produce one event for a new operation. Rename does not infer link repairs; explicit related content changes belong in the same group.

Journal pages include only committed whole groups, contiguous sequences, and an upper cursor fence. A page is bounded by both group count and the 2 MiB envelope ceiling; a group is never split. New commits beyond the fence wait for another read cycle. Current-file reads and historical reads use the same authorization/scoping gate. Stage-2.1 metadata with an absent historical object gains its previous-content history reference when that file is first changed through this mechanism.
