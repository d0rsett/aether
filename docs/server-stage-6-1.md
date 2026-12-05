# Conflict rules

[Русский](server-stage-6-1.ru.md) · [Implementation plan](server-sync-implementation-plan.md#61-conflict-rules)

These rules cover saved Markdown note exchange and retained comparison data. File identity is the server file ID within a binding and epoch; display names and equal paths do not establish identity. The desktop does not automatically merge text.

## Decision table

| Situation                                                    | Decision and recovery                                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same identity, supported path, exact bytes                   | Acknowledge the verified server state without a redundant conflict copy when no differing successor or draft exists. Equality includes BOM and line endings. An unknown in-flight request keeps its original operation ID and body until its outcome is known. |
| Clean local file, remote edit                                | Retain the incoming intent and verified common base before checked publication. Preserve any editor text typed during the operation.                                                                                                                           |
| Local edit, unchanged remote base                            | Send the explicit saved snapshot against its expected server revision. Later saves remain ordered.                                                                                                                                                             |
| Independent local and remote edits, including disjoint lines | Retain available base, local, server, draft and externally observed versions; compare explicitly. Disjoint lines do not authorize an automatic merge.                                                                                                          |
| Edit against deletion                                        | Preserve local bytes and the retained base alongside the tombstone state. Do not silently delete local work or resurrect the server file. Same-path note resolution is unavailable for tombstones; structural resolution belongs to stage 7.                   |
| Rename against edit                                          | Track identity independently of path. Hold unsupported path changes instead of following a filename or writing into another file. Retain the previously available bytes and remote state; rename application belongs to stage 7.                               |
| Competing destination paths                                  | The server rejects the conflicting group, including occupied destinations, without a partial overwrite. The client preserves its queued request and recovery versions; equal labels never authorize replacement.                                               |
| Missing or unverified common base                            | Offer two-way comparison. A current dirty file is not an ancestor. A verified old-epoch version may be shown as historical context but is not a common base for the new epoch.                                                                                 |
| Server changes after a choice                                | Keep the prepared result and immutable rejected request. Receive the latest head, compare again and make a new operation with its expected current revision. Never rewrite a rejected receipt as committed.                                                    |
| Restore an older text                                        | Export the retained version, then explicitly save its text as a new change to the original note. Use the current expected revision; keep historical revision numbers and bytes unchanged.                                                                      |

## Retained versions and provenance

Profile exchange schema 10 adds a private common-base byte cache keyed by binding, file ID, epoch and revision. Before replacing a clean original, explicit saves and incoming intents retain its exact verified bytes in their intent transaction. Existing initial snapshots, reconciliation files, incoming records and saved candidates provide verified legacy fallback content when available. Upgrading cannot reconstruct bytes that were never retained.

A conflict record retains the base state, incoming server state and position, and available local, server, draft and observed bytes. The preview contract exposes the base and server epochs and file states, plus SHA-256 revisions for the local snapshots. Local content hashes are not server revision counters. Merely showing or closing a notification does not delete these records; resolving a conflict marks its earlier records as resolved and keeps their content.

Missing, corrupt or unreadable optional base content results in explicit two-way comparison while intact versions remain readable and exportable. A freshly observed original independently matching the authoritative base can repair an invalid optional cache in the intent transaction. A conflicting but valid cached version is never silently replaced. This fallback does not claim recovery from corruption of the authoritative conflict record or the whole profile database.

The existing note dialog shows a verified common base, or clearly states that only two-way comparison is available. Copies use collision-safe ordinary Markdown creation. Existing originals are never overwritten by export. Conflict lists, retained-version history and recoverable manual merge buffers are described in the [stage 6.2 resolution interface](server-stage-6-2.md).

## Explicit resolution and historical restoration

“Save my text for sending” creates a separate durable resolution intent and a new outgoing update against the selected current server state. Stale choices are rejected. “Use server version” first retains displaced local and draft bytes, then uses checked publication; undo remains available in the editor. A subsequent remote change can create another recoverable conflict.

To restore an available older version: save its base/server/local copy from the note dialog, open that copy, place the desired text into the original note, explicitly save it and exchange it with the server. If a conflict remains, explicitly choose the prepared text before exchanging again. The copy remains an ordinary independent file. This is a new revision, not a rollback of the server counter. There is no general historical-revision browser yet.

## Verification boundaries

Regression coverage exercises exact-byte equality in both receipt/event orders, BOM/line-ending distinctions, identity mismatches, missing and corrupt bases, safe cache repair, stale choices, repeated conflicts and retained versions after restart. A real-server restoration test exports an old retained revision, saves its text normally and verifies a new head while earlier server revisions remain unchanged. The native note scenario exercises base export and opening the copy, explicit restoration, conflict choices, undo and concurrent typing. Separate native acceptance/reconciliation checks cover existing restart and receive paths. Tests use synthetic temporary vaults and isolated profiles.

A mutation removing the operation-specific equality guard makes the A → B → A regression fail; restoring the guard makes it pass. This checks that confirmation of an older equal request cannot skip a later saved version.
