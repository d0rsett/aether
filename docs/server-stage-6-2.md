# Conflict resolution interface

[Русский](server-stage-6-2.ru.md) · [Conflict rules](server-stage-6-1.md) · [Implementation plan](server-sync-implementation-plan.md#62-resolution-interface)

## Desktop workflow

The note actions menu and command palette expose **Synchronization conflicts** and **Synchronization version history**. The first list contains the latest unresolved conflict for each file; history remains reachable after resolution. Selecting an entry opens its note when available and shows retained versions. If the original is missing or cannot be opened, the retained comparison and export remain available without authorizing an original-file write.

The comparison labels the common base, server version, saved local version, retained draft, externally observed text and current editor text separately. Server and base revision counters identify the compared states. The retained-variant selector opens earlier comparison records, including displaced editor drafts. Historical records are read-only unless the selected record is the current supported conflict for the original file identity. Missing bases and epoch changes follow the two-way rules in 6.1.

| Action                                    | Result                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save my text for sending                  | Explicitly save the current editor text against the chosen conflict, retaining earlier candidates and versions. Exchange sends a new revision-checked request.                                                                                                         |
| Use server version                        | Retain displaced original and editor text before checked replacement. Editor undo remains available within the current session.                                                                                                                                        |
| Keep both versions                        | Choose an unused Markdown destination for the server copy; then explicitly save the current editor text to the original and prepare it for exchange. If export fails, the original is unchanged. If the subsequent choice fails, the completed copy remains available. |
| Merge manually                            | Open the retained merge buffer, or initialize one from the current editor text. Editing this buffer saves recovery data only. **Save merged result** explicitly writes the result and prepares exchange.                                                               |
| Save version or buffer as a separate file | Create an ordinary Markdown copy without overwriting an existing destination. No original file is replaced.                                                                                                                                                            |
| Resolve later                             | Close a safely retained comparison and continue with other notes. Reopen it from the conflict list or history.                                                                                                                                                         |

## Durable manual merging

Exchange schema 11 adds versioned merge snapshots keyed by binding and file identity, with the originating comparison ID. Recovery writes use an expected buffer version, serialize in the frontend and reject stale writers. A later conflict for the same file can reopen the previous prepared buffer; the dialog identifies an earlier comparison as its source. Applying the buffer still requires the latest conflict and current original revision. Neither a stale choice nor another server update discards the prepared bytes.

A failed recovery write leaves the edited text visible and reports failure. Retry preserves its expected version. Closing or switching retained variants waits for safe retention; exporting the buffer to a separate file provides another recovery path. An acknowledged export does not pretend that the failed database write succeeded.

Retained displaced drafts carry a durable source link. Epoch provenance follows only the verified binding/file/base/server/epoch chain, so a draft retained after server restoration remains readable and exportable. History uses stored bytes rather than depending on CodeMirror undo or the continued existence of the original path. Undo stacks themselves are not persisted across process restarts.

## Browser workflow

The browser header lists conflicts of open notes whose server state changed. Comparison shows the saved baseline, current editor text and verified server text. Deleted or inaccessible remote notes retain their local recovery copies through **Vault drafts**; structural recreation and relocation remain separate work.

Local, server and merged choices first retain independent encrypted recovery copies of the displaced editor snapshot, its baseline/pending request and the compared server snapshot. The candidate state is persisted before replacing the live editor. A failed write leaves the editor unchanged. Successful archives are reused during a retry instead of repeatedly consuming storage for the same variants.

Manual merging uses the unsaved browser editor buffer, marked as a merge recovery copy. Its changes persist through the existing owner-scoped encrypted draft store; server content changes only through explicit save. The result can be recovered after signing in again. **Keep both versions** saves the chosen local text and opens the retained recovery copies, where either version can be inspected or downloaded as ordinary Markdown. Unlike desktop keep-both, this does not create another server note.

Restoring an immutable historical recovery copy reads the current verified server head, restores its visible text without replaying the archived pending body, and retains the archive. A subsequent explicit save creates a new revision. Ordinary crash-recovery copies preserve their original pending-request identity. Restoring to a deleted or inaccessible server file requires a separate structural decision; the text remains downloadable.

## Queue and editor consistency

Resolution checks the latest conflict, the original file identity and local revision. The host retains any newer editor text displaced by a merged result before writing the original. Frontend reconciliation preserves typing that arrives during the operation, updates the saved baseline and uses existing editor transactions for replacement. Earlier outgoing bodies and rejected receipts are immutable; resolved predecessors cannot recreate the same conflict.

An explicitly selected independent note can bypass an earlier conflict only when a matching terminal server receipt confirms rejection. All IDs and source/destination paths of a group participate in dependency checks; sharing any resource keeps the group blocked. A bare HTTP 409 is not a terminal receipt. Waiting, sending and unknown predecessors retain conservative ordering. An unresolved note does not prevent editing, saving or navigating other notes.

## Verification boundaries

Rust regressions cover buffer restart recovery, stale writers, displaced editor export, epoch provenance, independent-note enqueue/claim and dependency barriers, including an unconfirmed HTTP-conflict classification. Frontend regressions cover version selection without replacement, export-only access without an original, typing during result application, collision failure before keep-both, recovery-write ordering and browser archive restoration/persistence failures.

The isolated native scenarios exercise conflict-list navigation, editing another note, restart and buffer recovery, explicit merging, keep-both, history export after resolution, editor undo, browser comparison/merge and existing crash/reconciliation paths. Tests use synthetic vaults and private profiles; they do not close the user's application or change personal notes.

The full multi-client order matrix remains stage 6.3. Structural rename/delete/attachment resolution remains stage 7. These workflows do not establish macOS or Linux runtime acceptance.
