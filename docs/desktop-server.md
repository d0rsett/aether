# Desktop server connection

[Русский](desktop-server.ru.md) · [Server setup](server.md) · [Implementation plan](server-sync-implementation-plan.md)

## Connect a local vault

Open the local vault, then Settings → Synchronization. Enter the server origin, the owner's username and password, and a device name. Get the vault list, choose an existing server vault and connect it. An HTTPS origin can point to a personal computer, private network, VPS or another administrator-managed deployment. TLS certificates must be trusted by the operating system. Redirects, credentials in URLs and arbitrary URL paths are rejected. Plain HTTP is accepted only for loopback development endpoints.

The connection registers a desktop device. The owner password and temporary sign-in credentials remain in memory. Device secrets use Windows Credential Manager or macOS Keychain; there is no plaintext fallback. If secure storage is unavailable, setup fails and attempts to revoke the unfinished device. A visible warning identifies cleanup failures. Successful setup with a temporary-session logout failure remains connected and reports that the temporary session will expire.

The connected state survives application restart. The interface displays the server, vault, pending operation count and unavailable-credential errors. Explicit initial upload and download are available; automatic bidirectional exchange is not available yet. Connecting does not change note files or merge two vaults.

## Disconnect and folder identity

Disconnect removes the locally stored secret and disables the binding. Local files, recovery records and unconfirmed queued work remain in the application data directory. Disconnect works without the server being online. It does not revoke the server-side device; revoke unused devices through the server's authenticated device-management API. Reconnecting registers another device and creates a separate binding without replaying the old queue.

Bindings are scoped to this application profile, canonical local path, OS directory identity, server origin, owner, device, server vault and epoch. Copying or moving a vault to another path requires an explicit new connection. A replacement folder at the original path does not inherit the previous binding. Returning the same original folder to its original path in the same profile restores its original binding. Copying Markdown files does not copy credentials or the exchange database. Historical queues are retained separately; there is no automatic reassignment to a different folder or server.

## Durable exchange state

`aether-sync` uses the shared protocol and core vault validation without depending on Tauri, HTTP or credential storage. The host owns network requests and system credentials. The profile's `sync/exchange.sqlite3` uses versioned transactional migrations and full synchronous SQLite commits. Unsupported future schemas fail closed.

Records cover base versions, outgoing operations, downloads, conflicts and incoming groups. Operations retain their exact validated request body and identity before sending. Reusing an operation ID with another body is rejected. The minimal queue processes one unresolved operation at a time; an interrupted send becomes an unknown result and retries the same body and ID. A committed receipt must match the binding, operation, group and representable file-change semantics before the queue advances. Disconnect preserves these records.

The queue has durable pause and retry controls with exponential backoff and jitter; see [queue states and recovery](server-stage-5-1.md). Request cancellation stops active network waits on pause, disconnect or vault switch. Exchanges remain explicit; background scheduling and queue compaction are not implemented. [File and folder exchange](server-stage-7-2.md) supports retained structural groups. Exchange state contains recovery content and must be treated as private application data, not a disposable search cache or a portable public vault attachment.

## Initial transfer

To upload, open an unconnected local vault, enter server owner credentials and a **new server vault name**, then choose **Upload local vault into a new server vault**. This captures saved files; unsaved editor buffers are not uploaded or changed. A retry sends the retained capture with the same operation identities. After connection, **Continue transferring the saved snapshot** resumes an unfinished upload without the owner password. Before connection, repeat with the same origin and server vault name to resume the retained capture; another name creates a new capture.

To download, use a connected vault, enter a **new local folder name**, choose **Download server vault into a new folder**, then select its parent. Existing destinations, including empty folders, are rejected. Select another name instead of merging. The new folder appears only after every live file is verified and the complete staged directory can be published exclusively. It is connected and added to recent vaults; the current vault, editor buffer and startup selection remain unchanged. Open the downloaded folder using the vault menu.

