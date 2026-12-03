# Section 4.1 verification

[Русский](server-stage-4-1.ru.md) · [Desktop connection](desktop-server.md) · [Implementation plan](server-sync-implementation-plan.md)

## Delivered scope

- `aether-sync` joins the root Cargo workspace and is a host path dependency. It uses shared protocol validation and core-scoped vault operations without Tauri, HTTP or credential dependencies.
- Desktop Settings → Synchronization connects a local vault to a user-selected server origin, registers a device, selects an existing server vault, restores connection status after restart and disconnects without editing original files. The typed IPC facade returns no password or device secret.
- The host uses bounded HTTP requests with redirects disabled and OS-trusted TLS. Device secrets use Windows Credential Manager or macOS Keychain with no plaintext fallback. Registration failure attempts device revocation and credential cleanup. A committed connection with temporary-session logout failure returns a visible warning instead of falsely reporting that the connection was not saved.
- Profile-local SQLite migrations retain bindings, base versions, immutable outgoing requests, downloads, conflicts and incoming groups. Path and OS directory identity prevent copied, moved or replaced folders from silently inheriting a connection. Binding identity includes origin, owner, device, server vault and epoch. Disconnect updates the exact selected binding and retains recovery records.
- The minimal queue persists exact operation bytes/IDs, rejects changed-body reuse, processes one unresolved operation at a time and recovers interrupted sends as unknown outcomes. Receipt validation checks binding/group identities, change kind, requested paths, revision increments and content metadata before advancing.

## Verification

- `npm test`: 421 tests in 49 files pass. New settings tests cover selected-vault registration, password clearing, stale unmount results and unavailable credentials.
- `npm run test:sync -- --offline`: four integration tests pass using real temporary SQLite databases and folders. They cover migration/future-version rejection, recovery record round trips, restart and immutable retry, receipt mismatch, disconnect retention and moved/copied/replaced-folder isolation.
- Temporarily disabling the changed-body operation-ID guard makes its regression test fail. The source is restored and rebuilt before final verification.
- Core Rust tests pass: 73 unit and four integration tests. Host Rust tests pass: four tests with one existing public-network test intentionally ignored. Host and sync Clippy pass with warnings denied; Rust formatting passes.
- `npm run build:e2e` builds a matching isolated Tauri application. The focused real-native test passes: device registration against the real server, Windows credential retrieval after restart, disconnect, original-file preservation and revocation of a delayed registration after same-path vault reactivation. The test-only loopback proxy maps its origin to the existing server fixture's HTTPS origin; this is not a public TLS deployment test. The connected interface is visually inspected.
- Frontend production build, formatting, repository hygiene and whitespace checks pass. The sync suite is included in the existing server CI job.

## Boundaries

Runtime verification is on Windows. The macOS Keychain adapter and Unix directory identity are implemented but not exercised on macOS locally. Unsupported credential platforms fail closed. Native request-boundary tests and synthetic temporary folders do not certify physical power loss or every filesystem.

This stage establishes connection and durable state, not file transfer. Initial upload/download is section 4.2, bidirectional note exchange is 4.3, and advanced scheduling/retry policy is stage 5. Old queues are retained rather than reassigned on reconnect. Disconnect removes the local secret; server-side device revocation remains an owner API action. No 4.1 commit, push or release is created by implementation alone.
