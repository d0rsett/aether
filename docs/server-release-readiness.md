# Server and synchronization acceptance

[Русский](server-release-readiness.ru.md) · [Plan](server-sync-implementation-plan.md) · [Earlier platform evidence](server-sync-validation.md)

## Status and CI gates

The development checkout contains installation, backup and recovery workflows. It is not a published release candidate. GitHub Actions confirmation of the stage-8.3 workflow is pending. A workflow definition or a green run from an earlier commit does not validate these changes.

[Checks workflow](../.github/workflows/checks.yml) runs on pushes, pull requests and manual dispatch. [GitHub runs](https://github.com/d0rsett/aether/actions/workflows/checks.yml) lists actual results; record the successful run URL and full source SHA here after the authorized push. No new run URL is available before that push.

- `verify` preserves frontend tests/build, formatting, privacy/version audit, core tests, host Clippy and the Windows Tauri build.
- `server` runs on Windows, Linux and macOS with separate protocol, sync, server, migration, backup/restore and real-HTTP crash-recovery steps. Targeted recovery steps intentionally repeat critical subsets to expose independent failures. Unix inventory/durable checks and Linux private-tmpfs ENOSPC remain enabled. macOS uses a physical temporary path; safety checks are not weakened.
- `browser` typechecks/builds `dist/browser` without Tauri, installs Chromium and runs `npm run test:browser` over HTTPS with a real server process, temporary vaults and isolated browser contexts. Its artifact allowlist includes only synthetic screenshots and `result.json`, excluding databases, keys and profiles. The fixture uses a self-signed certificate with browser verification bypass; it does not certify public TLS deployment.

## Acceptance matrix

The following results describe executed local checks and earlier native evidence, not pending CI. Protocol/server/sync checks pass on the stage-8.2 sources; stage 8.3 changes workflows, the version audit and documentation, without changing Rust or editor behavior. The browser and critical recovery subsets are executed again for stage 8.3 on Windows. The earlier native and macOS evidence has the exact scope recorded in [validation](server-sync-validation.md).

| Scenario                                  | Evidence                                                                               | Observed boundary                                                               |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Local writing without a server            | Frontend tests; existing Windows native acceptance                                     | Save, drafts and undo; no new native run in 8.3                                 |
| Lost save response                        | `acceptance::process::a_lost_http_response_after_commit_replays_without_another_event` | Pass: same receipt, no extra event                                              |
| Crash between files and SQLite            | `acceptance::process::authenticated_http_recovers_each_killed_commit_boundary_once`    | Pass: actual killed child processes and HTTP restart                            |
| Foreign vault, traversal, links           | Server HTTP/security tests                                                             | Pass: reject without outside publication                                        |
| Browser session expires during save       | `npm run test:browser`                                                                 | Pass: text retained for login/recovery                                          |
| Typing after a sent snapshot              | Browser acceptance                                                                     | Pass: later text remains dirty                                                  |
| Change during initial download            | Sync initial-transfer tests                                                            | Pass: pinned snapshot and journal catch-up                                      |
| Incoming update with a local draft        | Browser acceptance and sync tests                                                      | Pass: draft retained, comparison required                                       |
| Offline, restart and retry                | Sync queue and initial-transfer tests                                                  | Pass: immutable operation and bytes retained                                    |
| Old cursor or restored epoch              | `initial::epoch` scenarios in the sync initial integration suite                       | Pass: newer history and unknown requests held for explicit choice               |
| Two desktop clients and browser           | Earlier isolated native conflict scenarios                                             | Existing Windows evidence; no new three-platform live session                   |
| Server changes during conflict resolution | Browser acceptance and conflict tests                                                  | Pass: prepared local text retained                                              |
| Delete/edit, rename/rename, occupied path | Sync namespace and server write tests                                                  | Pass: explicit conflict, no silent overwrite                                    |
| Interrupted rename/link group             | Sync namespace killed-apply and server process tests                                   | Pass: retained group recovers without exposing a partial API result             |
| Attachment interruption, hash and size    | HTTP attachment tests and browser acceptance                                           | Pass: incomplete/bad bytes remain unpublished                                   |
| Windows/macOS name collisions             | Existing portable-path tests and earlier macOS CI                                      | Current macOS run pending; not a claim about every filesystem                   |
| Old backup with newer client state        | Real backup/restore in `crates/aether-sync/tests/initial/epoch.rs`                     | Pass: newer versions and unsent operation retained                              |
| Device revocation                         | HTTP authorization and backup tests                                                    | Pass: subsequent access stops, local files remain                               |
| Clean installation and persistent restart | Windows CLI foundation tests; Linux HTTPS Compose verification in 8.1                  | Pass on synthetic data; public DNS/certificate issuance is operator-owned       |
| Upgrade and rollback                      | Foundation migration checks; backup legacy-schema migration and restore tests          | Pass for known schema fixtures; no historical released binary pair is certified |
| Portable export without Aether            | CLI foundation and backup tests                                                        | Pass: direct Markdown/binary reads, empty folders, original bytes               |

Stage-8.3 local checks: the migration filter selects two passing tests, backup selects five, and real-HTTP process recovery selects four on Windows. Browser HTTPS acceptance and the standalone TypeScript/production build pass. The publication-candidate audit verifies application/core versions and package lock consistency while excluding pre-existing private untracked vault notes. These checks do not replace the pending Windows/Linux/macOS CI run.

## Version and upgrade policy

Application and `aether-core` remain coupled at **1.3.0** across the npm manifests/lockfile, Tauri configuration and host/core/root Cargo lock entries. `aether-protocol`, `aether-sync` and `aether-server` independently remain **0.1.0**; the wire protocol is **2**. The repository audit checks root and host lock entries for protocol/sync and the root server entry. No version is raised merely to complete this stage.

Package versions describe distributed code; wire versions describe serialized contracts. A wire-breaking change increments the protocol constant and requires negotiation, migration/recovery coverage and a tested compatibility matrix. Additive changes still require old-client tests rather than an assumed compatibility claim. Schema versions and immutable migration checksums are independent of both numbers. Backup format and producer compatibility remain separately enforced.

For future package releases, document each package change and update all affected lockfiles. During pre-1.0 development, an incompatible public Rust API changes the minor version; compatible fixes use patch versions. App/core release versions follow the existing release procedure. A shared package version does not prove that arbitrary development checkouts interoperate: record exact source references and use matching server/web/desktop builds until a broader matrix is tested. See [current compatibility and rollback](server-backup.md).

## Operator references and release gate

- [Installation, HTTPS, ownership, permissions and operations](server-deployment.md)
- [Desktop connection, local files and conflict choices](desktop-server.md)
- [Browser sign-in, explicit saves, conflicts and recovery](browser-editor.md)
- [Filesystem groups and explicit retry/cancellation](server-stage-7-2.md)
- [Backup, restore, device review, upgrades and rollback](server-backup.md)

Before a release candidate is accepted, run the updated workflow on the exact candidate commit and replace pending platform results with run/job links. Resolve failed jobs and verify the intended clean-install/upgrade path for that distribution. New backup/restore execution on macOS and the Linux browser CI job are pending; earlier filesystem results cannot stand in for them. The pre-existing standalone-core Clippy warning in `renaming.rs` is outside these changes; the configured workspace Clippy passed in 8.2.

Publishing requires a separate user request. Releases come only from the final `origin/main` SHA under [git workflow](git-workflow.md), with synchronized app/core versions and all four required distributions and checksums. Development-branch checks neither publish nor authorize a release. No commit, push, tag, release dispatch or publication is part of stage 8.3 implementation.
