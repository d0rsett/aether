# Server foundation: section 2.1 verification

[Русский](server-stage-2-1.ru.md) · [Administration](server.md) · [Plan](server-sync-implementation-plan.md)

Verified on Windows on 2026-11-30 in `codex/dev-server-sync`. This record covers the server foundation, not completion of stage 2.

## Implemented scope

- Independently built `aether-server`, strict JSON/CLI configuration, IPv4/IPv6 bind, and user-selected local computer/home server/VPS data location. Examples do not require a provider.
- Local singleton owner bootstrap before listening, hidden password confirmation or explicit stdin, maintained Argon2id implementation, and bounded verification parameters. Browser sessions/device credentials are selected and documented; network authentication remains section 2.3.
- Separate files/history/uploads/metadata, two transactional checksummed SQLite migrations, foreign keys, durable metadata, and a process-lifetime operating-system writer lock.
- Health/readiness routes without static file access, periodic scoped full-file inventory, persistent integrity quarantine, and explicit match-only recovery preserving identities and bytes.
- Graceful HTTP shutdown and completion of inventory work before lock release. No server note-write path exists yet.

## Verification evidence

| Check                                                        | Observed result                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Frontend `npm test`                                          | 379 tests pass                                                                                    |
| `npm run build`                                              | TypeScript and Vite production build pass                                                         |
| Root protocol/server tests                                   | 3 protocol tests and 12 server integration tests pass                                             |
| Standalone core tests                                        | 72 tests pass                                                                                     |
| Root and standalone core Clippy                              | Pass with warnings denied for code lints                                                          |
| Prettier, Rust formatting, repository audit, diff whitespace | Pass                                                                                              |
| `npm run build:server`                                       | Independent optimized Windows executable builds                                                   |
| Release executable smoke                                     | Help, local owner initialization through stdin, check, and recover pass in a disposable directory |

Integration scenarios cover repeated bootstrap, password verification/salting/resource bounds, actual cross-process lock contention and release, refusal to adopt a personal folder, absent-owner startup, migration checksums/future versions/failed upgrade rollback, symlink/junction rejection, changed/deleted/renamed/new files and empty directories, durable quarantine across restart, identity-preserving recovery, real local TCP health/readiness/404 behavior, and graceful listener shutdown.

Socket/junction scenarios require execution outside the restricted Windows sandbox. All tests use synthetic disposable data. The release smoke removes its own temporary directory and leaves no service running. No personal vault/profile is used.

Windows tests and the independent release build run locally. Linux/macOS server checks are added to CI; their remote results are not claimed here. Existing Vite large-chunk warnings remain; Windows incremental-cache hard-link warnings fall back to copying and do not fail the checks.

## Remaining boundaries

Section 2.2 implements note/file transactions and crash recovery. Section 2.3 implements login, cookies/CSRF, revocable device access, rate limits, and authenticated endpoints. The frontend still uses the desktop adapter/browser preview. Web editing, synchronization, packaging/Compose/TLS deployment, full backup restoration with epoch changes, and recovery that accepts external edits remain later work. Full hashing has startup/periodic/shutdown cost and is not benchmarked for production scale.

No commit, push, release, or public server deployment is part of this verification.