Downloads pin a manifest and cursor, validate file lengths and SHA-256, then catch up the journal through a fixed upper boundary before publication. Changes during the snapshot are retained. The server retains snapshot bytes for four hours, independently of later edits/deletions; expiration is explicit and requires restarting the snapshot. Verified partial downloads survive restart and retry into the same destination. A fully cached download can finish after lease expiration. A successful transfer can be retried only against the same unchanged destination identity. Changed folders are preserved; moved or deleted completed destinations require a fresh job.

Initial transfer preserves ordinary files, nested paths, empty folders, binary attachments, BOM and line endings. Protected metadata directories (.aether, .obsidian, .git) remain excluded. Limits are 16,384 files and 512 MiB per initial transfer, with 64 MiB per file. Server limits include four active snapshots, two admitted binary-transfer workers and 512 MiB of staged upload blobs. Snapshot content and upload blobs use a four-hour lease. Failed/expired transfers leave original folders untouched. The private exchange database retains recovery bytes and contains no device secrets. Initial upload records file acknowledgments separately from the unread journal position, so concurrent server events are not skipped.

## Exchange an existing Markdown note

Complete initial upload/download first, open a tracked Markdown note, and use **Note actions → Exchange note with server** or the command palette. Save explicitly to capture local changes for sending. Exchange sends retained saves in order and receives server changes for the selected note. It is a manual action; there is no background polling or automatic vault-wide exchange.

The editor remains usable during network requests. Saving is local and can complete while exchange waits for a response. Text typed after a captured save remains separate until explicitly saved. Clean notes receive verified server versions through the existing editor transaction flow, preserving undo history and mapping selections outside the changed span. If typing overlaps an incoming version, the newer buffer is retained as a conflict rather than replaced or silently considered sent.

When versions differ, the dialog displays current editor text and available retained server, local, draft and externally changed versions. **Use server version** replaces the disk/editor version after retaining the alternatives. **Save my text for sending** explicitly saves the current editor text against the selected server base; run note exchange again to send it. **Save this version as a separate file** asks for a vault-relative destination and refuses to replace an existing file. **Decide later** closes the dialog without deleting recovery data; another exchange reopens an unresolved conflict. This is explicit version selection, not automatic merging.

Original writes and recovery commits are separate durable steps. A failed operation may have already written a verified file; the result then reports that partial progress with a warning instead of pretending that nothing changed. Repeat exchange to resume. If local-save finalization fails after writing, the editor receives the actual disk revision plus a warning. A restart recovers retained intents; an ambiguous write retains its candidate for explicit conflict handling instead of sending it automatically.

Synchronization uses server revisions, never the local filesystem hash as a server base. Immutable request IDs and bytes survive unknown outcomes. Later saves wait for predecessor receipts. Per-note journal positions advance only after durable application or retention of a conflict and its contents; exchanging one note cannot skip other notes. Incoming writes bypass the outgoing-save capture path, preventing echo.

Tracked UTF-8 Markdown notes use the protocol's 64 MiB per-file limit. Explicit [file and folder exchange](server-stage-7-2.md) also handles creation, rename, recoverable deletion, links and empty folders; [attachment exchange](server-stage-7-1.md) retains binary bytes. Incoming structural groups wait when local files or unsaved buffers conflict. Unsupported text encodings require explicit recovery. Versions and queued snapshots remain private profile data outside Markdown and are not disposable caches. An unreadable exchange database may prevent a tracked save; keep the draft and restore access. A missing database or an unrelated untracked note uses the ordinary local-only save path without a migration or writable exchange connection.

## Server restoration

Follow [backup, upgrades and old-client reconciliation](server-backup.md) before reconnecting to restored storage. Restore revokes devices by default. Keep the old profile, local files and recovery data; a new binding does not automatically adopt an old queue. Reviewed preservation of device access allows epoch reconciliation, which holds newer and unsent versions for explicit choice. Never replace a populated local vault with an initial download.
