# Section 4.2 verification

[Русский](server-stage-4-2.ru.md) · [Initial transfer](desktop-server.md#initial-transfer) · [Implementation plan](server-sync-implementation-plan.md)

## Delivered scope

Two explicit desktop actions upload saved local files into a newly created server vault and download an owned server vault into a new local folder. Existing folders are never merged. Captures retain bytes without changing editor drafts or source files. Nested portable files and binary attachments preserve BOM and line endings; protected metadata and empty directories are excluded.

Server migration 005 adds recoverable empty-vault creation, immutable upload blobs and device-scoped snapshots with fixed cursors/manifests. Snapshot retries keep their identity and pinned bytes; expiry returns an explicit 410. Four-hour leases accommodate 16,384 files within the existing request budget. Limits are 512 MiB/transfer, 64 MiB/file, four active snapshots and two admitted binary-transfer workers. Binary permits precede request allocation and remain held through response consumption.

Sync schema 2 migrates existing bindings and exact queued requests. Upload intent and capture precede server registration; binding/link commits atomically. Immutable operation IDs survive unknown outcomes and malformed receipts. Receipt, acknowledged file bases and upload progress commit together, while the unread inbound cursor remains conservative instead of skipping concurrent events.

Downloads retain verified partial files, use a stable snapshot ID, release complete caches independently of publication, and catch up the journal through a fixed boundary. Cache changes and cursor commit per group. Core stages a whole directory, checks lengths/hashes and OS identities, then publishes exclusively without replacing a destination. Recovery recognizes a previously published matching identity. Destination binding, bases and cursor commit together; recent-vault registration preserves the active/startup vault. Completed jobs cannot republish under an already used binding ID after a move.

## Verification

- Frontend: 422 tests / 49 files pass; the new explicit-upload check covers arguments, result and password clearing.
- Protocol: one snapshot-validator unit test plus three existing integration tests pass. Bounds, duplicate entries and invalid continuation are rejected.
- Sync: ten integration tests pass, including version-1 migration, lost receipts/restart, unchanged captured bytes after newer local saves, malformed receipt recovery, partial download resume, release failure, corrupt/expired snapshots, journal catch-up, publication recovery, transactional binding rollback, completed-job retries and moved/changed destination preservation.
- Server: 54 unit and 12 integration tests pass. Initial-transfer coverage includes pinned edit/delete bytes, snapshot ownership/expiry/release, large binary upload checks and in-process/startup recovery of incomplete vault creation.
- Core: 75 unit and four integration tests pass. Atomic import rejects corruption and collisions and keeps destinations absent until complete publication. Disabling the hash guard makes its regression fail; restored source is rebuilt and passes.
- Matching native build and two focused native cases pass on Windows. The real server fixture exercises OS credentials, a lost committed response, retry, an existing-folder collision, binary transfer, a server edit during snapshot download, source-byte preservation and unsaved editor text. Three additional repetitions of the transfer case pass. The interface is visually inspected.
- Workspace/host Clippy with warnings denied, frontend production build, formatting and whitespace checks pass. The repository audit excludes the pre-existing untracked personal notes; those notes remain untouched and outside this change.

## Limits and failure observations

An earlier native run reported a recoverable publication failure before the destination appeared. The next diagnostic run, three repetitions and final production-error build pass; the exact intermittent filesystem cause is not reproduced. No originals were changed. Initial Windows junction and loopback tests require the local permissions used for their isolated fixtures.

Runtime verification is Windows only. Linux/macOS exclusive-directory publication and macOS secrets are implemented but not locally exercised. The loopback proxy is not a public TLS certification. These tests do not certify physical power-loss behavior on every filesystem. Recovery content remains private profile data; cache collection and more advanced scheduling are later work. Bidirectional exchange 4.3 is not implemented. This implementation creates no commit, push or release.
