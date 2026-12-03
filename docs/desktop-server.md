# Desktop server connection

[Русский](desktop-server.ru.md) · [Server setup](server.md) · [Implementation plan](server-sync-implementation-plan.md)

## Connect a local vault

Open the local vault, then Settings → Synchronization. Enter the server origin, the owner's username and password, and a device name. Get the vault list, choose an existing server vault and connect it. An HTTPS origin can point to a personal computer, private network, VPS or another administrator-managed deployment. TLS certificates must be trusted by the operating system. Redirects, credentials in URLs and arbitrary URL paths are rejected. Plain HTTP is accepted only for loopback development endpoints.

The connection registers a desktop device. The owner password and temporary sign-in credentials remain in memory. Device secrets use Windows Credential Manager or macOS Keychain; there is no plaintext fallback. If secure storage is unavailable, setup fails and attempts to revoke the unfinished device. A visible warning identifies cleanup failures. Successful setup with a temporary-session logout failure remains connected and reports that the temporary session will expire.

The connected state survives application restart. The interface displays the server, vault, pending operation count and unavailable-credential errors. This stage establishes the connection and durable exchange state; initial upload/download and automatic file exchange are not available yet. Connecting does not change note files or merge two vaults.

## Disconnect and folder identity

Disconnect removes the locally stored secret and disables the binding. Local files, recovery records and unconfirmed queued work remain in the application data directory. Disconnect works without the server being online. It does not revoke the server-side device; revoke unused devices through the server's authenticated device-management API. Reconnecting registers another device and creates a separate binding without replaying the old queue.

Bindings are scoped to this application profile, canonical local path, OS directory identity, server origin, owner, device, server vault and epoch. Copying or moving a vault to another path requires an explicit new connection. A replacement folder at the original path does not inherit the previous binding. Returning the same original folder to its original path in the same profile restores its original binding. Copying Markdown files does not copy credentials or the exchange database. Historical queues are retained separately; there is no automatic reassignment to a different folder or server.

## Durable exchange state

`aether-sync` uses the shared protocol and core vault validation without depending on Tauri, HTTP or credential storage. The host owns network requests and system credentials. The profile's `sync/exchange.sqlite3` uses versioned transactional migrations and full synchronous SQLite commits. Unsupported future schemas fail closed.

Records cover base versions, outgoing operations, downloads, conflicts and incoming groups. Operations retain their exact validated request body and identity before sending. Reusing an operation ID with another body is rejected. The minimal queue processes one unresolved operation at a time; an interrupted send becomes an unknown result and retries the same body and ID. A committed receipt must match the binding, operation, group and representable file-change semantics before the queue advances. Disconnect preserves these records.

Scheduling, retry backoff, compaction, transfers and application of incoming files belong to subsequent stages. Exchange state contains recovery content and must be treated as private application data, not a disposable search cache or a portable public vault attachment.
