# Filesystem exchange

[Русский](server-stage-7-2.ru.md) · [Implementation plan](server-sync-implementation-plan.md#72-filesystem-operations)

## Identity and publication

Files keep their opaque IDs through confirmed application renames. External renames are not inferred from equal bytes, names or modification times; missing or ambiguous paths require explicit reconciliation. Directories have path identity and increasing revisions. A folder rename deletes the old directory paths and creates new paths in one group, including empty descendants. Descendant file IDs stay unchanged.

The shared core planner handles supported wiki/Markdown links, aliases, heading/block targets, images and Canvas references. Every touched server file carries its expected revision. Directory changes carry the expected path revision, omitted only for a never-registered path. The server publishes one receipt and journal event after the complete recovery transaction. API readers cannot observe a partially committed group; filesystem publication is recoverable rather than physically atomic across files.

Portable path checks reject reserved Windows names, trailing dots/spaces, traversal, metadata paths and excessive lengths. Final namespace reservations also probe actual filesystem aliases. Case-only application renames use the same checked group boundary. Occupied path swaps and file/directory type replacement are rejected before retaining a server write intent.

## Desktop commands and recovery

The command palette provides **Exchange files and folders with server**, including without an open note. Ordinary note exchange processes structural groups first. Explicit local creation, folder creation, rename/move, recoverable deletion and rename Undo retain their exact group before publication. Bodies, upload IDs and operation IDs survive restart and lost responses. A failed local validation does not authorize an unchecked later write.

Incoming groups retain received and displaced bytes before modifying originals. One local edit, occupied destination, pending dependent request or affected unsaved buffer holds the whole group. Unrelated note exchange keeps its independent cursor. A durably started application resumes after interruption; an untouched blocked group must pass complete preflight again. Open-tab relocations compose by file ID, so A → B → C updates directly to C. Later editor typing remains in the buffer, including after remote deletion.

**File group conflicts** lists affected paths and offers explicit retry. Save edits separately and restore expected files or free occupied destinations before retrying. An outgoing group can return to its prior local state only after a known rejection or before its first send; cancel dependent groups in reverse order. An unknown outcome must be retried before cancellation. Cancelling retains recovery versions.

Changed versions also remain under vault-local `.aether/trash/sync-<id>/`, with hash-named ordinary files and a manifest of paths/versions. The profile exchange database retains the operation, before/after namespace and bytes. Existing recoverable trash and server revision history remain available. Neither original files nor tombstones are automatically garbage-collected to resolve conflicts.

## Snapshots, limits and compatibility

Wire version **2** carries directory changes/states. Version 1 requests are rejected as incompatible before a new operation is written. Client schema **13** upgrades queued v1 envelopes while preserving the operation body, identities and server request digest, so an already committed operation can still be resolved. After upgrading an existing connection, run file/folder exchange once to establish directory baselines before new filesystem operations.

Snapshots page files, file tombstones, directories and directory tombstones. Pinned directory records are released with their file records. A cursor gap uses a verified complete structural snapshot and the same local group journal. A restored epoch always waits for explicit review before replacing its mapping; old requests, saves and displaced bytes remain held. Tombstones have no automatic expiry: older devices replay retained events or reconcile a snapshot.

Limits are 64 MiB per file, 128 file/directory changes per outgoing operation and 128 MiB of distinct old/new group bytes. A snapshot holds at most 512 MiB of live content, 16,384 retained file IDs and 16,384 retained directory paths, including tombstones. Increasing writes stop before exceeding retained-identity capacity; deletion does not silently reclaim an identity. Full structural reconciliation uses the same 128 MiB local change budget. Large groups require smaller deliberate operations.

## Folder merge preview

**Preview folder merge** compares two existing non-overlapping folders. It lists new, identical, differing, incompatible and potentially deleted destination entries. Potential deletion uses the connected baseline rather than guessing from absence. Nothing is selected initially; applying requires explicit entry selection and an unchanged preview snapshot. Select missing parent directories as well as their files. Unchecked empty folders stay intact.

Application is available for a connected vault and uses one retained group. Existing target file identity is retained when selected source content replaces it; both versions remain recoverable. References, including aliases displaced by replacement, use the shared planner. Incompatible file/directory entries require separate resolution. Simulation is bounded to 512 MiB of portable vault content; the resulting group must satisfy operation limits.

## Verification boundaries

Rust scenarios use temporary vaults and a real server store for empty folders, identity-preserving rename, revision rejection, lost replies, interrupted apply, snapshots, tombstones and epoch changes. Native acceptance uses an isolated Tauri profile and Chrome; see [native testing](native-testing.md). Runtime verification is on Windows; it does not certify macOS/Linux filesystem behavior or physical power-loss durability. Browser folder-management controls belong to stage 7.3; its authenticated catalog observes supported desktop operations.

Potentially deleted destinations cannot be selected until the expected destination is restored or its deletion is synchronized, followed by a new preview. This preserves the explicit deletion decision and prevents creating a second ID over a still-live server file.
