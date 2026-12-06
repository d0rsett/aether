# Attachment transfer boundaries

[Русский](server-stage-7-1.ru.md) · [Implementation plan](server-sync-implementation-plan.md#71-attachments)

## Server upload and publication

`PUT /api/uploads/{vault}/{upload}` accepts an authenticated, bounded binary body with `Content-Type: application/octet-stream` and `X-Content-Sha256`. The original `/api/initial/{vault}/blobs/{upload}` route remains compatible. Upload identity is scoped to the vault and sending device. Different bytes cannot replace an existing upload ID. A retry sends the complete original bytes under the same ID and hash; partial-range upload resumption is not supported.

Only a completely received, hash-verified body enters temporary SQLite storage. Uploads expire after four hours without renewal. Staging is bounded to 512 MiB and 16,384 objects, including empty objects. Identical retries renew their lease even at the count limit. Cleanup removes expired staging records; it does not remove published files or immutable revision history.

An upload does not create a visible vault file. A normal protocol operation references the ready object's ID, hash and length. If any object is unavailable, the operation returns `upload_not_ready` without publishing the group's files or note links. The original operation can be retried after the object is uploaded. Existing destination conflicts reject publication without overwriting the destination. The existing durable write-intent and history mechanism handles the group.

The protocol's 64 MiB file limit does not raise desktop import limits: 25 MiB per imported file, 8 MiB per image, 50 MiB and 20 files per insertion. The browser upload helper also caps an individual import at 25 MiB. Client byte snapshots and serialized operation bodies remain fixed across retries; mutated retained upload bytes are rejected before sending.

## Authorized preview

`POST /api/vaults/{vault}/attachment` resolves a target from a source note ID through core attachment rules. Only registered live files are returned. External URLs, traversal and private metadata paths cannot become attachment reads.

`GET /api/vaults/{vault}/files/{file}/media` checks extension/signature agreement using core's passive MIME rules. Images are limited to 8 MiB; supported PDF/audio/video previews remain limited to 64 MiB. HTML and active SVG are rejected. Responses use `no-store`, `nosniff`, same-origin resource policy, attachment disposition and a sandbox CSP. Direct navigation does not grant PDF or SVG an executable application document context.

Single byte ranges support bounded, open-ended and suffix requests. Multiple ranges, overflow and unsatisfiable ranges return 416. Responses without a matching cache validator ignore `If-Range` and send the full content. Both device credentials and browser sessions require authorization; access is rechecked before each outgoing chunk of at most 64 KiB. Revocation prevents later chunks, but cannot withdraw bytes already delivered to the client or transport.

Browser preview uses the existing image and PDF/audio/video components with a scoped authenticated reader. It checks bytes against the resolved state hash and length, ignores stale results after context changes, and retains PDF.js rendering without enabling PDF actions. External embeds and other web capabilities remain outside this attachment path.

## Desktop exchange and recovery

An explicit saved note captures new or changed supported attachments referenced by its links. Existing core parsing and resolution determine paths; display labels never identify files. Immutable bytes, file IDs, upload IDs and the request survive restart. The desktop command uploads all required bodies before sending one atomic note-and-attachment operation. A lost response replays the same operation. Local edits after capture cannot change its bytes. Editing an attachment with unchanged note text is included on the next explicit note exchange without rewriting the original Markdown as a side effect.

The existing protocol bounds remain: 128 changes per group (one note plus at most 127 changed attachments) and 128 MiB of unique old/new transaction content. These limits are separate from the per-insertion import limits. The client checks the distinct before/after byte budget before entering the active queue. Exceeding a group bound leaves originals and captured versions available; this stage does not split an atomic group into independent writes. Attachment rename, deletion and folder synchronization remain stage 7.2.

Incoming journal metadata is catalogued without downloading unrelated notes' attachments. A referring note acquires missing files individually, validating hash and length before retaining or writing each file. Already verified local files are checked without downloading them again. A note can reference more than 50 MiB accumulated through separate valid imports. Per-file acquisition is bounded by the protocol; temporary downloads have a 512 MiB ceiling. Temporary rows from disconnected bindings or obsolete epochs are retired on subsequent staging, while conflict/recovery bytes remain retained.

Incoming binary intents preserve both the current local bytes and verified remote bytes before a revision-checked atomic write. Occupied paths, changed local files and unresolved restored-epoch versions stop dependent publication and preserve originals. Unrelated notes can still advance. Note dependencies are retained and checked again before replay or phased snapshot publication, including after a crash. Applying one attachment never advances the unread journal frontier of another note.

## Browser import lifecycle

Paste/drop uses the shared editor insertion mapping, so typing while an import runs remains intact. The browser uploads immutable bytes, asks the shared core planner for an available name, and publishes the asset before inserting markup into the editor. The original note changes only on explicit save. Exclusive publication detects a race for the planned name without overwriting the destination. An explicit retry can obtain a fresh name after a definitive collision.

A live browser session retains a small bounded set of failed import intents and replays the exact request after a lost response. This retry state is in memory; reload does not restore an unfinished browser import. Switching note, vault or session invalidates pending insertion/publication continuations. A request already delivered to the server can still complete; a published unreferenced file remains available rather than being silently deleted. Undo removes inserted markup and never deletes the file.

## Acceptance coverage

HTTP tests cover truncated uploads and full retries, duplicate IDs, hash/length validation, missing-upload atomic rejection, collision preservation, device-scoped plans, authorization/revocation, resolution boundaries, passive MIME and byte ranges. Store tests cover durable outgoing bytes, incoming collision recovery, per-note cursors, replay dependencies, epoch protection, schema-11 upgrade and retired temporary downloads. A real server/store fixture verifies three separate 20 MiB imports in one atomic operation, with missing and already-local receiving paths.

The native acceptance uses an isolated Tauri build, Chrome and server: paste, undo/redo, explicit save, a lost committed response, restart/replay, a browser import with a colliding name, convergence and quiet cycles. Browser acceptance separately exercises typing during an interrupted import, exact replay, retained files after undo, explicit save, rendered PNG content and authorized ranges. All scenarios use synthetic vaults and owned profiles.
