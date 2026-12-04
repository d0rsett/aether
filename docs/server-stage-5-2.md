# Reconciliation and external edits

[Русский](server-stage-5-2.ru.md) · [Implementation plan](server-sync-implementation-plan.md#52-reconciliation-and-external-edits)

Section 5.2 provides periodic saved-file observation and snapshot recovery before manual note exchange.

## Stage scope

1. Saved-file observation: startup and periodic checks, watcher acceleration, external-write stabilization, and separate durable saved versions.
2. Full reconciliation within the current epoch: retain a fresh server snapshot, compare it against bases and the queue, and recover progress without discarding pending requests.
3. Epoch changes: separately compare the previous history with the restored server; retain old operations, local versions and provenance without blindly reusing revisions.
4. Transfer recovery and cleanup: resume retained progress and verify hashes and active references before removing temporary data.
5. Interface states and access revocation: local, connecting, syncing, offline, paused, conflict, error, and pending counts. Device revocation stops exchange while preserving files and drafts.
6. Scenario verification and aligned documentation. The full 5.3 matrix, stage 6 conflict resolution and stage 7 file operations remain separate stages.

## External saved-file observation

Exchange schema 6 adds observations scoped to a binding and file ID. Migration retains existing queued requests and recovery material. Checks start on local vault activation and repeat every 30 seconds, or after 2 seconds when files are settling. Index notifications accelerate the next check. Periodic checking continues when the watcher is unavailable.

Observation covers existing Markdown files with established server identities. Capturing an external version requires matching bytes and modification time, two consecutive reads and a quiet interval of at least 1.5 seconds. Observations survive restart. Interrupted reads, disappearance, changed content and clock rollback require stabilization again. This checks observed stability rather than locking an external editor: another application may resume writing later.

Reading and hashing do not hold the active-vault lock. Each separate metadata commit checks the session generation, exact binding, server baseline and absence of intervening exchange-database changes. Stale observations are discarded. Switching vaults stops the previous scan without waiting for the entire directory to be read.

Comparing against the latest pending save prevents duplicates and retains an “A → B → A” sequence as separate versions. An already-sent request with an unknown outcome keeps its exact ID and body. Pause stops network transfer while allowing external saves to be retained. Observation writes neither original Markdown files nor unsaved editor buffers.

Incoming writes and conflict choices awaiting final metadata commits are not external edits. Their existing dedicated recovery paths complete those transitions; observation never echoes their received server bytes into the outgoing queue.

A missing file does not become a server deletion. Unreadable files, unsupported encoding and ambiguous paths are held for review; settings shows the path and a useful reason. Metadata-only discovery reports unknown local paths without reading their content or assigning identities. Unchanged known binary files are ignored; changed ones are held for review. Unsafe links, inaccessible children and invalid names produce individual issues and do not stop independent tracked-file observation. New files, renames, deletions and attachments do not automatically receive identities in this slice. Exchange remains manual.

## Acquiring a reconciliation snapshot

Schema 7 adds separate reconciliation runs and verified snapshot files. A snapshot belongs to the previous binding but can contain a new server epoch. Acquisition changes neither binding, bases, journal positions, queued requests nor originals. Schema 8 retains per-file decisions, previous-baseline provenance, archived incomplete incoming versions, and held operations/saves from previous epochs.

After interruption, acquisition continues from the first uncached file in the same snapshot. Each file's hash and size are checked before persistence. If the final file is already retained, recovery completes local verification without a live server snapshot. An expired incomplete snapshot receives a separate status; a new attempt uses another identity while retaining earlier records and pending versions.

Verification reads one file at a time; results contain metadata and expose bytes separately for a selected file. A lost snapshot-release acknowledgement does not remove verified local data. Corrupt or expired snapshots are retired from retry selection; the next attempt uses a new identity while retaining earlier records. Periodic cleanup removes acquisition bytes only for retired runs after their server lease expires, with no references from decisions, adoptions, archived incoming versions or held saves/operations. Run headers, original files, queued requests and recovery versions are retained. Cleanup never removes an active transfer.

## Application and epoch changes

Before manual exchange, the client probes its minimum retained journal position. A successful probe advances no cursor and downloads no full snapshot. The server reports an expired position when earlier events have been removed or the sequence has a gap. On this response, an epoch change or an incomplete reconciliation, the client obtains a coherent snapshot and processes known files individually. Successful HTTP content, including JSON note text, is never interpreted as a protocol error.

| Condition                                              | Decision                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------- |
| Same epoch, newer server version, clean local file     | Durable incoming intent and checked file replacement                   |
| Pending local save or open draft                       | Conflict; retain file, queue and versions                              |
| Interrupted application                                | Resume the retained incoming ID without duplicating a conflict         |
| New epoch and different bytes                          | Conflict even when the previous local file was considered clean        |
| Unknown server ID, disappearance or unsupported rename | Separate review decision; never infer deletion or identity from a name |

The existing epoch's cursor commits after all decisions are processed. Individually applied files are returned to the interface even after a later failure; later typing is retained as a draft version. Closing the initiating tab does not prevent other affected tabs from updating. For tabs opened during reconciliation, drafts are protected and clean content is checked against the actual disk revision.

For a new epoch, one transaction updates the binding and bases only for files matched by ID with supported paths. A renamed ID receives no active new path mapping: an unrelated local file at the new path never becomes that server note. Incomplete incoming versions from the old epoch are archived without publishing stale text; their content supports separate export. An incomplete local choice retains its bytes and stops automatically acknowledging its previous baseline.

Previous operations and saves are held outside the active new-epoch queue. IDs, bodies and cached receipts remain intact; an unsupported old file does not block another note from sending. Settings shows the number of held saves and requests. An explicit version choice creates a new request with a new ID and the actual new-history revision. Automatic merging and the full history interface from stages 6–7 are not included.

## Verification of the current slice

Rust regressions cover durable stabilization, partial writes, deduplication, separate successor versions and exact unknown requests, pause, clock rollback, read failures, replaced directories and rejection of stale observations after saves through the same or another database handle. Separate regressions cover incomplete incoming publication and conflict resolution.

Interface checks cover status polling, non-overlapping requests, timer cleanup, ignoring an old vault response and understandable missing-file reporting. The native scenario with a separate profile passes: an external save enters the queue and survives restart while unsaved text and undo/redo remain intact. The existing note-exchange scenario also passes.

Real-server checks cover interrupted acquisition across restart, snapshot expiry and corruption, a lost release response, interruption after the last file and during application finalization. Rust checks restore a consistent older copy of a stopped server with a newer local version and an unknown request; epoch adoption retains both bytes and the original request, while an explicit choice receives a new baseline. Separate cases cover incomplete incoming publication before restoration, an unsupported rename colliding with an unrelated local file, and an actually pruned server journal. The isolated native recovery scenario checks actual journal pruning, a complete snapshot while typing, undo/redo, a server epoch rotation with a pending saved version, restart, explicit publication into the new epoch, and actual device revocation. A server-backup restore is covered separately by Rust tests against a stopped real server.

## Interrupted incoming versions and unsupported changes

When an expired cursor follows an interrupted ordinary note exchange, reconciliation retains the earlier incoming versions before processing the snapshot. Already-written bytes are acknowledged without republishing them. A clean, unstarted journal publication can be superseded by the newer snapshot; disk changes and editor drafts remain conflicts. Earlier incoming bytes are never written over the current file as a recovery side effect.

A missing or renamed server identity retains its earlier versions for review/export. The recorded unsupported decision disables applying an obsolete server version and sending requests through the old mapping, including immutable queued requests. Those requests and subsequent saved versions are held outside the active FIFO, preserving their IDs, bodies and receipts while independent notes continue exchanging. Local explicit saves remain available. Pending local-resolution acknowledgements are cancelled while their saved bytes are retained. Rename/delete transfer remains a separate stage.

## Connection status and access revocation

Schema 9 persists classified connection failures without response bodies or credentials. Settings shows local, connecting, syncing, ready, offline, paused, conflict or error, the pending count and separately held versions. It also shows incomplete reconciliation and per-path issues. Status polling cannot overlap and ignores responses and completed actions from an earlier vault generation.

An authentication refusal durably pauses exchange and cancels the connection's active requests. Files, retained queue entries and local drafts remain intact across restart. Settings explains the denied access and reconnect action. A successful request clears the connection diagnostic but does not silently resume a paused queue. Switching vaults or changing the exact connection invalidates old results, including scan reports from an earlier epoch.
