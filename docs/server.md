# Aether server foundation and local administration

[Русский](server.ru.md) · [Plan](server-sync-implementation-plan.md) · [Protocol](sync-protocol.md)

The server initializes its owner/metadata and checks storage. Health/readiness remain available by default; an explicit HTTPS publicOrigin enables [authenticated access](server-access.md). HTTP routes use the [coordinated storage mechanism](server-writes.md). The [browser workspace](browser-editor.md) and [desktop connection](desktop-server.md) support explicit initial transfer and file exchange. Independent builds, HTTPS Compose installation, operational diagnostics, quotas and local password recovery are described in [installation and operations](server-deployment.md). Long-lived subscriptions are not implemented.

## Deployment choice

Users choose their machine, address, port, and dedicated data directory. No provider, cloud account, or particular domain is required. Desktop remains usable locally without a server.

| Placement            | Configuration                                                    | Current boundary                                                                                |
| -------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Own computer         | 127.0.0.1:4521; server/examples/local.json                       | Available on that machine                                                                       |
| Home server / LAN    | 0.0.0.0:4521 or a selected LAN IP; server/examples/lan.json      | Administrator controls firewall/network; health/readiness only                                  |
| VPS / dedicated host | Loopback behind a reverse proxy; server/examples/vps.json        | Provider/domain independent; see the HTTPS proxy and operational guide                          |
| Container / VM       | Target-OS binary or deploy/compose.yaml, persistent local volume | Non-root server/web images; Linux container verification is documented in the operational guide |

IPv4/IPv6 use IP:port, such as [::1]:4521. Default is 127.0.0.1:4521, independent of the build host. Client URLs, HTTPS, cookies, and trusted-proxy behavior belong to access implementation. A LAN bind does not create a secure synchronization service by itself.

Data requires a local filesystem with reliable SQLite/OS lock semantics. NFS/SMB shares, multiple server instances, and cloud synchronization of active data are unsupported. VPS block disks/local bind volumes are deployment options; administrators remain responsible for filesystem guarantees.

Local runtime verification covers Windows. CI is configured for Windows/Linux/macOS server checks; configuration alone does not claim those Unix platforms have been tested locally.

## Build and first startup

Offline administrative commands also provide [verified backup, restoration, portable export and upgrade recovery](server-backup.md).

```powershell
npm run build:server
```

Output is target/release/aether-server.exe on Windows or target/release/aether-server on Unix. No Tauri, WebView, or frontend build is needed. Server package version is independently 0.1.0; desktop remains 1.3.0.

Create the owner through a **local administrative command before listening**. From repository root for development:

```powershell
npm run server -- init --data-dir .build-cache/server-dev --username owner
npm run server -- serve --data-dir .build-cache/server-dev
```

init prompts for a hidden password and confirmation. Reinitialization refuses to replace owner identity, username, or hash. Automation may use --password-stdin with EOF, without confirmation. Passwords are not accepted in --password arguments or JSON configuration.

Passwords require at least 12 characters, at most 1024 UTF-8 bytes, and no control characters. Hashing uses Argon2id v19, 64 MiB memory, three passes, one lane, 32-byte output, and library-generated random salt. Store PHC strings rather than plaintext; zeroize releases the CLI input buffer. Modified PHC strings cannot select arbitrary resource costs.

Usernames contain 1–64 non-whitespace characters and at most 256 UTF-8 bytes, preserving case/Unicode. Owner IDs use the system CSPRNG for own_ plus 128 random bits in lowercase hex; identity does not replace future authentication.

Direct binary commands are identical, for example:

```powershell
.\target\release\aether-server.exe serve --config server/examples/local.json
```

Run init with the same configuration/data directory first. Uninitialized servers refuse network startup. There is no remote bootstrap route; VPS owners initialize through their administrative channel, such as SSH.

## Configuration

| JSON field          | CLI override                 | Value                                                                           |
| ------------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| dataDir             | --data-dir DIR               | Required dedicated empty or initialized server directory                        |
| bind                | --bind IP:PORT               | Defaults to 127.0.0.1:4521; tests may use port zero                             |
| scanIntervalSeconds | --scan-interval-seconds N    | 1–3600 seconds; default 5                                                       |
| publicOrigin        | --public-origin HTTPS_ORIGIN | Optional canonical HTTPS origin; enables the authenticated API on loopback only |

CLI overrides files. Relative JSON dataDir resolves from the config directory; CLI paths resolve from the working directory. Unknown fields, duplicate CLI options, and invalid values fail. Config is bounded to 64 KiB and accepts no passwords, tokens, cookies, or third-party credentials.

local.json/lan.json use ignored repository-root .aether-server-data/. The VPS example uses /srv/aether-data; select a machine-appropriate path or override it. Keep configuration outside the managed data directory.

## Layout and migrations

