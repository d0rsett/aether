# Section 4.3 verification

[Русский](server-stage-4-3.ru.md) · [Note exchange](desktop-server.md#exchange-an-existing-markdown-note) · [Implementation plan](server-sync-implementation-plan.md)

## Delivered scope

An explicit note-menu/command-palette action exchanges one existing tracked UTF-8 Markdown note. Local saves remain independent of network latency. The selected note receives verified server updates or durable conflicts; the dialog selects a version, keeps alternatives, exports collision-safe copies and can defer a decision. No automatic vault-wide exchange, scheduler or later file-operation features are included.

Exchange schema 3 adds original-write intents; schema 4 adds per-note positions, retained incoming versions, explicit resolution records and superseded-operation identities. Existing bindings, initial-transfer content and exact queued requests remain in the profile database. A read-only binding/base probe leaves unrelated local saves outside writable/migrating exchange storage.

## Requirement evidence

1. Explicit save durability: prepare_local_save commits bytes/identity before the checked core write. finish_local_save finalizes the actual revision; a post-write failure returns that revision with a warning. Recovery observes files without silently completing an unwritten original; ambiguous candidates remain recoverable.
2. Server base: enqueue_next_note_save builds immutable operations from the stored server revision and resolves acknowledged predecessors before choosing the next base. Unknown results reuse exact bytes/IDs; a crash between enqueue and link is repaired deterministically.
3. Incoming preconditions: retained versions contain verified bytes, original hash, base, local content and draft. Immediately before apply, the code checks disk bytes, current base identity, queued saves and the supplied latest draft. Save-away-and-back, rename/tombstone baseline changes and independent convergence become retained conflicts.
4. Independent versions: conflict data commits before its note cursor. Explicit local resolution stages its own save before writing and only then supersedes earlier operations and finalizes the chosen server base. Explicit server resolution retains current disk/editor versions and uses the same replayable checked publication. Conflict selection follows server revision order, not insertion order. Older candidates cannot hide newer server versions.
5. Editor preservation: network exchange leaves editing and local saving available. Results compare current buffers with the request snapshot; overlapping text is retained through protectDraft rather than replaced. Warnings survive that protection. Verified disk versions use a minimal CodeMirror transaction with position mapping and isolated undo history. Stale results after same-path vault reactivation are ignored.
6. No echo: incoming publication calls checked core writes directly, without capturing an outgoing local save. Durable server bases and operation identities determine acknowledgment; device identity or watcher suppression alone does not establish provenance.
7. Cursor ordering: each note has a separate cursor. It advances only after the original is durably applied or a complete conflict is retained. The binding-wide unread position is not advanced past unrelated notes. A later fetch or finalization failure returns already-published versions and IDs with a warning so the editor can reconcile and resume.

## Verification

- 429 frontend tests pass in 52 files. Focused post-warning-change regressions also pass, covering late typing, partial outcomes, same-path reactivation, mapped selections, CRLF conversion and undo/redo.
- Protocol tests pass: one snapshot unit test and three fixture integration tests. Sync tests pass: 25 new save/incoming/resolution cases plus five initial-transfer and five state/migration cases. They use actual isolated files and SQLite, restarts, invalid bytes, injected finalization failures and Windows sharing locks.
- Host tests pass: four tests; the existing public-network test remains intentionally ignored. Workspace and host Clippy pass with warnings denied.
- The matching native build succeeds. The final note case passes against the real server: lost committed response and immutable retry, later typing, local saving while the server response is held, clean incoming text, dirty conflicts, both explicit choices, collision-safe version copies with visible errors, undo, partial receipt followed by network failure, retained concurrent typing and continuation to the newer server candidate. Existing connection and initial-transfer native cases pass as regression checks.
- The affected conflict dialog is visually inspected on Windows. The loopback fixture uses synthetic data and OS credentials in an isolated profile; it does not certify public TLS deployment.
- Formatting, whitespace and repository publication-candidate audit pass. The audit excludes the ten pre-existing untracked personal notes, whose contents remain untouched. No source commit, push or release is created.

## Boundaries

Runtime verification is Windows only. Restart tests exercise durable boundaries with real temporary storage; they do not simulate physical power loss on every filesystem. Server source and HTTP wire contracts are unchanged; actual server routes are exercised by the native fixture. Full browser/desktop exit acceptance remains 4.4. Automatic scheduling/retry policy is stage 5; create/rename/delete/attachment exchange is outside this one-note scope. Deleted, moved or unsupported server content is retained without silently replacing the local note. Recovery content remains private profile data, with no pruning policy introduced here.