```text
dataDir/
  format.json             layout v1 marker
  writer.lock             persistent OS lock file
  metadata/server.sqlite  durable metadata
  metadata/staging/       private recovery stages
  files/<vault-id>/       registered vault's current ordinary files
  history/                registered historical content
  uploads/                temporary/staged uploads
```

Store::open refuses nonempty unmarked folders. Selecting a personal vault as dataDir is not an import. Reject symlinks, junctions, and unknown reparse points before opening metadata. New managed Unix directories use 0700 without silently changing existing permissions. On Windows choose a private service-account directory and configure ACLs. Adversarial filesystem-race hardening is not claimed.

Migration 001 creates the singleton owner, devices, browser sessions, and integrity state. Migration 002 adds vaults, directories, files, revisions, tombstones, history, uploads, receipts, groups, and events. Migration 003 adds the active write intent, recovery BLOBs, and durable group bindings. Migration 004 binds expiring browser sessions to devices and persists the login-attempt budget. SQLite uses foreign keys, WAL, and synchronous FULL. Schema version and SQL checksums are durable; unknown/modified/future schemas fail. Each migration is transactional; a failed next migration retains the previous schema/data.

This database is not a disposable search cache. Coordinated Rust use cases produce files, receipts, history, and journal entries; The optional HTTP API delegates to these use cases. Startup completes recorded operations before auditing/serving. Editing SQLite, marker, and internal directories manually is unsupported.

## Single writer and shutdown

Every command acquires the same writer.lock OS lock before SQLite access. A second server/init/check/recover refuses startup. The lock file remains after exit while closing its descriptor releases the lock. Never remove/replace it while running. Cooperative interprocess locking does not protect against an administrator rewriting the directory.

Ctrl+C triggers graceful shutdown; Unix also supports SIGTERM. Listener admission stops, HTTP health requests get up to ten seconds to drain, and inventory work finishes before Store releases. With the API enabled, request timeouts do not cancel admitted writes; shutdown cancels remaining sockets after the HTTP grace period and drains real workers. See [access and shutdown bounds](server-access.md#bounds-cancellation-and-diagnostics). Full hash scans can delay startup/shutdown for large datasets.

## Health, readiness, and external edits

- GET /health returns liveness 200, service name, and wire version, without owner/configuration/paths/content.
- GET /ready returns 200 when clean or 503 for persistent integrity blocks/storage-check errors, exposing only categories.
- Without publicOrigin, other routes are absent. With it, only the documented authenticated API is enabled. Database/init/static directory routes remain absent.

At startup and periodically, compare actual registered vault files, history, and ready uploads with metadata: SHA-256, lengths, paths, types, and empty folders. Core owns the all-file scoped inventory. Unregistered entries block readiness too. Receiving uploads have no producer yet; upload-stage implementation must coordinate staged manifests with auditing first.

Edits, deletion, renames, new files, or unsafe links latch a durable block without assigning new IDs or rewriting content. Restoring bytes/restarting does not clear it automatically. New writes and file reads use the same coordinator and integrity checks; existing terminal receipts can be retrieved without rechecking changing files. External editors are not a supported server-file administration mechanism.

## Check and recovery

Opening the store first completes known interrupted write intents. If an unknown edit blocks this step, preserve it separately and restore the recorded before/after content or a consistent backup. Do not remove the intent. See the [commit/restart states and durability limits](server-writes.md#commit-and-restart-sequence).

1. Stop the service; administrative commands do not bypass its lock.
2. Run check with the same config/dataDir. JSON lists relative affected paths/reasons; a nonzero exit signals blocked operation.
3. Preserve independent edits elsewhere, then restore recorded bytes/paths/directories from a verified copy. Do not erase/change metadata to adopt new contents.
4. Run recover. It clears the block only after a complete match, otherwise preserving the block and every file.
5. Start serve and verify /ready.

```powershell
npm run server -- check --data-dir .build-cache/server-dev
npm run server -- recover --data-dir .build-cache/server-dev
```

recover does not merge, roll back files, or assign IDs. Database damage requires a compatible consistent backup rather than SQL edits. Complete backup restoration with epoch changes/reconnecting clients belongs to later stages and is not a supported networking workflow yet.

## Authenticated access

Server-side sessions and revocable device credentials use independent 256-bit secrets stored as hashes. Browser cookies use HttpOnly/Secure/SameSite with a synchronizer CSRF token and exact Origin/Host checks. Enable the API with publicOrigin and a loopback backend behind HTTPS. See [routes, limits, expiration and diagnostics](server-access.md). Desktop credential storage belongs to client integration.

Maintained building blocks are [RustCrypto Argon2](https://docs.rs/argon2/0.6.0/argon2/), [Axum serve](https://docs.rs/axum/0.8.9/axum/fn.serve.html), [Tokio signals](https://docs.rs/tokio/latest/tokio/signal/index.html), and [standard file locking](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_lock). No custom cryptography is introduced.
